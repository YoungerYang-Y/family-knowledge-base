import type { FkbCoreEngine } from '@fkb/core';
import { hasConfirmedPersonalTotp, RESTRICTED_FLOW_TTL_MS } from '@fkb/storage';
import type { Hono } from 'hono';
import { generateTotpSecret, matchTotpCodeStep } from '../../totp.js';
import { buildOtpAuthUri, renderQrSvg } from '../../totp-qr.js';
import { parseCookie, prefersHtml, readJsonOrFormBody } from '../helpers.js';
import {
  renderActivateStep1Page,
  renderMfaBindPage,
  renderRecoveryCodesOncePage,
} from '../ui/auth-pages.js';
import {
  appendSetCookie,
  AUTH_FLOW_COOKIE_NAME,
  formatCookie,
  hashAdminPassphrase,
  MIN_USER_PASSWORD_LENGTH,
  setNoStoreHeaders,
  verifyAdminPassphrase,
  type AdminAuthTools,
} from './auth-shared.js';

/** 挂载本人激活、首次验证器扫码绑定与成员跳过 MFA 路由（/activate*）。 */
export function registerAuthActivateRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
): void {
  app.get('/activate', (c) => {
    setNoStoreHeaders(c);
    return c.html(
      renderActivateStep1Page({
        error: c.req.query('err'),
        info: c.req.query('msg'),
      }),
    );
  });

  app.post('/activate', async (c) => {
    setNoStoreHeaders(c);
    const nowDate = engine.currentTime();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const peerIp = authTools.getVerifiedNonLoopbackIp(c);
    const body = await readJsonOrFormBody(c);
    const userId = typeof body['user_id'] === 'string' ? body['user_id'].trim() : '';
    const activationCode = typeof body['activation_code'] === 'string' ? body['activation_code'].trim() : '';
    const passphrase = typeof body['passphrase'] === 'string' ? body['passphrase'] : '';
    const totp = typeof body['totp'] === 'string' ? body['totp'].trim() : '';

    if (!userId || !activationCode || !passphrase) {
      if (prefersHtml(c)) return c.redirect('/activate?err=请完整填写用户 ID、激活码和个人密码', 303);
      return c.json({ error: 'user_id, activation_code, and passphrase are required' }, 400);
    }

    if (
      engine.controlDb.auth.isRateLimited({
        purpose: 'ACTIVATE',
        accountId: userId,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      })
    ) {
      if (prefersHtml(c)) return c.redirect('/activate?err=激活验证失败次数过多，已暂停 15 分钟', 303);
      return c.json({ error: 'Activation rate-limited for 15 minutes' }, 429);
    }

    const user = engine.controlDb.getUser(userId);
    const failActivate = (msg: string, status: 400 | 401 | 403 = 401) => {
      engine.controlDb.auth.recordAuthFailure({
        purpose: 'ACTIVATE',
        accountId: userId,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      });
      if (prefersHtml(c)) return c.redirect(`/activate?err=${encodeURIComponent(msg)}`, 303);
      return c.json({ error: msg }, status);
    };

    if (!user || user.status !== 'ACTIVE') {
      return failActivate('账号不存在或已停用');
    }
    if (user.web_state === 'ACTIVE') {
      return failActivate('该账号已激活，请直接前往登录页', 400);
    }
    if (user.web_state !== 'PENDING_ACTIVATION' && user.web_state !== 'PENDING_MFA_BIND') {
      return failActivate('当前账号状态不允许执行激活');
    }

    const validCode = engine.controlDb.auth.findValidWebAuthCode({
      userId,
      purpose: 'ACTIVATE',
      rawCode: activationCode,
      nowMs,
    });
    if (!validCode) {
      return failActivate('激活码无效、已过期、已使用或与当前账号/角色不匹配');
    }

    // 已有个人密码时必须先验证原密码；尚未设置密码时校验最小长度要求
    const hasExistingPass = Boolean(user.admin_password_hash && user.admin_password_hash.trim());
    if (hasExistingPass) {
      if (!verifyAdminPassphrase(passphrase, user.admin_password_hash!)) {
        return failActivate('原个人密码验证失败');
      }
    } else if (passphrase.length < MIN_USER_PASSWORD_LENGTH) {
      return failActivate(`新个人密码至少需要 ${MIN_USER_PASSWORD_LENGTH} 位字符`, 400);
    }

    const hasExistingTotp = hasConfirmedPersonalTotp(user);
    if (hasExistingTotp) {
      const totpCheck = authTools.verifyUserPersonalTotp(c, user, totp, 'ACTIVATE', 'ACTIVATE');
      if (!totpCheck.ok) {
        if (prefersHtml(c)) return c.redirect(`/activate?err=${encodeURIComponent(totpCheck.error)}`, 303);
        return c.json({ error: totpCheck.error }, totpCheck.status);
      }
    }

    // 进入 PENDING_MFA_BIND 前先确认独立认证密钥可用，避免白白消费激活码
    let authKeyBuf: Buffer | null = null;
    if (!hasExistingTotp) {
      try {
        authKeyBuf = authTools.authKey.requireKey(true, nowIso);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '独立认证密钥不可用';
        if (prefersHtml(c)) return c.redirect(`/activate?err=${encodeURIComponent(msg)}`, 303);
        return c.json({ error: msg }, 503);
      }
    }

    const nextPassHash = hasExistingPass ? user.admin_password_hash! : hashAdminPassphrase(passphrase);

    // 原子事务：消费激活码 + 补齐密码 + 推进 web_state + 签发受限绑定流程
    const tx = engine.controlDb.db.transaction(() => {
      if (!engine.controlDb.auth.consumeWebAuthCodeById(validCode.code_id, nowIso)) {
        throw new Error('ERR_CODE_ALREADY_CONSUMED');
      }
      if (hasExistingTotp) {
        engine.controlDb
          .stmt(
            `UPDATE users
             SET admin_password_hash = ?, web_state = 'ACTIVE', dr_reconfirm_allowed = 0
             WHERE user_id = ?`,
          )
          .run(nextPassHash, user.user_id);
        engine.controlDb.auth.revokeAllUserWebAuthState(user.user_id, nowIso);
        let initialCodes: string[] | undefined;
        if (
          user.recovery_codes_pending_claim === 1 &&
          user.totp_binding_id &&
          engine.controlDb.auth.countUnusedRecoveryCodes(user.user_id) === 0
        ) {
          initialCodes = engine.controlDb.auth.mintRecoveryCodesForActiveBinding(
            user.user_id,
            user.totp_binding_id,
            nowIso,
          );
        }
        return { completed: true as const, initialCodes };
      }

      engine.controlDb
        .stmt(
          `UPDATE users
           SET admin_password_hash = ?, web_state = 'PENDING_MFA_BIND'
           WHERE user_id = ?`,
        )
        .run(nextPassHash, user.user_id);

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
        authKey: authKeyBuf!,
        ttlMs: RESTRICTED_FLOW_TTL_MS,
        nowIso,
      });
      return { completed: false as const, flow, enrollment, secretBase32 };
    });

    const outcome = tx.immediate();
    engine.controlDb.auth.clearAuthFailures({
      purpose: 'ACTIVATE',
      accountId: user.user_id,
      verifiedNonLoopbackIp: peerIp,
    });

    if (outcome.completed) {
      engine.auditStore.append({
        timestamp: nowIso,
        actor_user_id: user.user_id,
        actor_client_id: 'admin-ui',
        action: 'ACCOUNT_ACTIVATED',
        target_ids: [user.user_id],
        result: 'OK:EXISTING_TOTP',
      });
      if (prefersHtml(c)) {
        if (outcome.initialCodes) {
          return c.html(
            renderRecoveryCodesOncePage({
              title: '激活完成 · 初始恢复码',
              subtitle: `${user.user_id} · 请保存后前往登录`,
              codes: outcome.initialCodes,
              nextUrl: '/login',
              nextLabel: '前往登录控制台',
            }),
          );
        }
        return c.redirect('/login?msg=账号激活完成，请使用个人密码与动态码登录', 303);
      }
      return c.json({
        status: 'ACTIVATED',
        user_id: user.user_id,
        ...(outcome.initialCodes ? { recovery_codes: outcome.initialCodes } : {}),
      });
    }

    appendSetCookie(
      c,
      formatCookie(c, AUTH_FLOW_COOKIE_NAME, outcome.flow.rawToken, RESTRICTED_FLOW_TTL_MS / 1000),
    );
    if (prefersHtml(c)) return c.redirect('/activate/bind', 303);
    const otpauthUri = buildOtpAuthUri({ userId: user.user_id, secretBase32: outcome.secretBase32 });
    return c.json({
      status: 'PENDING_MFA_BIND',
      user_id: user.user_id,
      flow_token: outcome.flow.rawToken,
      enrollment_id: outcome.enrollment.enrollmentId,
      can_skip: user.role === 'member' && user.mfa_ever_bound !== 1,
      secret_base32: outcome.secretBase32,
      qr_svg: renderQrSvg(otpauthUri),
    });
  });

  app.get('/activate/bind', (c) => {
    setNoStoreHeaders(c);
    const nowMs = engine.currentTime().getTime();
    const nowIso = engine.currentTime().toISOString();
    const flowToken = parseCookie(c.req.header('cookie'), AUTH_FLOW_COOKIE_NAME);
    const flow = engine.controlDb.auth.getValidWebAuthFlow(flowToken, 'ACTIVATE_BIND', nowMs);
    if (!flow) {
      return c.redirect('/activate?err=绑定流程已过期，请凭已设密码与重发的激活码续办', 303);
    }
    const user = engine.controlDb.getUser(flow.user_id);
    if (!user || user.status !== 'ACTIVE' || user.web_state !== 'PENDING_MFA_BIND') {
      return c.redirect('/login?err=当前账号状态已变更，请重新登录', 303);
    }
    const pending = engine.controlDb.auth.getActivePendingEnrollment({
      userId: user.user_id,
      flowId: flow.flow_id,
      nowMs,
    });
    if (!pending) {
      return c.redirect('/activate?err=二维码已失效，请重新获取激活码续办', 303);
    }
    let secretBase32: string;
    try {
      const key = authTools.authKey.requireKey(false, nowIso);
      secretBase32 = engine.controlDb.auth.decryptPendingEnrollmentSecret(pending, key);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '认证密钥不可用';
      return c.redirect(`/activate?err=${encodeURIComponent(msg)}`, 303);
    }
    const uri = buildOtpAuthUri({ userId: user.user_id, secretBase32 });
    return c.html(
      renderMfaBindPage({
        title: '绑定个人验证器',
        subtitle: `${user.user_id} · 扫码并提交首个 6 位动态码`,
        actionUrl: '/activate/bind',
        enrollmentId: pending.enrollment_id,
        qrSvg: renderQrSvg(uri),
        secretBase32,
        canSkip: user.role === 'member' && user.mfa_ever_bound !== 1,
        skipUrl: '/activate/skip-mfa',
        error: c.req.query('err'),
      }),
    );
  });

  app.post('/activate/bind', async (c) => {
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

    const flow = engine.controlDb.auth.getValidWebAuthFlow(rawFlowToken, 'ACTIVATE_BIND', nowMs);
    if (!flow) {
      if (prefersHtml(c)) return c.redirect('/activate?err=绑定流程无效或已过期', 303);
      return c.json({ error: 'Invalid or expired activation bind flow' }, 401);
    }

    if (
      engine.controlDb.auth.isRateLimited({
        purpose: 'ACTIVATE',
        accountId: flow.user_id,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      })
    ) {
      if (prefersHtml(c)) return c.redirect('/activate/bind?err=尝试次数过多，已暂停 15 分钟', 303);
      return c.json({ error: 'Activation rate-limited' }, 429);
    }

    const user = engine.controlDb.getUser(flow.user_id);
    if (!user || user.status !== 'ACTIVE' || user.web_state !== 'PENDING_MFA_BIND') {
      if (prefersHtml(c)) return c.redirect('/login?err=账号状态不可用', 303);
      return c.json({ error: 'Account not in PENDING_MFA_BIND state' }, 400);
    }

    const pending = engine.controlDb.auth.getActivePendingEnrollment({
      userId: user.user_id,
      flowId: flow.flow_id,
      nowMs,
    });
    if (!pending) {
      if (prefersHtml(c)) return c.redirect('/activate?err=二维码已作废或过期，请重发激活码', 303);
      return c.json({ error: 'Pending MFA enrollment expired or invalidated' }, 400);
    }

    let key: Buffer;
    let secretBase32: string;
    try {
      key = authTools.authKey.requireKey(true, nowIso);
      secretBase32 = engine.controlDb.auth.decryptPendingEnrollmentSecret(pending, key);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '认证密钥不可用';
      if (prefersHtml(c)) return c.redirect(`/activate/bind?err=${encodeURIComponent(msg)}`, 303);
      return c.json({ error: msg }, 503);
    }

    const matchedStep = matchTotpCodeStep(secretBase32, totp, nowMs, 1);
    if (matchedStep === null) {
      engine.controlDb.auth.recordAuthFailure({
        purpose: 'ACTIVATE',
        accountId: user.user_id,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      });
      if (prefersHtml(c)) return c.redirect('/activate/bind?err=首个 6 位动态码不正确，请重试', 303);
      return c.json({ error: 'Invalid first TOTP code' }, 401);
    }

    const confirmed = engine.controlDb.auth.confirmMfaEnrollment({
      enrollmentId: pending.enrollment_id,
      userId: user.user_id,
      base32Secret: secretBase32,
      matchedTimeStep: matchedStep,
      authKey: key,
      nowIso,
    });
    engine.controlDb.auth.clearAuthFailures({
      purpose: 'ACTIVATE',
      accountId: user.user_id,
      verifiedNonLoopbackIp: peerIp,
    });
    appendSetCookie(c, formatCookie(c, AUTH_FLOW_COOKIE_NAME, '', 0));

    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: user.user_id,
      actor_client_id: 'admin-ui',
      action: 'MFA_BOUND',
      target_ids: [user.user_id],
      result: 'OK:INITIAL_ACTIVATE',
    });

    if (prefersHtml(c)) {
      return c.html(
        renderRecoveryCodesOncePage({
          title: '账号激活与 MFA 绑定完成',
          subtitle: `${user.user_id} · 请立即保存 10 个一次性恢复码`,
          codes: confirmed.recoveryCodes,
          nextUrl: '/login',
          nextLabel: '前往登录控制台',
        }),
      );
    }
    return c.json({
      status: 'ACTIVATED_WITH_MFA',
      user_id: user.user_id,
      recovery_codes: confirmed.recoveryCodes,
    });
  });

  app.post('/activate/skip-mfa', async (c) => {
    setNoStoreHeaders(c);
    const nowDate = engine.currentTime();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const body = await readJsonOrFormBody(c).catch(() => ({} as Record<string, unknown>));
    const rawFlowToken =
      (typeof body['flow_token'] === 'string' && body['flow_token'].trim()) ||
      parseCookie(c.req.header('cookie'), AUTH_FLOW_COOKIE_NAME) ||
      '';
    const flow = engine.controlDb.auth.getValidWebAuthFlow(rawFlowToken, 'ACTIVATE_BIND', nowMs);
    if (!flow) {
      if (prefersHtml(c)) return c.redirect('/activate?err=受限绑定流程已过期', 303);
      return c.json({ error: 'Invalid or expired activation flow' }, 401);
    }

    try {
      engine.controlDb.auth.skipInitialMemberMfa(flow.user_id, flow.flow_id, nowIso);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '不允许跳过验证器绑定';
      if (prefersHtml(c)) return c.redirect(`/activate/bind?err=${encodeURIComponent(msg)}`, 303);
      return c.json({ error: msg }, 403);
    }

    appendSetCookie(c, formatCookie(c, AUTH_FLOW_COOKIE_NAME, '', 0));
    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: flow.user_id,
      actor_client_id: 'admin-ui',
      action: 'ACCOUNT_ACTIVATED',
      target_ids: [flow.user_id],
      result: 'OK:SKIPPED_MFA_MEMBER',
    });

    if (prefersHtml(c)) return c.redirect('/login?msg=账号已激活，可随时在个人设置中启用验证器', 303);
    return c.json({ status: 'ACTIVATED_WITHOUT_MFA', user_id: flow.user_id });
  });
}
