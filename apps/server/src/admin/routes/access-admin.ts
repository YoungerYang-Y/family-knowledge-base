import type { FkbCoreEngine } from '@fkb/core';
import { SafeActorIdSchema, type Audience } from '@fkb/schema';
import type { Context, Hono } from 'hono';
import { generateBearerToken, hashBearerToken } from '../../auth-gateway.js';
import {
  clampInt,
  parseCommaList,
  readJsonOrFormBody,
  respondError,
  respondOrRedirect,
} from '../helpers.js';
import type { AdminAuthTools } from './auth-shared.js';

const FORBIDDEN_USER_SECRET_FIELDS = [
  'admin_passphrase',
  'admin_password_hash',
  'passphrase',
  'password',
  'totp_secret',
  'totp_secret_enc',
] as const;

/** 挂载管理员成员管理、激活/重置码签发及 MCP Bearer 凭证生命周期路由。 */
export function registerAccessAdminRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
  denyIfNotAdmin: (c: Context) => Response | null,
): void {
  app.post('/users', async (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const active = authTools.getSession(c)!;
    const nowDate = engine.currentTime();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const body = await readJsonOrFormBody(c);

    // v1.6 §2.1: 禁止通过普通成员编辑接口直接写入密码或 TOTP 密钥
    for (const field of FORBIDDEN_USER_SECRET_FIELDS) {
      const val = body[field];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        return respondError(
          c,
          {
            code: 'ERR_INVALID_ARGUMENT',
            error: `Direct write to "${field}" is forbidden; use personal activation/MFA binding flow`,
          },
          '禁止通过成员编辑接口直接写入密码或 TOTP 密钥，请签发一次性激活码交由本人设置',
          400,
        );
      }
    }

    const userId = String(body['user_id'] ?? '').trim();
    const displayName = String(body['display_name'] ?? '').trim();
    const role: 'admin' | 'member' = body['role'] === 'admin' ? 'admin' : 'member';
    const allowedWorkspaces = Array.isArray(body['allowed_workspaces'])
      ? (body['allowed_workspaces'] as unknown[]).map((v) => String(v).trim()).filter(Boolean)
      : parseCommaList(body['allowed_workspaces']);
    const arbiterId = String(body['l2_arbiter_user_id'] ?? active.user.user_id).trim();
    const openWeb =
      body['open_web'] !== false && body['open_web'] !== 'false' && body['open_web'] !== '0';

    if (!SafeActorIdSchema.safeParse(userId).success || !SafeActorIdSchema.safeParse(arbiterId).success) {
      return respondError(
        c,
        { code: 'ERR_INVALID_ARGUMENT', error: 'Invalid user or arbiter ID' },
        '用户与裁决人 ID 须为 1–64 位字母、数字、下划线或连字符',
        400,
      );
    }
    if (!displayName) {
      return respondError(
        c,
        { code: 'ERR_INVALID_ARGUMENT', error: 'display_name is required' },
        '显示名不能为空',
        400,
      );
    }

    let saved: ReturnType<typeof engine.controlDb.auth.saveUserAccountByAdmin>;
    try {
      saved = engine.controlDb.auth.saveUserAccountByAdmin({
        userId,
        displayName,
        role,
        allowedWorkspaces,
        l2ArbiterUserId: arbiterId,
        openWebForNewMember: openWeb,
        nowIso,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('ERR_LAST_ADMIN_PROTECTED')) {
        return respondError(c, { code: 'ERR_LAST_ADMIN_PROTECTED', error: msg }, msg, 409);
      }
      throw err;
    }

    let activationCode: string | undefined;
    let activationExpiresAt: string | undefined;
    let secretFlashId: string | undefined;

    // 新建且开启 Web 开通的普通成员自动签发 24 小时一次性激活码
    if (saved.created && role === 'member' && openWeb) {
      const issued = engine.controlDb.auth.issueWebAuthCode({
        userId,
        purpose: 'ACTIVATE',
        issuedBy: active.user.user_id,
        nowIso,
      });
      activationCode = issued.rawCode;
      activationExpiresAt = issued.expiresAt;
      secretFlashId = authTools.flashStore.put(
        active.session.session_id,
        { kind: 'activation_code', userId, code: issued.rawCode, expiresAt: issued.expiresAt },
        nowMs,
      );
      engine.auditStore.append({
        timestamp: nowIso,
        actor_user_id: active.user.user_id,
        actor_client_id: 'admin-ui',
        action: 'AUTH_CODE_ISSUED',
        target_ids: [userId],
        result: 'OK:ACTIVATE:MEMBER',
      });
    }

    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: active.user.user_id,
      actor_client_id: 'admin-ui',
      action: 'USER_SAVED',
      target_ids: [userId],
      result: saved.created
        ? `CREATED:${role}`
        : saved.roleChanged
          ? `ROLE_CHANGED:${role}`
          : `UPDATED:${role}`,
    });

    return respondOrRedirect(
      c,
      {
        status: 'SAVED',
        user_id: userId,
        role: saved.user.role,
        web_state: saved.user.web_state,
        ...(activationCode
          ? { activation_code: activationCode, activation_expires_at: activationExpiresAt }
          : {}),
      },
      `成员 ${userId} (${displayName}) 已保存`,
      201,
      secretFlashId ? { secret_flash: secretFlashId } : undefined,
    );
  });

  app.post('/users/:userId/activation-code', (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const active = authTools.getSession(c)!;
    const targetUserId = c.req.param('userId');
    const target = engine.controlDb.getUser(targetUserId);
    if (!target) {
      return respondError(c, { error: 'User not found' }, '成员不存在', 404);
    }
    if (target.role !== 'member') {
      return respondError(
        c,
        { error: 'Admin activation codes must be issued via local server CLI' },
        '管理员账号激活码须由服务器本地 CLI 签发，禁止通过 Web 签发',
        403,
      );
    }
    if (target.status !== 'ACTIVE') {
      return respondError(c, { error: 'User is disabled' }, '停用账号禁止签发激活码', 400);
    }
    if (target.web_state === 'ACTIVE') {
      return respondError(c, { error: 'User already activated' }, '该成员已完成激活，无需重复签发激活码', 400);
    }
    if (target.web_state === 'DR_UNVERIFIED') {
      return respondError(
        c,
        {
          code: 'ERR_DR_UNVERIFIED',
          error: 'User is in DR_UNVERIFIED state; complete offline CLI dr-allow-reconfirm and /recover verification',
        },
        '该成员处于灾备待核实状态，请先经服务器 CLI 执行 dr-allow-reconfirm 后由本人前往 /recover 完成重验',
        400,
      );
    }
    const nowDate = engine.currentTime();
    const nowIso = nowDate.toISOString();
    const issued = engine.controlDb.auth.issueWebAuthCode({
      userId: targetUserId,
      purpose: 'ACTIVATE',
      issuedBy: active.user.user_id,
      nowIso,
    });
    const flashId = authTools.flashStore.put(
      active.session.session_id,
      { kind: 'activation_code', userId: targetUserId, code: issued.rawCode, expiresAt: issued.expiresAt },
      nowDate.getTime(),
    );
    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: active.user.user_id,
      actor_client_id: 'admin-ui',
      action: 'AUTH_CODE_ISSUED',
      target_ids: [targetUserId],
      result: 'OK:ACTIVATE:MEMBER',
    });
    return respondOrRedirect(
      c,
      {
        status: 'ISSUED',
        user_id: targetUserId,
        activation_code: issued.rawCode,
        expires_at: issued.expiresAt,
      },
      `已为成员 ${targetUserId} 签发新激活码（旧码与旧绑定流程已作废）`,
      201,
      { secret_flash: flashId },
    );
  });

  app.post('/users/:userId/reset-code', (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const active = authTools.getSession(c)!;
    const targetUserId = c.req.param('userId');
    const target = engine.controlDb.getUser(targetUserId);
    if (!target) {
      return respondError(c, { error: 'User not found' }, '成员不存在', 404);
    }
    if (target.role !== 'member') {
      return respondError(
        c,
        { error: 'Admin password reset codes must be issued via local server CLI' },
        '管理员密码重置码须由服务器本地 CLI 签发，禁止通过 Web 签发',
        403,
      );
    }
    if (target.status !== 'ACTIVE' || target.web_state !== 'ACTIVE') {
      return respondError(c, { error: 'User is not active' }, '仅已激活且启用的成员可签发密码重置码', 400);
    }
    const nowDate = engine.currentTime();
    const nowIso = nowDate.toISOString();
    const issued = engine.controlDb.auth.issueWebAuthCode({
      userId: targetUserId,
      purpose: 'RESET_PASSWORD',
      issuedBy: active.user.user_id,
      nowIso,
    });
    const flashId = authTools.flashStore.put(
      active.session.session_id,
      { kind: 'reset_code', userId: targetUserId, code: issued.rawCode, expiresAt: issued.expiresAt },
      nowDate.getTime(),
    );
    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: active.user.user_id,
      actor_client_id: 'admin-ui',
      action: 'AUTH_CODE_ISSUED',
      target_ids: [targetUserId],
      result: 'OK:RESET_PASSWORD:MEMBER',
    });
    return respondOrRedirect(
      c,
      {
        status: 'ISSUED',
        user_id: targetUserId,
        reset_code: issued.rawCode,
        expires_at: issued.expiresAt,
      },
      `已为成员 ${targetUserId} 签发 30 分钟密码重置码`,
      201,
      { secret_flash: flashId },
    );
  });

  app.post('/users/:userId/status', async (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const actorUser = authTools.getSessionUser(c)!;
    const userId = c.req.param('userId');
    const body = await readJsonOrFormBody(c);
    const nextStatus = body['status'] === 'DISABLED' ? 'DISABLED' : 'ACTIVE';
    const nowIso = engine.currentTime().toISOString();

    let updated;
    try {
      updated = engine.controlDb.auth.changeUserStatusByAdmin(userId, nextStatus, nowIso);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('ERR_LAST_ADMIN_PROTECTED')) {
        return respondError(c, { code: 'ERR_LAST_ADMIN_PROTECTED', error: msg }, msg, 409);
      }
      throw err;
    }

    if (!updated) {
      return respondError(c, { error: 'User not found' }, '成员不存在', 404);
    }
    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: actorUser.user_id,
      actor_client_id: 'admin-ui',
      action: 'USER_STATUS_CHANGED',
      target_ids: [userId],
      result: `OK:${nextStatus}`,
    });
    return respondOrRedirect(
      c,
      { user_id: userId, status: nextStatus },
      `成员 ${userId} 状态已切换为 ${nextStatus}`,
    );
  });

  app.post('/credentials', async (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const active = authTools.getSession(c)!;
    const isJson = (c.req.header('content-type') ?? '').includes('application/json');
    let clientId: string;
    let userId: string;
    let label: string;
    let allowedAudiences: Audience[];
    let workspaceWhitelist: string[] | null;
    let canCurate: boolean;
    let rateLimitRpm = 60;
    let dailyWriteQuota = 300;

    if (isJson) {
      const body = await c.req.json<{
        client_id: string;
        user_id: string;
        label: string;
        allowed_audiences: Audience[];
        workspace_whitelist?: string[] | null;
        can_curate?: boolean;
        rate_limit_rpm?: number;
        daily_write_quota?: number;
      }>();
      clientId = body.client_id;
      userId = body.user_id;
      label = body.label;
      allowedAudiences = body.allowed_audiences;
      workspaceWhitelist = body.workspace_whitelist ?? null;
      canCurate = Boolean(body.can_curate);
      rateLimitRpm = body.rate_limit_rpm ?? 60;
      dailyWriteQuota = body.daily_write_quota ?? 300;
    } else {
      const b = await c.req.parseBody({ all: true });
      const pickFirst = (v: unknown): string => (Array.isArray(v) ? String(v[0] ?? '') : String(v ?? ''));
      const pickList = (v: unknown): string[] => {
        const items = Array.isArray(v) ? v : v !== undefined ? [v] : [];
        return items
          .flatMap((item) => String(item).split(','))
          .map((s) => s.trim())
          .filter(Boolean);
      };
      clientId = pickFirst(b['client_id']).trim();
      userId = pickFirst(b['user_id']).trim();
      label = pickFirst(b['label']).trim();
      const validAudiences = new Set<Audience>(['private', 'family', 'workspace']);
      allowedAudiences = pickList(b['allowed_audiences']).filter((a): a is Audience =>
        validAudiences.has(a as Audience),
      );
      if (allowedAudiences.length === 0) {
        return respondError(
          c,
          { error: 'At least one allowed audience is required' },
          '请至少勾选一个允许访问的空间',
          400,
        );
      }
      const wlList = pickList(b['workspace_whitelist']);
      workspaceWhitelist = wlList.length > 0 ? wlList : null;
      canCurate = pickFirst(b['can_curate']) === 'true';
      rateLimitRpm = clampInt(pickFirst(b['rate_limit_rpm']), 60, 1, 600);
      dailyWriteQuota = clampInt(pickFirst(b['daily_write_quota']), 300, 1, 10000);
    }

    const nowDate = engine.currentTime();
    const rawToken = generateBearerToken();
    engine.controlDb.upsertClientCredential({
      client_id: clientId,
      user_id: userId,
      label,
      auth_type: 'bearer',
      secret_hash: hashBearerToken(rawToken),
      allowed_audiences_json: JSON.stringify(allowedAudiences),
      workspace_whitelist_json: workspaceWhitelist === null ? null : JSON.stringify(workspaceWhitelist),
      can_curate: canCurate ? 1 : 0,
      rate_limit_rpm: rateLimitRpm,
      daily_write_quota: dailyWriteQuota,
      revoked_at: null,
      created_at: nowDate.toISOString(),
    });
    const flashId = authTools.flashStore.put(
      active.session.session_id,
      { kind: 'bearer_token', clientId, token: rawToken },
      nowDate.getTime(),
    );
    return respondOrRedirect(
      c,
      { client_id: clientId, bearer_token: rawToken },
      `凭证 ${clientId} 已签发`,
      201,
      { secret_flash: flashId },
    );
  });

  app.post('/credentials/:clientId/rotate', (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const active = authTools.getSession(c)!;
    const clientId = c.req.param('clientId');
    const existing = engine.controlDb.getClientCredential(clientId);
    if (!existing) {
      return respondError(c, { error: 'Credential not found' }, '凭证不存在', 404);
    }
    const rawToken = generateBearerToken();
    engine.controlDb.rotateClientCredentialSecret(clientId, hashBearerToken(rawToken));
    const flashId = authTools.flashStore.put(
      active.session.session_id,
      { kind: 'bearer_token', clientId, token: rawToken },
      engine.currentTime().getTime(),
    );
    return respondOrRedirect(
      c,
      { client_id: clientId, bearer_token: rawToken },
      `凭证 ${clientId} 已轮换并重新启用`,
      200,
      { secret_flash: flashId },
    );
  });

  app.post('/credentials/:clientId/revoke', (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const clientId = c.req.param('clientId');
    engine.controlDb.revokeClientCredential(clientId, engine.currentTime().toISOString());
    return respondOrRedirect(
      c,
      { status: 'REVOKED', client_id: clientId },
      `凭证 ${clientId} 已吊销`,
    );
  });
}
