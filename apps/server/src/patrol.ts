import { existsSync, readdirSync } from 'node:fs';
import type { FkbCoreEngine } from '@fkb/core';

export type WebhookProvider = 'feishu' | 'wecom' | 'bark';

export interface AlertEvent {
  code: 'STEWARD_OFFLINE' | 'QUEUE_BACKLOG' | 'L3_POINTER_EXPIRING' | 'QUOTA_CIRCUIT_BREAK' | 'CAPTURE_COMPACTION_BLOCKED';
  title: string;
  body: string;
}

export interface Notifier {
  send(event: AlertEvent): Promise<void>;
}

export const IDEMPOTENCY_RETENTION_DAYS = 30;
export const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;

export interface WebhookDeliveryFailure {
  code: AlertEvent['code'];
  error: string;
}

export interface MaintenancePatrolResult {
  alerts: AlertEvent[];
  compactedMonths: string[];
  prunedIdempotencyCount: number;
  webhookFailures: WebhookDeliveryFailure[];
}

export function formatWebhookPayload(provider: WebhookProvider, event: AlertEvent): Record<string, unknown> {
  const text = `[FKB 告警][${event.code}] ${event.title}\n${event.body}`;
  switch (provider) {
    case 'feishu':
      return { msg_type: 'text', content: { text } };
    case 'wecom':
      return { msgtype: 'text', text: { content: text } };
    case 'bark':
      return { title: `[FKB] ${event.title}`, body: event.body };
  }
}

