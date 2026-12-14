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
 * Deterministic patrol check (never auto-approves or auto-rejects; only emits alerts).
 */
export async function runPatrolOnce(
  engine: FkbCoreEngine,
  notifier?: Notifier,
  now: Date = new Date(),
): Promise<AlertEvent[]> {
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

  if (notifier) {
    for (const alert of alerts) {
      await notifier.send(alert);
    }
  }

  return alerts;
}
