import {
  canAccessSpace,
  createTimelineCache,
  type AuthContext,
  type FkbCoreEngine,
  type TimelineCache,
} from '@fkb/core';
import type { CaptureRecentRow, EntryMetaRow } from '@fkb/storage';
import { canReadAdminEntry, parseJsonArray, parseSourceClientId } from './helpers.js';
import type { CaptureFilterQuery, EntryFilterQuery, ServerPageMeta } from './types.js';

export const ENTRY_PAGE_SIZES = [15, 30, 50, 100] as const;
export const CAPTURE_PAGE_SIZES = [12, 25, 50, 100] as const;

function parseAllowedSize(raw: string | undefined, allowed: readonly number[], fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && allowed.includes(n) ? n : fallback;
}

function parsePositivePage(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

/** 先完成空间与观察可见性投影，再供统计、筛选与分页复用（INV-04 / P0-01） */
export function loadAuthorizedEntries(
  engine: FkbCoreEngine,
  viewerCtx: AuthContext,
  sharedCache?: TimelineCache,
): { entries: EntryMetaRow[]; timelineCache: TimelineCache } {
  const rows = engine.indexDb.db
    .prepare(`SELECT * FROM entries_meta WHERE stage != 'deleted' ORDER BY recorded_at DESC`)
    .all() as EntryMetaRow[];
  const timelineCache = sharedCache ?? createTimelineCache(engine.indexDb, true, rows);
  const entries = rows.filter((e) => canReadAdminEntry(engine, viewerCtx, e, timelineCache));
  return { entries, timelineCache };
}

/** 加载调用方空间内可见的全部日常流水 */
export function loadAuthorizedCaptures(
  engine: FkbCoreEngine,
  viewerCtx: AuthContext,
): CaptureRecentRow[] {
  const rows = engine.indexDb.db
    .prepare(`SELECT * FROM captures_recent ORDER BY recorded_at DESC`)
    .all() as CaptureRecentRow[];
  return rows.filter((cap) =>
    canAccessSpace(viewerCtx, {
      audience: cap.audience,
      owner_id: cap.owner_id ?? undefined,
      domain: cap.domain,
    }),
  );
}

/** 解析知识条目筛选与分页 URL 查询参数 */
export function parseEntryFilterQuery(query: Record<string, string | undefined>): EntryFilterQuery {
  return {
    q: (query['eq'] ?? '').trim(),
    client: (query['eclient'] ?? '').trim(),
    domain: (query['edom'] ?? '').trim(),
    tag: (query['etag'] ?? '').trim(),
    audience: (query['eaud'] ?? '').trim(),
    type: (query['etype'] ?? '').trim(),
    stage: (query['estage'] ?? '').trim(),
    sensitivity: (query['esens'] ?? '').trim(),
    page: parsePositivePage(query['epage']),
    size: parseAllowedSize(query['esize'], ENTRY_PAGE_SIZES, 15),
  };
}

/** 在已鉴权可见条目集上执行服务端筛选与真分页切片（L2 不触碰明文 INV-03） */
export function filterAndPaginateEntries(
  visibleEntries: readonly EntryMetaRow[],
  filter: EntryFilterQuery,
): { items: EntryMetaRow[]; meta: ServerPageMeta } {
  const kwLower = filter.q.toLowerCase();
  const hasFilter = Boolean(
    kwLower ||
      filter.client ||
      filter.domain ||
      filter.tag ||
      filter.audience ||
      filter.type ||
      filter.stage ||
      filter.sensitivity,
  );

  const matched = hasFilter
    ? visibleEntries.filter((e) => {
        if (filter.domain && e.domain !== filter.domain) return false;
        if (filter.audience && e.audience !== filter.audience) return false;
        if (filter.type && e.type !== filter.type) return false;
        if (filter.stage && e.stage !== filter.stage) return false;
        if (filter.sensitivity && e.sensitivity !== filter.sensitivity) return false;
        if (filter.client && parseSourceClientId(e.source_json) !== filter.client) return false;
        if (filter.tag && !parseJsonArray(e.tags_json || '[]').includes(filter.tag)) return false;
        if (kwLower) {
          const hay =
            e.sensitivity === 'L2'
              ? `${e.stub_title}\n${e.id}\n${e.domain}\n${e.type}\n${e.aliases_json}\n${e.tags_json}`
              : `${e.stub_title}\n${e.id}\n${e.domain}\n${e.type}\n${e.aliases_json}\n${e.tags_json}\n${e.body_plain ?? ''}`;
          if (!hay.toLowerCase().includes(kwLower)) return false;
        }
        return true;
      })
    : visibleEntries;

  const totalItems = visibleEntries.length;
  const matchedCount = matched.length;
  const totalPages = Math.max(1, Math.ceil(matchedCount / filter.size));
  const page = Math.min(Math.max(1, filter.page), totalPages);
  const start = (page - 1) * filter.size;
  const items = matched.slice(start, start + filter.size);

  return {
    items,
    meta: {
      totalItems,
      matchedCount,
      page,
      size: filter.size,
      totalPages,
    },
  };
}

/** 解析日常流水筛选与分页 URL 查询参数 */
export function parseCaptureFilterQuery(
  query: Record<string, string | undefined>,
): CaptureFilterQuery {
  const rawState = (query['cstate'] ?? '').trim();
  const state = rawState === 'pending' || rawState === 'done' ? rawState : '';
  return {
    q: (query['cq'] ?? '').trim(),
    client: (query['cclient'] ?? '').trim(),
    domain: (query['cdom'] ?? '').trim(),
    audience: (query['caud'] ?? '').trim(),
    state,
    page: parsePositivePage(query['cpage']),
    size: parseAllowedSize(query['csize'], CAPTURE_PAGE_SIZES, 12),
  };
}

/** 在已鉴权可见流水集上执行服务端筛选与真分页切片 */
export function filterAndPaginateCaptures(
  visibleCaptures: readonly CaptureRecentRow[],
  filter: CaptureFilterQuery,
): { items: CaptureRecentRow[]; meta: ServerPageMeta } {
  const kwLower = filter.q.toLowerCase();
  const hasFilter = Boolean(
    kwLower || filter.client || filter.domain || filter.audience || filter.state,
  );

  const matched = hasFilter
    ? visibleCaptures.filter((cap) => {
        if (filter.client && cap.client_id !== filter.client) return false;
        if (filter.domain && cap.domain !== filter.domain) return false;
        if (filter.audience && cap.audience !== filter.audience) return false;
        if (filter.state === 'pending' && cap.consolidated !== 0) return false;
        if (filter.state === 'done' && cap.consolidated !== 1) return false;
        if (kwLower) {
          const hay = `${cap.content_l1}\n${cap.domain}\n${cap.client_id}\n${cap.id}`;
          if (!hay.toLowerCase().includes(kwLower)) return false;
        }
        return true;
      })
    : visibleCaptures;

  const totalItems = visibleCaptures.length;
  const matchedCount = matched.length;
  const totalPages = Math.max(1, Math.ceil(matchedCount / filter.size));
  const page = Math.min(Math.max(1, filter.page), totalPages);
  const start = (page - 1) * filter.size;
  const items = matched.slice(start, start + filter.size);

  return {
    items,
    meta: {
      totalItems,
      matchedCount,
      page,
      size: filter.size,
      totalPages,
    },
  };
}
