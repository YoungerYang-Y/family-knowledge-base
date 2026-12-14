import { existsSync, readdirSync } from 'node:fs';
import type { FkbCoreEngine } from '@fkb/core';
import type { EntryMetaRow } from '@fkb/storage';

export type WebhookProvider = 'feishu' | 'wecom' | 'bark';

export interface AlertEvent {
  code: 'STEWARD_OFFLINE' | 'QUEUE_BACKLOG' | 'L3_POINTER_EXPIRING' | 'QUOTA_CIRCUIT_BREAK';
  title: string;
  body: string;
}

export interface Notifier {
  send(event: AlertEvent): Promise<void>;
}

export interface MaintenancePatrolResult {
  alerts: AlertEvent[];
  compactedMonths: string[];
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
}): Notifier {
  const doFetch = opts.fetchImpl ?? fetch;
  return {
    async send(event: AlertEvent): Promise<void> {
      const payload = formatWebhookPayload(opts.provider, event);
      const res = await doFetch(opts.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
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

/**
 * Compacts monthly capture JSONL shards that are >= 12 months old AND have zero
 * remaining unconsolidated captures in index.sqlite (never drops unprocessed captures).
 */
export function compactEligibleCaptureMonths(engine: FkbCoreEngine, now: Date = new Date()): string[] {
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

    // Guard: never compact a month that still has unconsolidated captures
    const pendingRow = engine.indexDb.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM captures_recent
         WHERE consolidated = 0 AND substr(recorded_at, 1, 7) = ?`,
      )
      .get(ym) as { cnt: number };
    if (pendingRow.cnt > 0) continue;

    const res = engine.captureStore.compactMonthToTombstone(ym);
    if (res.compactedCount > 0) {
      engine.indexDb.db
        .prepare(`DELETE FROM captures_recent WHERE consolidated = 1 AND substr(recorded_at, 1, 7) = ?`)
        .run(ym);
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
  const pointers = engine.indexDb.db
    .prepare(
      `SELECT * FROM entries_meta WHERE sensitivity = 'L3_POINTER' AND stage = 'archived' AND ext_json IS NOT NULL`,
    )
    .all() as EntryMetaRow[];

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
  const compactedMonths = compactEligibleCaptureMonths(engine, now);

  if (notifier) {
    for (const alert of alerts) {
      await notifier.send(alert);
    }
  }

  return { alerts, compactedMonths };
}

export async function runPatrolOnce(
  engine: FkbCoreEngine,
  notifier?: Notifier,
  now: Date = new Date(),
): Promise<AlertEvent[]> {
  const { alerts } = await runMaintenancePatrol(engine, notifier, now);
  return alerts;
}
