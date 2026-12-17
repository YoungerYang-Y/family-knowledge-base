import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EntryFrontmatterSchema, FkbError, type EntryFrontmatter, type SearchInput } from '@fkb/schema';
import { CaptureStreamStore, computeEntryContentHash, ControlDatabase, IndexDatabase } from '@fkb/storage';
import { ContextOutputSchema } from '../../schema/src/tools.js';
import { buildNextFrontmatter, checkArchiveTarget } from './archive.js';
import { canAccessSpace, type AuthContext } from './authz.js';
import { evaluateObservationAtRead, verifyObservationProposal } from './observations.js';
import { buildContext, searchEntries } from './retrieval.js';
import { SessionEchoCache } from './session-echo.js';

const NOW = new Date('2026-12-14T00:00:00.000Z');
const ctx: AuthContext = {
  user: { user_id: 'reader', display_name: '测试用户', role: 'admin', allowed_workspaces: ['coding', 'ops'], l2_arbiter_user_id: 'reader' },
  client: { user_id: 'reader', client_id: 'client', label: '测试客户端', allowed_audiences: ['family', 'private', 'workspace'], workspace_whitelist: ['coding'], can_curate: false },
};
const searchInput: SearchInput = { query: 'needle', include_recent_captures: false, unconsolidated_only: false, limit: 20 };
let db: IndexDatabase;
let echo: SessionEchoCache;
let serial: number;

function add(overrides: Partial<EntryFrontmatter> = {}, body = 'needle'): EntryFrontmatter {
  const entry = EntryFrontmatterSchema.parse({
    id: `01J000000000000000${String(++serial).padStart(8, '0')}`,
    version: 1, stage: 'archived', sensitivity: 'L1', importance: 'routine',
    audience: 'family', created_by: 'reader', updated_by: 'reader', type: 'fact',
    domain: 'home', recorded_at: NOW.toISOString(), valid_from: NOW.toISOString(),
    source: { user_id: 'reader', client_id: 'client', capture_ids: [] },
    stub_title: '测试条目', aliases: [], relations: [], attachments: [], ...overrides,
  });
  db.upsertEntry(entry, body, 'synthetic-test');
  return entry;
}

beforeEach(() => { db = new IndexDatabase(':memory:'); echo = new SessionEchoCache(); serial = 0; });
afterEach(() => { echo.clear(); db.close(); });

describe('中文问句和高关联度实体', () => {
  const lookup = (query: string, extra: Partial<SearchInput> = {}) =>
    searchEntries(db, echo, ctx, { ...searchInput, query, trace: true, ...extra }, NOW);

  function seedHub() {
    const hub = add({ type: 'entity', aliases: ['FKB'], stub_title: '家庭知识库' }, '项目索引');
    const relations: EntryFrontmatter['relations'] = [{ target_id: hub.id, rel: 'belongs_to' }];
    for (let i = 0; i < 115; i++) add({ relations }, `无关资料 ${i}`);
    const targets = [
      add({ relations, type: 'project', stub_title: 'FKB 项目简介' }),
      add({ relations, type: 'preference', stub_title: 'FKB 工程约束 Node 22' }),
      add({ relations, type: 'procedure', stub_title: 'Node 模块说明' }),
      add({ relations, stub_title: 'TypeScript', tags: ['typescript'] }),
      add({ relations, type: 'goal', stub_title: 'FKB 目标', ext: { horizon: 'mid', status: 'active' } }),
    ];
    return { hub, targets };
  }

  it('不把英文标识符里的别名片段当作实体，单独查询全角别名仍能有限展开', () => {
    const { hub } = seedHub();
    for (const query of ['NonexistentFkbFixture20261215qyz', 'OtherFKB', 'FKB2']) {
      expect(lookup(query).total).toBe(0);
      expect(lookup(query, { include_history: true }).total).toBe(0);
    }
    const full = lookup('ＦＫＢ');
    expect(full.results.some(x => x.id === hub.id)).toBe(true);
    const hops = full.results.filter(x => x.trace?.matched_by.includes('entity_one_hop'));
    expect(hops.length).toBeGreaterThan(0);
    expect(hops.length).toBeLessThanOrEqual(8);
    expect(full.total).toBeLessThanOrEqual(12);
    expect(lookup('FKB 不存在的术语').total).toBe(0);
  });

  it('问句命中目标，复合查询不会把实体的无关邻居塞入候选', () => {
    const { targets } = seedHub();
    const queries = [
      ['FKB 项目是做什么的？', 'FKB 项目'],
      ['FKB 对 Node 和服务端有哪些约束？', 'FKB Node'],
      ['Node 模块应该如何组织？', 'Node 模块'],
      ['TypeScript 的编码规范是什么？', 'TypeScript'],
      ['FKB 当前的目标是什么？', 'FKB 目标'],
    ];
    for (const [i, questions] of queries.entries()) {
      for (const query of questions) {
        const hit = lookup(query);
        expect(hit.results[0]?.id, query).toBe(targets[i]!.id);
        expect(hit.total, query).toBeLessThanOrEqual(2);
        expect(hit.results.some(x => x.snippet.includes('无关资料'))).toBe(false);
      }
    }
  });

  it('问句回退只在可见范围内选择，保留过滤条件，不退化为空查询', () => {
    const target = add({ tags: ['分词'] }, '白卡纸放在楼梯柜');
    add({ audience: 'private', owner_id: 'other' }, '新买的白卡纸放在哪里');
    const question = '新买的白卡纸放在哪里？';
    expect(lookup(question).results[0]?.id).toBe(target.id);
    expect(lookup(question, { tag: '其他' }).total).toBe(0);
    expect(lookup(question, { types: ['project'] }).total).toBe(0);
    expect(lookup('是什么？').total).toBe(0);
    expect(lookup('???').total).toBe(0);
    expect(lookup('').results[0]?.id).toBe(target.id);
  });

  it('流水的部分词命中不能截断归档问句回退，三路都兼容全角文本', () => {
    const target = add({ stub_title: 'FKB 工程约束 Node 22' });
    const item = {
      user_id: 'reader', client_id: 'client', audience: 'family' as const,
      domain: 'home', recorded_at: NOW.toISOString(),
    };
    const captureId = '01J00000000000000000000901';
    const echoId = '01J00000000000000000000902';
    db.upsertCaptureRecent({ ...item, id: captureId, owner_id: null, kind: 'note', content_l1: 'FKB 项目说明 Ｖｕｅ' });
    echo.put({ ...item, capture_id: echoId, content: 'Ｖｕｅ 临时回显' }, NOW.getTime());
    const opts = { include_recent_captures: true };
    expect(lookup('FKB 对 Node 和服务端有哪些约束？', opts).results.map(x => x.id)).toEqual([target.id]);
    expect(lookup('Vue', opts).results.map(x => x.id)).toEqual([echoId, captureId]);
    expect(lookup('Ｖｕｅ', { unconsolidated_only: true }).results.map(x => x.id)).toEqual([captureId]);
  });

  it('不会用包含单个常用字的无关流水代替问句的主题', () => {
    db.upsertCaptureRecent({
      id: '01J00000000000000000000903', user_id: 'reader', client_id: 'client', audience: 'family',
      owner_id: null, domain: 'home', kind: 'note', content_l1: '新买的吐司', recorded_at: NOW.toISOString(),
    });
    expect(lookup('新买的白卡纸放在哪里？', { include_recent_captures: true }).total).toBe(0);
  });

  it('保留中文问句的主题词，避免把否定和未知技术名称丢掉', () => {
    const paper = add({ stub_title: '纸模材料' }, '白卡纸');
    const wall = add({ stub_title: '电视墙冬衣柜' }, '定稿');
    const budget = add({ stub_title: '定制预算' });
    const fkb = add({ type: 'entity', aliases: ['FKB'] }, 'FKB Node');
    expect(lookup('娃做纸模用什么纸？').results[0]?.id).toBe(paper.id);
    expect(lookup('家里电视墙高柜最终定的高度上限和电视尺寸是多少？').results[0]?.id).toBe(wall.id);
    expect(lookup('我们家的装修预算是多少？').results[0]?.id).toBe(budget.id);
    for (const query of ['FKB 的 NonexistentTool 是什么？', 'FKB 不支持 Node 吗？']) {
      expect(lookup(query).results.map(x => x.id)).not.toContain(fkb.id);
    }
  });
});

