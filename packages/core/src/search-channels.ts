import type {
  EntryFrontmatter,
  SearchInput,
  SearchItemTrace,
  SearchOutput,
  TodoMetaView,
} from '@fkb/schema';
import type { EntryMetaRow, IndexDatabase } from '@fkb/storage';
import { canAccessSpace, type AuthContext } from './authz.js';
import { matchesRecentText } from './search-query.js';
import type { SessionEchoCache } from './session-echo.js';
import type { ResolvedRevision, TimelineCache } from './temporal.js';
import {
  buildTodoBoardSortKey,
  extractTodoExt,
  resolveVisibleActiveTodoProject,
  type TodoBoardSortKey,
} from './todo-governance.js';
import { wrapUntrustedData } from './untrusted.js';

export interface InternalSearchCandidate {
  item: SearchOutput['results'][number];
  rawScore: number;
  trace: SearchItemTrace;
  todoSortKey?: TodoBoardSortKey;
}

export function matchesEventWindow(
  occurredAt: string | null | undefined,
  occurredAfterMs?: number,
  occurredBeforeMs?: number,
): boolean {
  if (occurredAfterMs === undefined && occurredBeforeMs === undefined) return true;
  if (!occurredAt) return false;
  const ms = Date.parse(occurredAt);
  if (!Number.isFinite(ms)) return false;
  if (occurredAfterMs !== undefined && ms < occurredAfterMs) return false;
  if (occurredBeforeMs !== undefined && ms >= occurredBeforeMs) return false;
  return true;
}

export interface SearchMetadataInspectorOptions {
  indexDb: IndexDatabase;
  ctx: AuthContext;
  input: SearchInput;
  isTodoScopedSearch: boolean;
  hasDueFilter: boolean;
  dueAfterMs?: number;
  dueBeforeMs?: number;
  occurredAfterMs?: number;
  occurredBeforeMs?: number;
  nowMs: number;
  timelineCache: TimelineCache;
}

export function createSearchMetadataInspector(opts: SearchMetadataInspectorOptions): {
  matchesMetadataFilters: (row: EntryMetaRow, fm: EntryFrontmatter) => boolean;
  buildTodoMetaView: (row: EntryMetaRow, fm: EntryFrontmatter) => TodoMetaView | undefined;
  buildCandidateSortKey: (row: EntryMetaRow, rev: ResolvedRevision) => TodoBoardSortKey | undefined;
} {
  const {
    indexDb,
    ctx,
    input,
    isTodoScopedSearch,
    hasDueFilter,
    dueAfterMs,
    dueBeforeMs,
    occurredAfterMs,
    occurredBeforeMs,
    nowMs,
    timelineCache,
  } = opts;

  const resolveEffectiveTodoProjectId = (
    fm: EntryFrontmatter,
    rawProjectId?: string,
  ): string | undefined => {
    if (!rawProjectId) return undefined;
    const resolved = resolveVisibleActiveTodoProject(
      indexDb,
      ctx,
      rawProjectId,
      { audience: fm.audience, owner_id: fm.owner_id ?? null, domain: fm.domain },
      nowMs,
      timelineCache,
    );
    return resolved?.id;
  };

  const matchesMetadataFilters = (row: EntryMetaRow, fm: EntryFrontmatter): boolean => {
    if (input.domain && fm.domain !== input.domain) return false;
    if (input.types && !input.types.includes(fm.type)) return false;
    if (input.tag && !(fm.tags ?? []).includes(input.tag)) return false;
    if (!matchesEventWindow(fm.occurred_at, occurredAfterMs, occurredBeforeMs)) return false;

    if (isTodoScopedSearch) {
      if (row.sensitivity !== 'L1' || fm.sensitivity !== 'L1' || fm.type !== 'todo') return false;
      const ext = extractTodoExt(fm.ext);
      if (!ext) return false;
      if (input.todo_statuses && !input.todo_statuses.includes(ext.status)) return false;
      if (input.todo_quadrants && !input.todo_quadrants.includes(ext.quadrant)) return false;
      const effectiveProjectId = resolveEffectiveTodoProjectId(fm, ext.project_id);
      if (input.project_id !== undefined && effectiveProjectId !== input.project_id) return false;
      if (input.without_project === true && effectiveProjectId !== undefined) return false;
      if (input.assignee_id !== undefined && ext.assignee_id !== input.assignee_id) return false;
      if (input.unassigned === true && ext.assignee_id !== undefined) return false;
      if (hasDueFilter) {
        if (!ext.due_at) return false;
        const dueMs = Date.parse(ext.due_at);
        if (!Number.isFinite(dueMs)) return false;
        if (dueAfterMs !== undefined && dueMs < dueAfterMs) return false;
        if (dueBeforeMs !== undefined && dueMs >= dueBeforeMs) return false;
      }
    }
    return true;
  };

  const buildTodoMetaView = (row: EntryMetaRow, fm: EntryFrontmatter): TodoMetaView | undefined => {
    if (row.sensitivity !== 'L1' || fm.sensitivity !== 'L1' || fm.type !== 'todo') return undefined;
    const ext = extractTodoExt(fm.ext);
    if (!ext) return undefined;
    const effectiveProjectId = resolveEffectiveTodoProjectId(fm, ext.project_id);
    return {
      status: ext.status,
      quadrant: ext.quadrant,
      priority: ext.priority,
      ...(effectiveProjectId !== undefined ? { project_id: effectiveProjectId } : {}),
      ...(ext.assignee_id !== undefined ? { assignee_id: ext.assignee_id } : {}),
      ...(ext.due_at !== undefined ? { due_at: ext.due_at } : {}),
      ...(ext.scheduled_at !== undefined ? { scheduled_at: ext.scheduled_at } : {}),
      ...(ext.completed_at !== undefined ? { completed_at: ext.completed_at } : {}),
      is_blocked: Boolean(ext.blocked_reason),
    };
  };

  const buildCandidateSortKey = (
    row: EntryMetaRow,
    rev: ResolvedRevision,
  ): TodoBoardSortKey | undefined => {
    const fm = rev.frontmatter;
    if (row.sensitivity !== 'L1' || fm.sensitivity !== 'L1' || fm.type !== 'todo') return undefined;
    const ext = extractTodoExt(fm.ext);
    if (!ext) return undefined;
    const stageRank =
      rev.validity === 'effective' && fm.stage === 'archived'
        ? 0
        : rev.validity === 'effective' && fm.stage === 'frozen'
          ? 1
          : 2;
    return buildTodoBoardSortKey(fm, ext, stageRank);
  };

  return { matchesMetadataFilters, buildTodoMetaView, buildCandidateSortKey };
}

