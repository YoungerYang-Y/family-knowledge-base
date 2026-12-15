import {
  canAccessSpace,
  createTimelineCache,
  getEffectiveVersionAt,
  preloadTimelineForRows,
  type AuthContext,
  type FkbCoreEngine,
  type TimelineCache,
} from '@fkb/core';
import type { Audience } from '@fkb/schema';
import type { CaptureRecentRow, EntryMetaRow } from '@fkb/storage';
import { canReadAdminEntry, parseJsonArray, parseSourceClientId } from './helpers.js';
import type { CaptureFilterQuery, EntryFilterQuery, ServerPageMeta } from './types.js';

export interface VisibleActiveProject {
  id: string;
  title: string;
  domain: string;
  audience: Audience;
}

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

/** 通用服务端分页切片计算，供条目、流水与待办看板共用 */
export function paginateList<T>(
  list: readonly T[],
  totalItems: number,
  requestedPage: number,
  size: number,
): { items: T[]; meta: ServerPageMeta } {
  const matchedCount = list.length;
  const totalPages = Math.max(1, Math.ceil(matchedCount / size));
  const page = Math.min(Math.max(1, requestedPage), totalPages);
  const start = (page - 1) * size;
  return {
    items: list.slice(start, start + size),
    meta: {
      totalItems,
      matchedCount,
      page,
      size,
      totalPages,
    },
  };
}

/** 先完成空间与观察可见性投影，再供统计、筛选与分页复用（INV-04 / P0-01） */
export function loadAuthorizedEntries(
  engine: FkbCoreEngine,
  viewerCtx: AuthContext,
  sharedCache?: TimelineCache,
): { entries: EntryMetaRow[]; allRows: EntryMetaRow[]; timelineCache: TimelineCache } {
  const allRows = engine.indexDb.listNonDeletedEntries('recorded_desc');
  const timelineCache = sharedCache ?? createTimelineCache(engine.indexDb, true, allRows);
  const entries = allRows.filter((e) => canReadAdminEntry(engine, viewerCtx, e, timelineCache));
  return { entries, allRows, timelineCache };
}

/** 统一投影当前时点对调用方可见、已归档且 L1 有效的项目清单与标题映射 */
export function collectVisibleActiveProjects(
  engine: FkbCoreEngine,
  viewerCtx: AuthContext,
  rows: readonly EntryMetaRow[],
  timelineCache: TimelineCache,
): { projects: VisibleActiveProject[]; titleById: Record<string, string> } {
  const nowMs = engine.currentTime().getTime();
  const projects: VisibleActiveProject[] = [];
  const titleById: Record<string, string> = {};
  for (const row of rows) {
    if (row.type !== 'project' || row.sensitivity !== 'L1' || row.stage !== 'archived') continue;
    if (
      !canAccessSpace(viewerCtx, {
        audience: row.audience as Audience,
        owner_id: row.owner_id ?? undefined,
        domain: row.domain,
      })
    ) {
      continue;
    }
    const eff = getEffectiveVersionAt(engine.indexDb, row, nowMs, timelineCache);
    if (!eff || eff.frontmatter.type !== 'project' || eff.frontmatter.sensitivity !== 'L1') continue;
    projects.push({
      id: row.id,
      title: eff.frontmatter.stub_title,
      domain: row.domain,
      audience: row.audience as Audience,
    });
    titleById[row.id] = eff.frontmatter.stub_title;
  }
  projects.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  return { projects, titleById };
}

/** 定向加载并投影当前时点可见的活跃 L1 项目清单，避免流水分页等接口全表扫描 entries_meta */
export function loadVisibleActiveProjects(
  engine: FkbCoreEngine,
  viewerCtx: AuthContext,
): { projects: VisibleActiveProject[]; titleById: Record<string, string> } {
  const projectRows = engine.indexDb.listCandidateActiveProjects();
  const timelineCache = createTimelineCache(engine.indexDb, false, projectRows);
  preloadTimelineForRows(engine.indexDb, timelineCache, projectRows);
  return collectVisibleActiveProjects(engine, viewerCtx, projectRows, timelineCache);
}

/** 加载调用方空间内可见的全部日常流水 */
export function loadAuthorizedCaptures(
  engine: FkbCoreEngine,
  viewerCtx: AuthContext,
): CaptureRecentRow[] {
  const rows = engine.indexDb.listRecentCaptures(false);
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

  return paginateList(matched, visibleEntries.length, filter.page, filter.size);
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

  return paginateList(matched, visibleCaptures.length, filter.page, filter.size);
}
