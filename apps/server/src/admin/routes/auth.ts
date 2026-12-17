import type { FkbCoreEngine } from '@fkb/core';
import { decryptTotpSecret } from '@fkb/crypto';
import { hasConfirmedPersonalTotp, type UserRow, type WebSessionRow } from '@fkb/storage';
import type { Context, Hono } from 'hono';
import { matchTotpCodeStep } from '../../totp.js';
import { createAuthKeyResolver, type AuthKeySourceOptions } from '../auth-key.js';
import { OneTimeSecretFlashStore } from '../flash-store.js';
import { parseCookie, prefersHtml } from '../helpers.js';
import { registerAccountRoutes } from './account.js';
import { registerAuthActivateRoutes } from './auth-activate.js';
import { registerAuthEmergencyDrRoutes } from './auth-emergency-dr.js';
import { registerAuthLoginRoutes } from './auth-login.js';
import { registerAuthRecoveryRoutes } from './auth-recovery.js';
import {
  extractVerifiedNonLoopbackIp,
  isBlockedCrossOriginMutation,
  PUBLIC_AUTH_PATHS,
  SESSION_COOKIE_NAME,
  setNoStoreHeaders,
  type AdminAuthTools,
} from './auth-shared.js';

export * from './auth-shared.js';

/** 组装管理面认证上下文、CSRF 拦截、登录/激活/恢复路由、全局会话门禁与个人账号安全路由。 */
export function registerAdminAuth(
  app: Hono,
  engine: FkbCoreEngine,
  opts: AuthKeySourceOptions & {
    resolveVerifiedClientIp?: (c: Context) => string | null | undefined;
  } = {},
): AdminAuthTools {
  const authKey =
    opts.authSecretKey !== undefined || opts.authKeyFile !== undefined
      ? createAuthKeyResolver(engine.controlDb, opts)
      : engine.authKeyResolver;
  const flashStore = new OneTimeSecretFlashStore();
  const getVerifiedNonLoopbackIp = (c: Context): string | null =>
    extractVerifiedNonLoopbackIp(c, opts.resolveVerifiedClientIp);

  // 所有管理面写接口优先执行跨源请求拦截
  app.use('*', async (c, next) => {
    if (isBlockedCrossOriginMutation(c)) {
      return c.json({ error: 'Cross-origin request blocked' }, 403);
    }
    return next();
  });

  const getSession = (c: Context): { session: WebSessionRow; user: UserRow } | null => {
    const raw = parseCookie(c.req.header('cookie'), SESSION_COOKIE_NAME);
    if (!raw) return null;
    return engine.controlDb.auth.getValidWebSession(raw, engine.currentTime().getTime());
  };

  const getSessionUser = (c: Context): UserRow | null => getSession(c)?.user ?? null;

  const verifyUserPersonalTotp: AdminAuthTools['verifyUserPersonalTotp'] = (
    c,
    user,
    code,
    purpose,
    auditStepPurpose,
  ) => {
    const nowDate = engine.currentTime();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const peerIp = getVerifiedNonLoopbackIp(c);

    if (
      engine.controlDb.auth.isRateLimited({
        purpose,
        accountId: user.user_id,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      })
    ) {
      return { ok: false, status: 429, error: '尝试失败次数过多，该验证已临时受限 15 分钟' };
    }

    if (!hasConfirmedPersonalTotp(user)) {
      return { ok: false, status: 401, error: '当前账号尚未完成个人 TOTP 绑定' };
    }

    let secretBase32: string;
    try {
      const key = authKey.requireKey(false, nowIso);
      secretBase32 = decryptTotpSecret(key, user.user_id, user.totp_secret_enc!);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '认证密钥不可用';
      return { ok: false, status: 503, error: msg };
    }

    const matchedStep = code ? matchTotpCodeStep(secretBase32, code, nowMs, 1) : null;
    if (matchedStep === null) {
      engine.controlDb.auth.recordAuthFailure({
        purpose,
        accountId: user.user_id,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      });
      return { ok: false, status: 401, error: '个人 6 位动态码无效' };
    }

    const consumed = engine.controlDb.auth.consumeTotpTimeStep(
      user.totp_binding_id!,
      matchedStep,
      user.user_id,
      auditStepPurpose,
      nowIso,
    );
    if (!consumed.ok) {
      return {
        ok: false,
        status: 401,
        reused: true,
        error: '该动态码刚刚已被使用，请等待下一枚动态码后再试',
      };
    }

    return { ok: true, timeStep: matchedStep };
  };

  const authTools: AdminAuthTools = {
    getSession,
    getSessionUser,
    isSessionAuthEnforced: () => true,
    requiresTotpForUser: (user) => Boolean(user && (user.role === 'admin' || hasConfirmedPersonalTotp(user))),
    verifyUserPersonalTotp,
    authKey,
    flashStore,
    getVerifiedNonLoopbackIp,
  };

  // 在全局会话门禁之前挂载公开认证、激活、自助恢复与灾备重验路由
  registerAuthLoginRoutes(app, engine, authTools);
  registerAuthActivateRoutes(app, engine, authTools);
  registerAuthRecoveryRoutes(app, engine, authTools);
  registerAuthEmergencyDrRoutes(app, engine, authTools);

  // 全局会话认证与受限模式门禁（彻底取消匿名回环直连）
  app.use('*', async (c, next) => {
    if (PUBLIC_AUTH_PATHS.has(c.req.path)) {
      return next();
    }
    if (engine.controlDb.auth.isManagementRestricted()) {
      setNoStoreHeaders(c);
      if (prefersHtml(c)) return c.redirect('/login?err=管理面处于受限初始化或恢复模式', 303);
      return c.json({ code: 'ERR_UNAUTHORIZED', error: 'Management console is in restricted mode' }, 401);
    }
    const active = getSession(c);
    if (!active) {
      setNoStoreHeaders(c);
      if (prefersHtml(c)) return c.redirect('/login', 303);
      return c.json({ code: 'ERR_UNAUTHORIZED', error: 'Admin authentication required' }, 401);
    }
    engine.controlDb.auth.touchWebSession(active.session.session_id, engine.currentTime().toISOString());
    return next();
  });

  // 挂载已登录用户的个人账号安全路由（/account/*）
  registerAccountRoutes(app, engine, authTools);

  return authTools;
}
