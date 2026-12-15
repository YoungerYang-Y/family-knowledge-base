import {
  SearchInputSchema,
  type MatchedByChannel,
  type SearchInput,
  type SearchOutput,
} from '@fkb/schema';
import {
  buildSafeFtsMatchQuery,
  IndexDatabase,
  type EntryMetaRow,
} from '@fkb/storage';
import { canAccessRowSpace, type AuthContext } from './authz.js';
import { evaluateObservationAtRead } from './observations.js';
import {
  collectEphemeralSearchCandidates,
  createSearchMetadataInspector,
  type InternalSearchCandidate,
} from './search-channels.js';
import { normalizeTerm, searchQueries } from './search-query.js';
import { SessionEchoCache } from './session-echo.js';
import {
  createTimelineCache,
  evaluateDecisionState,
  getCachedEntryMeta,
  getEffectiveVersionAt,
  preloadTimelineForRows,
  resolveEntryTimeline,
  resolveVisibleEffectiveSuccessor,
  type ResolvedRevision,
  type TimelineCache,
} from './temporal.js';
import { compareTodoBoardKeys } from './todo-governance.js';
import { wrapAuthoredData } from './untrusted.js';
import { parseSchemaOrThrow } from './validation.js';

const MAX_ONE_HOP_RESULTS = 8;

