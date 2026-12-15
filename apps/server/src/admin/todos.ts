import {
  buildTodoBoardSortKey,
  canAccessSpace,
  compareTodoBoardKeys,
  createTimelineCache,
  extractTodoExt,
  getEffectiveVersionAt,
  isEligibleTodoAssigneeRow,
  resolveVisibleActiveTodoProject,
  TODO_DONE_RECENT_WINDOW_MS,
  TODO_DUE_SOON_WINDOW_MS,
  TODO_FREEZE_MIN_AGE_MS,
  type AuthContext,
  type FkbCoreEngine,
  type TimelineCache,
  type TodoBoardSortKey,
} from '@fkb/core';
import type { Audience, TodoPriority, TodoQuadrant, TodoStatus } from '@fkb/schema';
import type { EntryMetaRow, UserRow } from '@fkb/storage';
import { parseJsonArray, toLocalDateKey } from './helpers.js';
import type { ServerPageMeta } from './types.js';

export const TODO_PAGE_SIZES = [12, 20, 50] as const;

export type TodoDuePreset = '' | 'urgent' | 'soon' | 'has_due';

export interface TodoFilterQuery {
  view: 'status' | 'quadrant';
  q: string;
  duePreset: TodoDuePreset;
  audience: string;
  domain: string;
  project: string;
  tag: string;
  assignee: string;
  statuses: TodoStatus[];
  quadrants: TodoQuadrant[];
  dueAfter: string;
  dueBefore: string;
  includeOlderDone: boolean;
  includeDoneInQuadrant: boolean;
  showCanceled: boolean;
  showFrozen: boolean;
  page: number;
  canceledPage: number;
  frozenPage: number;
  size: number;
}

export interface TodoDueBadge {
  kind: 'overdue' | 'today' | 'soon';
  label: string;
}

export interface TodoCardView {
  id: string;
  version: number;
  stage: 'archived' | 'frozen';
  audience: Audience;
  owner_id: string | null;
  domain: string;
  stub_title: string;
  body_plain: string;
  tags: string[];
  recorded_at: string;
  created_by: string;
  updated_by: string;
  status: TodoStatus;
  quadrant: TodoQuadrant;
  priority: TodoPriority;
  project_id?: string;
  project_title?: string;
  assignee_id?: string;
  assignee_name?: string;
  assignee_invalid: boolean;
  due_at?: string;
  scheduled_at?: string;
  completed_at?: string;
  blocked_reason?: string;
  due_badge: TodoDueBadge | null;
  schedule_conflict: boolean;
  can_freeze: boolean;
  sortKey: TodoBoardSortKey;
}

export interface TodoProjectOption {
  id: string;
  title: string;
  domain: string;
  audience: Audience;
}

export interface TodoAssigneeOption {
  user_id: string;
  display_name: string;
  allowed_workspaces: string[];
}

export interface TodoBoardSummary {
  doingCount: number;
  urgentDueCount: number;
  q1ActiveCount: number;
  recentDoneCount: number;
}

export interface TodoBoardState {
  sessionBound: boolean;
  currentUserId: string;
  filters: TodoFilterQuery;
  mainItems: TodoCardView[];
  mainMeta: ServerPageMeta;
  canceledItems: TodoCardView[];
  canceledMeta: ServerPageMeta;
  frozenItems: TodoCardView[];
  frozenMeta: ServerPageMeta;
  domains: string[];
  tags: string[];
  projects: TodoProjectOption[];
  assignees: TodoAssigneeOption[];
  activeTotalCount: number;
  summary: TodoBoardSummary;
}

const VALID_TODO_STATUSES = new Set<TodoStatus>(['backlog', 'todo', 'doing', 'done', 'canceled']);
const VALID_TODO_QUADRANTS = new Set<TodoQuadrant>(['q1', 'q2', 'q3', 'q4']);

function parseBoolFlag(raw: string | undefined): boolean {
  return raw === '1' || raw === 'true' || raw === 'on';
}

function parsePositiveInt(raw: string | undefined, fallback = 1): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

