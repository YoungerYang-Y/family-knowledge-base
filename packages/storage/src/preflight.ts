import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import Database from 'better-sqlite3';
import { computeIdempotencyHmac } from './control-db.js';
import { resolveDataPaths, type FkbDataPaths } from './paths.js';

export interface PreflightOptions {
  idempotencyHmacKey?: string;
  /** 测试用可选期望属主 UID 覆写，无需切换操作系统进程 UID。 */
  expectedUid?: number;
}

export interface PreflightResult {
  paths: FkbDataPaths;
  userCount: number;
  hasIdempotencyHistory: boolean;
  indexExists: boolean;
}

const REQUIRED_CONTROL_TABLES = [
  'users',
  'client_credentials',
  'proposals_queue',
  'access_tickets',
  'idempotency_store',
  'system_state',
  'auto_commit_batches',
] as const;

function assertRealOwnedDirectory(dirPath: string, label: string, expectedUid?: number): void {
  if (!existsSync(dirPath)) {
    throw new Error(`ERR_PREFLIGHT_MISSING_DATA: missing required directory ${label} (${dirPath})`);
  }
  const stat = lstatSync(dirPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`ERR_PREFLIGHT_INVALID_LAYOUT: ${label} must be a regular directory (${dirPath})`);
  }
  if (expectedUid !== undefined && stat.uid !== expectedUid) {
    throw new Error(
      `ERR_PREFLIGHT_BAD_OWNER: ${label} owner UID ${stat.uid} does not match expected UID ${expectedUid}`,
    );
  }
}

function assertRealOwnedFile(
  filePath: string,
  label: string,
  expectedUid?: number,
  requireStrictMode = false,
): void {
  if (!existsSync(filePath)) {
    throw new Error(`ERR_PREFLIGHT_MISSING_DATA: missing required file ${label} (${filePath})`);
  }
  const stat = lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`ERR_PREFLIGHT_INVALID_LAYOUT: ${label} must be a regular file (${filePath})`);
  }
  if (expectedUid !== undefined && stat.uid !== expectedUid) {
    throw new Error(
      `ERR_PREFLIGHT_BAD_OWNER: ${label} owner UID ${stat.uid} does not match expected UID ${expectedUid}`,
    );
  }
  if (requireStrictMode && (stat.mode & 0o077) !== 0) {
    throw new Error(`ERR_PREFLIGHT_UNSAFE_MODE: ${label} permissions must restrict group/other access`);
  }
}

/**
 * 生产启动与离线索引重建共享的只读预检（v1.7 §2.4）。
 * 绝不补建目录、不以可写模式打开数据库、不生成密钥，也不改写任何业务表与 system_state。
 * 允许的文件系统副作用边界：为确保异常退出后 control.sqlite-wal 中已提交记录完整可见
 * （严禁使用会忽略 WAL 的 immutable=1），SQLite 只读打开 WAL 模式控制库时仅允许在可写
 * state/ 目录下触达或生成其伴生文件 control.sqlite-wal / control.sqlite-shm。
 */