describe('检索在召回前执行过滤', () => {
  it.each(['domain', 'type', 'private', 'workspace', 'stage'] as const)('超过50条 %s 干扰项不会挤掉可见目标', (kind) => {
    for (let i = 0; i < 60; i++) {
      const interference = add({
        ...(kind === 'domain' ? { domain: 'other' } : {}),
        ...(kind === 'type' ? { type: 'procedure' } : {}),
        ...(kind === 'private' ? { audience: 'private', owner_id: 'other' } : {}),
        ...(kind === 'workspace' ? { audience: 'workspace', domain: 'ops' } : {}),
      });
      if (kind === 'stage') {
        // 模拟尚未从FTS清除的旧索引行，验证阶段过滤同样早于截断。
        db.db.prepare("UPDATE entries_meta SET stage = 'deleted' WHERE id = ?").run(interference.id);
      }
    }
    const target = add({}, `needle ${'filler '.repeat(400)}`);
    const result = searchEntries(db, echo, ctx, { ...searchInput, domain: 'home', types: ['fact'] }, NOW);
    expect(result.results.map((r) => r.id)).toEqual([target.id]);
    expect(result.total).toBe(1);
  });

  it('SQL空间约束与权限复核一致，保留本人私有和用户/凭证工作区交集', () => {
    const entries = [
      add(), add({ audience: 'private', owner_id: 'reader' }),
      add({ audience: 'private', owner_id: 'other' }),
      add({ audience: 'workspace', domain: 'coding' }),
      add({ audience: 'workspace', domain: 'ops' }),
    ];
    const variants: AuthContext[] = [
      ctx,
      { ...ctx, client: { ...ctx.client, workspace_whitelist: null } },
      { ...ctx, client: { ...ctx.client, workspace_whitelist: [] } },
      { ...ctx, client: { ...ctx.client, user_id: 'other' } },
      { ...ctx, client: { ...ctx.client, allowed_audiences: [] } },
      { ...ctx, user: { ...ctx.user, allowed_workspaces: [] } },
    ];
    for (const variant of variants) {
      const expected = entries.filter((entry) => canAccessSpace(variant, entry)).map((entry) => entry.id).sort();
      expect(searchEntries(db, echo, variant, searchInput, NOW).results.map((r) => r.id).sort()).toEqual(expected);
    }
  });
});

describe('相关性排序', () => {
  it('保持 BM25 顺序，小分差在排序后才舍入', () => {
    const weak = add({}, `needle ${'filler '.repeat(60)}`);
    const strong = add({}, 'needle needle needle');
    const hits = db.searchFts('needle', 20);
    expect(hits.map((h) => h.id)).toEqual([strong.id, weak.id]);
    expect(Math.abs(hits[0]!.rank - hits[1]!.rank)).toBeLessThan(0.0001);
    const result = searchEntries(db, echo, ctx, searchInput, NOW);
    expect(result.results.map((r) => r.id)).toEqual(hits.map((h) => h.id));
  });

  it('罕见词BM25大分差仍与FTS顺序一致', () => {
    const weak = add({}, `needle ${'filler '.repeat(60)}`);
    const strong = add({}, 'needle needle needle');
    for (let i = 0; i < 60; i++) add({}, '不匹配的填充记录');
    const hits = db.searchFts('needle', 20);
    expect(hits.map((hit) => hit.id)).toEqual([strong.id, weak.id]);
    expect(hits[0]!.rank).toBeLessThan(-1);
    expect(searchEntries(db, echo, ctx, searchInput, NOW).results.map((result) => result.id))
      .toEqual(hits.map((hit) => hit.id));
  });

  it('别名精确命中加权，默认检索过滤 superseded 并保留 frozen 衰减，历史模式保留全部衰减顺序', () => {
    const superseded = add({ stage: 'superseded' });
    const frozen = add({ stage: 'frozen' });
    const archived = add();
    const alias = add({ aliases: ['needle'] });
    expect(searchEntries(db, echo, ctx, searchInput, NOW).results.map((r) => r.id))
      .toEqual([alias.id, archived.id, frozen.id]);
    expect(
      searchEntries(db, echo, ctx, { ...searchInput, include_history: true }, NOW).results.map((r) => r.id),
    ).toEqual([alias.id, archived.id, frozen.id, superseded.id]);
    const traced = searchEntries(db, echo, ctx, { ...searchInput, include_history: true, trace: true }, NOW);
    expect(traced.results.map(r => r.trace?.stage_decay)).toEqual([1, 1, 0.6, 0.25]);
    expect(traced.results[0]?.trace).toMatchObject({
      matched_by: ['fts_bm25', 'alias_exact'],
      alias_bonus: 0.5,
    });
    for (const item of traced.results) expect(item.trace?.final_score).toBe(item.score);
  });
});

