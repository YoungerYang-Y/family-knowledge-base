import type { FkbCoreEngine } from '@fkb/core';
import { hasConfirmedPersonalTotp, RESTRICTED_FLOW_TTL_MS } from '@fkb/storage';
import type { Hono } from 'hono';
import { generateTotpSecret } from '../../totp.js';
import { buildOtpAuthUri, renderQrSvg } from '../../totp-qr.js';
import { prefersHtml, readJsonOrFormBody } from '../helpers.js';
import { renderRecoveryCodesOncePage } from '../ui/auth-pages.js';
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

/** 挂载服务器本地 CLI 应急恢复与控制库快照回退账号重验路由（/recover/emergency、/recover/dr-confirm）。 */
export function registerAuthEmergencyDrRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
): void {
  /* ==================== 1. 服务器本地 CLI 应急恢复码 ==================== */
  app.post('/recover/emergency', async (c) => {
    setNoStoreHeaders(c);
    const nowDate = engine.currentTime();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const peerIp = authTools.getVerifiedNonLoopbackIp(c);
    const body = await readJsonOrFormBody(c);
    const userId = typeof body['user_id'] === 'string' ? body['user_id'].trim() : '';
    const emergencyCode = typeof body['emergency_code'] === 'string' ? body['emergency_code'].trim() : '';
    const newPassphrase = typeof body['new_passphrase'] === 'string' ? body['new_passphrase'] : '';

    if (!userId || !emergencyCode || !newPassphrase) {
      if (prefersHtml(c)) return c.redirect('/recover?err=请填写用户 ID、CLI 应急激活码与新密码', 303);
      return c.json({ error: 'user_id, emergency_code, and new_passphrase are required' }, 400);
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
    const failEmergency = (msg: string) => {
      engine.controlDb.auth.recordAuthFailure({
        purpose: 'RECOVER',
        accountId: userId,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      });
      if (prefersHtml(c)) return c.redirect(`/recover?err=${encodeURIComponent(msg)}`, 303);
      return c.json({ error: msg }, 401);
    };

    if (!user || user.status !== 'ACTIVE') {
      return failEmergency('账号不存在或已停用（应急恢复不能解禁停用账号）');
    }

    const validCode = engine.controlDb.auth.findValidWebAuthCode({
      userId,
      purpose: 'EMERGENCY_RECOVER',
      rawCode: emergencyCode,
      nowMs,
    });
    if (!validCode) {
      return failEmergency('应急激活码无效、已过期、已使用或用途不匹配（普通 Web 重置码无此权限）');
    }

    const mustBindMfa =
      user.role === 'admin' || user.mfa_ever_bound === 1 || hasConfirmedPersonalTotp(user);
    let key: Buffer;
    try {
      key = authTools.authKey.requireKey(true, nowIso);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '独立认证密钥不可用';
      if (prefersHtml(c)) return c.redirect(`/recover?err=${encodeURIComponent(msg)}`, 303);
      return c.json({ error: msg }, 503);
    }

    const newHash = hashAdminPassphrase(newPassphrase);
    const tx = engine.controlDb.db.transaction(() => {
      if (!engine.controlDb.auth.consumeWebAuthCodeById(validCode.code_id, nowIso)) {
        throw new Error('ERR_CODE_ALREADY_CONSUMED');
      }
      engine.controlDb.auth.revokeAllUserWebAuthState(user.user_id, nowIso, {
        includePendingEnrollments: true,
      });

      if (!mustBindMfa) {
        engine.controlDb
          .stmt(
            `UPDATE users
             SET admin_password_hash = ?, web_state = 'PENDING_MFA_BIND', dr_reconfirm_allowed = 0
             WHERE user_id = ?`,
          )
          .run(newHash, user.user_id);
        const flow = engine.controlDb.auth.createWebAuthFlow({
          userId: user.user_id,
          purpose: 'ACTIVATE_BIND',
          ttlMs: RESTRICTED_FLOW_TTL_MS,
          nowIso,
        });
        const secretBase32 = generateTotpSecret();
        const enrollment = engine.controlDb.auth.createPendingMfaEnrollment({
          userId: user.user_id,
          flowId: flow.flowId,
          mode: 'INITIAL_BIND',
          base32Secret: secretBase32,
          authKey: key,
          ttlMs: RESTRICTED_FLOW_TTL_MS,
          nowIso,
        });
        return { flowPurpose: 'ACTIVATE_BIND' as const, flow, enrollment, secretBase32 };
      }

      // 管理员或曾绑定过 MFA 的成员必须完成新设备 TOTP 绑定后才能恢复 ACTIVE
      engine.controlDb
        .stmt(
          `UPDATE users
           SET admin_password_hash = ?, web_state = 'PENDING_MFA_BIND', dr_reconfirm_allowed = 0
           WHERE user_id = ?`,
        )
        .run(newHash, user.user_id);
      const flow = engine.controlDb.auth.createWebAuthFlow({
        userId: user.user_id,
        purpose: 'EMERGENCY_RECOVER',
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
      return { flowPurpose: 'EMERGENCY_RECOVER' as const, flow, enrollment, secretBase32 };
    });

    const outcome = tx.immediate();
    engine.controlDb.auth.clearAuthFailures({
      purpose: 'RECOVER',
      accountId: user.user_id,
      verifiedNonLoopbackIp: peerIp,
    });

    appendSetCookie(c, formatCookie(c, SESSION_COOKIE_NAME, '', 0));
    appendSetCookie(c, formatCookie(c, TRUSTED_DEVICE_COOKIE_NAME, '', 0));
    appendSetCookie(
      c,
      formatCookie(c, AUTH_FLOW_COOKIE_NAME, outcome.flow.rawToken, RESTRICTED_FLOW_TTL_MS / 1000),
    );

    const nextPage = outcome.flowPurpose === 'ACTIVATE_BIND' ? '/activate/bind' : '/recover/bind';
    if (prefersHtml(c)) return c.redirect(nextPage, 303);
    const uri = buildOtpAuthUri({ userId: user.user_id, secretBase32: outcome.secretBase32 });
    return c.json({
      status: outcome.flowPurpose === 'ACTIVATE_BIND' ? 'PENDING_MFA_BIND' : 'EMERGENCY_REBIND_REQUIRED',
      user_id: user.user_id,
      flow_token: outcome.flow.rawToken,
      enrollment_id: outcome.enrollment.enrollmentId,
      can_skip: outcome.flowPurpose === 'ACTIVATE_BIND',
      secret_base32: outcome.secretBase32,
      qr_svg: renderQrSvg(uri),
    });
  });

  /* ==================== 2. 控制库快照回退后的账号重验 ==================== */
  app.post('/recover/dr-confirm', async (c) => {
    setNoStoreHeaders(c);
    const nowDate = engine.currentTime();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const peerIp = authTools.getVerifiedNonLoopbackIp(c);
    const body = await readJsonOrFormBody(c);
    const userId = typeof body['user_id'] === 'string' ? body['user_id'].trim() : '';
    const passphrase = typeof body['passphrase'] === 'string' ? body['passphrase'] : '';
    const totp = typeof body['totp'] === 'string' ? body['totp'].trim() : '';

    if (!userId || !passphrase) {
      if (prefersHtml(c)) return c.redirect('/recover?err=请填写用户 ID 与个人密码', 303);
      return c.json({ error: 'user_id and passphrase are required' }, 400);
    }

    const drState = engine.controlDb.getState('dr_state');
    if (drState?.startsWith('PREPARING:')) {
      if (prefersHtml(c)) return c.redirect('/recover?err=灾难恢复清理尚未完成，请先重新执行 dr-prepare', 303);
      return c.json({ error: 'DR cleanup incomplete' }, 403);
    }

    const user = engine.controlDb.getUser(userId);
    if (
      !user ||
      user.status !== 'ACTIVE' ||
      user.web_state !== 'DR_UNVERIFIED' ||
      user.dr_reconfirm_allowed !== 1 ||
      !user.admin_password_hash
    ) {
      if (prefersHtml(c)) return c.redirect('/recover?err=账号尚未通过离线核实放行，或状态不允许重验', 303);
      return c.json({ error: 'Account not cleared for DR reconfirmation' }, 403);
    }

    if (!verifyAdminPassphrase(passphrase, user.admin_password_hash)) {
      engine.controlDb.auth.recordAuthFailure({
        purpose: 'RECOVER',
        accountId: userId,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      });
      if (prefersHtml(c)) return c.redirect('/recover?err=个人密码错误', 303);
      return c.json({ error: 'Invalid passphrase' }, 401);
    }

    const hasTotp = hasConfirmedPersonalTotp(user);
    if (user.role === 'admin' && !hasTotp) {
      if (prefersHtml(c)) return c.redirect('/recover?err=管理员缺少有效绑定，请通过 CLI 签发应急激活码', 303);
      return c.json({ error: 'Admin requires CLI emergency code to rebind MFA' }, 403);
    }

    if (hasTotp) {
      const totpCheck = authTools.verifyUserPersonalTotp(c, user, totp, 'RECOVER', 'DR_RECONFIRM');
      if (!totpCheck.ok) {
        if (prefersHtml(c)) return c.redirect(`/recover?err=${encodeURIComponent(totpCheck.error)}`, 303);
        return c.json({ error: totpCheck.error }, totpCheck.status);
      }

      const newCodes = engine.controlDb.auth.mintRecoveryCodesForActiveBinding(
        user.user_id,
        user.totp_binding_id!,
        nowIso,
      );
      engine.controlDb
        .stmt("UPDATE users SET web_state = 'ACTIVE', dr_reconfirm_allowed = 0 WHERE user_id = ?")
        .run(user.user_id);

      engine.auditStore.append({
        timestamp: nowIso,
        actor_user_id: user.user_id,
        actor_client_id: 'admin-ui',
        action: 'DR_ACCOUNT_RECONFIRMED',
        target_ids: [user.user_id],
        result: 'OK:WITH_NEW_RECOVERY_CODES',
      });

      if (prefersHtml(c)) {
        return c.html(
          renderRecoveryCodesOncePage({
            title: '账号重验完成 · 10 个新恢复码',
            subtitle: `${user.user_id} · 快照中的旧恢复码已全部作废，请保存新恢复码后重新登录`,
            codes: newCodes,
            nextUrl: '/login',
            nextLabel: '前往双因素登录',
          }),
        );
      }
      return c.json({
        status: 'DR_RECONFIRMED',
        user_id: user.user_id,
        recovery_codes: newCodes,
      });
    }

    // 经核实的未绑定普通成员可自主选择立即绑定 MFA 或跳过并恢复 ACTIVE
    let key: Buffer;
    try {
      key = authTools.authKey.requireKey(true, nowIso);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '认证密钥不可用';
      if (prefersHtml(c)) return c.redirect(`/recover?err=${encodeURIComponent(msg)}`, 303);
      return c.json({ error: msg }, 503);
    }

    engine.controlDb
      .stmt("UPDATE users SET web_state = 'PENDING_MFA_BIND', dr_reconfirm_allowed = 0 WHERE user_id = ?")
      .run(user.user_id);
    const flow = engine.controlDb.auth.createWebAuthFlow({
      userId: user.user_id,
      purpose: 'ACTIVATE_BIND',
      ttlMs: RESTRICTED_FLOW_TTL_MS,
      nowIso,
    });
    const secretBase32 = generateTotpSecret();
    const enrollment = engine.controlDb.auth.createPendingMfaEnrollment({
      userId: user.user_id,
      flowId: flow.flowId,
      mode: 'INITIAL_BIND',
      base32Secret: secretBase32,
      authKey: key,
      ttlMs: RESTRICTED_FLOW_TTL_MS,
      nowIso,
    });
    appendSetCookie(c, formatCookie(c, AUTH_FLOW_COOKIE_NAME, flow.rawToken, RESTRICTED_FLOW_TTL_MS / 1000));

    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: user.user_id,
      actor_client_id: 'admin-ui',
      action: 'DR_ACCOUNT_RECONFIRMED',
      target_ids: [user.user_id],
      result: 'OK:UNBOUND_MEMBER_OPTIONAL_MFA',
    });

    if (prefersHtml(c)) return c.redirect('/activate/bind', 303);
    return c.json({
      status: 'DR_RECONFIRMED_OPTIONAL_MFA',
      user_id: user.user_id,
      flow_token: flow.rawToken,
      enrollment_id: enrollment.enrollmentId,
      can_skip: true,
      secret_base32: secretBase32,
      qr_svg: renderQrSvg(buildOtpAuthUri({ userId: user.user_id, secretBase32 })),
    });
  });
}
