import {
  ContextInputSchema,
  FkbError,
  SearchInputSchema,
  type Audience,
  type ContextInput,
  type ContextOutput,
  type EntryFrontmatter,
  type MatchedByChannel,
  type QuestionPackItem,
  type QuestionPackOutput,
  type SearchInput,
  type SearchItemTrace,
  type SearchOutput,
} from '@fkb/schema';
import {
  buildSafeFtsMatchQuery,
  ControlDatabase,
  IndexDatabase,
  type EntryMetaRow,
} from '@fkb/storage';
import { rowToFrontmatter } from './archive.js';
import { canAccessSpace, type AuthContext } from './authz.js';
import { evaluateObservationAtRead } from './observations.js';
import { SessionEchoCache } from './session-echo.js';
import {
  createTimelineCache,
  evaluateDecisionState,
  getCachedEntryMeta,
  getCachedUnconsolidatedCaptures,
  getEffectiveVersionAt,
  resolveEntryTimeline,
  resolveVisibleEffectiveSuccessor,
  type ResolvedRevision,
  type TimelineCache,
} from './temporal.js';
import { wrapAuthoredData, wrapUntrustedData } from './untrusted.js';

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

function parseOrThrow<T>(
  schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: { issues: Array<{ message: string }> } } },
  raw: unknown,
): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      parsed.error.issues[0]?.message ?? 'Invalid tool arguments',
    );
  }
  return parsed.data;
}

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
      if (hasReviewObs && output.steward_summary.review_observation_ids && bounded.steward_summary.review_observation_ids) {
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
  return canAccessSpace(ctx, {
    audience: row.audience as Audience,
    owner_id: row.owner_id ?? undefined,
    domain: row.domain,
  });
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
        summary: fm.is_redline && fm.redline_l1_summary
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
  const input = parseOrThrow(ContextInputSchema, rawInput);
  const nowDate = now;
  const asOfMs = nowDate.getTime();
  const cutoffMs = asOfMs - FOURTEEN_DAYS_MS;

  const rows = indexDb.db
    .prepare(`SELECT * FROM entries_meta WHERE stage != 'deleted' ORDER BY id ASC`)
    .all() as EntryMetaRow[];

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

  const activeFocus = activeEntries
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
    const unconsolidated = getCachedUnconsolidatedCaptures(indexDb, timelineCache)
      .filter((c) =>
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

/**
 * Space-only SQL filter (P1-02): never pre-filters by current domain/tag/type in SQL so
 * `as_of` and `include_history` can match historical revisions whose metadata later changed.
 */
function searchScope(ctx: AuthContext): { sql: string; params: string[] } {
  const spaces: string[] = [];
  const params: string[] = [];
  if (ctx.client.user_id === ctx.user.user_id) {
    if (ctx.client.allowed_audiences.includes('family')) spaces.push("m.audience = 'family'");
    if (ctx.client.allowed_audiences.includes('private')) {
      spaces.push("(m.audience = 'private' AND m.owner_id = ?)");
      params.push(ctx.user.user_id);
    }
    if (ctx.client.allowed_audiences.includes('workspace')) {
      const domains = ctx.user.allowed_workspaces.filter(
        (domain) =>
          ctx.client.workspace_whitelist === null || ctx.client.workspace_whitelist.includes(domain),
      );
      spaces.push("(m.audience = 'workspace' AND m.domain IN (SELECT value FROM json_each(?)))");
      params.push(JSON.stringify(domains));
    }
  }
  const clauses = [spaces.length ? `(${spaces.join(' OR ')})` : '0', "m.stage != 'deleted'"];
  return { sql: clauses.join(' AND '), params };
}

interface InternalSearchCandidate {
  item: SearchOutput['results'][number];
  rawScore: number;
  trace: SearchItemTrace;
}

/**
 * Reciprocal Rank Fusion (RRF) helper kept available for v1.4 multi-channel conflict evaluation.
 * Default ranking preserves FTS5 BM25 + alias/tag bonus + one-hop + stage decay.
 */
export function fuseRankingsRrf(
  rankedLists: ReadonlyArray<ReadonlyArray<string>>,
  k = 60,
): Array<{ id: string; rrfScore: number }> {
  const scores = new Map<string, number>();
  for (const list of rankedLists) {
    for (let i = 0; i < list.length; i++) {
      const id = list[i]!;
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1));
    }
  }
  return [...scores.entries()]
    .map(([id, rrfScore]) => ({ id, rrfScore }))
    .sort((a, b) => b.rrfScore - a.rrfScore || a.id.localeCompare(b.id));
}

