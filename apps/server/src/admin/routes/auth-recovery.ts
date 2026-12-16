import type { FkbCoreEngine } from '@fkb/core';
import { hasConfirmedPersonalTotp, RESTRICTED_FLOW_TTL_MS } from '@fkb/storage';
import type { Hono } from 'hono';
import { generateTotpSecret, matchTotpCodeStep } from '../../totp.js';
import { buildOtpAuthUri, renderQrSvg } from '../../totp-qr.js';
import { parseCookie, prefersHtml, readJsonOrFormBody } from '../helpers.js';
import {
  renderMfaBindPage,
  renderRecoverHubPage,
  renderRecoveryCodesOncePage,
} from '../ui/auth-pages.js';
import {
  appendSetCookie,
  AUTH_FLOW_COOKIE_NAME,
  formatCookie,
  hashAdminPassphrase,
  MIN_USER_PASSWORD_LENGTH,
  SESSION_COOKIE_NAME,
  setNoStoreHeaders,
  TRUSTED_DEVICE_COOKIE_NAME,
  verifyAdminPassphrase,
  type AdminAuthTools,
} from './auth-shared.js';

/** 挂载忘记密码重置、一次性恢复码重绑及重绑二维码确认路由（/recover、/recover/password、/recover/totp、/recover/bind）。 */
export function registerAuthRecoveryRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
): void {
  app.get('/recover', (c) => {
    setNoStoreHeaders(c);
    return c.html(
      renderRecoverHubPage({
        error: c.req.query('err'),
        info: c.req.query('msg'),
      }),
    );
  });

  /* ==================== 1. 忘记密码（30 分钟一次性重置码） ==================== */
  app.post('/recover/password', async (c) => {
    setNoStoreHeaders(c);
    const nowDate = engine.currentTime();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const peerIp = authTools.getVerifiedNonLoopbackIp(c);
    const body = await readJsonOrFormBody(c);
    const userId = typeof body['user_id'] === 'string' ? body['user_id'].trim() : '';
    const resetCode = typeof body['reset_code'] === 'string' ? body['reset_code'].trim() : '';
    const newPassphrase = typeof body['new_passphrase'] === 'string' ? body['new_passphrase'] : '';
    const totp = typeof body['totp'] === 'string' ? body['totp'].trim() : '';

    if (!userId || !resetCode || !newPassphrase) {
      if (prefersHtml(c)) return c.redirect('/recover?err=请填写用户 ID、重置码与新密码', 303);
      return c.json({ error: 'user_id, reset_code, and new_passphrase are required' }, 400);
    }
    if (newPassphrase.length < MIN_USER_PASSWORD_LENGTH) {
      if (prefersHtml(c)) {
        return c.redirect(`/recover?err=新密码至少需要 ${MIN_USER_PASSWORD_LENGTH} 位字符`, 303);
      }
      return c.json({ error: `Password must be at least ${MIN_USER_PASSWORD_LENGTH} characters` }, 400);
    }

    if (
      engine.controlDb.auth.isRateLimited({
        purpose: 'RECOVER',
        accountId: userId,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      })
    ) {
      if (prefersHtml(c)) return c.redirect('/recover?err=恢复尝试次数过多，已暂停 15 分钟', 303);
      return c.json({ error: 'Recovery rate-limited for 15 minutes' }, 429);
    }

    const user = engine.controlDb.getUser(userId);
    const failRecover = (msg: string, status: 400 | 401 | 403 = 401) => {
      engine.controlDb.auth.recordAuthFailure({
        purpose: 'RECOVER',
        accountId: userId,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      });
      if (prefersHtml(c)) return c.redirect(`/recover?err=${encodeURIComponent(msg)}`, 303);
      return c.json({ error: msg }, status);
    };

    if (!user || user.status !== 'ACTIVE' || user.web_state !== 'ACTIVE') {
      return failRecover('账号不存在、已停用或未激活');
    }

    const validCode = engine.controlDb.auth.findValidWebAuthCode({
      userId,
      purpose: 'RESET_PASSWORD',
      rawCode: resetCode,
      nowMs,
    });
    if (!validCode) {
      return failRecover('重置码无效、已过期（30 分钟）、已使用或与当前账号/角色不匹配');
    }

    // 已绑定 MFA 的账号重置密码必须提供个人动态码，可信设备 Cookie 不能替代（v1.6 §4）
    if (hasConfirmedPersonalTotp(user)) {
      const totpCheck = authTools.verifyUserPersonalTotp(c, user, totp, 'RECOVER', 'RESET_PASSWORD');
      if (!totpCheck.ok) {
        if (prefersHtml(c)) return c.redirect(`/recover?err=${encodeURIComponent(totpCheck.error)}`, 303);
        return c.json({ error: totpCheck.error }, totpCheck.status);
      }
    }

    const newHash = hashAdminPassphrase(newPassphrase);
    const tx = engine.controlDb.db.transaction(() => {
      if (!engine.controlDb.auth.consumeWebAuthCodeById(validCode.code_id, nowIso)) {
        throw new Error('ERR_CODE_ALREADY_CONSUMED');
      }
      engine.controlDb
        .stmt('UPDATE users SET admin_password_hash = ? WHERE user_id = ?')
        .run(newHash, user.user_id);
      engine.controlDb.auth.revokeAllUserWebAuthState(user.user_id, nowIso, {
        includePendingEnrollments: true,
      });
    });
    tx.immediate();

    engine.controlDb.auth.clearAuthFailures({
      purpose: 'RECOVER',
      accountId: user.user_id,
      verifiedNonLoopbackIp: peerIp,
    });
    appendSetCookie(c, formatCookie(c, SESSION_COOKIE_NAME, '', 0));
    appendSetCookie(c, formatCookie(c, TRUSTED_DEVICE_COOKIE_NAME, '', 0));

    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: user.user_id,
      actor_client_id: 'admin-ui',
      action: 'PASSWORD_RESET_COMPLETED',
      target_ids: [user.user_id],
      result: 'OK',
    });

    if (prefersHtml(c)) return c.redirect('/login?msg=密码已重置，原 MFA 绑定已保留，请重新登录', 303);
    return c.json({ status: 'PASSWORD_RESET', user_id: user.user_id });
  });

  /* ==================== 2. 验证器丢失（一次性恢复码 → 仅进入重绑） ==================== */
  app.post('/recover/totp', async (c) => {
    setNoStoreHeaders(c);
    const nowDate = engine.currentTime();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const peerIp = authTools.getVerifiedNonLoopbackIp(c);
    const body = await readJsonOrFormBody(c);
    const userId = typeof body['user_id'] === 'string' ? body['user_id'].trim() : '';
    const passphrase = typeof body['passphrase'] === 'string' ? body['passphrase'] : '';
    const recoveryCode = typeof body['recovery_code'] === 'string' ? body['recovery_code'].trim() : '';

    if (!userId || !passphrase || !recoveryCode) {
      if (prefersHtml(c)) return c.redirect('/recover?err=请填写用户 ID、个人密码与恢复码', 303);
      return c.json({ error: 'user_id, passphrase, and recovery_code are required' }, 400);
    }

    if (
      engine.controlDb.auth.isRateLimited({
        purpose: 'RECOVER',
        accountId: userId,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      })
    ) {
      if (prefersHtml(c)) return c.redirect('/recover?err=恢复尝试次数过多，已暂停 15 分钟', 303);
      return c.json({ error: 'Recovery rate-limited for 15 minutes' }, 429);
    }

    const user = engine.controlDb.getUser(userId);
    const failRecover = (msg: string) => {
      engine.controlDb.auth.recordAuthFailure({
        purpose: 'RECOVER',
        accountId: userId,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      });
      if (prefersHtml(c)) return c.redirect(`/recover?err=${encodeURIComponent(msg)}`, 303);
      return c.json({ error: msg }, 401);
    };

    if (
      !user ||
      user.status !== 'ACTIVE' ||
      user.web_state !== 'ACTIVE' ||
      !user.admin_password_hash ||
      !hasConfirmedPersonalTotp(user)
    ) {
      return failRecover('账号不可用或未绑定验证器');
    }

    if (!verifyAdminPassphrase(passphrase, user.admin_password_hash)) {
      return failRecover('个人密码或恢复码无效');
    }

    let key: Buffer;
    try {
      key = authTools.authKey.requireKey(false, nowIso);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '认证密钥不可用';
      if (prefersHtml(c)) return c.redirect(`/recover?err=${encodeURIComponent(msg)}`, 303);
      return c.json({ error: msg }, 503);
    }

    if (!engine.controlDb.auth.consumeRecoveryCode(user.user_id, recoveryCode, nowIso)) {
      return failRecover('个人密码或恢复码无效');
    }

    engine.controlDb.auth.clearAuthFailures({
      purpose: 'RECOVER',
      accountId: user.user_id,
      verifiedNonLoopbackIp: peerIp,
    });

    // 撤销既有会话与可信设备，仅签发受限 RECOVERY_REBIND 流程（严禁凭恢复码进入控制台）
    engine.controlDb.auth.revokeAllUserWebAuthState(user.user_id, nowIso);
    const flow = engine.controlDb.auth.createWebAuthFlow({
      userId: user.user_id,
      purpose: 'RECOVERY_REBIND',
      ttlMs: RESTRICTED_FLOW_TTL_MS,
      nowIso,
    });
    const secretBase32 = generateTotpSecret();
    const enrollment = engine.controlDb.auth.createPendingMfaEnrollment({
      userId: user.user_id,
      flowId: flow.flowId,
      mode: 'RECOVERY_REBIND',
      base32Secret: secretBase32,
      authKey: key,
      ttlMs: RESTRICTED_FLOW_TTL_MS,
      nowIso,
    });

    appendSetCookie(c, formatCookie(c, SESSION_COOKIE_NAME, '', 0));
    appendSetCookie(c, formatCookie(c, TRUSTED_DEVICE_COOKIE_NAME, '', 0));
    appendSetCookie(c, formatCookie(c, AUTH_FLOW_COOKIE_NAME, flow.rawToken, RESTRICTED_FLOW_TTL_MS / 1000));

    if (prefersHtml(c)) return c.redirect('/recover/bind', 303);
    const uri = buildOtpAuthUri({ userId: user.user_id, secretBase32 });
    return c.json({
      status: 'RECOVERY_REBIND_REQUIRED',
      user_id: user.user_id,
      flow_token: flow.rawToken,
      enrollment_id: enrollment.enrollmentId,
      secret_base32: secretBase32,
      qr_svg: renderQrSvg(uri),
    });
  });

  /* ==================== 3. 恢复重绑二维码展示与首码确认（/recover/bind） ==================== */
  app.get('/recover/bind', (c) => {
    setNoStoreHeaders(c);
    const nowMs = engine.currentTime().getTime();
    const nowIso = engine.currentTime().toISOString();
    const flowToken = parseCookie(c.req.header('cookie'), AUTH_FLOW_COOKIE_NAME);
    const flow = engine.controlDb.auth.getValidWebAuthFlow(
      flowToken,
      ['RECOVERY_REBIND', 'EMERGENCY_RECOVER'],
      nowMs,
    );
    if (!flow) {
      return c.redirect('/recover?err=恢复重绑流程已过期，请重新发起恢复', 303);
    }
    const pending = engine.controlDb.auth.getActivePendingEnrollment({
      userId: flow.user_id,
      flowId: flow.flow_id,
      nowMs,
    });
    if (!pending) {
      return c.redirect('/recover?err=重绑二维码已失效，请重新发起恢复', 303);
    }
    let secretBase32: string;
    try {
      const key = authTools.authKey.requireKey(false, nowIso);
      secretBase32 = engine.controlDb.auth.decryptPendingEnrollmentSecret(pending, key);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '认证密钥不可用';
      return c.redirect(`/recover?err=${encodeURIComponent(msg)}`, 303);
    }
    const uri = buildOtpAuthUri({ userId: flow.user_id, secretBase32 });
    return c.html(
      renderMfaBindPage({
        title: '重新绑定个人验证器',
        subtitle: `${flow.user_id} · 确认新设备首码后将作废旧密钥与旧恢复码`,
        actionUrl: '/recover/bind',
        enrollmentId: pending.enrollment_id,
        qrSvg: renderQrSvg(uri),
        secretBase32,
        canSkip: false,
        error: c.req.query('err'),
      }),
    );
  });

  app.post('/recover/bind', async (c) => {
    setNoStoreHeaders(c);
    const nowDate = engine.currentTime();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const peerIp = authTools.getVerifiedNonLoopbackIp(c);
    const body = await readJsonOrFormBody(c);
    const rawFlowToken =
      (typeof body['flow_token'] === 'string' && body['flow_token'].trim()) ||
      parseCookie(c.req.header('cookie'), AUTH_FLOW_COOKIE_NAME) ||
      '';
    const totp = typeof body['totp'] === 'string' ? body['totp'].trim() : '';

    const flow = engine.controlDb.auth.getValidWebAuthFlow(
      rawFlowToken,
      ['RECOVERY_REBIND', 'EMERGENCY_RECOVER'],
      nowMs,
    );
    if (!flow) {
      if (prefersHtml(c)) return c.redirect('/recover?err=恢复重绑流程已过期', 303);
      return c.json({ error: 'Invalid or expired recovery bind flow' }, 401);
    }

    if (
      engine.controlDb.auth.isRateLimited({
        purpose: 'RECOVER',
        accountId: flow.user_id,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      })
    ) {
      if (prefersHtml(c)) return c.redirect('/recover/bind?err=尝试次数过多，已暂停 15 分钟', 303);
      return c.json({ error: 'Recovery rate-limited' }, 429);
    }

    const pending = engine.controlDb.auth.getActivePendingEnrollment({
      userId: flow.user_id,
      flowId: flow.flow_id,
      nowMs,
    });
    if (!pending) {
      if (prefersHtml(c)) return c.redirect('/recover?err=重绑二维码已失效', 303);
      return c.json({ error: 'Pending enrollment expired or invalidated' }, 400);
    }

    let key: Buffer;
    let secretBase32: string;
    try {
      key = authTools.authKey.requireKey(true, nowIso);
      secretBase32 = engine.controlDb.auth.decryptPendingEnrollmentSecret(pending, key);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '认证密钥不可用';
      if (prefersHtml(c)) return c.redirect(`/recover/bind?err=${encodeURIComponent(msg)}`, 303);
      return c.json({ error: msg }, 503);
    }

    const matchedStep = matchTotpCodeStep(secretBase32, totp, nowMs, 1);
    if (matchedStep === null) {
      engine.controlDb.auth.recordAuthFailure({
        purpose: 'RECOVER',
        accountId: flow.user_id,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      });
      if (prefersHtml(c)) return c.redirect('/recover/bind?err=新设备首个 6 位动态码无效', 303);
      return c.json({ error: 'Invalid first TOTP code' }, 401);
    }

    const confirmed = engine.controlDb.auth.confirmMfaEnrollment({
      enrollmentId: pending.enrollment_id,
      userId: flow.user_id,
      base32Secret: secretBase32,
      matchedTimeStep: matchedStep,
      authKey: key,
      nowIso,
    });
    engine.controlDb.auth.clearAuthFailures({
      purpose: 'RECOVER',
      accountId: flow.user_id,
      verifiedNonLoopbackIp: peerIp,
    });
    appendSetCookie(c, formatCookie(c, AUTH_FLOW_COOKIE_NAME, '', 0));

    const action =
      flow.purpose === 'EMERGENCY_RECOVER'
        ? 'EMERGENCY_RECOVERY_COMPLETED'
        : 'MFA_RECOVERED_BY_CODE';
    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: flow.user_id,
      actor_client_id: 'admin-ui',
      action,
      target_ids: [flow.user_id],
      result: 'OK',
    });

    if (prefersHtml(c)) {
      return c.html(
        renderRecoveryCodesOncePage({
          title: '验证器重新绑定完成',
          subtitle: `${flow.user_id} · 旧密钥、旧恢复码与旧会话均已作废`,
          codes: confirmed.recoveryCodes,
          nextUrl: '/login',
          nextLabel: '前往登录控制台',
        }),
      );
    }
    return c.json({
      status: 'MFA_RECOVERED',
      user_id: flow.user_id,
      recovery_codes: confirmed.recoveryCodes,
    });
  });
}
