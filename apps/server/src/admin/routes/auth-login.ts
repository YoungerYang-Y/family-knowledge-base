import type { FkbCoreEngine } from '@fkb/core';
import { decryptTotpSecret } from '@fkb/crypto';
import {
  hasConfirmedPersonalTotp,
  isEffectiveAdminRow,
  LOGIN_TOTP_FLOW_TTL_MS,
  TRUSTED_DEVICE_TTL_MS,
  WEB_SESSION_TTL_MS,
} from '@fkb/storage';
import type { Hono } from 'hono';
import { parseCookie, prefersHtml, readJsonOrFormBody } from '../helpers.js';
import {
  renderLoginStep1Page,
  renderLoginTotpPage,
  renderRecoveryCodesOncePage,
} from '../ui/auth-pages.js';
import {
  appendSetCookie,
  AUTH_FLOW_COOKIE_NAME,
  formatCookie,
  sanitizeUserAgentLabel,
  SESSION_COOKIE_NAME,
  setNoStoreHeaders,
  TRUSTED_DEVICE_COOKIE_NAME,
  verifyAdminPassphrase,
  type AdminAuthTools,
} from './auth-shared.js';

/** 挂载两步登录（/login、/login/totp）与退出登录（/logout）路由。 */
export function registerAuthLoginRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
): void {
  app.get('/login', (c) => {
    setNoStoreHeaders(c);
    const restricted = engine.controlDb.auth.isManagementRestricted();
    const drState = engine.controlDb.getState('dr_state');
    const restrictedReason = drState?.startsWith('PREPARING:')
      ? '灾难恢复清理未完成，请先在服务器本地重新完成 dr-prepare 清理。'
      : drState?.startsWith('RESTRICTED:')
        ? '控制库快照回退恢复进行中，请逐人核实账号后由管理员在 L2 锁定态完成双因素登录。'
        : undefined;
    return c.html(
      renderLoginStep1Page({
        error: c.req.query('err'),
        info: c.req.query('msg'),
        restricted,
        restrictedReason,
      }),
    );
  });

  app.post('/login', async (c) => {
    setNoStoreHeaders(c);
    const nowDate = engine.currentTime();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const peerIp = authTools.getVerifiedNonLoopbackIp(c);
    const body = await readJsonOrFormBody(c);
    const userId = typeof body['user_id'] === 'string' ? body['user_id'].trim() : '';
    const passphrase = typeof body['passphrase'] === 'string' ? body['passphrase'] : '';

    if (!userId || !passphrase) {
      if (prefersHtml(c)) return c.redirect('/login?err=请填写用户 ID 与个人密码', 303);
      return c.json({ error: 'user_id and passphrase are required' }, 401);
    }

    if (
      engine.controlDb.auth.isRateLimited({
        purpose: 'LOGIN',
        accountId: userId,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      })
    ) {
      if (prefersHtml(c)) return c.redirect('/login?err=连续失败次数过多，该账号登录已暂停 15 分钟', 303);
      return c.json({ error: 'Account or source temporarily rate-limited for 15 minutes' }, 429);
    }

    const drState = engine.controlDb.getState('dr_state');
    if (drState?.startsWith('PREPARING:')) {
      if (prefersHtml(c)) return c.redirect('/login?err=灾难恢复清理未完成，管理面处于受限状态', 303);
      return c.json({ error: 'Disaster recovery cleanup incomplete; management console restricted' }, 403);
    }

    const user = engine.controlDb.getUser(userId);
    const failLogin = (reason: string) => {
      engine.controlDb.auth.recordAuthFailure({
        purpose: 'LOGIN',
        accountId: userId,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      });
      engine.auditStore.append({
        timestamp: nowIso,
        actor_user_id: userId,
        actor_client_id: 'admin-ui',
        action: 'ADMIN_LOGIN_FAILED',
        target_ids: [userId],
        result: reason,
      });
      if (prefersHtml(c)) return c.redirect('/login?err=用户 ID 或个人密码无效，或账号尚未完成激活', 303);
      return c.json({ error: 'Invalid credentials or account not active' }, 401);
    };

    if (!user || user.status !== 'ACTIVE' || user.web_state !== 'ACTIVE' || !user.admin_password_hash) {
      return failLogin('USER_NOT_ACTIVE_OR_UNPROVISIONED');
    }

    // 受限模式（引导/迁移/灾备）下仅有效管理员可执行双因素登录，且 L2 密钥环必须保持 LOCKED（v1.6 §5）
    if (engine.controlDb.auth.isManagementRestricted()) {
      if (!isEffectiveAdminRow(user)) {
        if (prefersHtml(c)) {
          return c.redirect('/login?err=管理面处于受限模式，须先由有效管理员完成双因素登录', 303);
        }
        return c.json({ error: 'Management console restricted until an effective admin logs in with 2FA' }, 403);
      }
      if (engine.keyring.isUnlocked) {
        if (prefersHtml(c)) {
          return c.redirect('/login?err=受限初始化、迁移或灾难恢复模式下，管理员须在 L2 密钥环锁定状态下完成双因素登录', 303);
        }
        return c.json(
          { error: 'Restricted mode lift requires admin 2FA login while L2 keyring is LOCKED' },
          403,
        );
      }
    }

    if (!verifyAdminPassphrase(passphrase, user.admin_password_hash)) {
      return failLogin('INVALID_PASSWORD');
    }

    const isAdmin = user.role === 'admin';
    if (isAdmin && !hasConfirmedPersonalTotp(user)) {
      return failLogin('ADMIN_MISSING_PERSONAL_TOTP');
    }

    const mfaBound = hasConfirmedPersonalTotp(user);
    const trustedCookie = parseCookie(c.req.header('cookie'), TRUSTED_DEVICE_COOKIE_NAME);
    const trustedDevice =
      !isAdmin && mfaBound
        ? engine.controlDb.auth.verifyTrustedDeviceForMember(user.user_id, trustedCookie, nowMs)
        : null;

    const needsTotpStep = isAdmin || (mfaBound && !trustedDevice);

    if (needsTotpStep) {
      // 独立认证密钥缺失或错配时立即 fail-closed，严禁降级为单因素免验
      try {
        const key = authTools.authKey.requireKey(false, nowIso);
        decryptTotpSecret(key, user.user_id, user.totp_secret_enc!);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '独立认证密钥不可用';
        if (prefersHtml(c)) return c.redirect(`/login?err=${encodeURIComponent(msg)}`, 303);
        return c.json({ error: msg }, 503);
      }

      // 关键约束（v1.6 §5）：第一步密码验证通过绝不清零 LOGIN 失败计数
      const flow = engine.controlDb.auth.createWebAuthFlow({
        userId: user.user_id,
        purpose: 'LOGIN_TOTP',
        ttlMs: LOGIN_TOTP_FLOW_TTL_MS,
        nowIso,
      });
      appendSetCookie(c, formatCookie(c, AUTH_FLOW_COOKIE_NAME, flow.rawToken, LOGIN_TOTP_FLOW_TTL_MS / 1000));
      if (prefersHtml(c)) return c.redirect('/login/totp', 303);
      return c.json({
        status: 'MFA_REQUIRED',
        user_id: user.user_id,
        flow_token: flow.rawToken,
        expires_at: flow.expiresAt,
      });
    }

    // 立即完成登录（未绑定 MFA 的普通成员，或命中有效 30 天可信设备的成员）
    engine.controlDb.auth.clearAuthFailures({
      purpose: 'LOGIN',
      accountId: user.user_id,
      verifiedNonLoopbackIp: peerIp,
    });
    const session = engine.controlDb.auth.createWebSession({
      userId: user.user_id,
      userAgentLabel: sanitizeUserAgentLabel(c.req.header('user-agent')),
      nowIso,
    });
    appendSetCookie(c, formatCookie(c, SESSION_COOKIE_NAME, session.rawToken, WEB_SESSION_TTL_MS / 1000));
    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: user.user_id,
      actor_client_id: 'admin-ui',
      action: 'ADMIN_LOGIN_SUCCESS',
      target_ids: [user.user_id],
      result: trustedDevice ? 'OK:TRUSTED_DEVICE' : 'OK:PASSWORD_ONLY_MEMBER',
    });
    if (prefersHtml(c)) return c.redirect('/', 303);
    return c.json({
      status: 'LOGGED_IN',
      user_id: user.user_id,
      role: user.role,
      session_id: session.sessionId,
      trusted_device_used: Boolean(trustedDevice),
    });
  });

  app.get('/login/totp', (c) => {
    setNoStoreHeaders(c);
    const flowToken = parseCookie(c.req.header('cookie'), AUTH_FLOW_COOKIE_NAME);
    const flow = engine.controlDb.auth.getValidWebAuthFlow(
      flowToken,
      'LOGIN_TOTP',
      engine.currentTime().getTime(),
    );
    if (!flow) {
      return c.redirect('/login?err=验证会话已过期，请重新输入用户 ID 和密码', 303);
    }
    const user = engine.controlDb.getUser(flow.user_id);
    if (!user || user.status !== 'ACTIVE' || user.web_state !== 'ACTIVE') {
      return c.redirect('/login?err=账号状态不可用', 303);
    }
    return c.html(
      renderLoginTotpPage({
        userId: user.user_id,
        canTrustDevice: user.role === 'member',
        error: c.req.query('err'),
      }),
    );
  });

  app.post('/login/totp', async (c) => {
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
    const wantTrustDevice =
      body['trust_device'] === true ||
      body['trust_device'] === 'true' ||
      body['trust_device'] === 'on' ||
      body['trust_device'] === '1';

    const flow = engine.controlDb.auth.getValidWebAuthFlow(rawFlowToken, 'LOGIN_TOTP', nowMs);
    if (!flow) {
      if (prefersHtml(c)) return c.redirect('/login?err=第二步验证凭据无效或已过期，请重新登录', 303);
      return c.json({ error: 'Invalid or expired MFA challenge' }, 401);
    }

    const user = engine.controlDb.getUser(flow.user_id);
    if (!user || user.status !== 'ACTIVE' || user.web_state !== 'ACTIVE') {
      if (prefersHtml(c)) return c.redirect('/login?err=账号不可用', 303);
      return c.json({ error: 'Account unavailable' }, 401);
    }

    if (engine.controlDb.auth.isManagementRestricted()) {
      if (!isEffectiveAdminRow(user)) {
        if (prefersHtml(c)) {
          return c.redirect('/login?err=管理面处于受限模式，须先由有效管理员完成双因素登录', 303);
        }
        return c.json({ error: 'Management console restricted until an effective admin logs in with 2FA' }, 403);
      }
      if (engine.keyring.isUnlocked) {
        if (prefersHtml(c)) {
          return c.redirect('/login?err=受限初始化、迁移或灾难恢复模式下，管理员须在 L2 密钥环锁定状态下完成双因素登录', 303);
        }
        return c.json(
          { error: 'Restricted mode lift requires admin 2FA login while L2 keyring is LOCKED' },
          403,
        );
      }
    }

    const totpCheck = authTools.verifyUserPersonalTotp(c, user, totp, 'LOGIN', 'LOGIN');
    if (!totpCheck.ok) {
      if (totpCheck.status === 429) {
        engine.controlDb.auth.revokeUserLoginFlows(user.user_id, nowIso);
        appendSetCookie(c, formatCookie(c, AUTH_FLOW_COOKIE_NAME, '', 0));
      }
      engine.auditStore.append({
        timestamp: nowIso,
        actor_user_id: user.user_id,
        actor_client_id: 'admin-ui',
        action: 'ADMIN_LOGIN_FAILED',
        target_ids: [user.user_id],
        result: totpCheck.reused ? 'TOTP_STEP_REUSED' : 'INVALID_TOTP',
      });
      if (prefersHtml(c)) {
        const dest = totpCheck.status === 429 ? '/login' : '/login/totp';
        return c.redirect(`${dest}?err=${encodeURIComponent(totpCheck.error)}`, 303);
      }
      return c.json({ error: totpCheck.error }, totpCheck.status);
    }

    // 原子消费一次性 LOGIN_TOTP 中间流程凭据
    if (!engine.controlDb.auth.consumeWebAuthFlow(flow.flow_id, nowIso)) {
      if (prefersHtml(c)) return c.redirect('/login?err=验证凭据已被使用，请重新登录', 303);
      return c.json({ error: 'MFA challenge already consumed' }, 401);
    }

    // 完整登录成功后才清零 LOGIN 失败计数
    engine.controlDb.auth.clearAuthFailures({
      purpose: 'LOGIN',
      accountId: user.user_id,
      verifiedNonLoopbackIp: peerIp,
    });

    // 有效管理员在 L2 LOCKED 状态下完成 2FA 登录后，解除引导/迁移/灾备受限模式
    if (user.role === 'admin' && isEffectiveAdminRow(user) && !engine.keyring.isUnlocked) {
      engine.controlDb.auth.clearBootstrapAndDrRestriction(nowIso);
    }

    // 签发固定 8 小时有效期的服务端正式会话
    const session = engine.controlDb.auth.createWebSession({
      userId: user.user_id,
      userAgentLabel: sanitizeUserAgentLabel(c.req.header('user-agent')),
      nowIso,
    });
    appendSetCookie(c, formatCookie(c, AUTH_FLOW_COOKIE_NAME, '', 0));
    appendSetCookie(c, formatCookie(c, SESSION_COOKIE_NAME, session.rawToken, WEB_SESSION_TTL_MS / 1000));

    // 可信设备严格限定普通成员使用（管理员绝不创建或下发可信设备）
    let trustedDeviceId: string | undefined;
    let trustedDeviceExpiresAt: string | undefined;
    if (wantTrustDevice && user.role === 'member') {
      const dev = engine.controlDb.auth.createTrustedDevice({
        userId: user.user_id,
        deviceLabel: sanitizeUserAgentLabel(c.req.header('user-agent')),
        nowIso,
      });
      trustedDeviceId = dev.deviceId;
      trustedDeviceExpiresAt = dev.expiresAt;
      appendSetCookie(
        c,
        formatCookie(c, TRUSTED_DEVICE_COOKIE_NAME, dev.rawToken, TRUSTED_DEVICE_TTL_MS / 1000),
      );
    }

    // 存量明文 TOTP 迁移用户在首次动态码验证通过后一次性领取初始 10 个恢复码
    let initialRecoveryCodes: string[] | undefined;
    if (
      user.recovery_codes_pending_claim === 1 &&
      user.totp_binding_id &&
      engine.controlDb.auth.countUnusedRecoveryCodes(user.user_id) === 0
    ) {
      initialRecoveryCodes = engine.controlDb.auth.mintRecoveryCodesForActiveBinding(
        user.user_id,
        user.totp_binding_id,
        nowIso,
      );
    }

    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: user.user_id,
      actor_client_id: 'admin-ui',
      action: 'ADMIN_LOGIN_SUCCESS',
      target_ids: [user.user_id],
      result: trustedDeviceId ? 'OK:TOTP:TRUST_CREATED' : 'OK:TOTP',
    });

    if (prefersHtml(c)) {
      if (initialRecoveryCodes) {
        return c.html(
          renderRecoveryCodesOncePage({
            title: '领取初始恢复码',
            subtitle: `${user.user_id} · 存量绑定迁移首次核验完成`,
            codes: initialRecoveryCodes,
            nextUrl: '/',
            nextLabel: '我已妥善保存，进入控制台',
          }),
        );
      }
      return c.redirect('/', 303);
    }

    return c.json({
      status: 'LOGGED_IN',
      user_id: user.user_id,
      role: user.role,
      session_id: session.sessionId,
      ...(trustedDeviceId
        ? { trusted_device_id: trustedDeviceId, trusted_device_expires_at: trustedDeviceExpiresAt }
        : {}),
      ...(initialRecoveryCodes ? { recovery_codes: initialRecoveryCodes } : {}),
    });
  });

  app.post('/logout', async (c) => {
    setNoStoreHeaders(c);
    const nowIso = engine.currentTime().toISOString();
    const active = authTools.getSession(c);
    let revokeCurrentDevice = false;
    try {
      const body = await readJsonOrFormBody(c);
      revokeCurrentDevice =
        body['revoke_device'] === true ||
        body['revoke_device'] === 'true' ||
        body['revoke_device'] === 'on';
    } catch {
      // 允许退出登录请求体为空
    }
    if (active) {
      engine.controlDb.auth.revokeWebSession(active.user.user_id, active.session.session_id, nowIso);
      if (revokeCurrentDevice) {
        const devTok = parseCookie(c.req.header('cookie'), TRUSTED_DEVICE_COOKIE_NAME);
        if (devTok) {
          engine.controlDb.auth.revokeTrustedDeviceByToken(active.user.user_id, devTok, nowIso);
          appendSetCookie(c, formatCookie(c, TRUSTED_DEVICE_COOKIE_NAME, '', 0));
        }
      }
      engine.auditStore.append({
        timestamp: nowIso,
        actor_user_id: active.user.user_id,
        actor_client_id: 'admin-ui',
        action: 'ADMIN_LOGOUT',
        target_ids: [active.user.user_id],
        result: revokeCurrentDevice ? 'OK:REVOKED_DEVICE' : 'OK',
      });
    }
    appendSetCookie(c, formatCookie(c, SESSION_COOKIE_NAME, '', 0));
    appendSetCookie(c, formatCookie(c, AUTH_FLOW_COOKIE_NAME, '', 0));
    if (prefersHtml(c)) return c.redirect('/login', 303);
    return c.json({ status: 'LOGGED_OUT' });
  });
}
