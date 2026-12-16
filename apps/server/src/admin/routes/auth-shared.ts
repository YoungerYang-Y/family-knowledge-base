import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { AuthRateLimitPurpose, UserRow, WebSessionRow } from '@fkb/storage';
import type { Context } from 'hono';
import type { AuthKeyResolver } from '../auth-key.js';
import type { OneTimeSecretFlashStore } from '../flash-store.js';

export const SESSION_COOKIE_NAME = 'fkb_admin_sess';
export const TRUSTED_DEVICE_COOKIE_NAME = 'fkb_trusted_dev';
export const AUTH_FLOW_COOKIE_NAME = 'fkb_auth_flow';
export const MIN_USER_PASSWORD_LENGTH = 8;

export const PUBLIC_AUTH_PATHS = new Set([
  '/assets/admin.css',
  '/login',
  '/login/totp',
  '/logout',
  '/activate',
  '/activate/bind',
  '/activate/skip-mfa',
  '/recover',
  '/recover/password',
  '/recover/totp',
  '/recover/bind',
  '/recover/emergency',
  '/recover/dr-confirm',
]);

export interface AdminAuthTools {
  getSession: (c: Context) => { session: WebSessionRow; user: UserRow } | null;
  getSessionUser: (c: Context) => UserRow | null;
  isSessionAuthEnforced: () => boolean;
  requiresTotpForUser: (user: UserRow | null) => boolean;
  verifyUserPersonalTotp: (
    c: Context,
    user: UserRow,
    code: string | undefined,
    purpose: AuthRateLimitPurpose,
    auditStepPurpose: string,
  ) =>
    | { ok: true; timeStep: number }
    | { ok: false; status: 401 | 429 | 503; error: string; reused?: boolean };
  authKey: AuthKeyResolver;
  flashStore: OneTimeSecretFlashStore;
  getVerifiedNonLoopbackIp: (c: Context) => string | null;
}

/** 使用 scrypt 与 16 字节随机盐计算个人管理面密码摘要。 */
export function hashAdminPassphrase(passphrase: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(passphrase, salt, 32).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

/** 常量时间校验个人管理面 scrypt 密码摘要。 */
export function verifyAdminPassphrase(passphrase: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt' || !parts[1] || !parts[2]) return false;
  const derived = scryptSync(passphrase, parts[1], 32);
  const expected = Buffer.from(parts[2], 'hex');
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

/** 设置禁止浏览器与代理缓存的响应头，防止敏感页面与一次密钥落地缓存。 */
export function setNoStoreHeaders(c: Context): void {
  c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
  c.header('Pragma', 'no-cache');
}

/** 判断当前请求是否经 HTTPS 到达（含可信反代透传的 x-forwarded-proto）。 */
export function isRequestHttps(c: Context): boolean {
  try {
    if (new URL(c.req.url).protocol === 'https:') return true;
  } catch {
    // 忽略格式异常的 URL
  }
  const forwardedProto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  return forwardedProto === 'https';
}

/** 构造统一安全属性的 Set-Cookie 字符串（HttpOnly + SameSite=Strict + 按需 Secure）。 */
export function formatCookie(
  c: Context,
  name: string,
  value: string,
  maxAgeSec?: number,
): string {
  const parts = [`${name}=${value}`, 'HttpOnly', 'SameSite=Strict', 'Path=/'];
  if (maxAgeSec !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`);
  if (isRequestHttps(c)) parts.push('Secure');
  return parts.join('; ');
}

/** 追加 Set-Cookie 响应头，避免覆盖同响应中的其他 Cookie。 */
export function appendSetCookie(c: Context, cookieHeaderValue: string): void {
  c.header('Set-Cookie', cookieHeaderValue, { append: true });
}

/** 清理并截断 User-Agent 字符串，用于会话与可信设备展示标签。 */
export function sanitizeUserAgentLabel(ua: string | undefined): string {
  if (!ua || !ua.trim()) return 'Web Client';
  const clean = ua.replace(/[\r\n\t]+/g, ' ').trim();
  return clean.slice(0, 80);
}

function isLoopbackIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase();
  return (
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean === '::ffff:127.0.0.1' ||
    clean === 'localhost'
  );
}

/**
 * 仅从内核 socket 对端地址或显式可信钩子提取非回环客户端 IP。
 * 绝不信任客户端自报的 X-Forwarded-For / X-Real-IP 请求头（v1.6 §5）。
 */
export function extractVerifiedNonLoopbackIp(
  c: Context,
  customResolver?: (c: Context) => string | null | undefined,
): string | null {
  const raw =
    customResolver?.(c) ??
    (
      c.env as
        | { incoming?: { socket?: { remoteAddress?: string } } }
        | undefined
    )?.incoming?.socket?.remoteAddress;
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (isLoopbackIp(trimmed)) return null;
  return trimmed;
}

/** 判断跨源管理面写请求：当浏览器携带 Sec-Fetch-Site 或 Origin 时强制同源校验，防御跨站与本机跨端口 CSRF。 */
export function isBlockedCrossOriginMutation(c: Context): boolean {
  const method = c.req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return false;
  }

  const secFetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return true;
  }

  const origin = c.req.header('origin')?.trim();
  if (origin) {
    if (origin.toLowerCase() === 'null') return true;
    let originHost: string;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return true;
    }
    const forwardedHost = c.req.header('x-forwarded-host')?.split(',')[0]?.trim();
    const directHost = c.req.header('host')?.trim();
    let expectedHost = (forwardedHost || directHost || '').toLowerCase();
    if (!expectedHost) {
      try {
        expectedHost = new URL(c.req.url).host.toLowerCase();
      } catch {
        return true;
      }
    }
    if (!originHost || originHost !== expectedHost) {
      return true;
    }
  }

  return false;
}
