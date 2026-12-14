import {
  ContextInputSchema,
  SearchInputSchema,
  type Audience,
  type ContextInput,
  type ContextOutput,
  type EntryFrontmatter,
  type SearchInput,
  type SearchOutput,
} from '@fkb/schema';
import { buildSafeFtsMatchQuery, IndexDatabase, type EntryMetaRow } from '@fkb/storage';
import { canAccessSpace, type AuthContext } from './authz.js';
import { SessionEchoCache } from './session-echo.js';
import { wrapAuthoredData, wrapUntrustedData } from './untrusted.js';

const STAGE_DECAY: Record<string, number> = { archived: 1, frozen: 0.6, superseded: 0.25 };
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

function heatMapLength(output: ContextOutput): number {
  const { domain_pack: _domainPack, ...heatMap } = output;
  return JSON.stringify(heatMap).length;
}

function boundHeatMap(output: ContextOutput): ContextOutput {
  if (heatMapLength(output) <= 1500) return output;
  const omitted: NonNullable<ContextOutput['truncation']> = {
    entities_directory: output.entities_directory.length,
    calibrations: output.calibrations.length,
    redlines: output.redlines.length,
    active_focus: output.active_focus.length,
    pending_l2_stub_ids: output.steward_summary?.pending_l2_stub_ids.length ?? 0,
  };
  const bounded: ContextOutput = {
    ...output,
    entities_directory: [],
    calibrations: [],
    redlines: [],
    active_focus: [],
    ...(output.steward_summary ? {
      steward_summary: { ...output.steward_summary, pending_l2_stub_ids: [] },
    } : {}),
    truncation: omitted,
  };
  // 每个分类只取稳定前缀，按完整JSON计量，绝不裁断已包装的摘要。
  function keepPrefix<T>(source: T[], target: T[], key: keyof typeof omitted): void {
    for (const item of source) {
      target.push(item);
      omitted[key]--;
      if (heatMapLength(bounded) > 1500) {
        target.pop();
        omitted[key]++;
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
    }
  }
  return bounded;
}

function searchScope(ctx: AuthContext, input: SearchInput): { sql: string; params: string[] } {
  const spaces: string[] = [];
  const params: string[] = [];
  if (ctx.client.user_id === ctx.user.user_id) {
    if (ctx.client.allowed_audiences.includes('family')) spaces.push("m.audience = 'family'");
    if (ctx.client.allowed_audiences.includes('private')) {
      spaces.push("(m.audience = 'private' AND m.owner_id = ?)");
      params.push(ctx.user.user_id);
    }
    if (ctx.client.allowed_audiences.includes('workspace')) {
      const domains = ctx.user.allowed_workspaces.filter((domain) =>
        ctx.client.workspace_whitelist === null || ctx.client.workspace_whitelist.includes(domain),
      );
      spaces.push("(m.audience = 'workspace' AND m.domain IN (SELECT value FROM json_each(?)))");
      params.push(JSON.stringify(domains));
    }
  }
  const clauses = [
    spaces.length ? `(${spaces.join(' OR ')})` : '0',
    "m.stage IN ('archived', 'frozen', 'superseded')",
  ];
  if (input.domain) {
    clauses.push('m.domain = ?');
    params.push(input.domain);
  }
  if (input.tag) {
    const normalizedTag = input.tag.replace(/^#+/, '').trim().toLowerCase();
    clauses.push('EXISTS (SELECT 1 FROM entry_tags t WHERE t.entry_id = m.id AND t.tag = ?)');
    params.push(normalizedTag);
  }
  if (input.types) {
    clauses.push('m.type IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(input.types));
  }
  return { sql: clauses.join(' AND '), params };
}

export function buildContext(
  indexDb: IndexDatabase,
  ctx: AuthContext,
  rawInput: ContextInput,
  now: Date,
): ContextOutput {
  const input = ContextInputSchema.parse(rawInput);
  const nowDate = now;
  const cutoffMs = nowDate.getTime() - FOURTEEN_DAYS_MS;

  // 热地图只保留活跃归档，硬过滤冷冻、取代、作废及删除条目。
  const rows = indexDb.db
    .prepare(`SELECT * FROM entries_meta WHERE stage = 'archived' ORDER BY id ASC`)
    .all() as EntryMetaRow[];

  const visible = rows.filter((r) =>
    canAccessSpace(ctx, {
      audience: r.audience as Audience,
      owner_id: r.owner_id ?? undefined,
      domain: r.domain,
    }),
  );

  const entitiesDirectory = visible
    .filter((r) => r.type === 'entity')
    .map((r) => ({
      id: r.id,
      stub_title: r.stub_title,
      aliases: JSON.parse(r.aliases_json) as string[],
      domain: r.domain,
      audience: r.audience as Audience,
      type: r.type as EntryFrontmatter['type'],
    }))
    .sort((a, b) => a.stub_title.localeCompare(b.stub_title) || a.id.localeCompare(b.id));

  const calibrations = visible
    .filter((r) => r.is_calibration === 1 && r.sensitivity !== 'L2')
    .map((r) => ({
      id: r.id,
      domain: r.domain,
      stub_title: r.stub_title,
      summary: wrapAuthoredData(ctx.user.user_id, r, r.body_plain ?? r.stub_title, 200),
    }))
    .sort((a, b) => a.domain.localeCompare(b.domain) || a.id.localeCompare(b.id));

  const redlines = visible
    .filter((r) => r.is_redline === 1 && r.redline_l1_summary)
    .map((r) => ({
      id: r.id,
      domain: r.domain,
      redline_l1_summary: wrapAuthoredData(ctx.user.user_id, r, r.redline_l1_summary!, 120),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const activeFocus = visible
    .filter(
      (r) =>
        (r.type === 'goal' || r.type === 'decision' || r.type === 'project') &&
        Date.parse(r.recorded_at) >= cutoffMs,
    )
    .map((r) => ({
      id: r.id,
      type: r.type as EntryFrontmatter['type'],
      domain: r.domain,
      stub_title: r.stub_title,
      updated_at: r.recorded_at,
    }))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));

  let domainPack: ContextOutput['domain_pack'];
  if (input.domain && input.include_domain_pack) {
    domainPack = visible
      .filter(
        (r) =>
          r.domain === input.domain &&
          r.sensitivity !== 'L2' &&
          (r.importance === 'high' || r.importance === 'critical'),
      )
      .map((r) => ({
        id: r.id,
        stub_title: r.stub_title,
        importance: r.importance as 'high' | 'critical',
        summary: wrapAuthoredData(ctx.user.user_id, r, r.body_plain ?? r.stub_title, 200),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  let stewardSummary: ContextOutput['steward_summary'];
  if (ctx.client.can_curate) {
    const unconsolidated = indexDb
      .listRecentCaptures(true)
      .filter((c) =>
        canAccessSpace(ctx, {
          audience: c.audience,
          owner_id: c.owner_id ?? undefined,
          domain: c.domain,
        }),
      );
    const pendingL2 = visible.filter((r) => r.sensitivity === 'L2').map((r) => r.id);
    stewardSummary = {
      unconsolidated_l1_count: unconsolidated.length,
      pending_l2_stub_ids: pendingL2,
    };
  }

  return boundHeatMap({
    generated_at: nowDate.toISOString(),
    entities_directory: entitiesDirectory,
    calibrations,
    redlines,
    active_focus: activeFocus,
    ...(domainPack !== undefined ? { domain_pack: domainPack } : {}),
    ...(stewardSummary !== undefined ? { steward_summary: stewardSummary } : {}),
  });
}

export function searchEntries(
  indexDb: IndexDatabase,
  sessionEcho: SessionEchoCache,
  ctx: AuthContext,
  rawInput: SearchInput,
  now: Date,
): SearchOutput {
  const input = SearchInputSchema.parse(rawInput);
  const queryLower = input.query.trim().toLowerCase();
  const results: SearchOutput['results'] = [];

  // 归档条目使用FTS、别名加权和阶段衰减；只查待整理流水时跳过归档。
  if (!input.unconsolidated_only) {
    const scope = searchScope(ctx, input);
    const match = buildSafeFtsMatchQuery(input.query);
    // 先按空间、领域、类型和阶段限定召回集，别名和阶段排序之后才执行结果上限。
    const ftsHits = match ? indexDb.db.prepare(`
      SELECT m.id, bm25(entries_fts) AS rank
      FROM entries_fts JOIN entries_meta m ON m.id = entries_fts.id
      WHERE entries_fts MATCH ? AND ${scope.sql}
      ORDER BY rank, m.id
    `).all(match, ...scope.params) as Array<{ id: string; rank: number }> : [];
    const ftsRankById = new Map<string, number>();
    for (const hit of ftsHits) {
      ftsRankById.set(hit.id, hit.rank);
    }

    const allMeta = indexDb.db
      .prepare(`SELECT m.* FROM entries_meta m WHERE ${scope.sql}`)
      .all(...scope.params) as EntryMetaRow[];

    for (const row of allMeta) {
      if (
        !canAccessSpace(ctx, {
          audience: row.audience as Audience,
          owner_id: row.owner_id ?? undefined,
          domain: row.domain,
        })
      ) {
        continue;
      }
      if (input.domain && row.domain !== input.domain) continue;
      if (input.types && !input.types.includes(row.type as EntryFrontmatter['type'])) continue;

      const aliases = JSON.parse(row.aliases_json) as string[];
      const tags = JSON.parse(row.tags_json || '[]') as string[];
      const exactAliasHit =
        queryLower.length > 0 &&
        (aliases.some(
          (a) => a.toLowerCase() === queryLower || queryLower.includes(a.toLowerCase()),
        ) ||
          tags.some((t) => t.toLowerCase() === queryLower));
      const ftsRank = ftsRankById.get(row.id);

      if (queryLower.length > 0 && ftsRank === undefined && !exactAliasHit) {
        continue;
      }

      // BM25 越负越相关；单调压缩到 [1, 2)，保留与别名、阶段权重的组合。
      const baseScore = ftsRank !== undefined ? 1 + -ftsRank / (1 + Math.abs(ftsRank)) : 0.4;
      const aliasBonus = exactAliasHit ? 0.5 : 0;
      const decay = STAGE_DECAY[row.stage] ?? 0.25;
      const score = (baseScore + aliasBonus) * decay;

      const isL2 = row.sensitivity === 'L2';
      let snippet: string;
      if (isL2) {
        snippet = `[LOCKED_L2] ${row.stub_title} (${row.domain}) — 请调 request_access 申领定向访问票据`;
      } else {
        const rawSnippet = (row.body_plain ?? row.stub_title).slice(0, 240);
        const prefixed = row.stage === 'frozen' ? `[已完结冷冻] ${rawSnippet}` : rawSnippet;
        snippet = wrapAuthoredData(ctx.user.user_id, row, prefixed);
      }

      const relations = JSON.parse(row.relations_json) as Array<{ target_id: string; rel: string }>;
      results.push({
        id: row.id,
        source_kind: 'archived',
        version: row.version,
        stage: row.stage as EntryFrontmatter['stage'],
        sensitivity: row.sensitivity as EntryFrontmatter['sensitivity'],
        audience: row.audience as Audience,
        domain: row.domain,
        type: row.type as EntryFrontmatter['type'],
        stub_title: row.stub_title,
        snippet,
        score,
        locked_l2: isL2,
        tags,
        related_entity_ids: relations.map((rel) => rel.target_id),
      });
    }
  }

  // 近期L1流水保留读己之写和管家整理入口（按标签筛选时仅查已归档条目）。
  if (!input.tag && (input.include_recent_captures || input.unconsolidated_only)) {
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
      if (
        queryLower.length > 0 &&
        !cap.content_l1.toLowerCase().includes(queryLower) &&
        !cap.domain.toLowerCase().includes(queryLower)
      ) {
        // 多词查询也允许单项重合，保留中文流水的原有召回行为。
        const terms = queryLower.split(/\s+/).filter((t) => t.length > 0);
        const anyTermHit = terms.some((t) => cap.content_l1.toLowerCase().includes(t));
        if (!anyTermHit) continue;
      }

      results.push({
        id: cap.id,
        source_kind: 'capture',
        sensitivity: 'L1',
        audience: cap.audience,
        domain: cap.domain,
        stub_title: `[流水/${cap.kind}] ${cap.domain}`,
        snippet: wrapUntrustedData(cap.user_id, cap.content_l1),
        score: 0.7,
        locked_l2: false,
        tags: [],
        related_entity_ids: [],
      });
    }

    // L2熔断后的临时回显仅限本人、同一客户端及内存有效期内。
    if (!input.unconsolidated_only) {
      const echoes = sessionEcho.listForSession(ctx.user.user_id, ctx.client.client_id, {
        domain: input.domain,
        nowMs: now.getTime(),
      });
      for (const echo of echoes) {
        if (!canAccessSpace(ctx, {
          audience: echo.audience,
          owner_id: echo.audience === 'private' ? echo.user_id : undefined,
          domain: echo.domain,
        })) continue;
        if (
          queryLower.length > 0 &&
          !echo.content.toLowerCase().includes(queryLower) &&
          !echo.domain.toLowerCase().includes(queryLower)
        ) {
          continue;
        }
        results.push({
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
        });
      }
    }
  }

  results.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const sliced = results.slice(0, input.limit).map((result) => ({
    ...result,
    score: Number(result.score.toFixed(4)),
  }));
  return { results: sliced, total: results.length };
}
