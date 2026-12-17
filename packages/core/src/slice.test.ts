import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultKeyring } from '@fkb/crypto';
import { EntryFrontmatterSchema, type EntryFrontmatter } from '@fkb/schema';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GetOutputSchema } from '../../schema/src/tools.js';
import type { AuthContext } from './authz.js';
import { FkbCoreEngine } from './engine.js';

const NOW = new Date('2026-12-15T00:00:00.000Z');
const PASSPHRASE = 'synthetic-slice-test-passphrase';
const ctx: AuthContext = {
  user: { user_id: 'reader', display_name: '测试用户', role: 'admin', allowed_workspaces: ['coding'], l2_arbiter_user_id: 'reader' },
  client: { user_id: 'reader', client_id: 'client', label: '测试客户端', allowed_audiences: ['family', 'private', 'workspace'], workspace_whitelist: ['coding'], can_curate: false },
};
let vaultConfig: Awaited<ReturnType<typeof VaultKeyring.initialize>>;
let dataDir: string;
let engine: FkbCoreEngine;
let serial: number;

function add(overrides: Partial<EntryFrontmatter> = {}, body = '合成正文'): EntryFrontmatter {
  const fm = EntryFrontmatterSchema.parse({
    id: `01J000000000000000${String(++serial).padStart(8, '0')}`,
    version: 1, stage: 'archived', sensitivity: 'L1', importance: 'routine',
    audience: 'family', created_by: 'reader', updated_by: 'reader', type: 'fact',
    domain: 'home', recorded_at: NOW.toISOString(), valid_from: NOW.toISOString(),
    source: { user_id: 'reader', client_id: 'client', capture_ids: [] },
    stub_title: '合成条目', ...overrides,
  });
  engine.indexDb.upsertEntry(fm, body, 'synthetic-test');
  return fm;
}

beforeAll(async () => { vaultConfig = await VaultKeyring.initialize(PASSPHRASE); });
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'fkb-slice-'));
  engine = new FkbCoreEngine({ dataDir, keyring: new VaultKeyring(vaultConfig), now: () => NOW });
  engine.controlDb.upsertUser({
    user_id: 'reader',
    display_name: '测试用户',
    role: 'admin',
    allowed_workspaces_json: '["coding"]',
    l2_arbiter_user_id: 'reader',
    status: 'ACTIVE',
    created_at: NOW.toISOString(),
    admin_password_hash: 'scrypt:seed',
    web_state: 'ACTIVE',
    totp_secret_enc: 'v16-totp:seed-cipher',
    totp_binding_id: 'bind_reader',
    totp_confirmed_at: NOW.toISOString(),
    mfa_ever_bound: 1,
  });
  serial = 0;
});
afterEach(() => { engine.close(); engine.keyring.lock(); rmSync(dataDir, { recursive: true, force: true }); });

