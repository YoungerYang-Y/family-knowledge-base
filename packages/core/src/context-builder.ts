import {
  ContextInputSchema,
  FkbError,
  type Audience,
  type ContextInput,
  type ContextOutput,
  type EntryFrontmatter,
  type QuestionPackItem,
  type QuestionPackOutput,
} from '@fkb/schema';
import {
  ControlDatabase,
  IndexDatabase,
  type EntryMetaRow,
} from '@fkb/storage';
import { canAccessRowSpace, canAccessSpace, type AuthContext } from './authz.js';
import { evaluateObservationAtRead } from './observations.js';
import {
  createTimelineCache,
  evaluateDecisionState,
  getCachedEntryMeta,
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
import { wrapAuthoredData, wrapUntrustedData } from './untrusted.js';
import { parseSchemaOrThrow } from './validation.js';

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

function heatMapLength(output: ContextOutput): number {
  const { domain_pack: _domainPack, question_pack: _questionPack, ...heatMap } = output;
  return JSON.stringify(heatMap).length;
}

function boundHeatMap(output: ContextOutput): ContextOutput {
  if (heatMapLength(output) <= 1500) return output;
  const hasReviewObs = Boolean(output.steward_summary?.review_observation_ids?.length);
  const omitted: NonNullable<ContextOutput['truncation']> = {
    entities_directory: output.entities_directory.length,
    calibrations: output.calibrations.length,
    redlines: output.redlines.length,
    active_focus: output.active_focus.length,
    pending_l2_stub_ids: output.steward_summary?.pending_l2_stub_ids.length ?? 0,
    ...(hasReviewObs
      ? { review_observation_ids: output.steward_summary?.review_observation_ids?.length ?? 0 }
      : {}),
  };
  const bounded: ContextOutput = {
    ...output,
    entities_directory: [],
    calibrations: [],
    redlines: [],
    active_focus: [],
    ...(output.steward_summary
      ? {
          steward_summary: {
            ...output.steward_summary,
            pending_l2_stub_ids: [],
            ...(hasReviewObs ? { review_observation_ids: [] } : {}),
          },
        }
      : {}),
    truncation: omitted,
  };
  // 每个分类只取稳定前缀，按完整JSON计量，绝不裁断已包装的摘要。
  function keepPrefix<T>(
    source: T[],
    target: T[],
    key: keyof typeof omitted,
  ): void {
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
  // 红线不完整时不给次要内容分配预算，调用方可从遗漏计数明确识别不完整结果。
  if (omitted.redlines === 0) {
    keepPrefix(output.calibrations, bounded.calibrations, 'calibrations');
    keepPrefix(output.entities_directory, bounded.entities_directory, 'entities_directory');
    keepPrefix(output.active_focus, bounded.active_focus, 'active_focus');
    if (output.steward_summary && bounded.steward_summary) {
      keepPrefix(
        output.steward_summary.pending_l2_stub_ids,
        bounded.steward_summary.pending_l2_stub_ids,
        'pending_l2_stub_ids',
      );
      if (
        hasReviewObs &&
        output.steward_summary.review_observation_ids &&
        bounded.steward_summary.review_observation_ids
      ) {
        keepPrefix(
          output.steward_summary.review_observation_ids,
          bounded.steward_summary.review_observation_ids,
          'review_observation_ids',
        );
      }
    }
  }
  return bounded;
}

function formatVisibleSpaceFilter(
  ctx: AuthContext,
  row: { audience: string; owner_id: string | null; domain: string },
): boolean {
  return canAccessRowSpace(ctx, row);
}

function buildQuestionPack(
  indexDb: IndexDatabase,
  controlDb: ControlDatabase | undefined,
  ctx: AuthContext,
  packId: string,
  requestedDomain: string | undefined,
  nowDate: Date,
  activeEntries: Array<{ row: EntryMetaRow; rev: ResolvedRevision }>,
  reviewObsEntries: Array<{ row: EntryMetaRow; rev: ResolvedRevision }>,
  timelineCache?: TimelineCache,
): QuestionPackOutput {
  const rule = indexDb.getDomainPack(packId);
  if (!rule) {
    throw new FkbError('ERR_NOT_FOUND', `Domain pack "${packId}" not found`);
  }
  if (requestedDomain && requestedDomain !== rule.domain) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      `Domain pack "${packId}" belongs to domain "${rule.domain}", not "${requestedDomain}"`,
    );
  }

  const asOfMs = nowDate.getTime();
  const filterTags = rule.filter.tags ? new Set(rule.filter.tags) : null;
  const filterTypes = rule.filter.types ? new Set(rule.filter.types) : null;
  const filterImps = rule.filter.importances ? new Set(rule.filter.importances) : null;

  const matchesFilter = (fm: EntryFrontmatter): boolean => {
    if (fm.domain !== rule.domain) return false;
    if (fm.sensitivity === 'L2') return false;
    if (filterTags && !(fm.tags ?? []).some((t) => filterTags.has(t))) return false;
    if (filterTypes && !filterTypes.has(fm.type)) return false;
    if (filterImps && !filterImps.has(fm.importance)) return false;
    return true;
  };

  const visibleSourceIdsFor = (fm: EntryFrontmatter): string[] => {
    const ids = new Set<string>();
    for (const cid of fm.source.capture_ids) ids.add(cid);
    for (const ev of fm.evidence ?? []) {
      const src = getCachedEntryMeta(indexDb, ev.entry_id, timelineCache);
      if (src && src.stage !== 'deleted' && formatVisibleSpaceFilter(ctx, src)) {
        ids.add(ev.entry_id);
      }
    }
    return [...ids];
  };

  const rawItems: QuestionPackItem[] = [];

  for (const { row, rev } of activeEntries) {
    const fm = rev.frontmatter;
    if (!matchesFilter(fm)) continue;
    const bodyText = rev.bodyPlain ?? fm.stub_title;
    const summary = wrapAuthoredData(ctx.user.user_id, fm, bodyText, 200);
    const revision =
      fm.sensitivity === 'L1'
        ? { entry_id: fm.id, version: fm.version, content_hash: rev.contentHash }
        : undefined;
    const visibleSources = visibleSourceIdsFor(fm);

    if (fm.type === 'decision') {
      const ds = evaluateDecisionState(indexDb, ctx, fm, rev.contentHash, asOfMs, timelineCache);
      if (!ds?.confirmed && !rule.filter.include_pending_confirmations) {
        continue;
      }
      rawItems.push({
        category: ds?.confirmed ? 'decision' : 'pending_confirmation',
        id: fm.id,
        version: fm.version,
        ...(revision ? { revision } : {}),
        stub_title: fm.stub_title,
        summary,
        visible_source_ids: visibleSources,
        confirmed: ds?.confirmed ?? false,
        execution_status: ds?.execution_status ?? 'unknown',
      });
      continue;
    }

    if (
      fm.type === 'goal' &&
      fm.ext &&
      ['draft', 'active', 'blocked'].includes(String((fm.ext as { status?: string }).status ?? ''))
    ) {
      if (rule.filter.include_pending_confirmations) {
        rawItems.push({
          category: 'pending_confirmation',
          id: fm.id,
          version: fm.version,
          ...(revision ? { revision } : {}),
          stub_title: fm.stub_title,
          summary,
          visible_source_ids: visibleSources,
        });
      }
      continue;
    }

    if (fm.is_redline || fm.is_calibration || fm.importance === 'high' || fm.importance === 'critical') {
      rawItems.push({
        category: 'constraint',
        id: fm.id,
        version: fm.version,
        ...(revision ? { revision } : {}),
        stub_title: fm.stub_title,
        summary:
          fm.is_redline && fm.redline_l1_summary
            ? wrapAuthoredData(ctx.user.user_id, fm, fm.redline_l1_summary, 120)
            : summary,
        visible_source_ids: visibleSources,
      });
      continue;
    }

    if (row.knowledge_kind === 'suggestion') {
      if (rule.filter.include_pending_confirmations) {
        rawItems.push({
          category: 'pending_confirmation',
          id: fm.id,
          version: fm.version,
          ...(revision ? { revision } : {}),
          stub_title: fm.stub_title,
          summary,
          visible_source_ids: visibleSources,
        });
      }
    }
  }

  // Visible stale/contested observations needing re-review in this domain (P2-02: uniform matchesFilter)
  if (rule.filter.include_pending_confirmations) {
    for (const { rev } of reviewObsEntries) {
      const fm = rev.frontmatter;
      if (!matchesFilter(fm)) continue;
      rawItems.push({
        category: 'pending_confirmation',
        id: fm.id,
        version: fm.version,
        ...(fm.sensitivity === 'L1'
          ? { revision: { entry_id: fm.id, version: fm.version, content_hash: rev.contentHash } }
          : {}),
        stub_title: `[待复核观察] ${fm.stub_title}`,
        summary: wrapAuthoredData(ctx.user.user_id, fm, rev.bodyPlain ?? fm.stub_title, 180),
        visible_source_ids: visibleSourceIdsFor(fm),
      });
    }
  }

  // Pending L1 proposals in controlDb strictly filtered by caller's canAccessSpace & pack rule filters (M11, P2-02)
  if (controlDb && rule.filter.include_pending_confirmations) {
    const pendingProposals = controlDb.listPendingProposals();
    for (const prop of pendingProposals) {
      if (prop.payload_ref.endsWith('.sealed')) continue; // Never touch L2 proposals
      try {
        const parsed = JSON.parse(prop.payload_ref) as {
          frontmatter?: {
            id?: string;
            version?: number;
            audience?: Audience;
            owner_id?: string;
            domain?: string;
            sensitivity?: string;
            importance?: EntryFrontmatter['importance'];
            stub_title?: string;
            type?: EntryFrontmatter['type'];
            tags?: string[];
            source?: { capture_ids?: string[] };
          };
        };
        const pfm = parsed.frontmatter;
        if (!pfm || !pfm.audience || !pfm.domain || pfm.domain !== rule.domain) continue;
        if (pfm.sensitivity === 'L2') continue;
        if (
          !canAccessSpace(ctx, {
            audience: pfm.audience,
            owner_id: pfm.owner_id,
            domain: pfm.domain,
          })
        ) {
          continue;
        }
        if (filterTags && !(pfm.tags ?? []).some((t) => filterTags.has(t))) continue;
        if (filterTypes && (!pfm.type || !filterTypes.has(pfm.type))) continue;
        if (filterImps && (!pfm.importance || !filterImps.has(pfm.importance))) continue;
        rawItems.push({
          category: 'pending_confirmation',
          id: pfm.id ?? prop.target_entry_id ?? prop.proposal_id,
          ...(pfm.version ? { version: pfm.version } : {}),
          stub_title: `[待确认提案] ${pfm.stub_title ?? prop.new_summary_line}`,
          summary: wrapUntrustedData(prop.proposer_user_id, prop.new_summary_line.slice(0, 120)),
          visible_source_ids: pfm.source?.capture_ids ?? [],
          confirmed: false,
        });
      } catch {
        // Ignore unparseable payload
      }
    }
  }

  // Stable order: decisions -> constraints -> pending_confirmation, then ID
  const categoryRank: Record<QuestionPackItem['category'], number> = {
    decision: 0,
    constraint: 1,
    pending_confirmation: 2,
  };
  rawItems.sort(
    (a, b) => categoryRank[a.category] - categoryRank[b.category] || a.id.localeCompare(b.id),
  );

  const boundedItems: QuestionPackItem[] = [];
  let charBudget = 0;
  let truncated = false;
  for (const item of rawItems) {
    if (boundedItems.length >= rule.filter.max_items) {
      truncated = true;
      break;
    }
    const itemLen = JSON.stringify(item).length;
    if (charBudget + itemLen > rule.filter.max_chars) {
      truncated = true;
      break;
    }
    boundedItems.push(item);
    charBudget += itemLen;
  }

  return {
    pack_id: rule.pack_id,
    domain: rule.domain,
    question: rule.question,
    purpose: rule.purpose,
    generated_at: nowDate.toISOString(),
    truncated,
    items: boundedItems,
  };
}