function parseSize(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isInteger(n) && (TODO_PAGE_SIZES as readonly number[]).includes(n) ? n : 20;
}

function parseStatusList(raw: string | undefined): TodoStatus[] {
  if (!raw) return [];
  const out: TodoStatus[] = [];
  for (const part of raw.split(',')) {
    const v = part.trim() as TodoStatus;
    if (VALID_TODO_STATUSES.has(v) && !out.includes(v)) out.push(v);
  }
  return out;
}

function parseQuadrantList(raw: string | undefined): TodoQuadrant[] {
  if (!raw) return [];
  const out: TodoQuadrant[] = [];
  for (const part of raw.split(',')) {
    const v = part.trim() as TodoQuadrant;
    if (VALID_TODO_QUADRANTS.has(v) && !out.includes(v)) out.push(v);
  }
  return out;
}

export function parseTodoFilterQuery(query: Record<string, string | undefined>): TodoFilterQuery {
  const rawView = (query['tview'] ?? '').trim();
  const view: 'status' | 'quadrant' = rawView === 'quadrant' ? 'quadrant' : 'status';
  const rawTag = (query['ttag'] ?? '').replace(/^#+/, '').trim().toLowerCase();
  const rawDue = (query['tdue'] ?? '').trim();
  const duePreset: TodoDuePreset =
    rawDue === 'urgent' || rawDue === 'soon' || rawDue === 'has_due' ? rawDue : '';
  return {
    view,
    q: (query['tq'] ?? '').trim(),
    duePreset,
    audience: (query['taud'] ?? '').trim(),
    domain: (query['tdom'] ?? '').trim(),
    project: (query['tproj'] ?? '').trim(),
    tag: rawTag,
    assignee: (query['tass'] ?? '').trim(),
    statuses: parseStatusList(query['tstatus']),
    quadrants: parseQuadrantList(query['tquad']),
    dueAfter: (query['tdue_after'] ?? '').trim(),
    dueBefore: (query['tdue_before'] ?? '').trim(),
    includeOlderDone: parseBoolFlag(query['tolder_done']),
    includeDoneInQuadrant: parseBoolFlag(query['tq_done']),
    showCanceled: parseBoolFlag(query['tcanceled']),
    showFrozen: parseBoolFlag(query['tfrozen']),
    page: parsePositiveInt(query['tpage'], 1),
    canceledPage: parsePositiveInt(query['tcpage'], 1),
    frozenPage: parsePositiveInt(query['tfpage'], 1),
    size: parseSize(query['tsize']),
  };
}

/** 按 Asia/Shanghai 计算非终态待办的截止徽章（已逾期 → 今日到期 → 72h 临期，终态永不标逾期）。 */
export function computeTodoDueBadge(
  status: TodoStatus,
  dueAt: string | undefined,
  nowDate: Date,
): TodoDueBadge | null {
  if (status === 'done' || status === 'canceled' || !dueAt) return null;
  const dueMs = Date.parse(dueAt);
  if (!Number.isFinite(dueMs)) return null;
  const nowMs = nowDate.getTime();
  if (dueMs < nowMs) {
    return { kind: 'overdue', label: '已逾期' };
  }
  const todayKey = toLocalDateKey(nowDate);
  if (toLocalDateKey(new Date(dueMs)) === todayKey) {
    return { kind: 'today', label: '今日到期' };
  }
  if (dueMs <= nowMs + TODO_DUE_SOON_WINDOW_MS) {
    return { kind: 'soon', label: '72h 内临期' };
  }
  return null;
}

function paginateSlice<T>(
  list: readonly T[],
  totalUniverse: number,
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
      totalItems: totalUniverse,
      matchedCount,
      page,
      size,
      totalPages,
    },
  };
}