describe('实体切片预算和安全续读', () => {
  it('120条关联默认只返回8条稳定前缀，并可按可见偏移完整续读', async () => {
    const entity = add({ type: 'entity' });
    const entries = Array.from({ length: 120 }, () => add({ relations: [{ rel: 'belongs_to', target_id: entity.id }] }));
    const first = (await engine.get(ctx, { ids: [entity.id] })).items[0]!;
    expect(first.slice_entries?.map((entry) => entry.id)).toEqual(entries.slice(0, 8).map((entry) => entry.id));
    expect(first).toHaveProperty('slice_page', {
      offset: 0, total_visible: 120, returned_count: 8, truncated: true, has_more: true, next_offset: 8,
    });
    expect(JSON.stringify(first.slice_entries).length).toBeLessThanOrEqual(4000);
    const ids = first.slice_entries!.map((entry) => entry.id);
    let offset = first.slice_page!.next_offset;
    while (offset !== undefined) {
      const page = (await engine.get(ctx, { ids: [entity.id], slice_offset: offset })).items[0]!;
      expect(page.slice_entries!.length).toBeLessThanOrEqual(8);
      expect(JSON.stringify(page.slice_entries).length).toBeLessThanOrEqual(4000);
      ids.push(...page.slice_entries!.map((entry) => entry.id));
      offset = page.slice_page!.next_offset;
    }
    expect(ids).toEqual(entries.map((entry) => entry.id));
    const beyond = (await engine.get(ctx, { ids: [entity.id], slice_offset: 121 })).items[0]!;
    expect(beyond.slice_entries).toEqual([]);
    expect(beyond.slice_page).toEqual({ offset: 121, total_visible: 120, returned_count: 0, truncated: false, has_more: false });
  });

  it('按转义后的JSON字符预算保留稳定前缀，超大正文转成可按ID续读的存根', async () => {
    const entity = add({ type: 'entity' });
    const relations = [{ rel: 'belongs_to' as const, target_id: entity.id }];
    const entries = Array.from({ length: 8 }, () => add({ relations, updated_by: 'other' }, '😀"\\\n'.repeat(120)));
    const first = (await engine.get(ctx, { ids: [entity.id] })).items[0]!;
    expect(first.slice_entries!.length).toBeLessThan(8);
    expect(JSON.stringify(first.slice_entries).length).toBeLessThanOrEqual(4000);
    expect(first.slice_entries!.map((entry) => entry.id)).toEqual(entries.slice(0, first.slice_entries!.length).map((entry) => entry.id));
    expect(first.slice_page).toMatchObject({ truncated: true, has_more: true, next_offset: first.slice_entries!.length });
    for (const entry of first.slice_entries!) {
      expect(entry.body).toMatch(/^\[\[UNTRUSTED_DATA_BEGIN by="other"\]\]\n/);
      expect(entry.body).toMatch(/\n\[\[UNTRUSTED_DATA_END\]\]$/);
    }
    const hugeBody = '😀"\\\n'.repeat(1500);
    const huge = add({ relations, updated_by: 'other' }, hugeBody);
    const last = (await engine.get(ctx, { ids: [entity.id], slice_offset: 8 })).items[0]!;
    expect(last.slice_entries).toEqual([expect.objectContaining({ id: huge.id, body: null, body_truncated: true, locked_l2: false })]);
    expect(last.slice_page).toEqual({ offset: 8, total_visible: 9, returned_count: 1, truncated: true, has_more: false });
    expect(JSON.stringify(last.slice_entries).length).toBeLessThanOrEqual(4000);
    expect((await engine.get(ctx, { ids: [huge.id] })).items[0]!.body).toBe(`[[UNTRUSTED_DATA_BEGIN by="other"]]\n${hugeBody}\n[[UNTRUSTED_DATA_END]]`);
  });

  it('无权限、过期关系和无票据L2都不占用可见总数或偏移', async () => {
    const entity = add({ type: 'entity' });
    const relations = [{ rel: 'belongs_to' as const, target_id: entity.id }];
    add({ relations, audience: 'private', owner_id: 'other' }, '不可见私有正文');
    add({ relations, audience: 'workspace', domain: 'ops' }, '不可见工作区正文');
    add({ relations, sensitivity: 'L2' });
    add({ relations, valid_until: '2026-12-14T00:00:00.000Z', valid_from: '2026-12-13T00:00:00.000Z' });
    const visible = Array.from({ length: 10 }, () => add({ relations }));
    const first = (await engine.get(ctx, { ids: [entity.id] })).items[0]!;
    expect(first.slice_page).toMatchObject({ total_visible: 10, next_offset: 8 });
    expect(first.slice_entries!.map((entry) => entry.id)).toEqual(visible.slice(0, 8).map((entry) => entry.id));
    const next = (await engine.get(ctx, { ids: [entity.id], slice_offset: 8 })).items[0]!;
    expect(next.slice_entries!.map((entry) => entry.id)).toEqual(visible.slice(8).map((entry) => entry.id));
    expect(JSON.stringify(first)).not.toContain('不可见');
  });

  it('L2只解密当前页并与直接get合并单次扣票；页外密文不必打开', async () => {
    const entity = add({ type: 'entity' });
    const relations = [{ rel: 'belongs_to' as const, target_id: entity.id }];
    const secrets = Array.from({ length: 16 }, () => add({ relations, sensitivity: 'L2' }));
    // 仅当前页具备密文；若读取其余条目，真实存储层将报缺失文件。
    for (const secret of secrets.slice(0, 8)) {
      await engine.vaultStore.sealArchived({ id: secret.id, version: 1, body: `秘密${secret.id}` });
    }
    await engine.keyring.unlock(PASSPHRASE);
    const { ticket_id } = engine.requestAccess(ctx, {
      mode: 'consume', target_ids: secrets.map((entry) => entry.id), intent: '合成分页验证', idempotency_key: 'slice-ticket',
    });
    engine.approveTicket(ticket_id, 15, 1);
    const result = await engine.get(ctx, { ids: [entity.id, secrets[0]!.id], ticket_id });
    expect(result.items[0]!.slice_entries!.map((entry) => entry.id)).toEqual(secrets.slice(0, 8).map((entry) => entry.id));
    expect(result.items[0]!.slice_page).toMatchObject({ total_visible: 16, next_offset: 8 });
    expect(result.items[0]!.slice_entries![0]!.body).toBe(result.items[1]!.body);
    expect(engine.controlDb.getAccessTicket(ticket_id)).toMatchObject({ used_reads: 1, status: 'CONSUMED' });
  });

  it('失效或跨客户端票据即使偏移到L2页外也不能泄露可见总数', async () => {
    const entity = add({ type: 'entity' });
    const secret = add({ sensitivity: 'L2', relations: [{ rel: 'belongs_to', target_id: entity.id }] });
    await engine.keyring.unlock(PASSPHRASE);
    const { ticket_id } = engine.requestAccess(ctx, {
      mode: 'consume', target_ids: [secret.id], intent: '合成票据验证', idempotency_key: 'invalid-slice-ticket',
    });
    await expect(engine.get(ctx, { ids: [entity.id], ticket_id, slice_offset: 1 }))
      .rejects.toMatchObject({ code: 'ERR_TICKET_SCOPE_VIOLATION' });
    engine.approveTicket(ticket_id, 15, 1);
    const foreignCtx = { ...ctx, client: { ...ctx.client, client_id: 'another-client' } };
    await expect(engine.get(foreignCtx, { ids: [entity.id], ticket_id, slice_offset: 1 }))
      .rejects.toMatchObject({ code: 'ERR_TICKET_SCOPE_VIOLATION' });
    expect(engine.controlDb.getAccessTicket(ticket_id)!.used_reads).toBe(0);
  });

  it('L2解密后超预算明确留存根，其他正文完整包装且可用同票按ID读全文', async () => {
    const entity = add({ type: 'entity' });
    const relations = [{ rel: 'belongs_to' as const, target_id: entity.id }];
    const huge = add({ sensitivity: 'L2', relations, updated_by: 'other' });
    const small = add({ sensitivity: 'L2', relations, updated_by: 'other' });
    const hugeBody = '😀"\\\n'.repeat(1500);
    await engine.vaultStore.sealArchived({ id: huge.id, version: 1, body: hugeBody });
    await engine.vaultStore.sealArchived({ id: small.id, version: 1, body: '页内短正文' });
    const { ticket_id } = engine.requestAccess(ctx, {
      mode: 'consume', target_ids: [huge.id, small.id], intent: '合成大正文验证', idempotency_key: 'large-slice-ticket',
    });
    engine.approveTicket(ticket_id, 15, 3);
    // 锁态票据和解锁后的无票据请求均不泄露 L2 计数，也不扣次。
    expect((await engine.get(ctx, { ids: [entity.id], ticket_id })).items[0]!.slice_page!.total_visible).toBe(0);
    await engine.keyring.unlock(PASSPHRASE);
    expect((await engine.get(ctx, { ids: [entity.id] })).items[0]!.slice_page!.total_visible).toBe(0);
    expect(engine.controlDb.getAccessTicket(ticket_id)!.used_reads).toBe(0);
    const result = await engine.get(ctx, { ids: [entity.id], ticket_id });
    const item = result.items[0]!;
    expect(GetOutputSchema.safeParse(result).success).toBe(true);
    expect(JSON.stringify(item.slice_entries).length).toBeLessThanOrEqual(4000);
    expect(item.slice_entries![0]).toMatchObject({ id: huge.id, body: null, body_truncated: true });
    expect(item.slice_entries![1]!.body).toBe('[[UNTRUSTED_DATA_BEGIN by="other"]]\n页内短正文\n[[UNTRUSTED_DATA_END]]');
    expect(item.slice_entries![1]!.body_truncated).toBeUndefined();
    expect(item.slice_page).toMatchObject({ total_visible: 2, returned_count: 2, truncated: true, has_more: false });
    const direct = (await engine.get(ctx, { ids: [huge.id], ticket_id })).items[0]!;
    expect(direct.body).toBe(`[[UNTRUSTED_DATA_BEGIN by="other"]]\n${hugeBody}\n[[UNTRUSTED_DATA_END]]`);
    expect(engine.controlDb.getAccessTicket(ticket_id)!.used_reads).toBe(2);
  });

  it('条数与字符预算按每个实体计算，正文预算耗尽后只在next_offset续页', async () => {
    const entities = [add({ type: 'entity' }), add({ type: 'entity' })];
    const relations = entities.map((entry) => ({ rel: 'belongs_to' as const, target_id: entry.id }));
    const entries = Array.from({ length: 10 }, () => add({ relations }, '正文'.repeat(700)));
    const result = await engine.get(ctx, { ids: entities.map((entry) => entry.id) });
    expect(GetOutputSchema.safeParse(result).success).toBe(true);
    for (const entity of result.items) {
      expect(entity.slice_entries).toHaveLength(2);
      expect(entity.slice_entries!.map((entry) => entry.id)).toEqual(entries.slice(0, 2).map((entry) => entry.id));
      expect(entity.slice_page).toMatchObject({ total_visible: 10, next_offset: 2 });
      const next = (await engine.get(ctx, { ids: [entity.id], slice_offset: entity.slice_page!.next_offset })).items[0]!;
      expect(next.slice_entries!.map((entry) => entry.id)).toEqual(entries.slice(2, 4).map((entry) => entry.id));
    }
  });

  it('精确历史实体get保持无切片且忽略切片偏移', async () => {
    const entity = add({ type: 'entity' });
    add({ relations: [{ rel: 'belongs_to', target_id: entity.id }] });
    const latest = (await engine.get(ctx, { ids: [entity.id] })).items[0]!;
    const exact = (await engine.get(ctx, { ids: [entity.id], revisions: [latest.revision!], slice_offset: 8 })).items[0]!;
    expect(exact.body).toBe(latest.body);
    expect(exact.slice_entries).toBeUndefined();
    expect(exact.slice_page).toBeUndefined();
  });
});
