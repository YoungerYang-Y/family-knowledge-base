import { accessSync, constants, existsSync, lstatSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateAuthSecretKeyHex } from '@fkb/crypto';
import { SafeActorIdSchema } from '@fkb/schema';
import {
  AuditStreamStore,
  ControlDatabase,
  resolveDataPaths,
} from '@fkb/storage';
import { loadAuthKeyBufferFromEnvOrOpts } from '../admin/auth-key.js';
import { generateBearerToken, hashBearerToken } from '../auth-gateway.js';

function assertSafeOutFile(outFile: string, dataDir?: string): string {
  const absOut = resolve(outFile);
  if (dataDir) {
    const absData = resolve(dataDir);
    if (absOut === absData || absOut.startsWith(`${absData}/`)) {
      throw new Error('ERR_UNSAFE_DELIVERY_PATH: delivery/output file must reside outside dataDir');
    }
  }
  const parent = dirname(absOut);
  if (!existsSync(parent)) {
    throw new Error(`ERR_DELIVERY_DIR_MISSING: parent directory does not exist (${parent})`);
  }
  const dirStat = lstatSync(parent);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('ERR_DELIVERY_DIR_INVALID: parent must be a real directory');
  }
  const uid = process.getuid?.();
  if (uid !== undefined && dirStat.uid !== uid) {
    throw new Error('ERR_DELIVERY_DIR_BAD_OWNER: parent directory owner mismatch');
  }
  if ((dirStat.mode & 0o077) !== 0) {
    throw new Error('ERR_DELIVERY_DIR_UNSAFE: parent directory permissions must be 0700');
  }
  try {
    accessSync(parent, constants.W_OK | constants.X_OK);
  } catch {
    throw new Error('ERR_DELIVERY_DIR_UNWRITABLE: parent directory is not writable');
  }
  if (existsSync(absOut)) {
    throw new Error(`ERR_DELIVERY_FILE_EXISTS: refusing to overwrite existing file (${absOut})`);
  }
  return absOut;
}

function writeExclusiveSecretFile(filePath: string, content: string): void {
  writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
}

/** 在已预先准备的 0700 且属主匹配的受限目录内独占生成 0600 独立认证密钥，绝不覆盖已有文件。 */
export function generateAuthKeyFile(outPath: string, dataDir?: string): { path: string; keyHex: string } {
  const abs = assertSafeOutFile(outPath, dataDir);
  const keyHex = generateAuthSecretKeyHex();
  writeExclusiveSecretFile(abs, `${keyHex}\n`);
  return { path: abs, keyHex };
}