export interface EphemeralSearchOptions {
  indexDb: IndexDatabase;
  sessionEcho: SessionEchoCache;
  ctx: AuthContext;
  input: SearchInput;
  queries: string[];
  isTodoScopedSearch: boolean;
  isExplicitHistoryQuery: boolean;
  hasEventFilter: boolean;
  occurredAfterMs?: number;
  occurredBeforeMs?: number;
  nowMs: number;
}

/** 近期 L1 流水与本会话 L2 暂存回显：显式历史查询、待办专属查询或按标签筛选时不混入。 */
export function collectEphemeralSearchCandidates(
  opts: EphemeralSearchOptions,
): InternalSearchCandidate[] {
  const {
    indexDb,
    sessionEcho,
    ctx,
    input,
    queries,
    isTodoScopedSearch,
    isExplicitHistoryQuery,
    hasEventFilter,
    occurredAfterMs,
    occurredBeforeMs,
    nowMs,
  } = opts;

  if (
    input.tag ||
    isTodoScopedSearch ||
    isExplicitHistoryQuery ||
    (!input.include_recent_captures && !input.unconsolidated_only)
  ) {
    return [];
  }

  const out: InternalSearchCandidate[] = [];
  const captures = indexDb.listRecentCaptures(input.unconsolidated_only);
  for (const cap of captures) {
    if (
      !canAccessSpace(ctx, {
        audience: cap.audience,
        owner_id: cap.owner_id ?? undefined,
        domain: cap.domain,
      })
    ) {
      continue;
    }
    if (input.domain && cap.domain !== input.domain) continue;
    if (!matchesEventWindow(cap.occurred_at, occurredAfterMs, occurredBeforeMs)) continue;
    if (!matchesRecentText(queries, cap.content_l1, cap.domain)) continue;

    out.push({
      item: {
        id: cap.id,
        source_kind: 'capture',
        sensitivity: 'L1',
        audience: cap.audience,
        domain: cap.domain,
        ...(cap.occurred_at ? { occurred_at: cap.occurred_at } : {}),
        stub_title: `[流水/${cap.kind}] ${cap.domain}`,
        snippet: wrapUntrustedData(cap.user_id, cap.content_l1),
        score: 0.7,
        locked_l2: false,
        tags: [],
        related_entity_ids: [],
      },
      rawScore: 0.7,
      trace: {
        matched_by: ['recent_capture'],
        fts_rank: null,
        base_score: 0.7,
        alias_bonus: 0,
        hop_bonus: 0,
        stage_decay: 1,
        final_score: 0.7,
      },
    });
  }

  if (!input.unconsolidated_only && !hasEventFilter) {
    const echoes = sessionEcho.listForSession(ctx.user.user_id, ctx.client.client_id, {
      domain: input.domain,
      nowMs,
    });
    for (const echo of echoes) {
      if (
        !canAccessSpace(ctx, {
          audience: echo.audience,
          owner_id: echo.audience === 'private' ? echo.user_id : undefined,
          domain: echo.domain,
        })
      ) {
        continue;
      }
      if (!matchesRecentText(queries, echo.content, echo.domain)) continue;
      out.push({
        item: {
          id: echo.capture_id,
          source_kind: 'session_echo',
          sensitivity: 'L2',
          audience: echo.audience,
          domain: echo.domain,
          stub_title: `[本会话暂存·加密归档中] ${echo.domain}`,
          snippet: wrapUntrustedData(echo.user_id, `[本会话暂存·加密归档中] ${echo.content}`),
          score: 0.75,
          locked_l2: false,
          tags: [],
          related_entity_ids: [],
        },
        rawScore: 0.75,
        trace: {
          matched_by: ['session_echo'],
          fts_rank: null,
          base_score: 0.75,
          alias_bonus: 0,
          hop_bonus: 0,
          stage_decay: 1,
          final_score: 0.75,
        },
      });
    }
  }

  return out;
}
