import type { FkbCoreEngine } from '@fkb/core';
import type { Context, Hono } from 'hono';
import { runMaintenancePatrol } from '../../patrol.js';
import {
  readJsonOrFormBody,
  respondError,
  respondIndexUnavailable,
  respondOrRedirect,
} from '../helpers.js';
import type { DashboardStatsCache } from '../stats.js';
import { registerAccessAdminRoutes } from './access-admin.js';
import type { AdminAuthTools } from './auth-shared.js';

/** 挂载密钥环、Dry-Run、批次回滚、巡检运维路由，并委派成员与凭证路由。 */
export function registerSystemRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
  statsCache?: DashboardStatsCache,
): void {
  const denyIfNotAdmin = (c: Context) => {
    const user = authTools.getSessionUser(c);
    if (!user) {
      return respondError(c, { code: 'ERR_UNAUTHORIZED', error: 'Authentication required' }, '请先登录管理员账号', 401);
    }
    if (user.role !== 'admin') {
      return respondError(c, { error: 'Admin role required' }, '仅管理员可执行系统运维操作', 403);
    }
    return null;
  };

  app.post('/vault/unlock', async (c) => {
    const denied = denyIfNotAdmin(c);
    if (denied) return denied;
    const actorUser = authTools.getSessionUser(c)!;
    const nowDate = engine.currentTime();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const peerIp = authTools.getVerifiedNonLoopbackIp(c);

    if (
      engine.controlDb.auth.isRateLimited({
        purpose: 'VAULT_UNLOCK',
        accountId: actorUser.user_id,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      })
    ) {
      return respondError(
        c,
        { error: 'Too many failed vault unlock attempts; temporarily rate-limited' },
        '解锁失败次数过多，已暂停 15 分钟',
        429,
      );
    }
    const body = await readJsonOrFormBody(c);
    const passphrase = typeof body['passphrase'] === 'string' ? body['passphrase'] : '';
    try {
      await engine.keyring.unlock(passphrase);
      engine.controlDb.auth.clearAuthFailures({
        purpose: 'VAULT_UNLOCK',
        accountId: actorUser.user_id,
        verifiedNonLoopbackIp: peerIp,
      });
      engine.auditStore.append({
        timestamp: nowIso,
        actor_user_id: actorUser.user_id,
        actor_client_id: 'admin-console',
        action: 'VAULT_UNLOCKED',
        target_ids: [],
        result: 'UNLOCKED',
      });
      return respondOrRedirect(c, { status: 'UNLOCKED' }, 'L2 密钥环已解锁');
    } catch {
      engine.controlDb.auth.recordAuthFailure({
        purpose: 'VAULT_UNLOCK',
        accountId: actorUser.user_id,
        verifiedNonLoopbackIp: peerIp,
        nowMs,
      });
      engine.auditStore.append({
        timestamp: nowIso,
        actor_user_id: actorUser.user_id,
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
    const actorUser = authTools.getSessionUser(c)!;
    engine.keyring.lock();
    engine.auditStore.append({
      timestamp: engine.currentTime().toISOString(),
      actor_user_id: actorUser.user_id,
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
    const body = await readJsonOrFormBody(c);
    const enabled = body['enabled'] === 'true' || body['enabled'] === true;
    engine.setDryRun(enabled);
    return respondOrRedirect(
      c,
      { auto_archive_dry_run: enabled },
      `auto_archive_dry_run 已切换为 ${enabled}`,
    );
  });

  // 委派成员管理、激活/重置码及客户端 Bearer 凭证路由
  registerAccessAdminRoutes(app, engine, authTools, denyIfNotAdmin);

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
