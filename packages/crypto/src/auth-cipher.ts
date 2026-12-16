import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

const AUTH_KEY_HEX_REGEX = /^[a-f0-9]{64}$/;
const SEALED_V1_PREFIX = 'v1';

/**
 * 解析 64 位小写十六进制编码的 32 字节独立管理面认证密钥。
 * 该密钥与 L2 VaultKeyring 主口令及私钥严格分离。
 */
export function parseAuthSecretKey(rawHex: string): Buffer {
  const trimmed = rawHex.trim();
  if (!AUTH_KEY_HEX_REGEX.test(trimmed)) {
    throw new Error('ERR_AUTH_KEY_INVALID: authentication key must be 64 lowercase hex characters');
  }
  return Buffer.from(trimmed, 'hex');
}

/** 生成随机 32 字节独立认证密钥（64 位小写十六进制）。 */
export function generateAuthSecretKeyHex(): string {
  return randomBytes(32).toString('hex');
}

/** 计算写入 control.sqlite system_state 的确定性密钥配对指纹。 */
export function computeAuthKeyCheck(key: Buffer): string {
  if (key.length !== 32) {
    throw new Error('ERR_AUTH_KEY_INVALID: key buffer must be 32 bytes');
  }
  return createHmac('sha256', key).update('fkb-admin-auth-key-v1').digest('hex');
}

function encryptWithAad(key: Buffer, aad: string, plaintext: string): string {
  if (key.length !== 32) {
    throw new Error('ERR_AUTH_KEY_INVALID: key buffer must be 32 bytes');
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${SEALED_V1_PREFIX}.${iv.toString('hex')}.${tag.toString('hex')}.${encrypted.toString('hex')}`;
}

function decryptWithAad(key: Buffer, aad: string, sealed: string): string {
  if (key.length !== 32) {
    throw new Error('ERR_AUTH_KEY_INVALID: key buffer must be 32 bytes');
  }
  const parts = sealed.trim().split('.');
  if (parts.length !== 4 || parts[0] !== SEALED_V1_PREFIX) {
    throw new Error('ERR_AUTH_SECRET_CORRUPTED: unsupported sealed TOTP secret format');
  }
  const [, ivHex, tagHex, cipherHex] = parts;
  if (
    !ivHex ||
    !tagHex ||
    !cipherHex ||
    !/^[a-f0-9]{24}$/.test(ivHex) ||
    !/^[a-f0-9]{32}$/.test(tagHex) ||
    !/^[a-f0-9]+$/.test(cipherHex) ||
    cipherHex.length % 2 !== 0
  ) {
    throw new Error('ERR_AUTH_SECRET_CORRUPTED: malformed sealed TOTP secret payload');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(cipherHex, 'hex')),
      decipher.final(),
    ]);
    return plain.toString('utf8');
  } catch {
    throw new Error('ERR_AUTH_SECRET_CORRUPTED: failed to authenticate or decrypt TOTP secret');
  }
}

/** 使用 AES-256-GCM 与绑定 userId 的 AAD 加密已生效的个人 Base32 TOTP 密钥。 */
export function encryptTotpSecret(key: Buffer, userId: string, base32Secret: string): string {
  return encryptWithAad(key, `fkb-totp-v1:${userId}`, base32Secret.trim());
}

/** 解密已生效的个人 Base32 TOTP 密钥；密钥错配、账号不符或密文损坏时严格报错。 */
export function decryptTotpSecret(key: Buffer, userId: string, sealed: string): string {
  return decryptWithAad(key, `fkb-totp-v1:${userId}`, sealed);
}

/** 使用绑定 userId 与 enrollmentId 的 AAD 加密待确认的 TOTP 绑定密钥。 */
export function encryptPendingTotpSecret(
  key: Buffer,
  userId: string,
  enrollmentId: string,
  base32Secret: string,
): string {
  return encryptWithAad(key, `fkb-totp-pending-v1:${userId}:${enrollmentId}`, base32Secret.trim());
}

/** 解密待确认的 TOTP 绑定密钥。 */
export function decryptPendingTotpSecret(
  key: Buffer,
  userId: string,
  enrollmentId: string,
  sealed: string,
): string {
  return decryptWithAad(key, `fkb-totp-pending-v1:${userId}:${enrollmentId}`, sealed);
}