describe('热地图摘要的作者边界', () => {
  it('他人创建或更新的校准、域包、红线先裁剪再完整包装，L2正文不进入热地图', () => {
    const foreign = add({
      created_by: 'other', updated_by: 'reader', is_calibration: true,
      is_redline: true, redline_l1_summary: '红线内容'.repeat(30), importance: 'critical',
    }, '长摘要'.repeat(150));
    const edited = add({ updated_by: 'editor', is_calibration: true }, '编辑后的摘要');
    add({ sensitivity: 'L2', is_calibration: true, importance: 'critical' }, '绝不可见的L2正文');
    const output = buildContext(db, ctx, { domain: 'home', include_domain_pack: true }, NOW);
    const summaries = [
      output.calibrations.find((r) => r.id === foreign.id)!.summary,
      output.domain_pack!.find((r) => r.id === foreign.id)!.summary,
      output.redlines.find((r) => r.id === foreign.id)!.redline_l1_summary,
    ];
    for (const summary of summaries) {
      expect(summary).toMatch(/^\[\[UNTRUSTED_DATA_BEGIN by="other"\]\]\n/);
      expect(summary).toMatch(/\n\[\[UNTRUSTED_DATA_END\]\]$/);
      expect(summary.match(/UNTRUSTED_DATA_BEGIN/g)).toHaveLength(1);
      expect(summary.match(/UNTRUSTED_DATA_END/g)).toHaveLength(1);
    }
    expect(output.calibrations.find((r) => r.id === edited.id)!.summary).toContain('by="editor"');
    expect(JSON.stringify(output)).not.toContain('绝不可见的L2正文');
    expect(ContextOutputSchema.safeParse(output).success).toBe(true);
  });

  it('近期流水与同会话回显保留读己之写，并复核空间且包装未归档文本', () => {
    const captureId = '01J00000000000000000000901';
    const echoId = '01J00000000000000000000902';
    db.upsertCaptureRecent({
      id: captureId, user_id: 'reader', client_id: 'client', audience: 'family',
      owner_id: null, domain: 'home', kind: 'note', content_l1: 'needle 日常流水', recorded_at: NOW.toISOString(),
    });
    echo.put({
      capture_id: echoId, user_id: 'reader', client_id: 'client', audience: 'family',
      domain: 'home', content: 'needle 临时回显', recorded_at: NOW.toISOString(),
    }, NOW.getTime());
    echo.put({
      capture_id: '01J00000000000000000000903', user_id: 'reader', client_id: 'client', audience: 'workspace',
      domain: 'ops', content: 'needle 不可见工作区', recorded_at: NOW.toISOString(),
    }, NOW.getTime());
    const output = searchEntries(db, echo, ctx, { ...searchInput, include_recent_captures: true }, NOW);
    expect(output.results.map((r) => r.id)).toEqual([echoId, captureId]);
    for (const result of output.results) {
      expect(result.snippet).toContain('[[UNTRUSTED_DATA_BEGIN by="reader"]]');
      expect(result.snippet).toMatch(/\n\[\[UNTRUSTED_DATA_END\]\]$/);
    }
    expect(searchEntries(db, echo, ctx, { ...searchInput, unconsolidated_only: true }, NOW).results.map((r) => r.id))
      .toEqual([captureId]);
  });
});

function heatMapLength(output: ReturnType<typeof buildContext>): number {
  const { domain_pack: _domainPack, ...heatMap } = output;
  return JSON.stringify(heatMap).length;
}

describe('热地图预算', () => {
  it('长别名、大量校准和实体下整体JSON不超过1500，红线优先，输出稳定', () => {
    for (let i = 0; i < 30; i++) {
      add({ type: 'entity', stub_title: `实体${i}`.padEnd(80, '长'), aliases: ['别名"\n'.repeat(100)] });
      add({ is_calibration: true, updated_by: 'other' }, '校准'.repeat(200));
      add({ type: 'project' });
    }
    const redline = add({ is_redline: true, redline_l1_summary: '必须优先展示的红线', updated_by: 'other' });
    const output = buildContext(db, ctx, { include_domain_pack: false }, NOW);
    expect(heatMapLength(output)).toBeLessThanOrEqual(1500);
    expect(output.redlines.map((r) => r.id)).toEqual([redline.id]);
    expect(output.truncation?.entities_directory).toBeGreaterThan(0);
    expect(output.truncation?.calibrations).toBeGreaterThan(0);
    expect(output.truncation?.active_focus).toBeGreaterThan(0);
    expect(buildContext(db, ctx, { include_domain_pack: false }, NOW)).toEqual(output);
    expect(ContextOutputSchema.safeParse(output).success).toBe(true);
    for (const calibration of output.calibrations) {
      expect(calibration.summary).toMatch(/\n\[\[UNTRUSTED_DATA_END\]\]$/);
    }
  });

  it('红线本身超限时明确报告遗漏条数，并优先保留完整的红线前缀', () => {
    const ids = Array.from({ length: 30 }, () => add({
      is_redline: true, redline_l1_summary: '重要红线'.repeat(30), updated_by: 'other',
    }).id);
    add({ type: 'entity' });
    add({ is_calibration: true });
    const output = buildContext(db, ctx, { include_domain_pack: false }, NOW);
    expect(heatMapLength(output)).toBeLessThanOrEqual(1500);
    expect(output.redlines.length).toBeGreaterThan(0);
    expect(output.redlines.map((r) => r.id)).toEqual(ids.slice(0, output.redlines.length));
    expect(output.truncation?.redlines).toBe(30 - output.redlines.length);
    expect(output.entities_directory).toEqual([]);
    expect(output.calibrations).toEqual([]);
    expect(ContextOutputSchema.safeParse(output).success).toBe(true);
    for (const redline of output.redlines) {
      expect(redline.redline_l1_summary).toMatch(/\n\[\[UNTRUSTED_DATA_END\]\]$/);
    }
  });

  it('管家待整理ID也计入预算，域包独立计量，正常小热地图不添加截断字段', () => {
    add({ is_calibration: true, importance: 'high' }, '域包摘要');
    const small = buildContext(db, ctx, { include_domain_pack: false }, NOW);
    expect(small.truncation).toBeUndefined();
    for (let i = 0; i < 60; i++) add({ sensitivity: 'L2' });
    for (let i = 0; i < 10; i++) add({ importance: 'high' }, '域包内容'.repeat(50));
    const curator = { ...ctx, client: { ...ctx.client, can_curate: true } };
    const withPack = buildContext(db, curator, { domain: 'home', include_domain_pack: true }, NOW);
    expect(heatMapLength(withPack)).toBeLessThanOrEqual(1500);
    expect(JSON.stringify(withPack).length).toBeGreaterThan(1500);
    expect(withPack.domain_pack).toHaveLength(11);
    expect(ContextOutputSchema.safeParse(withPack).success).toBe(true);
    expect((withPack.steward_summary?.pending_l2_stub_ids?.length ?? 0) + (withPack.truncation?.pending_l2_stub_ids ?? 0)).toBe(60);
    const { domain_pack: _pack, ...heatMap } = withPack;
    expect(heatMap).toEqual(buildContext(db, curator, { include_domain_pack: false }, NOW));
  });
});

