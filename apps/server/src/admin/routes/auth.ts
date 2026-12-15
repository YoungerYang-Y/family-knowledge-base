import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { FkbCoreEngine } from '@fkb/core';
import type { UserRow } from '@fkb/storage';
import type { Context, Hono } from 'hono';
import type { AdminAttemptGuard } from '../../totp.js';
import { verifyTotpCode } from '../../totp.js';
import { getClientIp, parseCookie, prefersHtml } from '../helpers.js';
import { renderLoginPage } from '../ui/layout.js';

export interface AdminAuthTools {
  checkTotpIfConfigured: (
    ip: string,
    code: string | undefined,
    userOrSecret?: UserRow | string | null,
  ) => { ok: true } | { ok: false; status: 401 | 429; error: string };
  requiresTotpForUser: (user: UserRow | null) => boolean;
  getSessionUser: (c: Context) => UserRow | null;
  isSessionAuthEnforced: () => boolean;
}

/** Hashes a per-user Admin UI passphrase with scrypt and a random 16-byte salt. */
export function hashAdminPassphrase(passphrase: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(passphrase, salt, 32).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

/** Constant-time verification of a per-user scrypt passphrase hash. */
export function verifyAdminPassphrase(passphrase: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt' || !parts[1] || !parts[2]) return false;
  const derived = scryptSync(passphrase, parts[1], 32);
  const expected = Buffer.from(parts[2], 'hex');
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

/** 挂载绑定 user_id 的管理面会话认证，并返回 TOTP 与会话校验工具 */
export function registerAdminAuth(
  app: Hono,
  engine: FkbCoreEngine,
  opts: {
    guard: AdminAttemptGuard;
    totpSecret?: string;
    adminPassphrase?: string;
    requireUserSession?: boolean;
  },
): AdminAuthTools {
  const { guard, totpSecret, adminPassphrase, requireUserSession } = opts;
  const sessionSecret = randomBytes(32);

  if (Boolean(adminPassphrase) || Boolean(requireUserSession)) {
    engine.controlDb.markAdminSessionAuthEnabled();
  }

  /**
   * 统一计算登录与票据审批的有效 TOTP 密钥 (P1-09)：
   * 优先使用用户个人 `totp_secret`，仅管理员（或无会话主管理员模式）回落到全局 `totpSecret`。
   */
  const resolveEffectiveTotpSecret = (user: UserRow | null | undefined): string | undefined => {
    const personal = user?.totp_secret?.trim();
    if (personal) return personal;
    if (!user || user.role === 'admin') {
      const globalSecret = totpSecret?.trim();
      if (globalSecret) return globalSecret;
    }
    return undefined;
  };

  const signSessionCookie = (userId: string, expiresAtMs: number): string => {
    const encodedUser = encodeURIComponent(userId);
    const payload = `${encodedUser}.${expiresAtMs}`;
    const sig = createHmac('sha256', sessionSecret).update(payload).digest('hex');
    return `${payload}.${sig}`;
  };

  const verifySessionCookie = (raw: string | null): string | null => {
    if (!raw) return null;
    const parts = raw.split('.');
    if (parts.length < 3) return null;
    // 从右侧解析签名与过期时间，兼容存量 ID 中未被 encodeURIComponent 转义的点号。
    const sig = parts.pop();
    const expStr = parts.pop();
    const encodedUser = parts.join('.');
    if (!encodedUser || !expStr || !sig) return null;
    const expMs = Number(expStr);
    if (!Number.isFinite(expMs) || expMs <= Date.now()) return null;
    const payload = `${encodedUser}.${expStr}`;
    const expected = createHmac('sha256', sessionSecret).update(payload).digest('hex');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      return decodeURIComponent(encodedUser);
    } catch {
      return null;
    }
  };

  const getSessionUser = (c: Context): UserRow | null => {
    const token = parseCookie(c.req.header('cookie'), 'fkb_admin_sess');
    const userId = verifySessionCookie(token);
    if (!userId) return null;
    const user = engine.controlDb.getUser(userId);
    if (!user || user.status !== 'ACTIVE') return null;
    return user;
  };

  const isSessionAuthEnforced = (): boolean =>
    Boolean(adminPassphrase) ||
    Boolean(requireUserSession) ||
    engine.controlDb.isAdminSessionAuthPersisted();

  app.get('/login', (c) => {
    const globalTotp = Boolean(totpSecret?.trim());
    const showTotp = globalTotp || engine.controlDb.hasAnyUserTotpSecret();
    return c.html(
      renderLoginPage({
        error: c.req.query('err'),
        // 匿名表单尚未确认身份，是否必填由登录后的有效个人/全局密钥决定。
        requireTotp: false,
        showTotp,
      }),
    );
  });

  app.post('/login', async (c) => {
    const ip = getClientIp(c.req.raw);
    if (guard.isBanned(ip)) {
      return c.json({ error: 'IP temporarily banned' }, 429);
    }
    const isJson = (c.req.header('content-type') ?? '').includes('application/json');
    let requestedUserId = '';
    let pass = '';
    let totp: string | undefined;

    if (isJson) {
      const b = await c.req.json<{ user_id?: string; passphrase?: string; totp?: string }>();
      requestedUserId = String(b.user_id ?? '').trim();
      pass = String(b.passphrase ?? '');
      totp = typeof b.totp === 'string' ? b.totp : undefined;
    } else {
      const body = await c.req.parseBody();
      requestedUserId = typeof body['user_id'] === 'string' ? body['user_id'].trim() : '';
      pass = typeof body['passphrase'] === 'string' ? body['passphrase'] : '';
      totp = typeof body['totp'] === 'string' ? body['totp'] : undefined;
    }

    let authenticatedUser: UserRow | null = null;

    if (requestedUserId) {
      const targetUser = engine.controlDb.getUser(requestedUserId);
      if (targetUser && targetUser.status === 'ACTIVE') {
        const effectiveTotp = resolveEffectiveTotpSecret(targetUser);
        if (targetUser.admin_password_hash) {
          const passOk = verifyAdminPassphrase(pass, targetUser.admin_password_hash);
          const totpOk = !effectiveTotp || (Boolean(totp) && verifyTotpCode(effectiveTotp, totp!));
          if (passOk && totpOk) {
            authenticatedUser = targetUser;
          }
        } else if (targetUser.role === 'admin' && adminPassphrase) {
          const passA = createHmac('sha256', sessionSecret).update(pass).digest();
          const passB = createHmac('sha256', sessionSecret).update(adminPassphrase).digest();
          const passOk = timingSafeEqual(passA, passB);
          const totpOk = !effectiveTotp || (Boolean(totp) && verifyTotpCode(effectiveTotp, totp!));
          if (passOk && totpOk) {
            authenticatedUser = targetUser;
          }
        }
      }
    } else if (adminPassphrase) {
      const primaryAdmin = engine.controlDb.db
        .prepare("SELECT * FROM users WHERE role = 'admin' AND status = 'ACTIVE' ORDER BY created_at ASC LIMIT 1")
        .get() as UserRow | undefined;
      if (primaryAdmin) {
        const passA = createHmac('sha256', sessionSecret).update(pass).digest();
        const passB = createHmac('sha256', sessionSecret).update(adminPassphrase).digest();
        const passOk = timingSafeEqual(passA, passB);
        const effectiveTotp = resolveEffectiveTotpSecret(primaryAdmin);
        const totpOk = !effectiveTotp || (Boolean(totp) && verifyTotpCode(effectiveTotp, totp!));
        if (passOk && totpOk) {
          authenticatedUser = primaryAdmin;
        }
      }
    }

    if (!authenticatedUser) {
      guard.recordFailure(ip);
      if (prefersHtml(c)) return c.redirect('/login?err=身份、口令或TOTP错误', 303);
      return c.json({ error: 'Invalid credentials' }, 401);
    }

    guard.recordSuccess(ip);
    const cookieVal = signSessionCookie(authenticatedUser.user_id, Date.now() + 8 * 60 * 60 * 1000);
    c.header('Set-Cookie', `fkb_admin_sess=${cookieVal}; HttpOnly; SameSite=Strict; Path=/`);
    if (prefersHtml(c)) return c.redirect('/', 303);
    return c.json({ status: 'LOGGED_IN', user_id: authenticatedUser.user_id, role: authenticatedUser.role });
  });

  app.post('/logout', (c) => {
    c.header('Set-Cookie', 'fkb_admin_sess=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    if (prefersHtml(c)) return c.redirect('/login', 303);
    return c.json({ status: 'LOGGED_OUT' });
  });

  app.use('*', async (c, next) => {
    if (c.req.path === '/login' || c.req.path === '/logout' || c.req.path === '/assets/admin.css') {
      return next();
    }
    if (!isSessionAuthEnforced()) {
      return next();
    }
    if (!getSessionUser(c)) {
      if (prefersHtml(c)) return c.redirect('/login', 303);
      return c.json({ error: 'Admin authentication required' }, 401);
    }
    return next();
  });

  return {
    checkTotpIfConfigured(ip, code, userOrSecret) {
      const secret =
        typeof userOrSecret === 'string'
          ? userOrSecret.trim() || totpSecret?.trim()
          : resolveEffectiveTotpSecret(userOrSecret);
      if (!secret) return { ok: true };
      if (guard.isBanned(ip)) {
        return { ok: false, status: 429, error: 'Too many failed attempts; IP temporarily banned' };
      }
      if (!code || !verifyTotpCode(secret, code)) {
        guard.recordFailure(ip);
        return { ok: false, status: 401, error: 'Invalid TOTP code' };
      }
      guard.recordSuccess(ip);
      return { ok: true };
    },
    requiresTotpForUser(user) {
      return Boolean(resolveEffectiveTotpSecret(user));
    },
    getSessionUser,
    isSessionAuthEnforced,
  };
}
