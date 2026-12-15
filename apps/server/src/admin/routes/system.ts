import type { FkbCoreEngine } from '@fkb/core';
import { SafeActorIdSchema, type Audience } from '@fkb/schema';
import type { Hono } from 'hono';
import { generateBearerToken, hashBearerToken } from '../../auth-gateway.js';
import { runMaintenancePatrol } from '../../patrol.js';
import type { AdminAttemptGuard } from '../../totp.js';
import {
  clampInt,
  getClientIp,
  parseCommaList,
  respondError,
  respondIndexUnavailable,
  respondOrRedirect,
} from '../helpers.js';
import type { DashboardStatsCache } from '../stats.js';
import { hashAdminPassphrase, type AdminAuthTools } from './auth.js';

/** 挂载密钥环、成员与凭证、批次回滚及运维路由 */
export function registerSystemRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  guard: AdminAttemptGuard,
  authTools: AdminAuthTools,
  statsCache?: DashboardStatsCache,
): void {
  const denyIfNotAdmin = (c: Parameters<AdminAuthTools['getSessionUser']>[0]) => {
    const user = authTools.getSessionUser(c);
    if (user && user.role !== 'admin') {
      return respondError(c, { error: 'Admin role required' }, '仅管理员可执行系统运维操作', 403);
    }
    return null;
  };

  app.post('/vault/unlock', async (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const actorUserId = authTools.getSessionUser(c)?.user_id ?? 'admin-ui';
    const ip = getClientIp(c.req.raw);
    if (guard.isBanned(ip)) {
      return respondError(
        c,
        { error: 'IP temporarily banned due to failed attempts' },
        '失败次数过多，IP 已临时封禁',
        429,
      );
    }
    const body = await c.req.parseBody();
    const passphrase = typeof body['passphrase'] === 'string' ? body['passphrase'] : '';
    try {
      await engine.keyring.unlock(passphrase);
      guard.recordSuccess(ip);
      engine.auditStore.append({
        timestamp: engine.currentTime().toISOString(),
        actor_user_id: actorUserId,
        actor_client_id: 'admin-console',
        action: 'VAULT_UNLOCKED',
        target_ids: [],
        result: 'UNLOCKED',
      });
      return respondOrRedirect(c, { status: 'UNLOCKED' }, 'L2 密钥环已解锁');
    } catch {
      guard.recordFailure(ip);
      engine.auditStore.append({
        timestamp: engine.currentTime().toISOString(),
        actor_user_id: actorUserId,
        actor_client_id: 'admin-console',
        action: 'VAULT_UNLOCK_FAILED',
        target_ids: [],
        result: 'INVALID_PASSPHRASE',
      });
      return respondError(c, { error: 'Invalid master passphrase' }, '主口令错误，无法解锁 L2 密钥环', 401);
    }
  });

  app.post('/vault/lock', (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const actorUserId = authTools.getSessionUser(c)?.user_id ?? 'admin-ui';
    engine.keyring.lock();
    engine.auditStore.append({
      timestamp: engine.currentTime().toISOString(),
      actor_user_id: actorUserId,
      actor_client_id: 'admin-console',
      action: 'VAULT_LOCKED',
      target_ids: [],
      result: 'LOCKED',
    });
    return respondOrRedirect(c, { status: 'LOCKED' }, 'L2 密钥环已锁定并清零内存');
  });

  app.post('/dry-run', async (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const body = await c.req.parseBody();
    const enabled = body['enabled'] === 'true';
    engine.setDryRun(enabled);
    return respondOrRedirect(
      c,
      { auto_archive_dry_run: enabled },
      `auto_archive_dry_run 已切换为 ${enabled}`,
    );
  });

  app.post('/users', async (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const isJson = (c.req.header('content-type') ?? '').includes('application/json');
    let userId: string;
    let displayName: string;
    let role: 'admin' | 'member';
    let allowedWorkspaces: string[];
    let arbiterId: string;
    let adminPassphraseInput: string | undefined;
    let totpSecretInput: string | undefined;

    if (isJson) {
      const b = await c.req.json<{
        user_id: string;
        display_name: string;
        role: 'admin' | 'member';
        allowed_workspaces?: string[];
        l2_arbiter_user_id: string;
        admin_passphrase?: string;
        totp_secret?: string;
      }>();
      userId = b.user_id;
      displayName = b.display_name;
      role = b.role;
      allowedWorkspaces = b.allowed_workspaces ?? [];
      arbiterId = b.l2_arbiter_user_id;
      adminPassphraseInput = b.admin_passphrase;
      totpSecretInput = b.totp_secret;
    } else {
      const b = await c.req.parseBody();
      userId = String(b['user_id'] ?? '').trim();
      displayName = String(b['display_name'] ?? '').trim();
      role = b['role'] === 'admin' ? 'admin' : 'member';
      allowedWorkspaces = parseCommaList(b['allowed_workspaces']);
      arbiterId = String(b['l2_arbiter_user_id'] ?? 'u_admin').trim();
      const rawPass = typeof b['admin_passphrase'] === 'string' ? b['admin_passphrase'].trim() : '';
      const rawTotp = typeof b['totp_secret'] === 'string' ? b['totp_secret'].trim() : '';
      adminPassphraseInput = rawPass || undefined;
      totpSecretInput = rawTotp || undefined;
    }

    if (!SafeActorIdSchema.safeParse(userId).success || !SafeActorIdSchema.safeParse(arbiterId).success) {
      return respondError(
        c,
        { code: 'ERR_INVALID_ARGUMENT', error: 'Invalid user or arbiter ID' },
        '用户与裁决人 ID 须为 1–64 位字母、数字、下划线或连字符',
        400,
      );
    }

    engine.controlDb.upsertUser({
      user_id: userId,
      display_name: displayName,
      role,
      allowed_workspaces_json: JSON.stringify(allowedWorkspaces),
      l2_arbiter_user_id: arbiterId,
      status: 'ACTIVE',
      created_at: new Date().toISOString(),
      ...(adminPassphraseInput
        ? { admin_password_hash: hashAdminPassphrase(adminPassphraseInput) }
        : {}),
      ...(totpSecretInput ? { totp_secret: totpSecretInput } : {}),
    });

    return respondOrRedirect(
      c,
      { status: 'SAVED', user_id: userId },
      `成员 ${userId} (${displayName}) 已保存`,
      201,
    );
  });

  app.post('/users/:userId/status', async (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const userId = c.req.param('userId');
    const body = await c.req.parseBody();
    const nextStatus = body['status'] === 'DISABLED' ? 'DISABLED' : 'ACTIVE';
    if (!engine.controlDb.setUserStatus(userId, nextStatus)) {
      return respondError(c, { error: 'User not found' }, '成员不存在', 404);
    }
    return respondOrRedirect(
      c,
      { user_id: userId, status: nextStatus },
      `成员 ${userId} 状态已切换为 ${nextStatus}`,
    );
  });

  app.post('/credentials', async (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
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
      created_at: new Date().toISOString(),
    });
    return respondOrRedirect(
      c,
      { client_id: clientId, bearer_token: rawToken },
      `凭证 ${clientId} 已签发`,
      201,
      { minted: rawToken, minted_client: clientId },
    );
  });

  app.post('/credentials/:clientId/rotate', (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const clientId = c.req.param('clientId');
    const existing = engine.controlDb.getClientCredential(clientId);
    if (!existing) {
      return respondError(c, { error: 'Credential not found' }, '凭证不存在', 404);
    }
    const rawToken = generateBearerToken();
    engine.controlDb.rotateClientCredentialSecret(clientId, hashBearerToken(rawToken));
    return respondOrRedirect(
      c,
      { client_id: clientId, bearer_token: rawToken },
      `凭证 ${clientId} 已轮换并重新启用`,
      200,
      { minted: rawToken, minted_client: clientId },
    );
  });

  app.post('/credentials/:clientId/revoke', (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const clientId = c.req.param('clientId');
    engine.controlDb.revokeClientCredential(clientId, new Date().toISOString());
    return respondOrRedirect(
      c,
      { status: 'REVOKED', client_id: clientId },
      `凭证 ${clientId} 已吊销`,
    );
  });

  app.post('/batches/:batchId/rollback', (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const batchId = c.req.param('batchId');
    let result;
    try {
      result = engine.rollbackBatch(batchId);
    } catch (err) {
      if (!engine.indexDb.db.open) return respondIndexUnavailable(c);
      throw err;
    }
    statsCache?.invalidate();
    if (result.conflictSha) {
      const message = `批次 ${batchId} 回滚在提交 ${result.conflictSha} 发生冲突，已撤回 ${result.revertedShas.length} 个提交，请人工处理。`;
      return respondError(c, { status: 'ROLLBACK_CONFLICT', batch_id: batchId, ...result, message }, message, 409);
    }
    return respondOrRedirect(
      c,
      { status: 'ROLLED_BACK', batch_id: batchId, ...result },
      `批次 ${batchId} 已逆序回滚（${result.revertedShas.length} 个提交）`,
    );
  });

  app.post('/ops/reconcile', (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    let res;
    try {
      res = engine.reconcileIndex();
    } catch (err) {
      if (!engine.indexDb.db.open) return respondIndexUnavailable(c);
      throw err;
    }
    statsCache?.invalidate();
    return respondOrRedirect(
      c,
      { status: 'RECONCILED', ...res },
      `索引重建完成：归档 ${res.entriesIndexed} 条，流水 ${res.capturesIndexed} 条`,
    );
  });

  app.post('/ops/patrol', async (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    if (!engine.indexDb.db.open) return respondIndexUnavailable(c);
    const res = await runMaintenancePatrol(engine);
    statsCache?.invalidate();
    const failSuffix =
      res.webhookFailures.length > 0 ? `；Webhook 推送失败 ${res.webhookFailures.length} 条` : '';
    const msg =
      res.alerts.length === 0
        ? `巡检完成：无异常告警（压实分片 ${res.compactedMonths.length} 个，清理过期幂等 ${res.prunedIdempotencyCount} 条）`
        : `巡检发现 ${res.alerts.length} 条告警：${res.alerts.map((a) => a.title).join('；')}${failSuffix}`;
    return respondOrRedirect(c, { status: 'PATROL_DONE', ...res }, msg);
  });
}