export function createEmptyTodoBoardState(filters: TodoFilterQuery): TodoBoardState {
  const emptyMeta: ServerPageMeta = {
    totalItems: 0,
    matchedCount: 0,
    page: 1,
    size: filters.size,
    totalPages: 1,
  };
  return {
    sessionBound: false,
    currentUserId: '',
    filters,
    mainItems: [],
    mainMeta: emptyMeta,
    canceledItems: [],
    canceledMeta: emptyMeta,
    frozenItems: [],
    frozenMeta: emptyMeta,
    domains: [],
    tags: [],
    projects: [],
    assignees: [],
    activeTotalCount: 0,
    summary: { doingCount: 0, urgentDueCount: 0, q1ActiveCount: 0, recentDoneCount: 0 },
  };
}

/**
 * 严格基于已登录用户会话与空间投影构建 8788 待办看板状态。
 * 先过滤权限、时效与 L1 资格，再生成卡片、筛选项、分组计数与服务端分页。
 */
export function buildTodoBoardState(
  engine: FkbCoreEngine,
  viewerCtx: AuthContext,
  rawFilters: TodoFilterQuery,
  sharedTimelineCache?: TimelineCache,
): TodoBoardState {
  const nowDate = engine.currentTime();
  const nowMs = nowDate.getTime();
  const filters: TodoFilterQuery = { ...rawFilters };

  const allMeta = engine.indexDb.db
    .prepare(`SELECT * FROM entries_meta WHERE stage != 'deleted' ORDER BY id ASC`)
    .all() as EntryMetaRow[];
  const timelineCache = sharedTimelineCache ?? createTimelineCache(engine.indexDb, true, allMeta);

  // 加载活跃用户映射（供负责人名称展示与失效检测）
  const allUsers = engine.controlDb.db
    .prepare(`SELECT * FROM users ORDER BY created_at ASC`)
    .all() as UserRow[];
  const userById = new Map<string, UserRow>(allUsers.map((u) => [u.user_id, u]));
  const activeAssignees: TodoAssigneeOption[] = allUsers
    .filter((u) => u.status === 'ACTIVE')
    .map((u) => ({
      user_id: u.user_id,
      display_name: u.display_name,
      allowed_workspaces: parseJsonArray(u.allowed_workspaces_json),
    }));

  // 仅收集当前有效、已归档、L1 且对 viewerCtx 可见的项目
  const visibleProjects: TodoProjectOption[] = [];
  for (const row of allMeta) {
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
    visibleProjects.push({
      id: row.id,
      title: eff.frontmatter.stub_title,
      domain: row.domain,
      audience: row.audience as Audience,
    });
  }
  visibleProjects.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));

  // 领域变化时刷新项目候选并清空不再匹配的项目选择
  const scopedProjects = filters.domain
    ? visibleProjects.filter((p) => p.domain === filters.domain)
    : visibleProjects;
  if (
    filters.project &&
    filters.project !== '__none__' &&
    !scopedProjects.some((p) => p.id === filters.project)
  ) {
    filters.project = '';
  }

  // 先投影全部对 viewerCtx 可见、当前有效且为 L1 的 archived/frozen 待办
  const visibleTodos: TodoCardView[] = [];
  const domainSet = new Set<string>();
  const tagSet = new Set<string>();

  for (const row of allMeta) {
    if (row.type !== 'todo' || row.sensitivity !== 'L1') continue;
    if (row.stage !== 'archived' && row.stage !== 'frozen') continue;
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
    if (!eff || eff.frontmatter.type !== 'todo' || eff.frontmatter.sensitivity !== 'L1') continue;
    const fm = eff.frontmatter;
    const ext = extractTodoExt(fm.ext);
    if (!ext) continue;

    domainSet.add(fm.domain);
    const tags = fm.tags ?? [];
    for (const t of tags) tagSet.add(t);

    const visibleProj = resolveVisibleActiveTodoProject(
      engine.indexDb,
      viewerCtx,
      ext.project_id,
      { audience: fm.audience, owner_id: fm.owner_id ?? null, domain: fm.domain },
      nowMs,
      timelineCache,
    );

    const assigneeRow = ext.assignee_id ? userById.get(ext.assignee_id) : undefined;
    const assigneeInvalid = Boolean(
      ext.assignee_id &&
        !isEligibleTodoAssigneeRow(assigneeRow, {
          audience: fm.audience,
          owner_id: fm.owner_id ?? null,
          domain: fm.domain,
        }),
    );

    const dueMs = ext.due_at ? Date.parse(ext.due_at) : Number.NaN;
    const schedMs = ext.scheduled_at ? Date.parse(ext.scheduled_at) : Number.NaN;
    const scheduleConflict = Number.isFinite(dueMs) && Number.isFinite(schedMs) && schedMs > dueMs;
    const stageRank = row.stage === 'archived' ? 0 : 1;
    const recordedMs = Date.parse(fm.recorded_at);
    const canFreeze =
      row.stage === 'archived' &&
      (ext.status === 'done' || ext.status === 'canceled') &&
      Number.isFinite(recordedMs) &&
      nowMs - recordedMs >= TODO_FREEZE_MIN_AGE_MS;

    visibleTodos.push({
      id: fm.id,
      version: fm.version,
      stage: row.stage as 'archived' | 'frozen',
      audience: fm.audience,
      owner_id: fm.owner_id ?? null,
      domain: fm.domain,
      stub_title: fm.stub_title,
      body_plain: eff.bodyPlain ?? '',
      tags,
      recorded_at: fm.recorded_at,
      created_by: fm.created_by,
      updated_by: fm.updated_by,
      status: ext.status,
      quadrant: ext.quadrant,
      priority: ext.priority,
      ...(visibleProj ? { project_id: visibleProj.id, project_title: visibleProj.stub_title } : {}),
      ...(ext.assignee_id ? { assignee_id: ext.assignee_id } : {}),
      ...(assigneeRow ? { assignee_name: assigneeRow.display_name } : {}),
      assignee_invalid: assigneeInvalid,
      ...(ext.due_at ? { due_at: ext.due_at } : {}),
      ...(ext.scheduled_at ? { scheduled_at: ext.scheduled_at } : {}),
      ...(ext.completed_at ? { completed_at: ext.completed_at } : {}),
      ...(ext.blocked_reason ? { blocked_reason: ext.blocked_reason } : {}),
      due_badge: computeTodoDueBadge(ext.status, ext.due_at, nowDate),
      schedule_conflict: scheduleConflict,
      can_freeze: canFreeze,
      sortKey: buildTodoBoardSortKey(fm, ext, stageRank),
    });
  }

  for (const p of visibleProjects) domainSet.add(p.domain);

  const dueAfterMs = filters.dueAfter ? Date.parse(filters.dueAfter) : Number.NaN;
  const dueBeforeMs = filters.dueBefore ? Date.parse(filters.dueBefore) : Number.NaN;
  const hasDueAfter = Number.isFinite(dueAfterMs);
  const hasDueBefore = Number.isFinite(dueBeforeMs);

  const kwLower = filters.q.toLowerCase();
  const matchesCommonFilters = (card: TodoCardView): boolean => {
    if (kwLower) {
      const hay = `${card.stub_title} ${card.body_plain} ${card.blocked_reason ?? ''} ${card.project_title ?? ''} ${card.domain} ${card.tags.join(' ')}`.toLowerCase();
      if (!hay.includes(kwLower)) return false;
    }
    if (filters.duePreset === 'urgent') {
      if (card.due_badge?.kind !== 'overdue' && card.due_badge?.kind !== 'today') return false;
    } else if (filters.duePreset === 'soon') {
      if (!card.due_badge) return false;
    } else if (filters.duePreset === 'has_due') {
      if (!card.due_at) return false;
    }
    if (filters.audience && card.audience !== filters.audience) return false;
    if (filters.domain && card.domain !== filters.domain) return false;
    if (filters.project === '__none__') {
      if (card.project_id !== undefined) return false;
    } else if (filters.project) {
      if (card.project_id !== filters.project) return false;
    }
    if (filters.tag && !card.tags.includes(filters.tag)) return false;
    if (filters.assignee === '__me__') {
      if (card.assignee_id !== viewerCtx.user.user_id) return false;
    } else if (filters.assignee === '__unassigned__') {
      if (card.assignee_id !== undefined) return false;
    } else if (filters.assignee) {
      if (card.assignee_id !== filters.assignee) return false;
    }
    if (filters.statuses.length > 0 && !filters.statuses.includes(card.status)) return false;
    if (filters.quadrants.length > 0 && !filters.quadrants.includes(card.quadrant)) return false;
    if (hasDueAfter || hasDueBefore) {
      if (!card.due_at) return false;
      const ms = Date.parse(card.due_at);
      if (!Number.isFinite(ms)) return false;
      if (hasDueAfter && ms < dueAfterMs) return false;
      if (hasDueBefore && ms >= dueBeforeMs) return false;
    }
    return true;
  };

  const filtered = visibleTodos
    .filter(matchesCommonFilters)
    .sort((a, b) => compareTodoBoardKeys(a.sortKey, b.sortKey));

  const doneRecentCutoffMs = nowMs - TODO_DONE_RECENT_WINDOW_MS;

  // 冷冻优先：冷冻项（含冷冻的取消项与冷冻的完成项）仅归入冷冻组，不与取消组或主视图重复
  const frozenAll = filtered.filter((c) => c.stage === 'frozen');
  const canceledAll = filtered.filter((c) => c.stage === 'archived' && c.status === 'canceled');
  const mainAll = filtered.filter((c) => {
    if (c.stage !== 'archived' || c.status === 'canceled') return false;
    if (filters.view === 'status') {
      if (c.status === 'done' && !filters.includeOlderDone) {
        const compMs = c.completed_at ? Date.parse(c.completed_at) : Number.NaN;
        return Number.isFinite(compMs) && compMs >= doneRecentCutoffMs;
      }
      return true;
    }
    // 四象限视图默认显示三个未完结状态，勾选“已完成”才加入所有未冷冻完成项
    if (c.status === 'done' && !filters.includeDoneInQuadrant) return false;
    return true;
  });

  const mainPage = paginateSlice(
    mainAll,
    visibleTodos.filter((c) => c.stage === 'archived' && c.status !== 'canceled').length,
    filters.page,
    filters.size,
  );
  const canceledPage = paginateSlice(
    filters.showCanceled ? canceledAll : [],
    visibleTodos.filter((c) => c.stage === 'archived' && c.status === 'canceled').length,
    filters.canceledPage,
    filters.size,
  );
  const frozenPage = paginateSlice(
    filters.showFrozen ? frozenAll : [],
    visibleTodos.filter((c) => c.stage === 'frozen').length,
    filters.frozenPage,
    filters.size,
  );

  const activeTodos = visibleTodos.filter(
    (c) => c.stage === 'archived' && (c.status === 'backlog' || c.status === 'todo' || c.status === 'doing'),
  );
  const activeTotalCount = activeTodos.length;
  const summary: TodoBoardSummary = {
    doingCount: activeTodos.filter((c) => c.status === 'doing').length,
    urgentDueCount: activeTodos.filter(
      (c) => c.due_badge?.kind === 'overdue' || c.due_badge?.kind === 'today',
    ).length,
    q1ActiveCount: activeTodos.filter((c) => c.quadrant === 'q1').length,
    recentDoneCount: visibleTodos.filter((c) => {
      if (c.stage !== 'archived' || c.status !== 'done') return false;
      const compMs = c.completed_at ? Date.parse(c.completed_at) : Number.NaN;
      return Number.isFinite(compMs) && compMs >= doneRecentCutoffMs;
    }).length,
  };

  return {
    sessionBound: true,
    currentUserId: viewerCtx.user.user_id,
    filters,
    mainItems: mainPage.items,
    mainMeta: mainPage.meta,
    canceledItems: canceledPage.items,
    canceledMeta: canceledPage.meta,
    frozenItems: frozenPage.items,
    frozenMeta: frozenPage.meta,
    domains: Array.from(domainSet).sort(),
    tags: Array.from(tagSet).sort(),
    projects: scopedProjects,
    assignees: activeAssignees,
    activeTotalCount,
    summary,
  };
}
