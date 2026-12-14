import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EntryFrontmatterSchema, type EntryFrontmatter, type SearchInput } from '@fkb/schema';
import { IndexDatabase } from '@fkb/storage';
import { ContextOutputSchema } from '../../schema/src/tools.js';
import { canAccessSpace, type AuthContext } from './authz.js';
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

  it('别名精确命中加权，保持 archived、frozen、superseded 的阶段衰减', () => {
    const superseded = add({ stage: 'superseded' });
    const frozen = add({ stage: 'frozen' });
    const archived = add();
    const alias = add({ aliases: ['needle'] });
    expect(searchEntries(db, echo, ctx, searchInput, NOW).results.map((r) => r.id))
      .toEqual([alias.id, archived.id, frozen.id, superseded.id]);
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
    expect((withPack.steward_summary?.pending_l2_stub_ids.length ?? 0) + (withPack.truncation?.pending_l2_stub_ids ?? 0)).toBe(60);
    const { domain_pack: _pack, ...heatMap } = withPack;
    expect(heatMap).toEqual(buildContext(db, curator, { include_domain_pack: false }, NOW));
  });
});