export function buildContext(
  indexDb: IndexDatabase,
  ctx: AuthContext,
  rawInput: ContextInput,
  now: Date,
  controlDb?: ControlDatabase,
): ContextOutput {
  const input = parseSchemaOrThrow(ContextInputSchema, rawInput, 'Invalid tool arguments');
  const nowDate = now;
  const asOfMs = nowDate.getTime();
  const cutoffMs = asOfMs - FOURTEEN_DAYS_MS;

  const rows = indexDb.listNonDeletedEntries('id_asc');

  const visibleRows = rows.filter((r) => formatVisibleSpaceFilter(ctx, r));
  const timelineCache = createTimelineCache(indexDb, true, rows);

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
      // M04: Expired redlines retain a desensitized review prompt in heat map until renewed/deprecated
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

  // §5.3 热地图焦点：待办按已逾期 → 进行中 → 其余 q1 → 其余临期 → 其他原有焦点分组排序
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

    // 待办只进入首个匹配组：0=已逾期，1=进行中，2=其余 q1，3=其余临期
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

  let stewardSummary: ContextOutput['steward_summary'];
  if (ctx.client.can_curate) {
    const unconsolidated = getCachedUnconsolidatedCaptures(indexDb, timelineCache).filter((c) =>
      canAccessSpace(ctx, {
        audience: c.audience,
        owner_id: c.owner_id ?? undefined,
        domain: c.domain,
      }),
    );
    const reviewObsIds = reviewObsEntries.map(({ row }) => row.id).sort();
    stewardSummary = {
      unconsolidated_l1_count: unconsolidated.length,
      pending_l2_stub_ids: pendingL2StubIds,
      ...(reviewObsIds.length > 0 ? { review_observation_ids: reviewObsIds } : {}),
    };
  }

  return boundHeatMap({
    generated_at: nowDate.toISOString(),
    entities_directory: entitiesDirectory,
    calibrations,
    redlines,
    active_focus: activeFocus,
    ...(domainPack !== undefined ? { domain_pack: domainPack } : {}),
    ...(questionPack !== undefined ? { question_pack: questionPack } : {}),
    ...(stewardSummary !== undefined ? { steward_summary: stewardSummary } : {}),
  });
}
