import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { VaultKeyring } from '@fkb/crypto';
import { ControlDatabase, ensureDataLayout, GitArchiveRepo, resolveDataPaths } from '@fkb/storage';
import { generateBearerToken, hashBearerToken } from '../auth-gateway.js';

export interface InitVaultResult {
  dataDir: string;
  vaultConfigFile: string;
  recipient: string;
  adminUserId: string;
  initialClientId: string;
  initialBearerToken: string;
}

export interface InitVaultDeliverySummary {
  status: 'INITIALIZED';
  dataDir: string;
  vaultConfigFile: string;
  recipient: string;
  adminUserId: string;
  initialClientId: string;
  deliveryFile: string;
}

function assertNotAlreadyInitialized(dataDir: string): void {
  const absRoot = resolve(dataDir);
  if (!existsSync(absRoot)) return;
  const stat = lstatSync(absRoot);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`ERR_ALREADY_INITIALIZED: ${absRoot} must be an empty regular directory`);
  }
  const entries = readdirSync(absRoot);
  if (entries.length > 0) {
    throw new Error(
      `ERR_ALREADY_INITIALIZED: data directory is not empty (${absRoot}; found ${entries[0]})`,
    );
  }
}

export function readRestrictedPassphraseFile(passphraseFile: string): string {
  const absPath = resolve(passphraseFile);
  let fd: number;
  try {
    fd = openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new Error(`ERR_PASSPHRASE_FILE_UNREADABLE: cannot open passphrase file (${code ?? 'error'})`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error('ERR_PASSPHRASE_FILE_INVALID: passphrase file must be a regular file');
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Error('ERR_PASSPHRASE_FILE_UNSAFE: passphrase file permissions must be 0400 or 0600');
    }
    const raw = readFileSync(fd, 'utf8').replace(/\r?\n$/, '');
    if (raw.length < 12) {
      throw new Error('ERR_WEAK_PASSPHRASE: minimum length is 12');
    }
    return raw;
  } finally {
    closeSync(fd);
  }
}

export function validateDeliveryFilePath(deliveryFile: string, dataDir: string): string {
  const absDelivery = resolve(deliveryFile);
  const absDataDir = resolve(dataDir);
  if (absDelivery === absDataDir || absDelivery.startsWith(`${absDataDir}/`)) {
    throw new Error('ERR_UNSAFE_DELIVERY_PATH: delivery file must reside outside FKB dataDir');
  }
  const parentDir = dirname(absDelivery);
  if (!existsSync(parentDir)) {
    throw new Error(`ERR_DELIVERY_DIR_MISSING: delivery directory does not exist (${parentDir})`);
  }
  const dirStat = lstatSync(parentDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('ERR_DELIVERY_DIR_INVALID: delivery parent must be a regular directory');
  }
  const uid = process.getuid?.();
  if (uid !== undefined && dirStat.uid !== uid) {
    throw new Error('ERR_DELIVERY_DIR_BAD_OWNER: delivery directory owner mismatch');
  }
  if ((dirStat.mode & 0o077) !== 0) {
    throw new Error('ERR_DELIVERY_DIR_UNSAFE: delivery directory permissions must be 0700');
  }
  try {
    accessSync(parentDir, constants.W_OK | constants.X_OK);
  } catch {
    throw new Error('ERR_DELIVERY_DIR_UNWRITABLE: delivery directory is not writable');
  }
  if (existsSync(absDelivery)) {
    throw new Error(`ERR_DELIVERY_FILE_EXISTS: refusing to overwrite existing delivery file (${absDelivery})`);
  }
  return absDelivery;
}

export async function initVaultDataDir(opts: {
  dataDir: string;
  masterPassphrase: string;
  adminUserId?: string;
  adminDisplayName?: string;
}): Promise<InitVaultResult> {
  assertNotAlreadyInitialized(opts.dataDir);
  const paths = ensureDataLayout(opts.dataDir);

  const vaultConfig = await VaultKeyring.initialize(opts.masterPassphrase);
  writeFileSync(paths.vaultConfigFile, JSON.stringify(vaultConfig, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
    flag: 'wx',
  });

  const repo = new GitArchiveRepo(paths.repoDir);
  repo.init();

  const adminUserId = opts.adminUserId ?? 'u_admin';
  const adminDisplayName = opts.adminDisplayName ?? 'Admin';
  const initialClientId = 'c_admin_daily';
  const initialBearerToken = generateBearerToken();
  const nowIso = new Date().toISOString();

  const controlDb = new ControlDatabase(paths.controlDbFile);
  try {
    controlDb.upsertUser({
      user_id: adminUserId,
      display_name: adminDisplayName,
      role: 'admin',
      allowed_workspaces_json: JSON.stringify(['coding']),
      l2_arbiter_user_id: adminUserId,
      status: 'ACTIVE',
      created_at: nowIso,
      web_state: 'UNPROVISIONED',
    });
    controlDb.upsertClientCredential({
      client_id: initialClientId,
      user_id: adminUserId,
      label: 'Initial Admin Daily Credential',
      auth_type: 'bearer',
      secret_hash: hashBearerToken(initialBearerToken),
      allowed_audiences_json: JSON.stringify(['private', 'family', 'workspace']),
      workspace_whitelist_json: null,
      can_curate: 0,
      rate_limit_rpm: 60,
      daily_write_quota: 300,
      revoked_at: null,
      created_at: nowIso,
    });
    controlDb.setState('auto_archive_dry_run', 'true', nowIso);
    controlDb.setState('admin_bootstrap_login_required', 'true', nowIso);
    controlDb.setState('v16_auth_migrated_at', nowIso, nowIso);
  } finally {
    controlDb.close();
  }

  return {
    dataDir: paths.root,
    vaultConfigFile: paths.vaultConfigFile,
    recipient: vaultConfig.recipient,
    adminUserId,
    initialClientId,
    initialBearerToken,
  };
}

