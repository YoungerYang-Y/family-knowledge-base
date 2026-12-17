import {
  ContextInputSchema,
  FkbError,
  type ContextInput,
  type ContextOutput,
  type EntryFrontmatter,
  type QuestionPackOutput,
} from '@fkb/schema';
import type { ControlDatabase, EntryMetaRow, IndexDatabase } from '@fkb/storage';
import { canAccessRowSpace, canAccessSpace, type AuthContext } from './authz.js';
import {
  buildApprovalQueuePage,
  isProposalL2Meta,
  listVisiblePendingProposalsForQueue,
  listVisiblePendingTicketsForQueue,
} from './governance-queue-reader.js';
import { evaluateObservationAtRead } from './observations.js';
import { buildQuestionPack } from './question-pack.js';
import {
  createTimelineCache,
  getCachedUnconsolidatedCaptures,
  getEffectiveVersionAt,
  resolveEntryTimeline,
  type ResolvedRevision,
  type TimelineCache,
} from './temporal.js';
import {
  buildTodoBoardSortKey,
  compareTodoBoardKeys,
  extractTodoExt,
  TODO_DUE_SOON_WINDOW_MS,
  type TodoBoardSortKey,
} from './todo-governance.js';
import { wrapAuthoredData } from './untrusted.js';
import { parseSchemaOrThrow } from './validation.js';

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

function heatMapLength(output: ContextOutput): number {
  const {
    domain_pack: _domainPack,
    question_pack: _questionPack,
    approval_queue: _approvalQueue,
    ...heatMap
  } = output;
  return JSON.stringify(heatMap).length;
}

function boundHeatMap(output: ContextOutput): ContextOutput {
  if (heatMapLength(output) <= 1500) return output;
  const origSummary = output.steward_summary;
  const hasReviewObs = Boolean(origSummary?.review_observation_ids?.length);
  const omitted: NonNullable<ContextOutput['truncation']> = {
    entities_directory: output.entities_directory.length,
    calibrations: output.calibrations.length,
    redlines: output.redlines.length,
    active_focus: output.active_focus.length,
    pending_l2_stub_ids: origSummary?.pending_l2_stub_ids?.length ?? 0,
    ...(hasReviewObs
      ? { review_observation_ids: origSummary?.review_observation_ids?.length ?? 0 }
      : {}),
    // 零超限预留策略（v1.8 §3.1）：先预占 steward_summary_omitted: true，不挤掉红线
    ...(origSummary !== undefined ? { steward_summary_omitted: true } : {}),
  };

  const { steward_summary: _droppedSummary, ...rest } = output;
  const bounded: ContextOutput = {
    ...rest,
    entities_directory: [],
    calibrations: [],
    redlines: [],
    active_focus: [],
    truncation: omitted,
  };

  type NumericTruncationKey =
    | 'entities_directory'
    | 'calibrations'
    | 'redlines'
    | 'active_focus'
    | 'pending_l2_stub_ids'
    | 'review_observation_ids';

  // 每个分类只取稳定前缀，按完整JSON计量，绝不裁断已包装的摘要。
  function keepPrefix<T>(source: T[], target: T[], key: NumericTruncationKey): void {
    for (const item of source) {
      target.push(item);
      omitted[key] = (omitted[key] ?? 0) - 1;
      if (heatMapLength(bounded) > 1500) {
        target.pop();
        omitted[key] = (omitted[key] ?? 0) + 1;
        break;
      }
    }
  }

  keepPrefix(output.redlines, bounded.redlines, 'redlines');
  if (omitted.redlines === 0) {
    keepPrefix(output.calibrations, bounded.calibrations, 'calibrations');
    keepPrefix(output.entities_directory, bounded.entities_directory, 'entities_directory');
    keepPrefix(output.active_focus, bounded.active_focus, 'active_focus');

    if (origSummary !== undefined) {
      const scalarSummary: NonNullable<ContextOutput['steward_summary']> = {
        ...(origSummary.unconsolidated_l1_count !== undefined
          ? { unconsolidated_l1_count: origSummary.unconsolidated_l1_count }
          : {}),
        ...(origSummary.pending_l2_stub_ids !== undefined ? { pending_l2_stub_ids: [] } : {}),
        ...(hasReviewObs ? { review_observation_ids: [] } : {}),
        ...(origSummary.pending_proposal_count !== undefined
          ? { pending_proposal_count: origSummary.pending_proposal_count }
          : {}),
        ...(origSummary.pending_l2_proposal_count !== undefined
          ? { pending_l2_proposal_count: origSummary.pending_l2_proposal_count }
          : {}),
        ...(origSummary.pending_ticket_count !== undefined
          ? { pending_ticket_count: origSummary.pending_ticket_count }
          : {}),
      };
      delete omitted.steward_summary_omitted;
      bounded.steward_summary = scalarSummary;
      if (heatMapLength(bounded) > 1500) {
        delete bounded.steward_summary;
        omitted.steward_summary_omitted = true;
      } else {
        if (origSummary.pending_l2_stub_ids && bounded.steward_summary.pending_l2_stub_ids) {
          keepPrefix(
            origSummary.pending_l2_stub_ids,
            bounded.steward_summary.pending_l2_stub_ids,
            'pending_l2_stub_ids',
          );
        }
        if (
          hasReviewObs &&
          origSummary.review_observation_ids &&
          bounded.steward_summary.review_observation_ids
        ) {
          keepPrefix(
            origSummary.review_observation_ids,
            bounded.steward_summary.review_observation_ids,
            'review_observation_ids',
          );
        }
      }
    }
  }
  return bounded;
}