export function searchEntries(
  indexDb: IndexDatabase,
  sessionEcho: SessionEchoCache,
  ctx: AuthContext,
  rawInput: SearchInput,
  now: Date,
): SearchOutput {
  const input = parseOrThrow(SearchInputSchema, rawInput);
  const queryLower = input.query.trim().toLowerCase();
  const asOfIso = input.as_of ?? now.toISOString();
  const asOfMs = Date.parse(asOfIso);
  const occurredAfterMs =
    input.occurred_after !== undefined ? Date.parse(input.occurred_after) : undefined;
  const occurredBeforeMs =
    input.occurred_before !== undefined ? Date.parse(input.occurred_before) : undefined;
  const hasEventFilter = occurredAfterMs !== undefined || occurredBeforeMs !== undefined;
  const normalizedFilterTag = input.tag
    ? input.tag.replace(/^#+/, '').trim().toLowerCase()
    : undefined;

  const matchesEventWindow = (occurredAt?: string | null): boolean => {
    if (!hasEventFilter) return true;
    if (!occurredAt) return false;
    const ms = Date.parse(occurredAt);
    if (!Number.isFinite(ms)) return false;
    if (occurredAfterMs !== undefined && ms < occurredAfterMs) return false;
    if (occurredBeforeMs !== undefined && ms >= occurredBeforeMs) return false;
    return true;
  };

  const matchesMetadataFilters = (fm: EntryFrontmatter): boolean => {
    if (input.domain && fm.domain !== input.domain) return false;
    if (input.types && !input.types.includes(fm.type)) return false;
    if (normalizedFilterTag && !(fm.tags ?? []).includes(normalizedFilterTag)) return false;
    return matchesEventWindow(fm.occurred_at);
  };

  const candidates: InternalSearchCandidate[] = [];

  if (!input.unconsolidated_only) {
    const scope = searchScope(ctx);
    const match = buildSafeFtsMatchQuery(input.query);

    const ftsRankById = new Map<string, number>();
    if (match) {
      const ftsHits = indexDb.db
        .prepare(
          `SELECT m.id, bm25(entries_fts) AS rank
           FROM entries_fts JOIN entries_meta m ON m.id = entries_fts.id
           WHERE entries_fts MATCH ? AND ${scope.sql}
           ORDER BY rank, m.id`,
        )
        .all(match, ...scope.params) as Array<{ id: string; rank: number }>;
      for (const hit of ftsHits) ftsRankById.set(hit.id, hit.rank);
    }

    const histRankByKey = new Map<string, number>();
    if (match) {
      for (const hit of indexDb.searchHistoryFts(input.query)) {
        histRankByKey.set(`${hit.entry_id}:${hit.version}`, hit.rank);
      }
    }

    const allMeta = indexDb.db
      .prepare(`SELECT m.* FROM entries_meta m WHERE ${scope.sql}`)
      .all(...scope.params) as EntryMetaRow[];

    const visibleMeta = allMeta.filter((row) => formatVisibleSpaceFilter(ctx, row));
    const timelineCache = createTimelineCache(indexDb, true, allMeta);

    // Also inspect visible entries outside domain/tag/type filters ONLY when checking predecessor chains?
    // No: predecessors must also pass space filter; if an entry matches old terms, we resolve its successor.
    const visibleSupersededById = (supersededById?: string): string | undefined => {
      if (!supersededById) return undefined;
      const target = getCachedEntryMeta(indexDb, supersededById, timelineCache);
      if (!target || target.stage === 'deleted') return undefined;
      return formatVisibleSpaceFilter(ctx, target) ? supersededById : undefined;
    };

    const buildArchivedItem = (
      row: EntryMetaRow,
      rev: ResolvedRevision,
      score: number,
      obsStatus?: SearchOutput['results'][number]['observation_status'],
    ): SearchOutput['results'][number] => {
      const fm = rev.frontmatter;
      const isL2 = fm.sensitivity === 'L2';
      let snippet: string;
      if (isL2) {
        snippet = `[LOCKED_L2] ${fm.stub_title} (${fm.domain}) — 请调 request_access 申领定向访问票据`;
      } else {
        const rawSnippet = (rev.bodyPlain ?? fm.stub_title).slice(0, 240);
        const prefixed = fm.stage === 'frozen' ? `[已完结冷冻] ${rawSnippet}` : rawSnippet;
        snippet = wrapAuthoredData(ctx.user.user_id, fm, prefixed);
      }

      const safeSupersededBy = visibleSupersededById(rev.supersededById);
      const decisionState = evaluateDecisionState(indexDb, ctx, fm, rev.contentHash, asOfMs, timelineCache);
      const relatedEntityIds = fm.relations
        .filter((rel) => rel.rel !== 'contradicts')
        .map((rel) => rel.target_id)
        .filter((tid) => {
          const t = getCachedEntryMeta(indexDb, tid, timelineCache);
          return !t || (t.stage !== 'deleted' && formatVisibleSpaceFilter(ctx, t));
        });

      return {
        id: fm.id,
        source_kind: 'archived',
        version: fm.version,
        stage: fm.stage,
        validity: rev.validity,
        ...(fm.sensitivity === 'L1'
          ? { revision: { entry_id: fm.id, version: fm.version, content_hash: rev.contentHash } }
          : {}),
        ...(safeSupersededBy ? { superseded_by_id: safeSupersededBy } : {}),
        sensitivity: fm.sensitivity,
        audience: fm.audience,
        domain: fm.domain,
        type: fm.type,
        ...(fm.knowledge_kind ? { knowledge_kind: fm.knowledge_kind } : {}),
        ...(fm.speaker_id ? { speaker_id: fm.speaker_id } : {}),
        ...(fm.occurred_at ? { occurred_at: fm.occurred_at } : {}),
        stub_title: fm.stub_title,
        snippet,
        score,
        locked_l2: isL2,
        tags: fm.tags ?? [],
        related_entity_ids: relatedEntityIds,
        ...(decisionState ? { decision_state: decisionState } : {}),
        ...(obsStatus ? { observation_status: obsStatus } : {}),
      };
    };

    if (!input.include_history) {
      const directMatchedIds = new Set<string>();
      const matchedEntityIds = new Set<string>();
      const effectiveEntries = new Map<string, ResolvedRevision>();
      const guidedTargets = new Map<string, { meta: EntryMetaRow; rev: ResolvedRevision; channel: MatchedByChannel }>();

      for (const row of visibleMeta) {
        const timeline = resolveEntryTimeline(indexDb, row, asOfMs, timelineCache);
        const eff = getEffectiveVersionAt(indexDb, row, asOfMs, timelineCache);

        if (eff) {
          const fm = eff.frontmatter;
          if (
            !formatVisibleSpaceFilter(ctx, {
              audience: fm.audience,
              owner_id: fm.owner_id ?? null,
              domain: fm.domain,
            })
          ) {
            continue;
          }
          let obsStatus: SearchOutput['results'][number]['observation_status'];
          if (fm.knowledge_kind === 'observation') {
            const obsEval = evaluateObservationAtRead(indexDb, ctx, fm, asOfMs, timelineCache);
            if (obsEval.blocked) continue;
            if (obsEval.exitsDefaultAnswer) {
              // If query directly matched stale/contested observation, fall back to effective visible confirmed sources (M09)
              if (queryLower.length > 0) {
                const ftsHit = ftsRankById.get(row.id) ?? histRankByKey.get(`${row.id}:${eff.version}`);
                const aliasHit =
                  fm.aliases.some((a) => a.toLowerCase() === queryLower || queryLower.includes(a.toLowerCase())) ||
                  (fm.tags ?? []).some((t) => t.toLowerCase() === queryLower);
                if (ftsHit !== undefined || aliasHit) {
                  for (const srcId of [
                    ...obsEval.status.active_support_ids,
                    ...obsEval.status.active_contradict_ids,
                  ]) {
                    const srcMeta = getCachedEntryMeta(indexDb, srcId, timelineCache);
                    if (!srcMeta || srcMeta.stage === 'deleted' || !formatVisibleSpaceFilter(ctx, srcMeta)) continue;
                    const srcEff = getEffectiveVersionAt(indexDb, srcMeta, asOfMs, timelineCache);
                    if (srcEff && !guidedTargets.has(srcMeta.id)) {
                      guidedTargets.set(srcMeta.id, {
                        meta: srcMeta,
                        rev: srcEff,
                        channel: 'observation_fallback',
                      });
                    }
                  }
                }
              }
              continue;
            }
            obsStatus = obsEval.status;
          }

          effectiveEntries.set(row.id, eff);
          if (matchesMetadataFilters(fm)) {
            const exactAliasHit =
              queryLower.length > 0 &&
              fm.aliases.some(
                (a) => a.toLowerCase() === queryLower || queryLower.includes(a.toLowerCase()),
              );
            const exactTagHit =
              queryLower.length > 0 && (fm.tags ?? []).some((t) => t.toLowerCase() === queryLower);
            const ftsRank =
              eff.isCurrentVersion && row.sensitivity !== 'L1'
                ? ftsRankById.get(row.id)
                : eff.isCurrentVersion
                  ? (ftsRankById.get(row.id) ?? histRankByKey.get(`${row.id}:${eff.version}`))
                  : histRankByKey.get(`${row.id}:${eff.version}`);

            if (queryLower.length === 0 || ftsRank !== undefined || exactAliasHit || exactTagHit) {
              const matchedBy: MatchedByChannel[] = [];
              if (ftsRank !== undefined) matchedBy.push('fts_bm25');
              if (exactAliasHit) matchedBy.push('alias_exact');
              if (exactTagHit) matchedBy.push('tag_exact');
              if (matchedBy.length === 0) matchedBy.push('filter_scan');

              const baseScore =
                ftsRank !== undefined ? 1 + -ftsRank / (1 + Math.abs(ftsRank)) : 0.4;
              const aliasBonus = exactAliasHit || exactTagHit ? 0.5 : 0;
              const decay = fm.stage === 'frozen' ? 0.6 : 1.0;
              const score = (baseScore + aliasBonus) * decay;

              directMatchedIds.add(row.id);
              if (fm.type === 'entity' && queryLower.length > 0) {
                matchedEntityIds.add(row.id);
              }

              candidates.push({
                item: buildArchivedItem(row, eff, score, obsStatus),
                rawScore: score,
                trace: {
                  matched_by: matchedBy,
                  fts_rank: ftsRank ?? null,
                  base_score: Number(baseScore.toFixed(6)),
                  alias_bonus: aliasBonus,
                  hop_bonus: 0,
                  stage_decay: decay,
                  final_score: Number(score.toFixed(4)),
                },
              });
              continue;
            }
          }

          // Same-ID old-term guidance (M07): query missed current effective v2, check if superseded v1 matched!
          if (queryLower.length > 0 && row.sensitivity === 'L1') {
            const matchedPriorSameId = timeline.some((rev) => {
              if (rev.validity !== 'superseded') return false;
              const hRank = histRankByKey.get(`${row.id}:${rev.version}`);
              const hAlias = rev.frontmatter.aliases.some(
                (a) => a.toLowerCase() === queryLower || queryLower.includes(a.toLowerCase()),
              );
              return hRank !== undefined || hAlias;
            });
            if (matchedPriorSameId && !guidedTargets.has(row.id)) {
              guidedTargets.set(row.id, { meta: row, rev: eff, channel: 'predecessor_guidance' });
            }
          }
          continue;
        }

        // Cross-ID old-term guidance (M07): entry itself is superseded at asOfMs; if query matched it, guide to effective visible successor
        if (queryLower.length > 0 && row.sensitivity !== 'L2') {
          const matchedSuperseded = timeline.some((rev) => {
            if (rev.validity !== 'superseded') return false;
            const hRank = histRankByKey.get(`${row.id}:${rev.version}`) ?? ftsRankById.get(row.id);
            const hAlias = rev.frontmatter.aliases.some(
              (a) => a.toLowerCase() === queryLower || queryLower.includes(a.toLowerCase()),
            );
            return hRank !== undefined || hAlias;
          });
          if (matchedSuperseded) {
            const succ = resolveVisibleEffectiveSuccessor(indexDb, ctx, row.id, asOfMs, timelineCache);
            if (succ && !guidedTargets.has(succ.meta.id)) {
              guidedTargets.set(succ.meta.id, {
                meta: succ.meta,
                rev: succ.revision,
                channel: 'predecessor_guidance',
              });
            }
          }
        }
      }

      // Add guided successor & observation fallback candidates
      for (const [id, { meta, rev, channel }] of guidedTargets.entries()) {
        if (directMatchedIds.has(id)) continue;
        if (!formatVisibleSpaceFilter(ctx, meta)) continue;
        if (!matchesMetadataFilters(rev.frontmatter)) continue;
        let obsStatus: SearchOutput['results'][number]['observation_status'];
        if (rev.frontmatter.knowledge_kind === 'observation') {
          const obsEval = evaluateObservationAtRead(indexDb, ctx, rev.frontmatter, asOfMs, timelineCache);
          if (obsEval.blocked || obsEval.exitsDefaultAnswer) continue;
          obsStatus = obsEval.status;
        }
        const baseScore = 0.65;
        const decay = rev.frontmatter.stage === 'frozen' ? 0.6 : 1.0;
        const score = baseScore * decay;
        directMatchedIds.add(id);
        candidates.push({
          item: buildArchivedItem(meta, rev, score, obsStatus),
          rawScore: score,
          trace: {
            matched_by: [channel],
            fts_rank: null,
            base_score: baseScore,
            alias_bonus: 0,
            hop_bonus: 0,
            stage_decay: decay,
            final_score: Number(score.toFixed(4)),
          },
        });
      }

      // 复用已核权的有效修订。当前关系表既会漏掉旧边，也可能把未来关系带入过去。
      if (matchedEntityIds.size > 0) {
        const neighbors = new Set<string>();
        for (const [source, revision] of effectiveEntries) {
          for (const { target_id, rel } of revision.frontmatter.relations) {
            if (rel === 'contradicts' || source === target_id) continue;
            if (matchedEntityIds.has(source)) neighbors.add(target_id);
            if (matchedEntityIds.has(target_id)) neighbors.add(source);
          }
        }
        for (const neighbor of visibleMeta) {
          if (!neighbors.has(neighbor.id)) continue;
          if (directMatchedIds.has(neighbor.id)) continue;
          const eff = effectiveEntries.get(neighbor.id);
          if (!eff) continue;
          if (!matchesMetadataFilters(eff.frontmatter)) continue;

          let obsStatus: SearchOutput['results'][number]['observation_status'];
          if (eff.frontmatter.knowledge_kind === 'observation') {
            const obsEval = evaluateObservationAtRead(indexDb, ctx, eff.frontmatter, asOfMs, timelineCache);
            if (obsEval.blocked || obsEval.exitsDefaultAnswer) continue;
            obsStatus = obsEval.status;
          }

          const baseScore = 0.55;
          const decay = eff.frontmatter.stage === 'frozen' ? 0.6 : 1.0;
          const score = baseScore * decay;
          directMatchedIds.add(neighbor.id);
          candidates.push({
            item: buildArchivedItem(neighbor, eff, score, obsStatus),
            rawScore: score,
            trace: {
              matched_by: ['entity_one_hop'],
              fts_rank: null,
              base_score: baseScore,
              alias_bonus: 0,
              hop_bonus: 0,
              stage_decay: decay,
              final_score: Number(score.toFixed(4)),
            },
          });
        }
      }
    } else {
      // History Mode (`include_history === true`): expand visible L1 historical revisions + current non-L1 snapshots
      for (const row of visibleMeta) {
        const timeline = resolveEntryTimeline(indexDb, row, asOfMs, timelineCache);
        for (const rev of timeline) {
          const fm = rev.frontmatter;
          if (fm.stage === 'deprecated' || rev.validity === 'canceled') continue;
          if (
            !formatVisibleSpaceFilter(ctx, {
              audience: fm.audience,
              owner_id: fm.owner_id ?? null,
              domain: fm.domain,
            })
          ) {
            continue;
          }
          if (!matchesMetadataFilters(fm)) continue;

          let obsStatus: SearchOutput['results'][number]['observation_status'];
          if (fm.knowledge_kind === 'observation') {
            const obsEval = evaluateObservationAtRead(indexDb, ctx, fm, asOfMs, timelineCache);
            if (obsEval.blocked) continue;
            obsStatus = obsEval.status;
          }

          const exactAliasHit =
            queryLower.length > 0 &&
            fm.aliases.some(
              (a) => a.toLowerCase() === queryLower || queryLower.includes(a.toLowerCase()),
            );
          const exactTagHit =
            queryLower.length > 0 && (fm.tags ?? []).some((t) => t.toLowerCase() === queryLower);
          const ftsRank =
            fm.sensitivity !== 'L1'
              ? ftsRankById.get(row.id)
              : (histRankByKey.get(`${row.id}:${rev.version}`) ??
                  (rev.isCurrentVersion ? ftsRankById.get(row.id) : undefined));

          if (queryLower.length > 0 && ftsRank === undefined && !exactAliasHit && !exactTagHit) {
            continue;
          }

          const matchedBy: MatchedByChannel[] = [];
          if (ftsRank !== undefined) matchedBy.push('fts_bm25');
          if (exactAliasHit) matchedBy.push('alias_exact');
          if (exactTagHit) matchedBy.push('tag_exact');
          if (matchedBy.length === 0) matchedBy.push('filter_scan');

          const baseScore =
            ftsRank !== undefined ? 1 + -ftsRank / (1 + Math.abs(ftsRank)) : 0.4;
          const aliasBonus = exactAliasHit || exactTagHit ? 0.5 : 0;
          const decay =
            rev.validity === 'effective' ? (fm.stage === 'frozen' ? 0.6 : 1.0) : 0.25;
          const score = (baseScore + aliasBonus) * decay;

          candidates.push({
            item: buildArchivedItem(row, rev, score, obsStatus),
            rawScore: score,
            trace: {
              matched_by: matchedBy,
              fts_rank: ftsRank ?? null,
              base_score: Number(baseScore.toFixed(6)),
              alias_bonus: aliasBonus,
              hop_bonus: 0,
              stage_decay: decay,
              final_score: Number(score.toFixed(4)),
            },
          });
        }
      }
    }
  }

  // 近期L1流水与会话回显：显式历史查询 (`include_history` 或 `as_of`) 或按标签筛选时不混入。
  const isExplicitHistoryQuery = input.include_history || input.as_of !== undefined;
  if (
    !input.tag &&
    !isExplicitHistoryQuery &&
    (input.include_recent_captures || input.unconsolidated_only)
  ) {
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
      if (!matchesEventWindow(cap.occurred_at)) continue;
      if (
        queryLower.length > 0 &&
        !cap.content_l1.toLowerCase().includes(queryLower) &&
        !cap.domain.toLowerCase().includes(queryLower)
      ) {
        const terms = queryLower.split(/\s+/).filter((t) => t.length > 0);
        const anyTermHit = terms.some((t) => cap.content_l1.toLowerCase().includes(t));
        if (!anyTermHit) continue;
      }

      candidates.push({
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
        nowMs: now.getTime(),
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
        if (
          queryLower.length > 0 &&
          !echo.content.toLowerCase().includes(queryLower) &&
          !echo.domain.toLowerCase().includes(queryLower)
        ) {
          continue;
        }
        candidates.push({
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
  }

  candidates.sort(
    (a, b) =>
      b.rawScore - a.rawScore ||
      a.item.id.localeCompare(b.item.id) ||
      (b.item.version ?? 0) - (a.item.version ?? 0),
  );

  const total = candidates.length;
  const sliced = candidates.slice(0, input.limit).map((cand) => {
    const rounded = Number(cand.rawScore.toFixed(4));
    return {
      ...cand.item,
      score: rounded,
      ...(input.trace ? { trace: { ...cand.trace, final_score: rounded } } : {}),
    };
  });

  return {
    results: sliced,
    total,
    ...(input.trace
      ? {
          trace_summary: {
            as_of: asOfIso,
            returned_count: sliced.length,
            total_visible_candidates: total,
            limit: input.limit,
            truncated: total > sliced.length,
            truncation_reason: total > sliced.length ? ('limit_reached' as const) : ('none' as const),
          },
        }
      : {}),
  };
}
