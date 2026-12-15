import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { FkbCoreEngine } from '@fkb/core';
import type { AuditLogRecord, CaptureRecentRow, EntryMetaRow } from '@fkb/storage';
import { parseJsonArray, toLocalDateKey } from './helpers.js';
import type { AdminDashboardStats, DailyActivityPoint } from './types.js';

/** 递归统计 CAS 附件目录（含 2 位十六进制分片子目录）文件数与总字节数 */
function countCasAttachments(casDir: string): { count: number; totalBytes: number } {
  if (!existsSync(casDir)) return { count: 0, totalBytes: 0 };
  let count = 0;
  let totalBytes = 0;
  const walk = (dir: string): void => {
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, dirent.name);
      if (dirent.isDirectory()) {
        walk(fullPath);
      } else if (dirent.isFile()) {
        count++;
        totalBytes += statSync(fullPath).size;
      }
    }
  };
  try {
    walk(casDir);
  } catch {
    return { count: 0, totalBytes: 0 };
  }
  return { count, totalBytes };
}

/** 按北京时间统计近 7 日流水与归档写入趋势 */
function build7DayActivity(
  captures: CaptureRecentRow[],
  entries: EntryMetaRow[],
  now: Date = new Date(),
): DailyActivityPoint[] {
  const days: DailyActivityPoint[] = [];
  const map = new Map<string, DailyActivityPoint>();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
    const key = toLocalDateKey(d);
    const label = i === 0 ? '今日' : i === 1 ? '昨日' : key.slice(5);
    const pt: DailyActivityPoint = { date: key, label, captures: 0, entries: 0 };
    days.push(pt);
    map.set(key, pt);
  }
  for (const cap of captures) {
    const dt = new Date(cap.recorded_at);
    if (Number.isNaN(dt.getTime())) continue;
    const pt = map.get(toLocalDateKey(dt));
    if (pt) pt.captures++;
  }
  for (const entry of entries) {
    const dt = new Date(entry.recorded_at);
    if (Number.isNaN(dt.getTime())) continue;
    const pt = map.get(toLocalDateKey(dt));
    if (pt) pt.entries++;
  }
  return days;
}

/** 读取本月最近 200 条审计日志（跳过损坏残行以免拖垮管理面首屏） */
export function loadRecentAudits(engine: FkbCoreEngine, ym: string): AuditLogRecord[] {
  const auditFile = join(engine.paths.auditDir, `audit-${ym}.jsonl`);
  if (!existsSync(auditFile)) return [];
  const lines = readFileSync(auditFile, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .slice(-200)
    .reverse();
  const records: AuditLogRecord[] = [];
  for (const line of lines) {
    try {
      records.push(JSON.parse(line) as AuditLogRecord);
    } catch {
      // ignore truncated or malformed audit line
    }
  }
  return records;
}

/** 汇总看板可视化指标与系统健康状态 */
export function collectDashboardStats(
  engine: FkbCoreEngine,
  entries: EntryMetaRow[],
  captures: CaptureRecentRow[],
  ym: string,
): AdminDashboardStats {
  const byAudience: Record<string, number> = { family: 0, private: 0, workspace: 0 };
  const byType: Record<string, number> = {};
  const bySensitivity: Record<string, number> = { L1: 0, L2: 0, L3_POINTER: 0 };
  const byStage: Record<string, number> = { archived: 0, frozen: 0, superseded: 0 };
  const byDomain: Record<string, number> = {};
  const byTag: Record<string, number> = {};
  let redlinesCount = 0;
  let calibrationsCount = 0;

  for (const e of entries) {
    byAudience[e.audience] = (byAudience[e.audience] ?? 0) + 1;
    byType[e.type] = (byType[e.type] ?? 0) + 1;
    bySensitivity[e.sensitivity] = (bySensitivity[e.sensitivity] ?? 0) + 1;
    byStage[e.stage] = (byStage[e.stage] ?? 0) + 1;
    byDomain[e.domain] = (byDomain[e.domain] ?? 0) + 1;
    for (const tag of parseJsonArray(e.tags_json || '[]')) {
      byTag[tag] = (byTag[tag] ?? 0) + 1;
    }
    if (e.is_redline) redlinesCount++;
    if (e.is_calibration) calibrationsCount++;
  }

  const unconsolidatedCaptures = captures.filter((cap) => cap.consolidated === 0).length;
  const casStats = countCasAttachments(engine.paths.casSha256Dir);
  const auditChain = engine.auditStore.verifyMonthChain(ym);

  let gitHead: string | null = null;
  try {
    gitHead = engine.gitRepo.getHeadSha();
  } catch {
    gitHead = null;
  }

  return {
    byAudience,
    byType,
    bySensitivity,
    byStage,
    byDomain,
    byTag,
    redlinesCount,
    calibrationsCount,
    totalCaptures: captures.length,
    unconsolidatedCaptures,
    consolidatedCaptures: captures.length - unconsolidatedCaptures,
    activity7d: build7DayActivity(captures, entries),
    gitHead,
    casCount: casStats.count,
    casTotalBytes: casStats.totalBytes,
    lastStewardSyncAt: engine.controlDb.getState('last_steward_sync_at'),
    auditMonth: ym,
    auditChainValid: auditChain.valid,
    auditChainCount: auditChain.count,
    auditBrokenAtSeq: auditChain.brokenAtSeq,
  };
}