/**
 * 容器安全首装交付模式（v1.7 §2.3）：
 * - 若指定口令文件，则仅从 0400/0600 受限文件读取主口令
 * - 改动数据目录前预检交付目录权限与目标文件不存在
 * - 首个 Bearer Token 仅独占写入数据目录外的 0600 交付文件
 * - stdout/stderr 绝不回显口令或 Bearer；交付写入中断时保留已初始化现场
 */
export async function initVaultWithDelivery(opts: {
  dataDir: string;
  masterPassphrase?: string;
  passphraseFile?: string;
  deliveryFile: string;
  adminUserId?: string;
  adminDisplayName?: string;
  /** 测试用可选钩子：在写出交付文件前执行，用于模拟交付写入中断。 */
  beforeWriteDelivery?: () => void;
}): Promise<InitVaultDeliverySummary> {
  assertNotAlreadyInitialized(opts.dataDir);
  const absDelivery = validateDeliveryFilePath(opts.deliveryFile, opts.dataDir);
  const passphrase = opts.passphraseFile
    ? readRestrictedPassphraseFile(opts.passphraseFile)
    : opts.masterPassphrase ?? '';
  if (passphrase.length < 12) {
    throw new Error('ERR_WEAK_PASSPHRASE: minimum length is 12');
  }

  const result = await initVaultDataDir({
    dataDir: opts.dataDir,
    masterPassphrase: passphrase,
    adminUserId: opts.adminUserId,
    adminDisplayName: opts.adminDisplayName,
  });

  try {
    opts.beforeWriteDelivery?.();
    writeFileSync(absDelivery, `${JSON.stringify(result, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'WRITE_FAILED';
    throw new Error(
      `ERR_DELIVERY_WRITE_FAILED (${code}): dataDir was initialized and preserved; inspect control.sqlite and revoke/rotate ${result.initialClientId} via admin-auth CLI instead of re-running init-vault`,
    );
  }

  return {
    status: 'INITIALIZED',
    dataDir: result.dataDir,
    vaultConfigFile: result.vaultConfigFile,
    recipient: result.recipient,
    adminUserId: result.adminUserId,
    initialClientId: result.initialClientId,
    deliveryFile: absDelivery,
  };
}

export async function runInitVaultCli(
  argv: string[],
  io: { stdout?: (s: string) => void } = {},
): Promise<void> {
  const stdout = io.stdout ?? ((s: string) => console.log(s));
  let dataDir = process.env['FKB_DATA_DIR'] ?? '/var/lib/fkb';
  let passphrase = process.env['FKB_MASTER_PASSPHRASE'] ?? '';
  let passphraseFile = process.env['FKB_MASTER_PASSPHRASE_FILE'] ?? '';
  let deliveryFile = process.env['FKB_INIT_DELIVERY_FILE'] ?? '';
  let adminUserId: string | undefined;
  let adminDisplayName: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data-dir' && argv[i + 1]) dataDir = argv[++i]!;
    else if (argv[i] === '--passphrase' && argv[i + 1]) passphrase = argv[++i]!;
    else if (argv[i] === '--passphrase-file' && argv[i + 1]) passphraseFile = argv[++i]!;
    else if (argv[i] === '--delivery-file' && argv[i + 1]) deliveryFile = argv[++i]!;
    else if (argv[i] === '--admin-user-id' && argv[i + 1]) adminUserId = argv[++i]!;
    else if (argv[i] === '--admin-display-name' && argv[i + 1]) adminDisplayName = argv[++i]!;
  }

  if (deliveryFile) {
    const summary = await initVaultWithDelivery({
      dataDir,
      ...(passphraseFile ? { passphraseFile } : { masterPassphrase: passphrase }),
      deliveryFile,
      adminUserId,
      adminDisplayName,
    });
    stdout(JSON.stringify(summary, null, 2));
    return;
  }

  const effectivePass = passphraseFile ? readRestrictedPassphraseFile(passphraseFile) : passphrase;
  if (!effectivePass) {
    throw new Error(
      'Usage: fkb-init-vault --data-dir <path> (--passphrase <>=12 chars> | --passphrase-file <path>) [--delivery-file <path>]',
    );
  }
  const res = await initVaultDataDir({
    dataDir,
    masterPassphrase: effectivePass,
    adminUserId,
    adminDisplayName,
  });
  stdout(JSON.stringify(res, null, 2));
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1]!)).href;

if (isMainModule) {
  runInitVaultCli(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
