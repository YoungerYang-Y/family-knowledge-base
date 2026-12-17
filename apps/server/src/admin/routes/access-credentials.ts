import type { FkbCoreEngine } from '@fkb/core';
import { FkbError, type Audience } from '@fkb/schema';
import type { Context, Hono } from 'hono';
import { generateBearerToken, hashBearerToken } from '../../auth-gateway.js';
import {
  clampInt,
  respondError,
  respondFkbError,
  respondOrRedirect,
} from '../helpers.js';
import type { AdminAuthTools } from './auth-shared.js';

function parseFormLastBool(raw: unknown): boolean | null {
  const val = Array.isArray(raw) ? raw[raw.length - 1] : raw;
  const text = String(val ?? '').trim().toLowerCase();
  if (text === '1' || text === 'true' || text === 'on') return true;
  if (text === '0' || text === 'false' || text === '') return false;
  return null;
}

/** 挂载 MCP Bearer 凭证签发、三能力位热编辑、轮换与吊销路由。 */
export function registerAccessCredentialRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
  denyIfNotAdmin: (c: Context) => Response | null,
): void {
  app.post('/credentials', async (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const active = authTools.getSession(c)!;
    const isJson = (c.req.header('content-type') ?? '').toLowerCase().includes('application/json');
    let clientId: string;
    let userId: string;
    let label: string;
    let allowedAudiences: Audience[];
    let workspaceWhitelist: string[] | null;
    let canCurate = false;
    let canArbitrate = false;
    let canReadL2 = false;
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
        can_arbitrate?: boolean;
        can_read_l2?: boolean;
        rate_limit_rpm?: number;
        daily_write_quota?: number;
      }>();
      clientId = String(body.client_id ?? '').trim();
      userId = String(body.user_id ?? '').trim();
      label = String(body.label ?? '').trim();
      allowedAudiences = Array.isArray(body.allowed_audiences) ? body.allowed_audiences : [];
      workspaceWhitelist = body.workspace_whitelist ?? null;
      canCurate = Boolean(body.can_curate);
      canArbitrate = Boolean(body.can_arbitrate);
      canReadL2 = Boolean(body.can_read_l2);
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
      const curateVal = b['can_curate'] !== undefined ? parseFormLastBool(b['can_curate']) : false;
      const arbVal = b['can_arbitrate'] !== undefined ? parseFormLastBool(b['can_arbitrate']) : false;
      const l2Val = b['can_read_l2'] !== undefined ? parseFormLastBool(b['can_read_l2']) : false;
      if (curateVal === null || arbVal === null || l2Val === null) {
        return respondError(
          c,
          { code: 'ERR_INVALID_ARGUMENT', error: 'Invalid boolean capability flag' },
          '能力开关参数非法',
          400,
        );
      }
      canCurate = curateVal;
      canArbitrate = arbVal;
      canReadL2 = l2Val;
      rateLimitRpm = clampInt(pickFirst(b['rate_limit_rpm']), 60, 1, 600);
      dailyWriteQuota = clampInt(pickFirst(b['daily_write_quota']), 300, 1, 10000);
    }

    if (!clientId || !userId || !label) {
      return respondError(
        c,
        { code: 'ERR_INVALID_ARGUMENT', error: 'client_id, user_id and label are required' },
        'client_id、user_id 与名称不能为空',
        400,
      );
    }
    if (!/^[A-Za-z0-9_-]{3,48}$/.test(clientId)) {
      return respondError(
        c,
        { code: 'ERR_INVALID_ARGUMENT', error: 'client_id must match /^[A-Za-z0-9_-]{3,48}$/' },
        'client_id 仅允许 3–48 位字母、数字、下划线或连字符',
        400,
      );
    }

    const targetUser = engine.controlDb.getUser(userId);
    if (!targetUser) {
      return respondError(
        c,
        { code: 'ERR_NOT_FOUND', error: `User "${userId}" not found` },
        `绑定成员 ${userId} 不存在`,
        404,
      );
    }

    const existingCred = engine.controlDb.getClientCredential(clientId);
    if (existingCred && existingCred.user_id !== userId) {
      return respondError(
        c,
        {
          code: 'ERR_OPTIMISTIC_LOCK_CONFLICT',
          error: `Credential "${clientId}" already belongs to another user`,
        },
        `凭证 ID "${clientId}" 已被其他成员占用，请更换 Client ID`,
        409,
      );
    }

    if (targetUser.role !== 'admin' && (canArbitrate || canReadL2)) {
      return respondError(
        c,
        {
          code: 'ERR_INVALID_ARGUMENT',
          error: 'can_arbitrate and can_read_l2 are restricted to admin accounts',
        },
        '仅管理员账号的凭证可开启审批权（can_arbitrate）或常驻 L2 读取权（can_read_l2）',
        400,
      );
    }

    const nowDate = engine.currentTime();
    const rawToken = generateBearerToken();
    try {
      engine.controlDb.upsertClientCredential({
        client_id: clientId,
        user_id: userId,
        label,
        auth_type: 'bearer',
        secret_hash: hashBearerToken(rawToken),
        allowed_audiences_json: JSON.stringify(allowedAudiences),
        workspace_whitelist_json: workspaceWhitelist === null ? null : JSON.stringify(workspaceWhitelist),
        can_curate: canCurate ? 1 : 0,
        can_arbitrate: canArbitrate ? 1 : 0,
        can_read_l2: canReadL2 ? 1 : 0,
        rate_limit_rpm: rateLimitRpm,
        daily_write_quota: dailyWriteQuota,
        revoked_at: null,
        created_at: nowDate.toISOString(),
      });
    } catch (err) {
      if (err instanceof FkbError) return respondFkbError(c, err);
      throw err;
    }

    const flashId = authTools.flashStore.put(
      active.session.session_id,
      { kind: 'bearer_token', clientId, token: rawToken },
      nowDate.getTime(),
    );
    return respondOrRedirect(
      c,
      {
        client_id: clientId,
        bearer_token: rawToken,
        can_curate: canCurate,
        can_arbitrate: canArbitrate,
        can_read_l2: canReadL2,
      },
      `凭证 ${clientId} 已签发`,
      201,
      { secret_flash: flashId },
    );
  });

  app.post('/credentials/:clientId/permissions', async (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const active = authTools.getSession(c)!;
    const clientId = c.req.param('clientId');
    const existing = engine.controlDb.getClientCredential(clientId);
    if (!existing) {
      return respondError(c, { code: 'ERR_NOT_FOUND', error: 'Credential not found' }, '凭证不存在', 404);
    }
    if (existing.revoked_at !== null) {
      return respondError(
        c,
        { code: 'ERR_INVALID_ARGUMENT', error: 'Cannot update permissions of a revoked credential' },
        '已吊销凭证禁止编辑权限开关',
        400,
      );
    }

    const isJson = (c.req.header('content-type') ?? '').toLowerCase().includes('application/json');
    const perms: { can_curate?: boolean; can_arbitrate?: boolean; can_read_l2?: boolean } = {};

    if (isJson) {
      let body: Record<string, unknown>;
      try {
        const parsed = await c.req.json();
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return respondError(c, { code: 'ERR_INVALID_ARGUMENT', error: 'Expected JSON object' }, '请求体必须为 JSON 对象', 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return respondError(c, { code: 'ERR_INVALID_ARGUMENT', error: 'Malformed JSON body' }, 'JSON 格式错误', 400);
      }

      for (const key of ['can_curate', 'can_arbitrate', 'can_read_l2'] as const) {
        if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined) {
          if (typeof body[key] !== 'boolean') {
            return respondError(
              c,
              { code: 'ERR_INVALID_ARGUMENT', error: `Field "${key}" must be a boolean` },
              `字段 ${key} 必须为布尔值`,
              400,
            );
          }
          perms[key] = body[key] as boolean;
        }
      }
    } else {
      const b = await c.req.parseBody({ all: true });
      for (const key of ['can_curate', 'can_arbitrate', 'can_read_l2'] as const) {
        if (Object.prototype.hasOwnProperty.call(b, key) && b[key] !== undefined) {
          const parsed = parseFormLastBool(b[key]);
          if (parsed === null) {
            return respondError(
              c,
              { code: 'ERR_INVALID_ARGUMENT', error: `Invalid form value for "${key}"` },
              `字段 ${key} 取值非法`,
              400,
            );
          }
          perms[key] = parsed;
        }
      }
    }

    if (
      perms.can_curate === undefined &&
      perms.can_arbitrate === undefined &&
      perms.can_read_l2 === undefined
    ) {
      return respondError(
        c,
        { code: 'ERR_INVALID_ARGUMENT', error: 'At least one permission flag must be provided' },
        '至少指定一项能力开关',
        400,
      );
    }

    let updated;
    try {
      updated = engine.controlDb.updateClientCredentialPermissions(clientId, perms);
    } catch (err) {
      if (err instanceof FkbError) return respondFkbError(c, err);
      throw err;
    }

    const nowIso = engine.currentTime().toISOString();
    engine.auditStore.append({
      timestamp: nowIso,
      actor_user_id: active.user.user_id,
      actor_client_id: 'admin-ui',
      action: 'CREDENTIAL_PERMISSIONS_UPDATED',
      target_ids: [clientId],
      result: `OK:curate=${updated.can_curate}:arbitrate=${updated.can_arbitrate}:read_l2=${updated.can_read_l2}`,
    });

    return respondOrRedirect(
      c,
      {
        status: 'OK',
        client_id: updated.client_id,
        can_curate: updated.can_curate === 1,
        can_arbitrate: updated.can_arbitrate === 1,
        can_read_l2: updated.can_read_l2 === 1,
      },
      `凭证 ${clientId} 能力开关已更新（Token 未变更，即时生效）`,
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