export function buildContext(
  indexDb: IndexDatabase,
  ctx: AuthContext,
  rawInput: ContextInput,
  now: Date,
  controlDb?: ControlDatabase,
): ContextOutput {
  const input = parseSchemaOrThrow(ContextInputSchema, rawInput, 'Invalid tool arguments');
  if (input.approval_cursor !== undefined && !input.include_approval_queue) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      'approval_cursor can only be used when include_approval_queue is true',
    );
  }
  const nowDate = now;
  const asOfMs = nowDate.getTime();
  const cutoffMs = asOfMs - FOURTEEN_DAYS_MS;

  const rows = indexDb.listNonDeletedEntries('id_asc');
  const visibleRows = rows.filter((r) => canAccessRowSpace(ctx, r));
  const timelineCache: TimelineCache = createTimelineCache(indexDb, true, rows);

  const activeEntries: Array<{ row: EntryMetaRow; rev: ResolvedRevision }> = [];
  const expiredRedlines: Array<{ row: EntryMetaRow; fm: EntryFrontmatter }> = [];
  const reviewObsEntries: Array<{ row: EntryMetaRow; rev: ResolvedRevision }> = [];
  const pendingL2StubIds: string[] = [];

  for (const row of visibleRows) {
    const timeline = resolveEntryTimeline(indexDb, row, asOfMs, timelineCache);
    const eff = getEffectiveVersionAt(indexDb, row, asOfMs, timelineCache);

    if (row.stage === 'archived' && row.sensitivity === 'L2' && eff) {
      pendingL2StubIds.push(row.id);
    }

    if (eff && row.stage !== 'frozen' && row.stage !== 'deprecated') {
      if (eff.frontmatter.knowledge_kind === 'observation') {
        const obsEval = evaluateObservationAtRead(indexDb, ctx, eff.frontmatter, asOfMs, timelineCache);
        if (obsEval.blocked) continue;
        if (obsEval.exitsDefaultAnswer) {
          reviewObsEntries.push({ row, rev: eff });
          continue;
        }
      }
      activeEntries.push({ row, rev: eff });
    } else if (row.is_redline === 1 && row.redline_l1_summary && row.stage === 'archived') {
      const latest = timeline[timeline.length - 1];
      if (latest && latest.validity === 'expired') {
        expiredRedlines.push({ row, fm: latest.frontmatter });
      }
    }
  }

  const entitiesDirectory = activeEntries
    .filter(({ rev }) => rev.frontmatter.type === 'entity')
    .map(({ rev }) => ({
      id: rev.frontmatter.id,
      stub_title: rev.frontmatter.stub_title,
      aliases: rev.frontmatter.aliases,
      domain: rev.frontmatter.domain,
      audience: rev.frontmatter.audience,
      type: rev.frontmatter.type,
    }))
    .sort((a, b) => a.stub_title.localeCompare(b.stub_title) || a.id.localeCompare(b.id));

  const calibrations = activeEntries
    .filter(({ rev }) => rev.frontmatter.is_calibration && rev.frontmatter.sensitivity !== 'L2')
    .map(({ rev }) => ({
      id: rev.frontmatter.id,
      domain: rev.frontmatter.domain,
      stub_title: rev.frontmatter.stub_title,
      summary: wrapAuthoredData(
        ctx.user.user_id,
        rev.frontmatter,
        rev.bodyPlain ?? rev.frontmatter.stub_title,
        200,
      ),
    }))
    .sort((a, b) => a.domain.localeCompare(b.domain) || a.id.localeCompare(b.id));

  const redlines = [
    ...activeEntries
      .filter(({ rev }) => rev.frontmatter.is_redline && rev.frontmatter.redline_l1_summary)
      .map(({ rev }) => ({
        id: rev.frontmatter.id,
        domain: rev.frontmatter.domain,
        redline_l1_summary: wrapAuthoredData(
          ctx.user.user_id,
          rev.frontmatter,
          rev.frontmatter.redline_l1_summary!,
          120,
        ),
      })),
    ...expiredRedlines.map(({ fm }) => ({
      id: fm.id,
      domain: fm.domain,
      redline_l1_summary: wrapAuthoredData(
        ctx.user.user_id,
        fm,
        `[到期需复核] ${fm.redline_l1_summary!}`,
        120,
      ),
    })),
  ].sort((a, b) => a.id.localeCompare(b.id));

  const todoFocusEntries: Array<{
    group: number;
    sortKey: TodoBoardSortKey;
    item: ContextOutput['active_focus'][number];
  }> = [];
  for (const { row, rev } of activeEntries) {
    const fm = rev.frontmatter;
    if (fm.type !== 'todo' || fm.sensitivity !== 'L1' || row.stage !== 'archived') continue;
    const ext = extractTodoExt(fm.ext);
    if (!ext) continue;
    if (ext.status === 'backlog' || ext.status === 'done' || ext.status === 'canceled') continue;

    const dueMs = ext.due_at !== undefined ? Date.parse(ext.due_at) : Number.NaN;
    const isOverdue = Number.isFinite(dueMs) && dueMs < asOfMs;
    const isDueSoon = Number.isFinite(dueMs) && dueMs <= asOfMs + TODO_DUE_SOON_WINDOW_MS;
    const isDoing = ext.status === 'doing';
    const isQ1 = ext.quadrant === 'q1';
    if (!isDoing && !(ext.status === 'todo' && (isQ1 || isDueSoon))) continue;

    const group = isOverdue ? 0 : isDoing ? 1 : isQ1 ? 2 : 3;
    todoFocusEntries.push({
      group,
      sortKey: buildTodoBoardSortKey(fm, ext, 0),
      item: {
        id: fm.id,
        type: fm.type,
        domain: fm.domain,
        stub_title: fm.stub_title,
        updated_at: fm.recorded_at,
      },
    });
  }
  todoFocusEntries.sort((a, b) => a.group - b.group || compareTodoBoardKeys(a.sortKey, b.sortKey));

  const nonTodoFocus = activeEntries
    .filter(
      ({ rev }) =>
        (rev.frontmatter.type === 'goal' ||
          rev.frontmatter.type === 'decision' ||
          rev.frontmatter.type === 'project') &&
        Date.parse(rev.frontmatter.recorded_at) >= cutoffMs,
    )
    .map(({ rev }) => ({
      id: rev.frontmatter.id,
      type: rev.frontmatter.type,
      domain: rev.frontmatter.domain,
      stub_title: rev.frontmatter.stub_title,
      updated_at: rev.frontmatter.recorded_at,
    }))
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || a.id.localeCompare(b.id));

  const activeFocus: ContextOutput['active_focus'] = [
    ...todoFocusEntries.map((entry) => entry.item),
    ...nonTodoFocus,
  ];

  let domainPack: ContextOutput['domain_pack'];
  if (input.domain && input.include_domain_pack) {
    domainPack = activeEntries
      .filter(
        ({ rev }) =>
          rev.frontmatter.domain === input.domain &&
          rev.frontmatter.sensitivity !== 'L2' &&
          (rev.frontmatter.importance === 'high' || rev.frontmatter.importance === 'critical'),
      )
      .map(({ rev }) => ({
        id: rev.frontmatter.id,
        stub_title: rev.frontmatter.stub_title,
        importance: rev.frontmatter.importance as 'high' | 'critical',
        summary: wrapAuthoredData(
          ctx.user.user_id,
          rev.frontmatter,
          rev.bodyPlain ?? rev.frontmatter.stub_title,
          200,
        ),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  let questionPack: QuestionPackOutput | undefined;
  if (input.pack_id) {
    questionPack = buildQuestionPack(
      indexDb,
      controlDb,
      ctx,
      input.pack_id,
      input.domain,
      nowDate,
      activeEntries,
      reviewObsEntries,
      timelineCache,
    );
  }

  const userRow = controlDb ? controlDb.getUser(ctx.user.user_id) : null;
  let stewardSummary: ContextOutput['steward_summary'];
  if (ctx.client.can_curate || ctx.client.can_arbitrate) {
    const summary: NonNullable<ContextOutput['steward_summary']> = {};
    if (ctx.client.can_curate) {
      const unconsolidated = getCachedUnconsolidatedCaptures(indexDb, timelineCache).filter((c) =>
        canAccessSpace(ctx, {
          audience: c.audience,
          owner_id: c.owner_id ?? undefined,
          domain: c.domain,
        }),
      );
      const reviewObsIds = reviewObsEntries.map(({ row }) => row.id).sort();
      summary.unconsolidated_l1_count = unconsolidated.length;
      summary.pending_l2_stub_ids = pendingL2StubIds;
      if (reviewObsIds.length > 0) {
        summary.review_observation_ids = reviewObsIds;
      }
    }
    const visibleProposals = controlDb
      ? listVisiblePendingProposalsForQueue(indexDb, controlDb, ctx, userRow, asOfMs, undefined, timelineCache)
      : [];
    summary.pending_proposal_count = visibleProposals.length;
    summary.pending_l2_proposal_count = visibleProposals.filter((p) =>
      isProposalL2Meta(indexDb, p, timelineCache),
    ).length;

    if (ctx.client.can_arbitrate === true) {
      const visibleTickets = controlDb
        ? listVisiblePendingTicketsForQueue(indexDb, controlDb, ctx, userRow, timelineCache)
        : [];
      summary.pending_ticket_count = visibleTickets.length;
    }
    stewardSummary = summary;
  }

  let approvalQueue: ContextOutput['approval_queue'];
  if (input.include_approval_queue && (ctx.client.can_curate || ctx.client.can_arbitrate) && controlDb) {
    approvalQueue = buildApprovalQueuePage({
      indexDb,
      controlDb,
      ctx,
      userRow,
      nowMs: asOfMs,
      domainFilter: input.domain,
      cursor: input.approval_cursor,
      timelineCache,
    });
  }

  return boundHeatMap({
    generated_at: nowDate.toISOString(),
    entities_directory: entitiesDirectory,
    calibrations,
    redlines,
    active_focus: activeFocus,
    ...(domainPack !== undefined ? { domain_pack: domainPack } : {}),
    ...(questionPack !== undefined ? { question_pack: questionPack } : {}),
    ...(approvalQueue !== undefined ? { approval_queue: approvalQueue } : {}),
    ...(stewardSummary !== undefined ? { steward_summary: stewardSummary } : {}),
  });
}
