import type { FkbCoreEngine } from '@fkb/core';
import { hasConfirmedPersonalTotp, RESTRICTED_FLOW_TTL_MS } from '@fkb/storage';
import type { Hono } from 'hono';
import { generateTotpSecret, matchTotpCodeStep } from '../../totp.js';
import { buildOtpAuthUri, renderQrSvg } from '../../totp-qr.js';
import { prefersHtml, readJsonOrFormBody, respondError } from '../helpers.js';
import { renderMfaBindPage, renderRecoveryCodesOncePage } from '../ui/auth-pages.js';
import {
  appendSetCookie,
  formatCookie,
  SESSION_COOKIE_NAME,
  setNoStoreHeaders,
  TRUSTED_DEVICE_COOKIE_NAME,
  verifyAdminPassphrase,
  type AdminAuthTools,
} from './auth-shared.js';

const EXPIRED_ENROLLMENT_MSG = '待确认的验证器绑定已到期或失效，请重新发起绑定';

/** 挂载已登录用户的个人验证器启用、换绑及免重扫重试路由（/account/mfa/*）。 */
export function registerAccountMfaRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
): void {
  const renderPendingBindHtml = (
    userId: string,
    mode: 'MEMBER_ENABLE' | 'REBIND',
    enrollmentId: string,
    secretBase32: string,
    error?: string,
  ): string => {
    const uri = buildOtpAuthUri({ userId, secretBase32 });
    const qrSvg = renderQrSvg(uri);
    const isRebind = mode === 'REBIND';
    return renderMfaBindPage({
      title: isRebind ? '更换验证器设备' : '启用个人验证器',
      subtitle: isRebind
        ? `${userId} · 确认新设备首码前原验证器依然有效`
        : `${userId} · 确认首码后将生成 10 个恢复码并撤销旧会话`,
      actionUrl: isRebind ? '/account/mfa/rebind-confirm' : '/account/mfa/enroll-confirm',
      enrollmentId,
      qrSvg,
      secretBase32,
      canSkip: false,
      backUrl: '/?tab=security',
      backLabel: '返回账号安全设置',
      error,
    });
  };

  /* ==================== 续办 / 重试同一条有效待确认绑定 ==================== */
  app.get('/account/mfa/bind', (c) => {
    setNoStoreHeaders(c);
    const active = authTools.getSession(c);
    if (!active) return c.redirect('/login', 303);
    const nowDate = engine.currentTime();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const enrollmentId = c.req.query('enrollment_id')?.trim();
    const pending = engine.controlDb.auth.getActivePendingEnrollment({
      userId: active.user.user_id,
      enrollmentId: enrollmentId || undefined,
      nowMs,
    });
    if (!pending || (pending.mode !== 'MEMBER_ENABLE' && pending.mode !== 'REBIND')) {
      return c.redirect(`/?tab=security&err=${encodeURIComponent(EXPIRED_ENROLLMENT_MSG)}`, 303);
    }

    let secretBase32: string;
    try {
      const key = authTools.authKey.requireKey(false, nowIso);
      secretBase32 = engine.controlDb.auth.decryptPendingEnrollmentSecret(pending, key);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '认证密钥不可用';
      return c.redirect(`/?tab=security&err=${encodeURIComponent(msg)}`, 303);
    }

    return c.html(
      renderPendingBindHtml(
        active.user.user_id,
        pending.mode,
        pending.enrollment_id,
        secretBase32,
        c.req.query('err'),
      ),
    );
  });

  /* ==================== 普通成员自主首次启用 MFA ==================== */
  app.post('/account/mfa/enroll-start', async (c) => {
    setNoStoreHeaders(c);
    const active = authTools.getSession(c);
    if (!active) return c.json({ error: 'Authentication required' }, 401);
    const nowIso = engine.currentTime().toISOString();
    const body = await readJsonOrFormBody(c);
    const currentPass = typeof body['current_passphrase'] === 'string' ? body['current_passphrase'] : '';

    if (hasConfirmedPersonalTotp(active.user)) {
      return respondError(c, { error: 'MFA already bound; use rebind flow' }, '已绑定验证器，请走更换验证器流程', 400);
    }
    if (!active.user.admin_password_hash || !verifyAdminPassphrase(currentPass, active.user.admin_password_hash)) {
      return respondError(c, { error: 'Invalid current password' }, '当前个人密码验证失败', 401);
    }

    let key: Buffer;
    try {
      key = authTools.authKey.requireKey(true, nowIso);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '认证密钥不可用';
      return c.json({ error: msg }, 503);
    }

    const secretBase32 = generateTotpSecret();
    const enrollment = engine.controlDb.auth.createPendingMfaEnrollment({
      userId: active.user.user_id,
      mode: 'MEMBER_ENABLE',
      base32Secret: secretBase32,
      authKey: key,
      ttlMs: RESTRICTED_FLOW_TTL_MS,
      nowIso,
    });

    if (prefersHtml(c)) {
      return c.redirect(`/account/mfa/bind?enrollment_id=${encodeURIComponent(enrollment.enrollmentId)}`, 303);
    }
    const uri = buildOtpAuthUri({ userId: active.user.user_id, secretBase32 });
    return c.json({
      status: 'ENROLLMENT_STARTED',
      enrollment_id: enrollment.enrollmentId,
      secret_base32: secretBase32,
      qr_svg: renderQrSvg(uri),
    });
  });

  app.post('/account/mfa/enroll-confirm', async (c) => {
    setNoStoreHeaders(c);
    const active = authTools.getSession(c);
    if (!active) return c.json({ error: 'Authentication required' }, 401);
    const nowDate = engine.currentTime();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const body = await readJsonOrFormBody(c);
    const enrollmentId = typeof body['enrollment_id'] === 'string' ? body['enrollment_id'].trim() : '';
    const totp = typeof body['totp'] === 'string' ? body['totp'].trim() : '';

    const pending = engine.controlDb.auth.getActivePendingEnrollment({
      userId: active.user.user_id,
      enrollmentId: enrollmentId || undefined,
      nowMs,
    });
    if (!pending || pending.mode !== 'MEMBER_ENABLE') {
      if (prefersHtml(c)) {
        return c.redirect(`/?tab=security&err=${encodeURIComponent(EXPIRED_ENROLLMENT_MSG)}`, 303);
      }
      return c.json({ error: 'Enrollment expired or not found' }, 400);
    }

    let key: Buffer;
    let secretBase32: string;
    try {
      key = authTools.authKey.requireKey(true, nowIso);
      secretBase32 = engine.controlDb.auth.decryptPendingEnrollmentSecret(pending, key);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '认证密钥不可用';
      if (prefersHtml(c)) return c.redirect(`/?tab=security&err=${encodeURIComponent(msg)}`, 303);
      return c.json({ error: msg }, 503);
    }

    const matchedStep = matchTotpCodeStep(secretBase32, totp, nowMs, 1);
    if (matchedStep === null) {
      if (prefersHtml(c)) {
        const msg = '首个 6 位动态码不正确，无需重新扫码，请输入验证器当前动态码重试';
        return c.redirect(
          `/account/mfa/bind?enrollment_id=${encodeURIComponent(pending.enrollment_id)}&err=${encodeURIComponent(msg)}`,
          303,
        );
      }
      return c.json({ error: 'Invalid first TOTP code' }, 401);
    }

    const confirmed = engine.controlDb.auth.confirmMfaEnrollment({
      enrollmentId: pending.enrollment_id,
      userId: active.user.user_id,
      base32Secret: secretBase32,
      matchedTimeStep: matchedStep,
      authKey: key,
      nowIso,
    });
    appendSetCookie(c, formatCookie(c, SESSION_COOKIE_NAME, '', 0));
    appendSetCookie(c, formatCookie(c, TRUSTED_DEVICE_COOKIE_NAME, '', 0));

    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: active.user.user_id,
      actor_client_id: 'admin-ui',
      action: 'MFA_BOUND',
      target_ids: [active.user.user_id],
      result: 'OK:MEMBER_SELF_ENABLE',
    });

    if (prefersHtml(c)) {
      return c.html(
        renderRecoveryCodesOncePage({
          title: '验证器已启用',
          subtitle: `${active.user.user_id} · 旧会话与设备信任已撤销，请保存恢复码后重新登录`,
          codes: confirmed.recoveryCodes,
          nextUrl: '/login',
          nextLabel: '前往重新登录',
        }),
      );
    }
    return c.json({
      status: 'MFA_ENABLED',
      user_id: active.user.user_id,
      recovery_codes: confirmed.recoveryCodes,
    });
  });

  /* ==================== 正常更换手机（验证器换绑） ==================== */
  app.post('/account/mfa/rebind-start', async (c) => {
    setNoStoreHeaders(c);
    const active = authTools.getSession(c);
    if (!active) return c.json({ error: 'Authentication required' }, 401);
    const nowIso = engine.currentTime().toISOString();
    const body = await readJsonOrFormBody(c);
    const currentPass = typeof body['current_passphrase'] === 'string' ? body['current_passphrase'] : '';
    const oldTotp = typeof body['totp'] === 'string' ? body['totp'].trim() : '';

    if (!hasConfirmedPersonalTotp(active.user)) {
      return respondError(c, { error: 'MFA not currently bound' }, '当前尚未绑定验证器', 400);
    }
    if (!active.user.admin_password_hash || !verifyAdminPassphrase(currentPass, active.user.admin_password_hash)) {
      return respondError(c, { error: 'Invalid current password' }, '当前个人密码验证失败', 401);
    }

    const oldCheck = authTools.verifyUserPersonalTotp(c, active.user, oldTotp, 'RECOVER', 'REBIND_OLD');
    if (!oldCheck.ok) {
      return respondError(c, { error: oldCheck.error }, oldCheck.error, oldCheck.status as 401 | 429);
    }

    let key: Buffer;
    try {
      key = authTools.authKey.requireKey(false, nowIso);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '认证密钥不可用';
      return c.json({ error: msg }, 503);
    }

    // 新设备首码确认前，原验证器与旧恢复码保持有效
    const secretBase32 = generateTotpSecret();
    const enrollment = engine.controlDb.auth.createPendingMfaEnrollment({
      userId: active.user.user_id,
      mode: 'REBIND',
      base32Secret: secretBase32,
      authKey: key,
      ttlMs: RESTRICTED_FLOW_TTL_MS,
      nowIso,
    });

    if (prefersHtml(c)) {
      return c.redirect(`/account/mfa/bind?enrollment_id=${encodeURIComponent(enrollment.enrollmentId)}`, 303);
    }
    const uri = buildOtpAuthUri({ userId: active.user.user_id, secretBase32 });
    return c.json({
      status: 'REBIND_STARTED',
      enrollment_id: enrollment.enrollmentId,
      secret_base32: secretBase32,
      qr_svg: renderQrSvg(uri),
    });
  });

  app.post('/account/mfa/rebind-confirm', async (c) => {
    setNoStoreHeaders(c);
    const active = authTools.getSession(c);
    if (!active) return c.json({ error: 'Authentication required' }, 401);
    const nowDate = engine.currentTime();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const body = await readJsonOrFormBody(c);
    const enrollmentId = typeof body['enrollment_id'] === 'string' ? body['enrollment_id'].trim() : '';
    const newTotp = typeof body['totp'] === 'string' ? body['totp'].trim() : '';

    const pending = engine.controlDb.auth.getActivePendingEnrollment({
      userId: active.user.user_id,
      enrollmentId: enrollmentId || undefined,
      nowMs,
    });
    if (!pending || pending.mode !== 'REBIND') {
      if (prefersHtml(c)) {
        return c.redirect(`/?tab=security&err=${encodeURIComponent(EXPIRED_ENROLLMENT_MSG)}`, 303);
      }
      return c.json({ error: 'Rebind enrollment expired or not found' }, 400);
    }

    let key: Buffer;
    let secretBase32: string;
    try {
      key = authTools.authKey.requireKey(false, nowIso);
      secretBase32 = engine.controlDb.auth.decryptPendingEnrollmentSecret(pending, key);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '认证密钥不可用';
      if (prefersHtml(c)) return c.redirect(`/?tab=security&err=${encodeURIComponent(msg)}`, 303);
      return c.json({ error: msg }, 503);
    }

    const matchedStep = matchTotpCodeStep(secretBase32, newTotp, nowMs, 1);
    if (matchedStep === null) {
      if (prefersHtml(c)) {
        const msg = '新设备首个 6 位动态码不正确，无需重新扫码，请输入验证器当前动态码重试';
        return c.redirect(
          `/account/mfa/bind?enrollment_id=${encodeURIComponent(pending.enrollment_id)}&err=${encodeURIComponent(msg)}`,
          303,
        );
      }
      return c.json({ error: 'Invalid new TOTP code' }, 401);
    }

    const confirmed = engine.controlDb.auth.confirmMfaEnrollment({
      enrollmentId: pending.enrollment_id,
      userId: active.user.user_id,
      base32Secret: secretBase32,
      matchedTimeStep: matchedStep,
      authKey: key,
      nowIso,
    });
    appendSetCookie(c, formatCookie(c, SESSION_COOKIE_NAME, '', 0));
    appendSetCookie(c, formatCookie(c, TRUSTED_DEVICE_COOKIE_NAME, '', 0));

    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: active.user.user_id,
      actor_client_id: 'admin-ui',
      action: 'MFA_REBOUND',
      target_ids: [active.user.user_id],
      result: 'OK',
    });

    if (prefersHtml(c)) {
      return c.html(
        renderRecoveryCodesOncePage({
          title: '验证器更换完成',
          subtitle: `${active.user.user_id} · 旧验证器、旧恢复码与全部旧会话均已作废`,
          codes: confirmed.recoveryCodes,
          nextUrl: '/login',
          nextLabel: '前往重新登录',
        }),
      );
    }
    return c.json({
      status: 'MFA_REBOUND',
      user_id: active.user.user_id,
      recovery_codes: confirmed.recoveryCodes,
    });
  });
}