function formatVisibleSpaceFilter(
  ctx: AuthContext,
  row: { audience: string; owner_id: string | null; domain: string },
): boolean {
  return canAccessRowSpace(ctx, row);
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
  const input = parseSchemaOrThrow(SearchInputSchema, rawInput, 'Invalid tool arguments');
  const queries = searchQueries(input.query);
  const nowMs = now.getTime();
  const asOfIso = input.as_of ?? now.toISOString();
  const asOfMs = Date.parse(asOfIso);
  const occurredAfterMs =
    input.occurred_after !== undefined ? Date.parse(input.occurred_after) : undefined;
  const occurredBeforeMs =
    input.occurred_before !== undefined ? Date.parse(input.occurred_before) : undefined;
  const hasEventFilter = occurredAfterMs !== undefined || occurredBeforeMs !== undefined;

  const dueAfterMs = input.due_after !== undefined ? Date.parse(input.due_after) : undefined;
  const dueBeforeMs = input.due_before !== undefined ? Date.parse(input.due_before) : undefined;
  const hasDueFilter = dueAfterMs !== undefined || dueBeforeMs !== undefined;
  const hasTodoSpecificFilter = Boolean(
    input.todo_statuses?.length ||
      input.todo_quadrants?.length ||
      input.project_id !== undefined ||
      input.without_project === true ||
      input.assignee_id !== undefined ||
      input.unassigned === true ||
      hasDueFilter,
  );
  const isTodoScopedSearch =
    hasTodoSpecificFilter ||
    Boolean(input.types && input.types.length === 1 && input.types[0] === 'todo');
  const useTodoBoardSort = input.query.trim().length === 0 && isTodoScopedSearch;

  const candidates: InternalSearchCandidate[] = [];

  // 各轮共用同一时间轴与可见集合。归档独立回退，最后才合并流水和会话回显。
  const scope = searchScope(ctx);
  const useIndexedTodoFastPath =
    !input.unconsolidated_only &&
    !input.include_history &&
    input.as_of === undefined &&
    input.query.trim().length === 0 &&
    isTodoScopedSearch;

  let allMeta: EntryMetaRow[];
  let timelineCache: TimelineCache;
  if (input.unconsolidated_only) {
    allMeta = [];
    timelineCache = createTimelineCache(indexDb, false, []);
  } else if (useIndexedTodoFastPath) {
    allMeta = indexDb.listIndexedTodoEntries({
      scopeSql: scope.sql,
      scopeParams: scope.params,
      ...(input.todo_statuses?.length ? { statuses: input.todo_statuses } : {}),
      ...(input.todo_quadrants?.length ? { quadrants: input.todo_quadrants } : {}),
      ...(input.assignee_id !== undefined ? { assigneeId: input.assignee_id } : {}),
      ...(input.unassigned === true ? { unassigned: true } : {}),
      ...(input.project_id !== undefined ? { projectId: input.project_id } : {}),
      ...(dueAfterMs !== undefined ? { dueAfterMs } : {}),
      ...(dueBeforeMs !== undefined ? { dueBeforeMs } : {}),
      includeMultiVersionFallback: true,
    });
    const projectCandidates = indexDb.listCandidateActiveProjects();
    const preloadRows = [...projectCandidates, ...allMeta];
    timelineCache = createTimelineCache(indexDb, false, preloadRows);
    preloadTimelineForRows(indexDb, timelineCache, preloadRows);
  } else {
    allMeta = indexDb.db
      .prepare(`SELECT m.* FROM entries_meta m WHERE ${scope.sql} ORDER BY m.id`)
      .all(...scope.params) as EntryMetaRow[];
    timelineCache = createTimelineCache(indexDb, true, allMeta);
  }
  const visibleMeta = allMeta.filter((row) => formatVisibleSpaceFilter(ctx, row));

  const { matchesMetadataFilters, buildTodoMetaView, buildCandidateSortKey } =
    createSearchMetadataInspector({
      indexDb,
      ctx,
      input,
      isTodoScopedSearch,
      hasDueFilter,
      ...(dueAfterMs !== undefined ? { dueAfterMs } : {}),
      ...(dueBeforeMs !== undefined ? { dueBeforeMs } : {}),
      ...(occurredAfterMs !== undefined ? { occurredAfterMs } : {}),
      ...(occurredBeforeMs !== undefined ? { occurredBeforeMs } : {}),
      nowMs,
      timelineCache,
    });

  for (const [round, queryLower] of queries.entries()) {
    if (input.unconsolidated_only || candidates.length > 0) break;
    const matchesAlias = (alias: string) => normalizeTerm(alias) === queryLower;
    const match = buildSafeFtsMatchQuery(queryLower);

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
      for (const hit of indexDb.searchHistoryFts(queryLower)) {
        histRankByKey.set(`${hit.entry_id}:${hit.version}`, hit.rank);
      }
    }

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

      const todoMeta = buildTodoMetaView(row, fm);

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
        ...(todoMeta ? { todo_meta: todoMeta } : {}),
      };
    };

    if (!input.include_history) {
      const directMatchedIds = new Set<string>();
      const matchedEntityIds = new Set<string>();
      const effectiveEntries = new Map<string, ResolvedRevision>();
      const guidedTargets = new Map<
        string,
        { meta: EntryMetaRow; rev: ResolvedRevision; channel: MatchedByChannel }
      >();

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
                  fm.aliases.some(matchesAlias) ||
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
          if (matchesMetadataFilters(row, fm)) {
            const exactAliasHit = queryLower.length > 0 && fm.aliases.some(matchesAlias);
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
              // 只对完整别名、标题或全文仅含实体名称的记录展开。段落提及与问句回退均不扩展。
              if (
                round === 0 &&
                fm.type === 'entity' &&
                queryLower.length > 0 &&
                (exactAliasHit ||
                  normalizeTerm(fm.stub_title) === queryLower ||
                  (eff.bodyPlain && normalizeTerm(eff.bodyPlain) === queryLower))
              ) {
                matchedEntityIds.add(row.id);
              }

              candidates.push({
                item: buildArchivedItem(row, eff, score, obsStatus),
                rawScore: score,
                todoSortKey: buildCandidateSortKey(row, eff),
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
              const hAlias = rev.frontmatter.aliases.some(matchesAlias);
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
            const hAlias = rev.frontmatter.aliases.some(matchesAlias);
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
        if (!matchesMetadataFilters(meta, rev.frontmatter)) continue;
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
          todoSortKey: buildCandidateSortKey(meta, rev),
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
        let hopCount = 0;
        for (const neighbor of visibleMeta) {
          if (hopCount >= MAX_ONE_HOP_RESULTS) break;
          if (!neighbors.has(neighbor.id)) continue;
          if (directMatchedIds.has(neighbor.id)) continue;
          const eff = effectiveEntries.get(neighbor.id);
          if (!eff) continue;
          if (!matchesMetadataFilters(neighbor, eff.frontmatter)) continue;

          let obsStatus: SearchOutput['results'][number]['observation_status'];
          if (eff.frontmatter.knowledge_kind === 'observation') {
            const obsEval = evaluateObservationAtRead(indexDb, ctx, eff.frontmatter, asOfMs, timelineCache);
            if (obsEval.blocked || obsEval.exitsDefaultAnswer) continue;
            obsStatus = obsEval.status;
          }

          const baseScore = 0.55;
          hopCount++;
          const decay = eff.frontmatter.stage === 'frozen' ? 0.6 : 1.0;
          const score = baseScore * decay;
          directMatchedIds.add(neighbor.id);
          candidates.push({
            item: buildArchivedItem(neighbor, eff, score, obsStatus),
            rawScore: score,
            todoSortKey: buildCandidateSortKey(neighbor, eff),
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
          if (!matchesMetadataFilters(row, fm)) continue;

          let obsStatus: SearchOutput['results'][number]['observation_status'];
          if (fm.knowledge_kind === 'observation') {
            const obsEval = evaluateObservationAtRead(indexDb, ctx, fm, asOfMs, timelineCache);
            if (obsEval.blocked) continue;
            obsStatus = obsEval.status;
          }

          const exactAliasHit = queryLower.length > 0 && fm.aliases.some(matchesAlias);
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
            todoSortKey: buildCandidateSortKey(row, rev),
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

  // 近期L1流水与会话回显：显式历史查询 (`include_history` 或 `as_of`)、待办专属查询或按标签筛选时不混入。
  const isExplicitHistoryQuery = input.include_history || input.as_of !== undefined;
  candidates.push(
    ...collectEphemeralSearchCandidates({
      indexDb,
      sessionEcho,
      ctx,
      input,
      queries,
      isTodoScopedSearch,
      isExplicitHistoryQuery,
      hasEventFilter,
      ...(occurredAfterMs !== undefined ? { occurredAfterMs } : {}),
      ...(occurredBeforeMs !== undefined ? { occurredBeforeMs } : {}),
      nowMs: now.getTime(),
    }),
  );

  if (useTodoBoardSort) {
    candidates.sort((a, b) => {
      if (a.todoSortKey && b.todoSortKey) {
        return compareTodoBoardKeys(a.todoSortKey, b.todoSortKey);
      }
      return (
        b.rawScore - a.rawScore ||
        a.item.id.localeCompare(b.item.id) ||
        (b.item.version ?? 0) - (a.item.version ?? 0)
      );
    });
  } else {
    candidates.sort(
      (a, b) =>
        b.rawScore - a.rawScore ||
        a.item.id.localeCompare(b.item.id) ||
        (b.item.version ?? 0) - (a.item.version ?? 0),
    );
  }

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
