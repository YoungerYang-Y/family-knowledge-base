import type { FkbCoreEngine } from '@fkb/core';
import { SafeActorIdSchema } from '@fkb/schema';
import type { TicketReassignmentRecord } from '@fkb/storage';
import type { Context, Hono } from 'hono';
import {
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

function auditTicketReassignments(
  engine: FkbCoreEngine,
  actorUserId: string,
  nowIso: string,
  reassigned: TicketReassignmentRecord[],
): void {
  for (const rec of reassigned) {
    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: actorUserId,
      actor_client_id: 'admin-ui',
      action: 'TICKET_REASSIGNED',
      target_ids: [rec.ticket_id],
      result: `REASSIGNED:${rec.old_arbiter_user_id}->${rec.new_arbiter_user_id}`,
    });
  }
}

/** 挂载管理员成员管理、激活/重置码签发、停启用与裁决交接/修复路由。 */
export function registerAccessUserRoutes(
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
    const replacementArbiterIdRaw = String(body['replacement_arbiter_user_id'] ?? '').trim();
    const replacementArbiterUserId = replacementArbiterIdRaw || undefined;
    const openWeb =
      body['open_web'] !== false && body['open_web'] !== 'false' && body['open_web'] !== '0';

    if (
      !SafeActorIdSchema.safeParse(userId).success ||
      !SafeActorIdSchema.safeParse(arbiterId).success ||
      (replacementArbiterUserId && !SafeActorIdSchema.safeParse(replacementArbiterUserId).success)
    ) {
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
        replacementArbiterUserId,
        openWebForNewMember: openWeb,
        nowIso,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('ERR_LAST_ADMIN_PROTECTED')) {
        return respondError(c, { code: 'ERR_LAST_ADMIN_PROTECTED', error: msg }, msg, 409);
      }
      if (msg.includes('ERR_ARBITER_HANDOVER_REQUIRED')) {
        return respondError(c, { code: 'ERR_ARBITER_HANDOVER_REQUIRED', error: msg }, msg, 409);
      }
      if (msg.includes('ERR_ARBITER_INVALID')) {
        return respondError(c, { code: 'ERR_ARBITER_INVALID', error: msg }, msg, 400);
      }
      throw err;
    }

    auditTicketReassignments(engine, active.user.user_id, nowIso, saved.reassignedTickets);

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
        reassigned_ticket_ids: saved.reassignedTickets.map((t) => t.ticket_id),
        ...(activationCode
          ? { activation_code: activationCode, activation_expires_at: activationExpiresAt }
          : {}),
      },
      `成员 ${userId} (${displayName}) 已保存`,
      201,
      secretFlashId ? { secret_flash: secretFlashId } : undefined,
    );
  });

  app.post('/users/:userId/repair-arbiter', async (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const actorUser = authTools.getSessionUser(c)!;
    const targetUserId = c.req.param('userId');
    const body = await readJsonOrFormBody(c);
    const arbiterId = String(body['l2_arbiter_user_id'] ?? body['arbiter_user_id'] ?? '').trim();
    if (!SafeActorIdSchema.safeParse(arbiterId).success) {
      return respondError(
        c,
        { code: 'ERR_INVALID_ARGUMENT', error: 'Invalid l2_arbiter_user_id' },
        '请选择有效的接任管理员 ID',
        400,
      );
    }

    const nowIso = engine.currentTime().toISOString();
    let repaired: ReturnType<typeof engine.controlDb.auth.repairMemberArbiterBinding>;
    try {
      repaired = engine.controlDb.auth.repairMemberArbiterBinding(targetUserId, arbiterId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('ERR_NOT_FOUND')) {
        return respondError(c, { code: 'ERR_NOT_FOUND', error: msg }, '成员不存在', 404);
      }
      if (msg.includes('ERR_ARBITER_INVALID')) {
        return respondError(c, { code: 'ERR_ARBITER_INVALID', error: msg }, msg, 400);
      }
      throw err;
    }

    auditTicketReassignments(engine, actorUser.user_id, nowIso, repaired.reassignedTickets);
    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: actorUser.user_id,
      actor_client_id: 'admin-ui',
      action: 'USER_ARBITER_REPAIRED',
      target_ids: [targetUserId],
      result: `OK:arbiter=${arbiterId}:tickets=${repaired.reassignedTickets.length}`,
    });

    return respondOrRedirect(
      c,
      {
        status: 'REPAIRED',
        user_id: targetUserId,
        l2_arbiter_user_id: repaired.user.l2_arbiter_user_id,
        reassigned_ticket_ids: repaired.reassignedTickets.map((t) => t.ticket_id),
      },
      `已将成员 ${targetUserId} 的裁决人修复为 ${arbiterId}（迁移 ${repaired.reassignedTickets.length} 张待批票据）`,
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
    const replacementRaw = String(body['replacement_arbiter_user_id'] ?? '').trim();
    const replacementArbiterUserId = replacementRaw || undefined;
    if (replacementArbiterUserId && !SafeActorIdSchema.safeParse(replacementArbiterUserId).success) {
      return respondError(
        c,
        { code: 'ERR_INVALID_ARGUMENT', error: 'Invalid replacement_arbiter_user_id' },
        '接任裁决人 ID 格式非法',
        400,
      );
    }

    const nowIso = engine.currentTime().toISOString();
    let updated: ReturnType<typeof engine.controlDb.auth.changeUserStatusWithHandoverByAdmin>;
    try {
      updated = engine.controlDb.auth.changeUserStatusWithHandoverByAdmin(
        userId,
        nextStatus,
        nowIso,
        { replacementArbiterUserId },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('ERR_LAST_ADMIN_PROTECTED')) {
        return respondError(c, { code: 'ERR_LAST_ADMIN_PROTECTED', error: msg }, msg, 409);
      }
      if (msg.includes('ERR_ARBITER_HANDOVER_REQUIRED')) {
        return respondError(c, { code: 'ERR_ARBITER_HANDOVER_REQUIRED', error: msg }, msg, 409);
      }
      if (msg.includes('ERR_ARBITER_INVALID')) {
        return respondError(c, { code: 'ERR_ARBITER_INVALID', error: msg }, msg, 400);
      }
      throw err;
    }

    if (!updated) {
      return respondError(c, { error: 'User not found' }, '成员不存在', 404);
    }
    auditTicketReassignments(engine, actorUser.user_id, nowIso, updated.reassignedTickets);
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
      {
        user_id: userId,
        status: nextStatus,
        reassigned_ticket_ids: updated.reassignedTickets.map((t) => t.ticket_id),
      },
      `成员 ${userId} 状态已切换为 ${nextStatus}`,
    );
  });
}