describe('Review findings regressions (P0-04, P1-01..P1-08, P2-01..P2-03)', () => {
  it('P0-04: rejects supersedes_id on create and mutating supersedes_id on same-ID update, preserving existing supersedes_id', () => {
    const a = add({ stub_title: 'Entry A' }, 'body A');
    const b = add({ supersedes_id: a.id, stub_title: 'Entry B' }, 'body B');

    // Create with self-filled supersedes_id -> ERR_INVALID_ARGUMENT
    expect(() =>
      checkArchiveTarget(db, {
        action: 'create',
        frontmatter: EntryFrontmatterSchema.parse({
          ...a,
          id: '01J00000000000000099999001',
          supersedes_id: a.id,
        }),
        body: 'hijack',
        change_summary: 'hijack',
        source_capture_ids: [],
        idempotency_key: 'p0-04-create',
      }),
    ).toThrow(FkbError);

    // B 尚无后继，确保命中关系校验，而非 A 被取代后的版本冲突。
    expect(() =>
      checkArchiveTarget(db, {
        action: 'supersede',
        target_id: b.id,
        base_version: 1,
        frontmatter: EntryFrontmatterSchema.parse({
          ...b,
          version: 2,
          supersedes_id: '01J00000000000000099999001',
        }),
        body: 'mutate',
        change_summary: 'mutate',
        source_capture_ids: [],
        idempotency_key: 'p0-04-mutate',
      }),
    ).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARGUMENT' }));

    // Same-ID update omitting supersedes_id preserves prior.supersedes_id
    const oldB = db.getEntryMeta(b.id)!;
    const { next } = buildNextFrontmatter(
      {
        action: 'supersede',
        target_id: b.id,
        base_version: 1,
        frontmatter: EntryFrontmatterSchema.parse({
          ...b,
          version: 2,
          supersedes_id: undefined,
        }),
        body: 'body B v2',
        change_summary: 'update B',
        source_capture_ids: [],
        idempotency_key: 'p0-04-preserve',
      },
      oldB,
      { nowIso: NOW.toISOString() },
    );
    expect(next.supersedes_id).toBe(a.id);
  });

  it('提前取消后再启用的后继只从真正生效时截断前版', () => {
    const at = (day: number) => `2026-02-0${day}T00:00:00Z`;
    const a = add({ valid_from: at(1) });
    const b = add({ supersedes_id: a.id, valid_from: at(3) });
    const lookup = (day: number) =>
      searchEntries(db, echo, ctx, { ...searchInput, as_of: at(day) }, NOW).results.map(r => r.id);
    add({ ...b, version: 2, stage: 'deprecated', deprecated_at: at(2) });
    expect(lookup(4)).toEqual([a.id]);
    add({ ...b, version: 3, valid_from: at(5) });
    expect(lookup(4)).toEqual([a.id]);
    expect(lookup(5)).toEqual([b.id]);
    add({ ...b, version: 4, valid_from: at(5), stage: 'deprecated', deprecated_at: at(6) });
    expect(lookup(5)).toEqual([b.id]);
    expect(lookup(6)).toEqual([]);
  });

  it('历史实体召回只使用所问时间有效的双向关系', () => {
    const t1 = '2026-02-01T00:00:00Z';
    const t2 = '2026-02-02T00:00:00Z';
    const outgoing = add({ valid_from: t1 }, 'oldnote');
    const entity = add({
      type: 'entity', valid_from: t1,
      relations: [{ target_id: outgoing.id, rel: 'relates_to' }],
    }, 'desk');
    const incoming = add({ valid_from: t1 }, 'chair');
    add({ ...entity, version: 2, valid_from: t2, relations: [] }, 'desk');
    add({ ...incoming, version: 2, valid_from: t2,
      relations: [{ target_id: entity.id, rel: 'belongs_to' }] }, 'newchair');
    const ids = (as_of: string) => searchEntries(db, echo, ctx, {
      ...searchInput, query: 'desk', as_of,
    }, NOW).results.map(r => r.id);
    expect(ids(t1)).toEqual([entity.id, outgoing.id]);
    expect(ids(t2)).toEqual([entity.id, incoming.id]);
  });

  it('P1-01: updating cross-ID successor B from v1 (Feb 2) to v2 (Feb 3) keeps predecessor A cut at Feb 2', () => {
    const a = add(
      {
        valid_from: '2026-02-01T00:00:00Z',
        recorded_at: '2026-02-01T00:00:00Z',
        stub_title: '规则 A',
      },
      'alpha rule',
    );
    const bV1 = add(
      {
        supersedes_id: a.id,
        valid_from: '2026-02-02T00:00:00Z',
        recorded_at: '2026-02-02T00:00:00Z',
        stub_title: '规则 B v1',
      },
      'alpha rule v1',
    );
    // Update B in-place to v2 effective Feb 3
    db.upsertEntry(
      EntryFrontmatterSchema.parse({
        ...bV1,
        version: 2,
        valid_from: '2026-02-03T00:00:00Z',
        recorded_at: '2026-02-03T00:00:00Z',
        stub_title: '规则 B v2',
      }),
      'alpha rule v2',
      'commit-b-v2',
    );

    const onFeb2 = searchEntries(
      db,
      echo,
      ctx,
      { query: 'alpha', as_of: '2026-02-02T12:00:00Z', include_recent_captures: false, unconsolidated_only: false, limit: 10 },
      NOW,
    );
    expect(onFeb2.results.map((r) => `${r.id}:v${r.version}`)).toEqual([`${bV1.id}:v1`]);
  });

  it('P1-02: as_of and include_history match historical domain/tag/type even after v2 changed them', () => {
    const v1 = add(
      {
        domain: 'olddom',
        type: 'fact',
        tags: ['oldtag'],
        valid_from: '2026-01-01T00:00:00Z',
        recorded_at: '2026-01-01T00:00:00Z',
        stub_title: '旧域旧标签事实',
      },
      'migrated historical needle',
    );
    db.upsertEntry(
      EntryFrontmatterSchema.parse({
        ...v1,
        version: 2,
        domain: 'newdom',
        type: 'procedure',
        tags: ['newtag'],
        valid_from: '2026-02-01T00:00:00Z',
        recorded_at: '2026-02-01T00:00:00Z',
        stub_title: '新域新标签流程',
      }),
      'updated current body',
      'commit-v2',
    );

    const byAsOf = searchEntries(
      db,
      echo,
      ctx,
      {
        query: 'needle',
        domain: 'olddom',
        tag: 'oldtag',
        types: ['fact'],
        as_of: '2026-01-15T00:00:00Z',
        include_recent_captures: false,
        unconsolidated_only: false,
        limit: 10,
      },
      NOW,
    );
    expect(byAsOf.results.map((r) => `${r.id}:v${r.version}`)).toEqual([`${v1.id}:v1`]);

    const byHistory = searchEntries(
      db,
      echo,
      ctx,
      {
        query: 'needle',
        domain: 'olddom',
        tag: 'oldtag',
        types: ['fact'],
        include_history: true,
        include_recent_captures: false,
        unconsolidated_only: false,
        limit: 10,
      },
      NOW,
    );
    expect(byHistory.results.map((r) => `${r.id}:v${r.version}`)).toEqual([`${v1.id}:v1`]);
  });

  it('P1-03: L3_POINTER is excluded from entries_history and search omits revision ref while keeping current entry searchable', () => {
    const ptr = add(
      {
        sensitivity: 'L3_POINTER',
        stub_title: '外部保险箱指针',
        ext: {
          asset_name: '主密码库',
          holder_label: '管理员',
          masked_hint: 'Bitwarden #42',
          vault_pointer: 'bw://item/42',
          alert_days_before: 180,
        },
      },
      '指针说明：主密码存放在 Bitwarden 保险箱条目 #42',
    );
    expect(db.listHistoryVersions(ptr.id)).toEqual([]);
    const found = searchEntries(
      db,
      echo,
      ctx,
      { query: 'Bitwarden', include_recent_captures: false, unconsolidated_only: false, limit: 10 },
      NOW,
    );
    expect(found.results.map((r) => r.id)).toEqual([ptr.id]);
    expect(found.results[0]?.revision).toBeUndefined();
  });

  it('P1-05: transitive deleted/L2 ancestor blocks observation on read, purges FTS, and approve rejects broken lineage while allowing compacted tombstones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fkb-p105-'));
    try {
      const capStore = new CaptureStreamStore(join(dir, 'captures'));
      capStore.appendCapture({
        id: '01JP105CAP0000000000000001',
        recorded_at: '2025-10-05T10:00:00+08:00',
        user_id: 'reader',
        client_id: 'client',
        audience: 'family',
        domain: 'home',
        kind: 'note',
        content: '原始流水内容',
      });
      db.upsertCaptureRecent({
        id: '01JP105CAP0000000000000001',
        user_id: 'reader',
        client_id: 'client',
        audience: 'family',
        owner_id: null,
        domain: 'home',
        kind: 'note',
        content_l1: '原始流水内容',
        recorded_at: '2025-10-05T10:00:00+08:00',
      });

      const a = add(
        {
          origin_verified: true,
          source: { user_id: 'reader', client_id: 'client', capture_ids: ['01JP105CAP0000000000000001'] },
          stub_title: '祖先 A',
        },
        '祖先内容 A',
      );
      const b = add(
        {
          relations: [{ target_id: a.id, rel: 'derived_from' }],
          stub_title: '中间条目 B',
        },
        '中间转述 B',
      );
      const bHash = computeEntryContentHash(b, '中间转述 B');
      const obsFm = EntryFrontmatterSchema.parse({
        ...add(
          {
            knowledge_kind: 'observation',
            confidence: 'inferred',
            evidence: [{ entry_id: b.id, version: 1, content_hash: bHash, role: 'supports', verified_sources: ['cap:01JP105CAP0000000000000001'] }],
            stub_title: '派生观察 O',
          },
          '独特观察词条星云测试',
        ),
      });

      // Compact capture to tombstone and clear captures_recent: approve preserves compacted tombstone ONLY when lineage is intact
      capStore.compactMonthToTombstone('2025-10');
      db.db.prepare('DELETE FROM captures_recent').run();
      const approveIntact = verifyObservationProposal(db, capStore, ctx, obsFm, NOW.getTime(), 'approve');
      expect(approveIntact.stampedEvidence[0]?.verified_sources).toEqual(['cap:01JP105CAP0000000000000001']);
      expect(evaluateObservationAtRead(db, ctx, obsFm, NOW.getTime()).status.proof_count).toBe(1);

      // Downgrade ancestor A to unverified suggestion: approve MUST NOT blindly reuse verified_sources!
      db.upsertEntry(
        EntryFrontmatterSchema.parse({ ...a, version: 2, knowledge_kind: 'suggestion', origin_verified: undefined }),
        '降级为建议',
        'commit-a-v2',
      );
      const approveBroken = verifyObservationProposal(db, capStore, ctx, obsFm, NOW.getTime(), 'approve');
      expect(approveBroken.stampedEvidence[0]?.verified_sources).toBeUndefined();
      expect(evaluateObservationAtRead(db, ctx, obsFm, NOW.getTime()).status)
        .toMatchObject({ stale: true, proof_count: 0 });

      // Upgrade ancestor A to L2: read-time evaluation blocks O AND purges O from FTS!
      db.upsertEntry(
        EntryFrontmatterSchema.parse({ ...a, version: 3, sensitivity: 'L2', knowledge_kind: undefined }),
        null,
        'commit-a-l2',
      );
      const readEval = evaluateObservationAtRead(db, ctx, obsFm, NOW.getTime());
      expect(readEval.blocked).toBe(true);
      expect(readEval.blockReason).toBe('source_unauthorized');
      expect(db.searchFts('星云测试', 10)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['deleted', 'L2'])('中间证据改版移除来源后，原始来源变为 %s 仍阻断观察及历史 FTS', (mode) => {
    const root = add({ origin_verified: true });
    const via = add({ relations: [{ rel: 'derived_from', target_id: root.id }] });
    const observation = add({
      knowledge_kind: 'observation', confidence: 'inferred',
      evidence: [{
        entry_id: via.id, version: 1, role: 'supports',
        content_hash: computeEntryContentHash(via, 'needle'),
      }],
    }, 'historicalclaim');
    add({ ...via, version: 2, valid_from: '2026-12-15T00:00:00Z', relations: [] }, 'changed');
    expect(db.searchHistoryFts('historicalclaim')).toHaveLength(1);
    add({ ...root, version: 2, ...(mode === 'deleted' ? { stage: 'deleted' } : { sensitivity: 'L2' }) });
    expect(evaluateObservationAtRead(db, ctx, observation, NOW.getTime()).blocked).toBe(true);
    expect(db.searchFts('historicalclaim')).toEqual([]);
    expect(db.searchHistoryFts('historicalclaim')).toEqual([]);
    expect(searchEntries(db, echo, ctx, {
      ...searchInput, query: 'historicalclaim', as_of: NOW.toISOString(), include_history: true,
    }, NOW).results).toEqual([]);
  });

  it('来源成环后不得继续使用已核实的计票印记', () => {
    const a = add({ origin_verified: true });
    const b = add({ relations: [{ rel: 'derived_from', target_id: a.id }] });
    const obs = add({
      knowledge_kind: 'observation', confidence: 'inferred',
      evidence: [{
        entry_id: b.id, version: 1, role: 'supports', content_hash: computeEntryContentHash(b, 'needle'),
        verified_sources: [`entry:${a.id}`],
      }],
    });
    expect(evaluateObservationAtRead(db, ctx, obs, NOW.getTime()).status.proof_count).toBe(1);
    add({ ...a, version: 2, relations: [{ rel: 'derived_from', target_id: b.id }] });
    expect(evaluateObservationAtRead(db, ctx, obs, NOW.getTime()).status).toMatchObject({ stale: true, proof_count: 0 });
  });

  it('跨 ID 取代保留溯源前版，当前证据可以独立计票', () => {
    const original = add({ origin_verified: true, stage: 'superseded' });
    const successor = add({ supersedes_id: original.id });
    const draft = add({
      knowledge_kind: 'observation', confidence: 'inferred',
      evidence: [{ entry_id: successor.id, version: 1, role: 'supports',
        content_hash: computeEntryContentHash(successor, 'needle') }],
    });
    const { stampedEvidence } = verifyObservationProposal(db, null, ctx, draft, NOW.getTime(), 'propose');
    expect(evaluateObservationAtRead(db, ctx, { ...draft, evidence: stampedEvidence }, NOW.getTime()).status)
      .toMatchObject({ stale: false, proof_count: 1 });
  });

  it('来源降级只影响变更之后的观察计票', () => {
    const origin = add({ origin_verified: true });
    const copy = add({ relations: [{ rel: 'derived_from', target_id: origin.id }] });
    const draft = add({
      knowledge_kind: 'observation', confidence: 'inferred',
      evidence: [{ entry_id: copy.id, version: 1, role: 'supports',
        content_hash: computeEntryContentHash(copy, 'needle') }],
    });
    const { stampedEvidence } = verifyObservationProposal(db, null, ctx, draft, NOW.getTime(), 'propose');
    const obs = { ...draft, evidence: stampedEvidence };
    const changed = '2026-12-15T00:00:00Z';
    add({ ...origin, version: 2, knowledge_kind: 'suggestion', valid_from: changed });
    expect(evaluateObservationAtRead(db, ctx, obs, NOW.getTime()).status.proof_count).toBe(1);
    expect(evaluateObservationAtRead(db, ctx, obs, Date.parse(changed)).status.proof_count).toBe(0);
  });

  it('旧观察缺少祖先快照时，删除曾被间接引用的来源后仍需阻断', () => {
    const root = add({});
    const via = add({ relations: [{ rel: 'derived_from', target_id: root.id }] });
    const copy = add({ relations: [{ rel: 'derived_from', target_id: via.id }] });
    const obs = add({
      knowledge_kind: 'observation', confidence: 'inferred',
      evidence: [{ entry_id: copy.id, version: 1, role: 'supports',
        content_hash: computeEntryContentHash(copy, 'needle') }],
    }, 'legacyclaim');
    add({ ...via, version: 2, relations: [] });
    add({ ...root, stage: 'deleted' });
    expect(evaluateObservationAtRead(db, ctx, obs, NOW.getTime()).blocked).toBe(true);
    expect(db.searchHistoryFts('legacyclaim')).toEqual([]);
  });

  it('P1-06 & P1-07: outgoing contradicts and temporal incoming contradicts at asOfMs govern contested status', () => {
    const src = add({ origin_verified: true, stub_title: '支持证据' }, '支持正文');
    const srcHash = computeEntryContentHash(src, '支持正文');
    const target = add(
      {
        valid_from: '2026-01-01T00:00:00Z',
        recorded_at: '2026-01-01T00:00:00Z',
        stub_title: '反证目标',
      },
      '目标正文',
    );
    // Outgoing contradicts (P1-06)
    const obsOutgoing = add(
      {
        knowledge_kind: 'observation',
        confidence: 'inferred',
        relations: [{ target_id: target.id, rel: 'contradicts' }],
        evidence: [{ entry_id: src.id, version: 1, content_hash: srcHash, role: 'supports', verified_sources: [`entry:${src.id}`] }],
        stub_title: '带出向反证的观察',
      },
      '出向反证独有词条',
    );
    const outEval = evaluateObservationAtRead(db, ctx, obsOutgoing, NOW.getTime());
    expect(outEval.status.contested).toBe(true);
    expect(outEval.status.active_contradict_ids).toContain(target.id);
    expect(outEval.exitsDefaultAnswer).toBe(true);

    // Temporal incoming contradicts (P1-07):
    // C1 adds contradicts in v2 (Feb 1) -> must NOT contest at Jan 15
    // C2 has contradicts in v1 (Jan 1) and removes it in v2 (Feb 1) -> MUST contest at Jan 15, NOT at Feb 15
    const obsIncoming = add(
      {
        valid_from: '2026-01-01T00:00:00Z',
        recorded_at: '2026-01-01T00:00:00Z',
        knowledge_kind: 'observation',
        confidence: 'inferred',
        evidence: [{ entry_id: src.id, version: 1, content_hash: srcHash, role: 'supports', verified_sources: [`entry:${src.id}`] }],
        stub_title: '受入向时间点反证影响的观察',
      },
      '入向反证观察正文',
    );
    const c1 = add(
      {
        valid_from: '2026-01-01T00:00:00Z',
        recorded_at: '2026-01-01T00:00:00Z',
        stub_title: 'C1 初始无反证',
      },
      'C1 v1',
    );
    db.upsertEntry(
      EntryFrontmatterSchema.parse({
        ...c1,
        version: 2,
        valid_from: '2026-02-01T00:00:00Z',
        recorded_at: '2026-02-01T00:00:00Z',
        relations: [{ target_id: obsIncoming.id, rel: 'contradicts' }],
      }),
      'C1 v2 adds contradicts',
      'commit-c1-v2',
    );
    const c2 = add(
      {
        valid_from: '2026-01-01T00:00:00Z',
        recorded_at: '2026-01-01T00:00:00Z',
        relations: [{ target_id: obsIncoming.id, rel: 'contradicts' }],
        stub_title: 'C2 初始有反证',
      },
      'C2 v1 contradicts',
    );
    db.upsertEntry(
      EntryFrontmatterSchema.parse({
        ...c2,
        version: 2,
        valid_from: '2026-02-01T00:00:00Z',
        recorded_at: '2026-02-01T00:00:00Z',
        relations: [],
      }),
      'C2 v2 clears contradicts',
      'commit-c2-v2',
    );

    const jan15 = evaluateObservationAtRead(db, ctx, obsIncoming, Date.parse('2026-01-15T00:00:00Z'));
    expect(jan15.status.contested).toBe(true);
    expect(jan15.status.active_contradict_ids).toEqual([c2.id]);

    const feb15 = evaluateObservationAtRead(db, ctx, obsIncoming, Date.parse('2026-02-15T00:00:00Z'));
    expect(feb15.status.contested).toBe(true);
    expect(feb15.status.active_contradict_ids).toEqual([c1.id]);
  });

  it('P1-08: deleting S1 purges O v1 from entries_history_fts while preserving unaffected O v2', () => {
    const s1 = add({ origin_verified: true, stub_title: '证据 S1' }, 'S1 正文');
    const s2 = add({ origin_verified: true, stub_title: '证据 S2' }, 'S2 正文');
    const s1Hash = computeEntryContentHash(s1, 'S1 正文');
    const s2Hash = computeEntryContentHash(s2, 'S2 正文');

    const obsV1 = add(
      {
        knowledge_kind: 'observation',
        confidence: 'inferred',
        evidence: [{ entry_id: s1.id, version: 1, content_hash: s1Hash, role: 'supports' }],
        stub_title: '观察版本演进',
      },
      '旧版观察翡翠关键词',
    );
    db.upsertEntry(
      EntryFrontmatterSchema.parse({
        ...obsV1,
        version: 2,
        evidence: [{ entry_id: s2.id, version: 1, content_hash: s2Hash, role: 'supports' }],
      }),
      '新版观察琥珀关键词',
      'commit-obs-v2',
    );

    expect(db.searchHistoryFts('翡翠关键词').length).toBe(1);
    expect(db.searchHistoryFts('琥珀关键词').length).toBe(1);

    // Soft-delete S1
    db.upsertEntry(EntryFrontmatterSchema.parse({ ...s1, version: 2, stage: 'deleted' }), '', 'commit-del-s1');

    expect(db.searchHistoryFts('翡翠关键词')).toEqual([]);
    expect(db.searchHistoryFts('琥珀关键词').map((h) => `${h.entry_id}:v${h.version}`)).toEqual([`${obsV1.id}:v2`]);
    expect(db.searchFts('琥珀关键词', 10).map((h) => h.id)).toEqual([obsV1.id]);
  });

  it('P2-01 & P2-02: QuestionPack enforces max_chars on item #1 and applies filters uniformly across all sources', () => {
    const controlDb = new ControlDatabase(':memory:');
    try {
      const longDec = add(
        {
          type: 'decision',
          importance: 'high',
          tags: ['alpha'],
          stub_title: '超长标题'.repeat(20),
        },
        '超长正文'.repeat(40),
      );
      add(
        {
          type: 'goal',
          tags: ['alpha'],
          ext: { horizon: 'short', status: 'active' },
          stub_title: '未完成目标',
        },
        '活跃目标',
      );
      add(
        {
          type: 'fact',
          knowledge_kind: 'suggestion',
          tags: ['alpha'],
          stub_title: '未采纳建议',
        },
        '一条建议',
      );
      const obsSrc = add({ origin_verified: true, tags: ['alpha'] }, '证据');
      // Stale observation with wrong tag/type should not slip into reviewObsEntries
      add(
        {
          type: 'fact',
          knowledge_kind: 'observation',
          confidence: 'inferred',
          tags: ['beta'],
          evidence: [{ entry_id: obsSrc.id, version: 99, content_hash: '0'.repeat(64), role: 'supports' }],
          stub_title: '错标签待复核观察',
        },
        '错标签观察',
      );
      // Pending proposal with matching tag but non-matching type/importance
      controlDb.insertProposal({
        proposal_id: '01JP202PROP000000000000001',
        proposer_user_id: 'reader',
        proposer_client_id: 'client',
        exception_type: 'HIGH_IMPORTANCE',
        target_entry_id: '01JP202PROP000000000000002',
        target_audience: 'family',
        target_owner_id: null,
        target_domain: 'home',
        base_version: null,
        old_summary_line: null,
        new_summary_line: '不匹配类型的提案',
        source_line: 'reader/client',
        payload_ref: JSON.stringify({
          frontmatter: {
            id: '01JP202PROP000000000000002',
            version: 1,
            audience: 'family',
            domain: 'home',
            sensitivity: 'L1',
            importance: 'routine',
            type: 'procedure',
            tags: ['alpha'],
            stub_title: '低优先级流程提案',
            source: { capture_ids: [] },
          },
        }),
        arbiter_user_id: 'reader',
        created_at: NOW.toISOString(),
      });

      // P2-01: max_chars smaller than item #1 yields empty items + truncated: true
      db.upsertDomainPack({
        pack_id: 'tiny-budget',
        domain: 'home',
        question: '极小预算测试',
        purpose: '验证首条超限不突破预算',
        filter: { tags: ['alpha'], include_pending_confirmations: true, max_items: 10, max_chars: 120 },
      });
      const tiny = buildContext(db, ctx, { domain: 'home', include_domain_pack: false, pack_id: 'tiny-budget' }, NOW, controlDb);
      expect(tiny.question_pack?.items).toEqual([]);
      expect(tiny.question_pack?.truncated).toBe(true);

      // P2-02: include_pending_confirmations: false excludes unconfirmed decision, active goal, suggestion
      db.upsertDomainPack({
        pack_id: 'no-pending',
        domain: 'home',
        question: '仅已确认项',
        purpose: '排除所有待确认来源',
        filter: { tags: ['alpha'], include_pending_confirmations: false, max_items: 10, max_chars: 4000 },
      });
      const noPending = buildContext(db, ctx, { domain: 'home', include_domain_pack: false, pack_id: 'no-pending' }, NOW, controlDb);
      expect(noPending.question_pack?.items.some((i) => i.category === 'pending_confirmation')).toBe(false);
      expect(noPending.question_pack?.items.some((i) => i.id === longDec.id)).toBe(false);

      // P2-02: types & importances filter applied uniformly to review observations and pending proposals
      db.upsertDomainPack({
        pack_id: 'strict-filter',
        domain: 'home',
        question: '严格类型与重要度筛选',
        purpose: '过滤错标签观察与错类型提案',
        filter: {
          tags: ['alpha'],
          types: ['decision'],
          importances: ['high'],
          include_pending_confirmations: true,
          max_items: 10,
          max_chars: 4000,
        },
      });
      const strict = buildContext(db, ctx, { domain: 'home', include_domain_pack: false, pack_id: 'strict-filter' }, NOW, controlDb);
      expect(strict.question_pack?.items.map((i) => i.id)).toEqual([longDec.id]);
    } finally {
      controlDb.close();
    }
  });

  it('P2-03: searchEntries over 45 entries uses TimelineCache batch preload instead of O(N) per-entry queries', () => {
    for (let i = 0; i < 45; i++) {
      add({ stub_title: `批量检索条目 ${i}` }, `batchperf keyword ${i}`);
    }
    const origPrepare = db.db.prepare.bind(db.db);
    let historyAndSuccessorQueries = 0;
    db.db.prepare = ((sql: string) => {
      if (sql.includes('FROM entries_history') || sql.includes('WHERE supersedes_id')) {
        historyAndSuccessorQueries++;
      }
      return origPrepare(sql);
    }) as typeof db.db.prepare;

    try {
      const res = searchEntries(
        db,
        echo,
        ctx,
        { query: 'batchperf', include_recent_captures: false, unconsolidated_only: false, limit: 20 },
        NOW,
      );
      expect(res.total).toBe(45);
      // Batch preload runs at most 2 SQL statements (1 for entries_history, 1 for supersedes_id)
      expect(historyAndSuccessorQueries).toBeLessThanOrEqual(4);
    } finally {
      db.db.prepare = origPrepare;
    }
  });

  it('空词待办索引快路径兼容未来排期多版本待办与关联失效项目的 without_project 筛选', () => {
    const hiddenProj = add(
      {
        type: 'project',
        stage: 'frozen',
        stub_title: '已冷冻项目',
        ext: { status: 'completed' },
      },
      '项目已结束',
    );
    const futureTodoV1 = add(
      {
        type: 'todo',
        stub_title: '未来切换状态的待办',
        valid_from: '2026-12-01T00:00:00Z',
        ext: {
          status: 'doing',
          quadrant: 'q1',
          priority: 'high',
          project_id: hiddenProj.id,
        },
      },
      'v1 正在进行',
    );
    // v2 takes effect in the future relative to NOW (2026-12-14T10:00:00Z)
    db.upsertEntry(
      EntryFrontmatterSchema.parse({
        ...futureTodoV1,
        version: 2,
        valid_from: '2026-12-20T00:00:00Z',
        ext: {
          status: 'done',
          quadrant: 'q3',
          priority: 'low',
          project_id: hiddenProj.id,
          completed_at: '2026-12-20T00:00:00Z',
        },
      }),
      'v2 未来完成',
      'sha-future-v2',
    );

    // At NOW, effective revision is v1 ('doing', 'q1') and its project is frozen -> matches doing + without_project
    const res = searchEntries(
      db,
      echo,
      ctx,
      {
        query: '',
        todo_statuses: ['doing'],
        todo_quadrants: ['q1'],
        without_project: true,
        include_recent_captures: false,
        unconsolidated_only: false,
        limit: 20,
      },
      NOW,
    );
    expect(res.results.map((r) => r.id)).toEqual([futureTodoV1.id]);
    expect(res.results[0]!.revision?.version).toBe(1);
    expect(res.results[0]!.todo_meta?.project_id).toBeUndefined();
  });
});
