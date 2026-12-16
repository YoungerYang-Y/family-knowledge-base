import type { FkbCoreEngine } from '@fkb/core';
import { hasConfirmedPersonalTotp } from '@fkb/storage';
import type { Hono } from 'hono';
import { prefersHtml, readJsonOrFormBody, respondError, respondOrRedirect } from '../helpers.js';
import { registerAccountMfaRoutes } from './account-mfa.js';
import {
  appendSetCookie,
  formatCookie,
  hashAdminPassphrase,
  MIN_USER_PASSWORD_LENGTH,
  SESSION_COOKIE_NAME,
  setNoStoreHeaders,
  TRUSTED_DEVICE_COOKIE_NAME,
  verifyAdminPassphrase,
  type AdminAuthTools,
} from './auth-shared.js';

/** 挂载已登录用户「个人设置 → 账号安全」路由（会话/可信设备管理、改密，并委派 MFA 绑定/换绑路由）。 */
export function registerAccountRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
): void {
  app.post('/account/sessions/:sessionId/revoke', (c) => {
    setNoStoreHeaders(c);
    const active = authTools.getSession(c);
    if (!active) return c.json({ error: 'Authentication required' }, 401);
    const sessionId = c.req.param('sessionId');
    const nowIso = engine.currentTime().toISOString();
    const ok = engine.controlDb.auth.revokeWebSession(active.user.user_id, sessionId, nowIso);
    if (!ok) {
      return respondError(c, { error: 'Session not found' }, '会话不存在或已撤销', 404);
    }
    const revokedSelf = sessionId === active.session.session_id;
    if (revokedSelf) {
      appendSetCookie(c, formatCookie(c, SESSION_COOKIE_NAME, '', 0));
    }
    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: active.user.user_id,
      actor_client_id: 'admin-ui',
      action: 'SESSION_REVOKED',
      target_ids: [active.user.user_id],
      result: revokedSelf ? 'OK:SELF' : `OK:${sessionId}`,
    });
    if (revokedSelf && prefersHtml(c)) return c.redirect('/login?msg=当前会话已撤销', 303);
    return respondOrRedirect(c, { status: 'REVOKED', session_id: sessionId }, '指定会话已撤销');
  });

  app.post('/account/sessions/revoke-others', (c) => {
    setNoStoreHeaders(c);
    const active = authTools.getSession(c);
    if (!active) return c.json({ error: 'Authentication required' }, 401);
    const nowIso = engine.currentTime().toISOString();
    const count = engine.controlDb.auth.revokeOtherWebSessions(
      active.user.user_id,
      active.session.session_id,
      nowIso,
    );
    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: active.user.user_id,
      actor_client_id: 'admin-ui',
      action: 'SESSION_REVOKED',
      target_ids: [active.user.user_id],
      result: `OK:OTHERS:${count}`,
    });
    return respondOrRedirect(c, { status: 'REVOKED_OTHERS', count }, `已撤销 ${count} 个其他会话`);
  });

  app.post('/account/trusted-devices/:deviceId/revoke', (c) => {
    setNoStoreHeaders(c);
    const active = authTools.getSession(c);
    if (!active) return c.json({ error: 'Authentication required' }, 401);
    const deviceId = c.req.param('deviceId');
    const nowIso = engine.currentTime().toISOString();
    const ok = engine.controlDb.auth.revokeTrustedDevice(active.user.user_id, deviceId, nowIso);
    if (!ok) {
      return respondError(c, { error: 'Trusted device not found' }, '可信设备不存在或已取消信任', 404);
    }
    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: active.user.user_id,
      actor_client_id: 'admin-ui',
      action: 'TRUSTED_DEVICE_REVOKED',
      target_ids: [active.user.user_id],
      result: `OK:${deviceId}`,
    });
    return respondOrRedirect(c, { status: 'REVOKED', device_id: deviceId }, '已取消该设备的信任');
  });

  app.post('/account/password', async (c) => {
    setNoStoreHeaders(c);
    const active = authTools.getSession(c);
    if (!active) return c.json({ error: 'Authentication required' }, 401);
    const nowIso = engine.currentTime().toISOString();
    const body = await readJsonOrFormBody(c);
    const currentPass = typeof body['current_passphrase'] === 'string' ? body['current_passphrase'] : '';
    const newPass = typeof body['new_passphrase'] === 'string' ? body['new_passphrase'] : '';
    const totp = typeof body['totp'] === 'string' ? body['totp'].trim() : '';

    if (!active.user.admin_password_hash || !verifyAdminPassphrase(currentPass, active.user.admin_password_hash)) {
      return respondError(c, { error: 'Current password is incorrect' }, '当前密码错误', 401);
    }
    if (newPass.length < MIN_USER_PASSWORD_LENGTH) {
      return respondError(
        c,
        { error: `Password must be at least ${MIN_USER_PASSWORD_LENGTH} characters` },
        `新密码至少需要 ${MIN_USER_PASSWORD_LENGTH} 位字符`,
        400,
      );
    }
    if (hasConfirmedPersonalTotp(active.user)) {
      const check = authTools.verifyUserPersonalTotp(c, active.user, totp, 'RECOVER', 'CHANGE_PASSWORD');
      if (!check.ok) {
        return respondError(c, { error: check.error }, check.error, check.status as 401 | 429);
      }
    }

    const newHash = hashAdminPassphrase(newPass);
    const tx = engine.controlDb.db.transaction(() => {
      engine.controlDb
        .stmt('UPDATE users SET admin_password_hash = ? WHERE user_id = ?')
        .run(newHash, active.user.user_id);
      engine.controlDb.auth.revokeAllUserWebAuthState(active.user.user_id, nowIso, {
        includePendingEnrollments: true,
      });
    });
    tx.immediate();

    appendSetCookie(c, formatCookie(c, SESSION_COOKIE_NAME, '', 0));
    appendSetCookie(c, formatCookie(c, TRUSTED_DEVICE_COOKIE_NAME, '', 0));

    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: active.user.user_id,
      actor_client_id: 'admin-ui',
      action: 'PASSWORD_CHANGED',
      target_ids: [active.user.user_id],
      result: 'OK',
    });

    if (prefersHtml(c)) return c.redirect('/login?msg=密码已修改，旧会话与可信设备已全部失效，请重新登录', 303);
    return c.json({ status: 'PASSWORD_CHANGED', user_id: active.user.user_id });
  });

  // 委派个人验证器自助启用、换绑与免重扫重试路由
  registerAccountMfaRoutes(app, engine, authTools);
}
