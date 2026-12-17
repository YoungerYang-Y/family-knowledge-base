import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { computeAuthKeyCheck, parseAuthSecretKey } from '@fkb/crypto';
import { timingSafeHashEquals } from './control-auth/types.js';

export interface AuthKeySourceOptions {
  authSecretKey?: string;
  authKeyFile?: string;
}

export interface AuthKeyControlHost {
  getState(key: string): string | null;
  readonly auth: {
    ensureAuthKeyPairing(authKey: Buffer, nowIso: string, allowInitialize?: boolean): void;
  };
}

export interface AuthKeyResolver {
  /** 返回经配对核验的 32 字节密钥；缺失、非法或错配时 fail-closed 抛错（ERR_AUTH_KEY_*）。 */
  requireKey: (allowInitialize?: boolean, nowIso?: string) => Buffer;
  /** 不抛错地检查当前是否已配置且配对有效认证密钥。 */
  isAvailable: () => boolean;
}

export function loadAuthKeyBufferFromEnvOrOpts(opts: AuthKeySourceOptions = {}): Buffer | null {
  if (opts.authSecretKey !== undefined) {
    return parseAuthSecretKey(opts.authSecretKey);
  }
  const keyFile = opts.authKeyFile ?? process.env['FKB_AUTH_KEY_FILE'];
  if (keyFile && keyFile.trim()) {
    const trimmedPath = keyFile.trim();
    if (!existsSync(trimmedPath)) {
      throw new Error(`ERR_AUTH_KEY_MISSING: auth key file not found (${trimmedPath})`);
    }
    const stat = lstatSync(trimmedPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('ERR_AUTH_KEY_INVALID: auth key file must be a regular file');
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Error('ERR_AUTH_KEY_INVALID: auth key file permissions must be 0600 or stricter');
    }
    return parseAuthSecretKey(readFileSync(trimmedPath, 'utf8'));
  }
  const envRaw = process.env['FKB_AUTH_SECRET_KEY'];
  if (envRaw !== undefined) {
    return parseAuthSecretKey(envRaw);
  }
  return null;
}

export function createAuthKeyResolver(
  controlDb: AuthKeyControlHost,
  opts: AuthKeySourceOptions = {},
): AuthKeyResolver {
  let cachedKey: Buffer | null = null;
  let loadError: Error | null = null;

  try {
    cachedKey = loadAuthKeyBufferFromEnvOrOpts(opts);
  } catch (err) {
    loadError = err instanceof Error ? err : new Error(String(err));
  }

  const requireKey = (allowInitialize = false, nowIso = new Date().toISOString()): Buffer => {
    if (loadError) throw loadError;
    if (!cachedKey) {
      throw new Error(
        'ERR_AUTH_KEY_MISSING: 独立认证密钥未配置（请配置 FKB_AUTH_KEY_FILE 或 FKB_AUTH_SECRET_KEY）',
      );
    }
    const savedCheck = controlDb.getState('admin_auth_key_check');
    const actualCheck = computeAuthKeyCheck(cachedKey);
    if (savedCheck) {
      if (!timingSafeHashEquals(savedCheck, actualCheck)) {
        throw new Error(
          'ERR_AUTH_KEY_MISMATCH: 独立认证密钥与控制库不匹配，已拒绝依赖该密钥的验证',
        );
      }
      return cachedKey;
    }
    if (allowInitialize) {
      controlDb.auth.ensureAuthKeyPairing(cachedKey, nowIso, true);
    }
    return cachedKey;
  };

  return {
    requireKey,
    isAvailable(): boolean {
      try {
        requireKey(false);
        return true;
      } catch {
        return false;
      }
    },
  };
}