export function runAdminAuthCli(
  argv: string[],
  io: { stdout?: (s: string) => void; stderr?: (s: string) => void } = {},
): Record<string, unknown> {
  const stdout = io.stdout ?? ((s: string) => console.log(s));
  const subcommand = argv[0];
  let dataDir = process.env['FKB_DATA_DIR'] ?? '/var/lib/fkb';
  let userId = '';
  let displayName = '';
  let clientId = '';
  let outFile = '';
  let authKeyFile = '';
  let authSecretKey: string | undefined;
  let ttlHours: number | undefined;
  let ttlMinutes: number | undefined;
  let canCurateRaw: string | undefined;
  let canArbitrateRaw: string | undefined;
  let canReadL2Raw: string | undefined;

  const takeFlagValue = (flag: string, idx: number): string => {
    const next = argv[idx + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`ERR_INVALID_ARGUMENT: missing value for ${flag}`);
    }
    return next;
  };

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir') dataDir = takeFlagValue(arg, i++);
    else if (arg === '--user-id') userId = takeFlagValue(arg, i++);
    else if (arg === '--display-name') displayName = takeFlagValue(arg, i++);
    else if (arg === '--client-id') clientId = takeFlagValue(arg, i++);
    else if (arg === '--out' || arg === '--out-file' || arg === '--delivery-file') {
      outFile = takeFlagValue(arg, i++);
    } else if (arg === '--auth-key-file') authKeyFile = takeFlagValue(arg, i++);
    else if (arg === '--auth-secret-key') authSecretKey = takeFlagValue(arg, i++);
    else if (arg === '--ttl-hours') {
      const val = Number(takeFlagValue(arg, i++));
      if (!Number.isFinite(val) || val <= 0) {
        throw new Error('ERR_INVALID_ARGUMENT: --ttl-hours must be a positive number');
      }
      ttlHours = val;
    } else if (arg === '--ttl-minutes') {
      const val = Number(takeFlagValue(arg, i++));
      if (!Number.isFinite(val) || val <= 0) {
        throw new Error('ERR_INVALID_ARGUMENT: --ttl-minutes must be a positive number');
      }
      ttlMinutes = val;
    } else if (arg === '--can-curate') canCurateRaw = takeFlagValue(arg, i++);
    else if (arg === '--can-arbitrate') canArbitrateRaw = takeFlagValue(arg, i++);
    else if (arg === '--can-read-l2') canReadL2Raw = takeFlagValue(arg, i++);
    else {
      throw new Error(`ERR_INVALID_ARGUMENT: unexpected argument "${String(arg)}"`);
    }
  }

  if (subcommand === 'generate-auth-key') {
    if (!outFile) {
      throw new Error('Usage: fkb-admin-auth generate-auth-key --out <path-outside-dataDir>');
    }
    const res = generateAuthKeyFile(outFile, dataDir);
    const summary = { status: 'GENERATED', path: res.path };
    stdout(JSON.stringify(summary));
    return summary;
  }

  const paths = resolveDataPaths(dataDir);
  if (!existsSync(paths.controlDbFile)) {
    throw new Error(`ERR_PREFLIGHT_MISSING_DATA: control.sqlite not found at ${paths.controlDbFile}`);
  }

  const nowIso = new Date().toISOString();
  const controlDb = new ControlDatabase(paths.controlDbFile);
  const auditStore = new AuditStreamStore(paths.auditDir);

  try {
    switch (subcommand) {
      case 'issue-activation': {
        if (!userId) throw new Error('Usage: fkb-admin-auth issue-activation --user-id <id>');
        const safeOut = outFile ? assertSafeOutFile(outFile, paths.root) : '';
        const ttlMs = ttlHours !== undefined ? ttlHours * 3600 * 1000 : undefined;
        const issued = controlDb.auth.issueWebAuthCode({
          userId,
          purpose: 'ACTIVATE',
          issuedBy: 'cli',
          ttlMs,
          nowIso,
        });
        auditStore.append({
          timestamp: nowIso,
          actor_user_id: 'cli',
          actor_client_id: 'cli:admin-auth',
          action: 'AUTH_CODE_ISSUED',
          target_ids: [userId],
          result: 'OK:ACTIVATE:CLI',
        });
        if (safeOut) {
          writeExclusiveSecretFile(
            safeOut,
            `${JSON.stringify({ user_id: userId, purpose: 'ACTIVATE', code: issued.rawCode, expires_at: issued.expiresAt }, null, 2)}\n`,
          );
          const summary = { status: 'ISSUED', user_id: userId, purpose: 'ACTIVATE', expires_at: issued.expiresAt, out_file: safeOut };
          stdout(JSON.stringify(summary));
          return summary;
        }
        const full = { status: 'ISSUED', user_id: userId, purpose: 'ACTIVATE', code: issued.rawCode, expires_at: issued.expiresAt };
        stdout(JSON.stringify(full));
        return full;
      }

      case 'issue-reset': {
        if (!userId) throw new Error('Usage: fkb-admin-auth issue-reset --user-id <id>');
        const safeOut = outFile ? assertSafeOutFile(outFile, paths.root) : '';
        const ttlMs = ttlMinutes !== undefined ? ttlMinutes * 60 * 1000 : undefined;
        const issued = controlDb.auth.issueWebAuthCode({
          userId,
          purpose: 'RESET_PASSWORD',
          issuedBy: 'cli',
          ttlMs,
          nowIso,
        });
        auditStore.append({
          timestamp: nowIso,
          actor_user_id: 'cli',
          actor_client_id: 'cli:admin-auth',
          action: 'AUTH_CODE_ISSUED',
          target_ids: [userId],
          result: 'OK:RESET_PASSWORD:CLI',
        });
        if (safeOut) {
          writeExclusiveSecretFile(
            safeOut,
            `${JSON.stringify({ user_id: userId, purpose: 'RESET_PASSWORD', code: issued.rawCode, expires_at: issued.expiresAt }, null, 2)}\n`,
          );
          const summary = { status: 'ISSUED', user_id: userId, purpose: 'RESET_PASSWORD', expires_at: issued.expiresAt, out_file: safeOut };
          stdout(JSON.stringify(summary));
          return summary;
        }
        const full = { status: 'ISSUED', user_id: userId, purpose: 'RESET_PASSWORD', code: issued.rawCode, expires_at: issued.expiresAt };
        stdout(JSON.stringify(full));
        return full;
      }

      case 'issue-emergency-code': {
        if (!userId) throw new Error('Usage: fkb-admin-auth issue-emergency-code --user-id <id>');
        const safeOut = outFile ? assertSafeOutFile(outFile, paths.root) : '';
        const ttlMs = ttlHours !== undefined ? ttlHours * 3600 * 1000 : undefined;
        const issued = controlDb.auth.issueWebAuthCode({
          userId,
          purpose: 'EMERGENCY_RECOVER',
          issuedBy: 'cli',
          ttlMs,
          nowIso,
        });
        auditStore.append({
          timestamp: nowIso,
          actor_user_id: 'cli',
          actor_client_id: 'cli:admin-auth',
          action: 'EMERGENCY_CODE_ISSUED',
          target_ids: [userId],
          result: 'OK:CLI',
        });
        if (safeOut) {
          writeExclusiveSecretFile(
            safeOut,
            `${JSON.stringify({ user_id: userId, purpose: 'EMERGENCY_RECOVER', code: issued.rawCode, expires_at: issued.expiresAt }, null, 2)}\n`,
          );
          const summary = { status: 'ISSUED', user_id: userId, purpose: 'EMERGENCY_RECOVER', expires_at: issued.expiresAt, out_file: safeOut };
          stdout(JSON.stringify(summary));
          return summary;
        }
        const full = { status: 'ISSUED', user_id: userId, purpose: 'EMERGENCY_RECOVER', code: issued.rawCode, expires_at: issued.expiresAt };
        stdout(JSON.stringify(full));
        return full;
      }

      case 'bootstrap-admin': {
        if (!userId || !SafeActorIdSchema.safeParse(userId).success) {
          throw new Error('Usage: fkb-admin-auth bootstrap-admin --user-id <valid-new-id> [--display-name <name>]');
        }
        const safeOut = outFile ? assertSafeOutFile(outFile, paths.root) : '';
        const res = controlDb.auth.bootstrapNewPendingAdminOffline({
          userId,
          displayName: displayName || userId,
          nowIso,
        });
        auditStore.append({
          timestamp: nowIso,
          actor_user_id: 'cli',
          actor_client_id: 'cli:admin-auth',
          action: 'ADMIN_BOOTSTRAP_CREATED',
          target_ids: [userId],
          result: 'OK:PENDING_ACTIVATION',
        });
        if (safeOut) {
          writeExclusiveSecretFile(
            safeOut,
            `${JSON.stringify({ user_id: userId, activation_code: res.activationCode, expires_at: res.expiresAt }, null, 2)}\n`,
          );
          const summary = { status: 'BOOTSTRAPPED', user_id: userId, web_state: res.user.web_state, expires_at: res.expiresAt, out_file: safeOut };
          stdout(JSON.stringify(summary));
          return summary;
        }
        const full = { status: 'BOOTSTRAPPED', user_id: userId, web_state: res.user.web_state, activation_code: res.activationCode, expires_at: res.expiresAt };
        stdout(JSON.stringify(full));
        return full;
      }

      case 'migrate': {
        const key = loadAuthKeyBufferFromEnvOrOpts({
          ...(authKeyFile ? { authKeyFile } : {}),
          ...(authSecretKey !== undefined ? { authSecretKey } : {}),
        });
        const res = controlDb.auth.migrateLegacyWebAuth({
          configDir: paths.configDir,
          authKey: key,
          nowIso,
        });
        const summary = { status: 'MIGRATED', ...res };
        stdout(JSON.stringify(summary));
        return summary;
      }

      case 'dr-prepare': {
        const key = loadAuthKeyBufferFromEnvOrOpts({
          ...(authKeyFile ? { authKeyFile } : {}),
          ...(authSecretKey !== undefined ? { authSecretKey } : {}),
        });
        const res = controlDb.auth.prepareDisasterRecoveryControlCleanup({
          authKey: key,
          nowIso,
        });
        auditStore.append({
          timestamp: nowIso,
          actor_user_id: 'cli',
          actor_client_id: 'cli:admin-auth',
          action: 'DR_CONTROL_CLEANUP',
          target_ids: [res.batchId],
          result: `OK:affected=${res.affectedUsers}:sess=${res.revokedSessions}:dev=${res.revokedDevices}`,
        });
        const summary = { status: 'DR_PREPARED', ...res };
        stdout(JSON.stringify(summary));
        return summary;
      }

      case 'dr-allow-reconfirm': {
        if (!userId) throw new Error('Usage: fkb-admin-auth dr-allow-reconfirm --user-id <id>');
        const user = controlDb.auth.allowDisasterRecoveryReconfirm(userId);
        const summary = { status: 'DR_RECONFIRM_ALLOWED', user_id: user.user_id, web_state: user.web_state };
        stdout(JSON.stringify(summary));
        return summary;
      }

      case 'revoke-credential': {
        if (!clientId) throw new Error('Usage: fkb-admin-auth revoke-credential --client-id <id>');
        const ok = controlDb.revokeClientCredential(clientId, nowIso);
        if (!ok) throw new Error(`ERR_NOT_FOUND: client credential "${clientId}" not found`);
        const summary = { status: 'REVOKED', client_id: clientId };
        stdout(JSON.stringify(summary));
        return summary;
      }

      case 'rotate-credential': {
        if (!clientId) throw new Error('Usage: fkb-admin-auth rotate-credential --client-id <id> [--delivery-file <path>]');
        const existing = controlDb.getClientCredential(clientId);
        if (!existing) throw new Error(`ERR_NOT_FOUND: client credential "${clientId}" not found`);
        const safeOut = outFile ? assertSafeOutFile(outFile, paths.root) : '';
        const rawToken = generateBearerToken();
        controlDb.rotateClientCredentialSecret(clientId, hashBearerToken(rawToken));
        if (safeOut) {
          writeExclusiveSecretFile(
            safeOut,
            `${JSON.stringify({ client_id: clientId, user_id: existing.user_id, bearer_token: rawToken }, null, 2)}\n`,
          );
          const summary = { status: 'ROTATED', client_id: clientId, delivery_file: safeOut };
          stdout(JSON.stringify(summary));
          return summary;
        }
        const full = { status: 'ROTATED', client_id: clientId, bearer_token: rawToken };
        stdout(JSON.stringify(full));
        return full;
      }

      case 'list-credentials': {
        const usersById = new Map(controlDb.listUsers().map((u) => [u.user_id, u]));
        const allCreds = controlDb.listClientCredentials();
        const filtered = userId ? allCreds.filter((c) => c.user_id === userId) : allCreds;
        const credentials = filtered.map((c) => {
          const owner = usersById.get(c.user_id);
          return {
            client_id: c.client_id,
            user_id: c.user_id,
            user_role: owner?.role ?? null,
            label: c.label,
            allowed_audiences: JSON.parse(c.allowed_audiences_json) as string[],
            workspace_whitelist: c.workspace_whitelist_json
              ? (JSON.parse(c.workspace_whitelist_json) as string[])
              : null,
            can_curate: c.can_curate === 1,
            can_arbitrate: c.can_arbitrate === 1,
            can_read_l2: c.can_read_l2 === 1,
            rate_limit_rpm: c.rate_limit_rpm,
            daily_write_quota: c.daily_write_quota,
            status: c.revoked_at ? 'REVOKED' : 'ACTIVE',
            revoked_at: c.revoked_at,
            created_at: c.created_at,
          };
        });
        const summary = { credentials };
        stdout(JSON.stringify(summary));
        return summary;
      }

      case 'set-credential-perms': {
        if (!clientId) {
          throw new Error(
            'Usage: fkb-admin-auth set-credential-perms --client-id <id> [--can-curate 0|1] [--can-arbitrate 0|1] [--can-read-l2 0|1]',
          );
        }
        const parseBit = (flag: string, raw: string | undefined): boolean | undefined => {
          if (raw === undefined) return undefined;
          if (raw === '1') return true;
          if (raw === '0') return false;
          throw new Error(`ERR_INVALID_ARGUMENT: ${flag} must be 0 or 1, got "${raw}"`);
        };
        const canCurate = parseBit('--can-curate', canCurateRaw);
        const canArbitrate = parseBit('--can-arbitrate', canArbitrateRaw);
        const canReadL2 = parseBit('--can-read-l2', canReadL2Raw);
        if (canCurate === undefined && canArbitrate === undefined && canReadL2 === undefined) {
          throw new Error(
            'ERR_INVALID_ARGUMENT: specify at least one of --can-curate, --can-arbitrate, --can-read-l2',
          );
        }
        const updated = controlDb.updateClientCredentialPermissions(clientId, {
          ...(canCurate !== undefined ? { can_curate: canCurate } : {}),
          ...(canArbitrate !== undefined ? { can_arbitrate: canArbitrate } : {}),
          ...(canReadL2 !== undefined ? { can_read_l2: canReadL2 } : {}),
        });
        auditStore.append({
          timestamp: nowIso,
          actor_user_id: 'cli',
          actor_client_id: 'cli:admin-auth',
          action: 'CREDENTIAL_PERMISSIONS_UPDATED',
          target_ids: [clientId],
          result: `OK:curate=${updated.can_curate}:arbitrate=${updated.can_arbitrate}:read_l2=${updated.can_read_l2}`,
        });
        const summary = {
          status: 'UPDATED',
          client_id: updated.client_id,
          can_curate: updated.can_curate === 1,
          can_arbitrate: updated.can_arbitrate === 1,
          can_read_l2: updated.can_read_l2 === 1,
        };
        stdout(JSON.stringify(summary));
        return summary;
      }

      default:
        throw new Error(
          'Usage: fkb-admin-auth <generate-auth-key|issue-activation|issue-reset|issue-emergency-code|bootstrap-admin|migrate|dr-prepare|dr-allow-reconfirm|revoke-credential|rotate-credential|list-credentials|set-credential-perms> [options]',
        );
    }
  } finally {
    controlDb.close();
  }
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1]!)).href;

if (isMainModule) {
  try {
    runAdminAuthCli(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