export function preflightProductionDataDir(
  dataDir: string,
  opts: PreflightOptions = {},
): PreflightResult {
  const paths = resolveDataPaths(dataDir);
  const expectedUid = opts.expectedUid ?? process.getuid?.();

  // 1. 核验根目录与必备子目录树完整存在且属主匹配，绝不自动补建
  assertRealOwnedDirectory(paths.root, 'data root', expectedUid);
  assertRealOwnedDirectory(paths.configDir, 'config', expectedUid);
  assertRealOwnedDirectory(paths.repoDir, 'repo', expectedUid);
  assertRealOwnedDirectory(join(paths.repoDir, '.git'), 'repo/.git', expectedUid);
  assertRealOwnedDirectory(paths.vaultL2Dir, 'vault_l2', expectedUid);
  assertRealOwnedDirectory(paths.vaultL2ArchivedDir, 'vault_l2/archived', expectedUid);
  assertRealOwnedDirectory(paths.vaultL2QuarantineDir, 'vault_l2/quarantine', expectedUid);
  assertRealOwnedDirectory(paths.casDir, 'cas', expectedUid);
  assertRealOwnedDirectory(paths.casSha256Dir, 'cas/sha256', expectedUid);
  assertRealOwnedDirectory(paths.streamsDir, 'streams', expectedUid);
  assertRealOwnedDirectory(paths.capturesDir, 'streams/captures', expectedUid);
  assertRealOwnedDirectory(paths.auditDir, 'streams/audit', expectedUid);
  assertRealOwnedDirectory(paths.stateDir, 'state', expectedUid);

  // 2. 核验 config/vault.json 权限严格、可读且格式有效
  assertRealOwnedFile(paths.vaultConfigFile, 'config/vault.json', expectedUid, true);
  let vaultConfig: VaultConfigFile;
  try {
    vaultConfig = JSON.parse(readFileSync(paths.vaultConfigFile, 'utf8')) as VaultConfigFile;
    new VaultKeyring(vaultConfig);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`ERR_PREFLIGHT_INVALID_VAULT_CONFIG: ${detail}`);
  }

  // 3. 以只读且 fileMustExist 模式打开 state/control.sqlite，确认核心表与账号存在
  assertRealOwnedFile(paths.controlDbFile, 'state/control.sqlite', expectedUid);
  let roDb: Database.Database;
  try {
    roDb = new Database(paths.controlDbFile, { readonly: true, fileMustExist: true });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`ERR_PREFLIGHT_CONTROL_DB_INVALID: cannot open control.sqlite read-only (${detail})`);
  }

  try {
    const tableRows = roDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const tableSet = new Set(tableRows.map((r) => r.name));
    for (const requiredTable of REQUIRED_CONTROL_TABLES) {
      if (!tableSet.has(requiredTable)) {
        throw new Error(
          `ERR_PREFLIGHT_CONTROL_DB_INVALID: control.sqlite missing required table "${requiredTable}"`,
        );
      }
    }

    const userCountRow = roDb.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: number };
    if (!userCountRow || userCountRow.cnt < 1) {
      throw new Error(
        'ERR_PREFLIGHT_CONTROL_DB_EMPTY: control.sqlite contains zero user records; initialize or restore from backup',
      );
    }

    // 4. 只读校验幂等 HMAC 密钥（不生成密钥文件，也不写入 system_state）
    const hasIdempotencyHistory = Boolean(roDb.prepare('SELECT 1 FROM idempotency_store LIMIT 1').get());
    const savedCheckRow = roDb
      .prepare("SELECT value FROM system_state WHERE key = 'idempotency_key_check'")
      .get() as { value: string } | undefined;
    const savedCheck = savedCheckRow?.value ?? null;

    const configured = opts.idempotencyHmacKey;
    if (configured !== undefined) {
      if (!configured.trim()) {
        throw new Error('ERR_IDEMPOTENCY_KEY_INVALID');
      }
      const computed = computeIdempotencyHmac(configured, 'fkb-idempotency-v1');
      if (hasIdempotencyHistory && savedCheck && savedCheck !== computed) {
        throw new Error('ERR_IDEMPOTENCY_KEY_MISMATCH');
      }
    } else {
      const keyFile = join(paths.configDir, 'idempotency.key');
      if (existsSync(keyFile)) {
        assertRealOwnedFile(keyFile, 'config/idempotency.key', expectedUid);
        const key = readFileSync(keyFile, 'utf8').trim();
        if (!/^[a-f0-9]{64}$/.test(key)) {
          throw new Error('ERR_IDEMPOTENCY_KEY_INVALID');
        }
        const computed = computeIdempotencyHmac(key, 'fkb-idempotency-v1');
        if (hasIdempotencyHistory && savedCheck && savedCheck !== computed) {
          throw new Error('ERR_IDEMPOTENCY_KEY_MISMATCH');
        }
      } else if (hasIdempotencyHistory) {
        throw new Error(
          'ERR_IDEMPOTENCY_KEY_MISSING: restore config/idempotency.key or FKB_IDEMPOTENCY_HMAC_KEY',
        );
      }
    }

    return {
      paths,
      userCount: userCountRow.cnt,
      hasIdempotencyHistory,
      indexExists: existsSync(paths.indexDbFile),
    };
  } finally {
    roDb.close();
  }
}
