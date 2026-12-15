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

const DEFAULT_STATS_CACHE_TTL_MS = 30_000;

interface CachedCasStats {
  signature: string;
  count: number;
  totalBytes: number;
  cachedAtMs: number;
}

/** 计算 CAS 根目录及一级分片目录的轻量变更签名（不递归扫描附件文件），任意新增/删除附件均能立即失效缓存 */
function computeCasDirSignature(casDir: string): string {
  if (!existsSync(casDir)) return 'missing';
  try {
    const rootStat = statSync(casDir);
    const parts: string[] = [String(rootStat.mtimeMs)];
    const entries = readdirSync(casDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const dirent of entries) {
      const st = statSync(join(casDir, dirent.name));
      parts.push(`${dirent.name}:${st.mtimeMs}:${st.size}`);
    }
    return parts.join('|');
  } catch {
    return `err:${Date.now()}`;
  }
}

interface CachedAuditChain {
  ym: string;
  fileSize: number;
  mtimeMs: number;
  verifiedAtMs: number;
  result: { valid: boolean; count: number; brokenAtSeq?: number };
}

/** 按管理面实例隔离的轻量统计缓存，避免高频切页重复全量遍历 CAS 目录与重算整月审计哈希链 */
export class DashboardStatsCache {
  private readonly ttlMs: number;
  private casEntry: CachedCasStats | null = null;
  private auditEntry: CachedAuditChain | null = null;

  constructor(ttlMs = DEFAULT_STATS_CACHE_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  invalidate(): void {
    this.casEntry = null;
    this.auditEntry = null;
  }

  getCasStats(
    casDir: string,
    forceRefresh: boolean,
    nowMs = Date.now(),
  ): { count: number; totalBytes: number } {
    const signature = computeCasDirSignature(casDir);
    if (
      !forceRefresh &&
      this.casEntry &&
      this.casEntry.signature === signature &&
      nowMs - this.casEntry.cachedAtMs < this.ttlMs
    ) {
      return { count: this.casEntry.count, totalBytes: this.casEntry.totalBytes };
    }
    const fresh = countCasAttachments(casDir);
    this.casEntry = { signature, ...fresh, cachedAtMs: nowMs };
    return fresh;
  }

  getAuditChain(
    engine: FkbCoreEngine,
    ym: string,
    forceRefresh: boolean,
    nowMs = Date.now(),
  ): { valid: boolean; count: number; brokenAtSeq?: number } {
    const auditFile = join(engine.paths.auditDir, `audit-${ym}.jsonl`);
    let fileSize = -1;
    let mtimeMs = -1;
    if (existsSync(auditFile)) {
      const st = statSync(auditFile);
      fileSize = st.size;
      mtimeMs = st.mtimeMs;
    }

    if (
      !forceRefresh &&
      this.auditEntry &&
      this.auditEntry.ym === ym &&
      this.auditEntry.fileSize === fileSize &&
      this.auditEntry.mtimeMs === mtimeMs &&
      nowMs - this.auditEntry.verifiedAtMs < this.ttlMs
    ) {
      return this.auditEntry.result;
    }
    const result = engine.auditStore.verifyMonthChain(ym);
    this.auditEntry = { ym, fileSize, mtimeMs, verifiedAtMs: nowMs, result };
    return result;
  }
}

export interface CollectDashboardStatsOptions {
  isMemberSession?: boolean;
  forceRefresh?: boolean;
  cache?: DashboardStatsCache;
}

/** 汇总看板可视化指标与系统健康状态 */
export function collectDashboardStats(
  engine: FkbCoreEngine,
  entries: EntryMetaRow[],
  captures: CaptureRecentRow[],
  ym: string,
  opts?: CollectDashboardStatsOptions,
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
  const isMember = Boolean(opts?.isMemberSession);
  const forceRefresh = Boolean(opts?.forceRefresh);

  let casStats = { count: 0, totalBytes: 0 };
  let auditChain: { valid: boolean; count: number; brokenAtSeq?: number } = { valid: true, count: 0 };
  let gitHead: string | null = null;

  if (!isMember) {
    casStats = opts?.cache
      ? opts.cache.getCasStats(engine.paths.casSha256Dir, forceRefresh)
      : countCasAttachments(engine.paths.casSha256Dir);
    auditChain = opts?.cache
      ? opts.cache.getAuditChain(engine, ym, forceRefresh)
      : engine.auditStore.verifyMonthChain(ym);
    try {
      gitHead = engine.gitRepo.getHeadSha();
    } catch {
      gitHead = null;
    }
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
    lastStewardSyncAt: isMember ? null : engine.controlDb.getState('last_steward_sync_at'),
    auditMonth: ym,
    auditChainValid: auditChain.valid,
    auditChainCount: auditChain.count,
    auditBrokenAtSeq: auditChain.brokenAtSeq,
  };
}