export function createWebhookNotifier(opts: {
  url: string;
  provider: WebhookProvider;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Notifier {
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
  return {
    async send(event: AlertEvent): Promise<void> {
      const payload = formatWebhookPayload(opts.provider, event);
      const res = await doFetch(opts.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`Webhook delivery failed with HTTP ${res.status}`);
      }
    },
  };
}

const HOURS_48_MS = 48 * 60 * 60 * 1000;
const DAYS_7_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 仅在分片中每个 ID 均能确认已整理后，压实满 12 个月的流水。 */
export function compactEligibleCaptureMonths(
  engine: FkbCoreEngine,
  now: Date = new Date(),
  alerts: AlertEvent[] = [],
): string[] {
  const capturesDir = engine.paths.capturesDir;
  if (!existsSync(capturesDir)) return [];

  const nowYear = now.getUTCFullYear();
  const nowMonth = now.getUTCMonth() + 1;
  const files = readdirSync(capturesDir)
    .filter((f) => /^captures-\d{4}-\d{2}\.jsonl$/.test(f))
    .sort();

  const compactedMonths: string[] = [];
  for (const file of files) {
    const ym = file.slice('captures-'.length, 'captures-'.length + 7);
    const [yStr, mStr] = ym.split('-');
    const ageMonths = (nowYear - Number(yStr)) * 12 + (nowMonth - Number(mStr));
    if (ageMonths < 12) continue;

    const records = engine.captureStore.readMonth(ym);
    let missingCount = 0;
    let hasPending = false;
    for (const record of records) {
      const row = engine.indexDb.getCaptureRecent(record.id);
      if (!row) missingCount++;
      else if (row.consolidated !== 1) hasPending = true;
    }
    if (missingCount > 0) {
      alerts.push({
        code: 'CAPTURE_COMPACTION_BLOCKED',
        title: '流水索引不完整，已阻止压实',
        body: `${ym} 分片有 ${missingCount} 条流水缺少索引，原文件已保留；请停服后重建索引。`,
      });
      engine.auditStore.append({
        timestamp: now.toISOString(), actor_user_id: 'system', actor_client_id: 'patrol-daemon',
        action: 'CAPTURE_COMPACTION_BLOCKED', target_ids: [ym], result: `INDEX_MISSING:${missingCount}`,
      });
      continue;
    }
    if (hasPending) continue;

    const res = engine.captureStore.compactMonthToTombstone(ym);
    if (res.compactedCount > 0) {
      engine.indexDb.deleteConsolidatedCaptures(records.map((r) => r.id));
      engine.auditStore.append({
        timestamp: now.toISOString(),
        actor_user_id: 'system',
        actor_client_id: 'patrol-daemon',
        action: 'CAPTURES_COMPACTED',
        target_ids: [ym],
        result: `COMPACTED:${res.compactedCount}`,
      });
      compactedMonths.push(ym);
    }
  }

  return compactedMonths;
}

/**
 * Full maintenance patrol: alerts + >=12-month capture tombstone compaction.
 * Never auto-approves or auto-rejects proposals.
 */
export async function runMaintenancePatrol(
  engine: FkbCoreEngine,
  notifier?: Notifier,
  now: Date = new Date(),
): Promise<MaintenancePatrolResult> {
  const alerts: AlertEvent[] = [];
  const nowMs = now.getTime();

  // 1. Steward offline > 48h
  const lastSync = engine.controlDb.getState('last_steward_sync_at');
  if (lastSync && nowMs - Date.parse(lastSync) > HOURS_48_MS) {
    alerts.push({
      code: 'STEWARD_OFFLINE',
      title: '管家超过 48 小时未巡检',
      body: `上次同步时间：${lastSync}`,
    });
  }

  // 2. Approval queue > 15 items OR oldest > 7 days
  const pending = engine.controlDb.listPendingProposals();
  if (pending.length > 0) {
    const oldest = pending[0]!;
    const oldestAgeMs = nowMs - Date.parse(oldest.created_at);
    if (pending.length > 15 || oldestAgeMs > DAYS_7_MS) {
      alerts.push({
        code: 'QUEUE_BACKLOG',
        title: '审批队列积压催办',
        body: `当前待裁决 ${pending.length} 条，最老一条创建于 ${oldest.created_at}（仅催办，不自动批驳）。`,
      });
    }
  }

  // 3. L3_POINTER expiry alerts
  const pointers = engine.indexDb.listActiveL3Pointers();

  for (const row of pointers) {
    const ext = JSON.parse(row.ext_json!) as {
      asset_name?: string;
      expires_at?: string;
      alert_days_before?: number;
    };
    if (!ext.expires_at) continue;
    const expiresMs = Date.parse(`${ext.expires_at}T00:00:00Z`);
    const alertDays = ext.alert_days_before ?? 180;
    if (expiresMs - nowMs <= alertDays * DAY_MS) {
      alerts.push({
        code: 'L3_POINTER_EXPIRING',
        title: `高危证件/资产即将到期：${ext.asset_name ?? row.stub_title}`,
        body: `条目 ${row.id} 到期日 ${ext.expires_at}，已进入提前 ${alertDays} 天预警窗口。`,
      });
    }
  }

  // 4. Monthly capture tombstone compaction (>= 12 months, all consolidated)
  const compactedMonths = compactEligibleCaptureMonths(engine, now, alerts);

  // 5. Prune idempotency_store entries older than 30 days to keep control.sqlite & backups bounded
  const idemCutoffIso = new Date(nowMs - IDEMPOTENCY_RETENTION_DAYS * DAY_MS).toISOString();
  const prunedIdempotencyCount = engine.controlDb.pruneExpiredIdempotency(idemCutoffIso);

  const webhookFailures: WebhookDeliveryFailure[] = [];
  if (notifier) {
    for (const alert of alerts) {
      try {
        await notifier.send(alert);
      } catch (err) {
        webhookFailures.push({
          code: alert.code,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return { alerts, compactedMonths, prunedIdempotencyCount, webhookFailures };
}

export async function runPatrolOnce(
  engine: FkbCoreEngine,
  notifier?: Notifier,
  now: Date = new Date(),
): Promise<AlertEvent[]> {
  const { alerts } = await runMaintenancePatrol(engine, notifier, now);
  return alerts;
}
