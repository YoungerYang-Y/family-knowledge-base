import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Hono } from 'hono';
import type { AdminAttemptGuard } from '../../totp.js';
import { verifyTotpCode } from '../../totp.js';
import { getClientIp, parseCookie, prefersHtml } from '../helpers.js';
import { renderLoginPage } from '../ui/layout.js';

export interface AdminAuthTools {
  checkTotpIfConfigured: (
    ip: string,
    code: string | undefined,
  ) => { ok: true } | { ok: false; status: 401 | 429; error: string };
}

/** 挂载管理员会话认证（如配置主口令）并返回 TOTP 校验器 */
export function registerAdminAuth(
  app: Hono,
  opts: {
    guard: AdminAttemptGuard;
    totpSecret?: string;
    adminPassphrase?: string;
  },
): AdminAuthTools {
  const { guard, totpSecret, adminPassphrase } = opts;
  const sessionSecret = randomBytes(32);

  const signSessionCookie = (expiresAtMs: number): string => {
    const expStr = String(expiresAtMs);
    const sig = createHmac('sha256', sessionSecret).update(expStr).digest('hex');
    return `${expStr}.${sig}`;
  };

  const verifySessionCookie = (raw: string | null): boolean => {
    if (!raw) return false;
    const [expStr, sig] = raw.split('.');
    if (!expStr || !sig) return false;
    const expMs = Number(expStr);
    if (!Number.isFinite(expMs) || expMs <= Date.now()) return false;
    const expected = createHmac('sha256', sessionSecret).update(expStr).digest('hex');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  };

  if (adminPassphrase) {
    app.get('/login', (c) => {
      return c.html(renderLoginPage({ error: c.req.query('err'), requireTotp: Boolean(totpSecret) }));
    });

    app.post('/login', async (c) => {
      const ip = getClientIp(c.req.raw);
      if (guard.isBanned(ip)) {
        return c.json({ error: 'IP temporarily banned' }, 429);
      }
      const body = await c.req.parseBody();
      const pass = typeof body['passphrase'] === 'string' ? body['passphrase'] : '';
      const totp = typeof body['totp'] === 'string' ? body['totp'] : undefined;

      const passA = createHmac('sha256', sessionSecret).update(pass).digest();
      const passB = createHmac('sha256', sessionSecret).update(adminPassphrase).digest();
      const passOk = timingSafeEqual(passA, passB);
      const totpOk = !totpSecret || (Boolean(totp) && verifyTotpCode(totpSecret, totp!));

      if (!passOk || !totpOk) {
        guard.recordFailure(ip);
        if (prefersHtml(c)) return c.redirect('/login?err=口令或TOTP错误', 303);
        return c.json({ error: 'Invalid credentials' }, 401);
      }

      guard.recordSuccess(ip);
      const cookieVal = signSessionCookie(Date.now() + 8 * 60 * 60 * 1000);
      c.header('Set-Cookie', `fkb_admin_sess=${cookieVal}; HttpOnly; SameSite=Strict; Path=/`);
      if (prefersHtml(c)) return c.redirect('/', 303);
      return c.json({ status: 'LOGGED_IN' });
    });

    app.post('/logout', (c) => {
      c.header('Set-Cookie', 'fkb_admin_sess=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      if (prefersHtml(c)) return c.redirect('/login', 303);
      return c.json({ status: 'LOGGED_OUT' });
    });

    app.use('*', async (c, next) => {
      if (c.req.path === '/login' || c.req.path === '/assets/admin.css') return next();
      const token = parseCookie(c.req.header('cookie'), 'fkb_admin_sess');
      if (!verifySessionCookie(token)) {
        if (prefersHtml(c)) return c.redirect('/login', 303);
        return c.json({ error: 'Admin authentication required' }, 401);
      }
      return next();
    });
  }

  return {
    checkTotpIfConfigured(ip, code) {
      if (!totpSecret) return { ok: true };
      if (guard.isBanned(ip)) {
        return { ok: false, status: 429, error: 'Too many failed attempts; IP temporarily banned' };
      }
      if (!code || !verifyTotpCode(totpSecret, code)) {
        guard.recordFailure(ip);
        return { ok: false, status: 401, error: 'Invalid TOTP code' };
      }
      guard.recordSuccess(ip);
      return { ok: true };
    },
  };
}
