import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FkbCoreEngine, type AuthContext } from '@fkb/core';
import { VaultKeyring } from '@fkb/crypto';
import { EntryFrontmatterSchema, type EntryFrontmatter, type ProposeInput } from '@fkb/schema';
import { generateUlid, IndexDatabase, rebuildIndex } from '@fkb/storage';
import { afterEach, beforeEach, beforeAll, expect, it } from 'vitest';
import { createAuthenticatedTestAdmin } from './test-auth-helper.js';

const now = '2026-12-14T00:00:00.000Z';
const ctx: AuthContext = {
  user: { user_id: 'a', role: 'member', display_name: 'a', allowed_workspaces: ['home', 'work'], l2_arbiter_user_id: 'ops' },
  client: { user_id: 'a', client_id: 'daily', label: 'a', allowed_audiences: ['private','family','workspace'], workspace_whitelist: null, can_curate: false },
};
function entry(fields: Partial<EntryFrontmatter> = {}) {
  return EntryFrontmatterSchema.parse({
    id: generateUlid(), version: 1, type: 'fact', stage: 'archived', sensitivity: 'L1',
    importance: 'routine', audience: 'family', domain: 'home', stub_title: '测试',
    created_by: 'a', updated_by: 'a', recorded_at: now, valid_from: now,
    source: { user_id: 'a', client_id: 'daily' }, ...fields,
  });
}
function input(frontmatter: EntryFrontmatter, updates: Partial<ProposeInput> = {}): ProposeInput {
  return { action: 'create', frontmatter, body: 'v1', change_summary: '归档', source_capture_ids: [],
    idempotency_key: generateUlid(), ...updates };
}
function update(old: EntryFrontmatter, fields: Partial<EntryFrontmatter> = {}) {
  return input({ ...old, version: old.version + 1, ...fields },
    { action: 'supersede', target_id: old.id, base_version: old.version, body: 'v2' });
}

let engine: FkbCoreEngine;
let keyring: VaultKeyring;
let dir: string;
beforeAll(async () => {
  keyring = new VaultKeyring(await VaultKeyring.initialize('testing-passphrase-2026'));
});
let adminAuth: Awaited<ReturnType<typeof createAuthenticatedTestAdmin>>;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'archive-test-'));
  engine = new FkbCoreEngine({ dataDir: dir, keyring, now: () => new Date(now) });
  engine.setDryRun(false);
  adminAuth = await createAuthenticatedTestAdmin(engine);
  engine.controlDb.upsertUser({
    user_id: 'ops',
    display_name: 'Ops Admin',
    role: 'admin',
    allowed_workspaces_json: JSON.stringify(['home', 'work']),
    l2_arbiter_user_id: 'ops',
    status: 'ACTIVE',
    created_at: now,
    web_state: 'ACTIVE',
    admin_password_hash: 'scrypt:seed',
    totp_secret_enc: 'v16-totp:seed-cipher',
    totp_binding_id: 'bind_ops_seed',
    totp_confirmed_at: now,
    mfa_ever_bound: 1,
  });
});
afterEach(() => {
  engine.close();
  keyring.lock();
  rmSync(dir, { recursive: true, force: true });
});
async function queue(p: ProposeInput) {
  const result = await engine.propose(ctx, p);
  if (result.status !== 'QUEUED') throw new Error('expected queue');
  return result.proposal_id;
}
async function approve(id: string) {
  return adminAuth.app.request('/proposals/' + id + '/approve', {
    method: 'POST',
    headers: { Cookie: adminAuth.adminCookie },
  });
}

it('创建重放保持幂等，拒绝重复 ID、错配目标和版本不递增', async () => {
  const a = entry(), b = entry();
  const p = input(a);
  const created = await engine.propose(ctx, p);
  expect(await engine.propose(ctx, p)).toEqual(created);
  await engine.propose(ctx, input(b));
  const sha = engine.gitRepo.getHeadSha();
  for (const candidate of [input(a,{ body: 'other' }), update(a,{ id: b.id }), update(a,{ version: 1 })]) {
    await expect(engine.propose(ctx, candidate)).rejects.toMatchObject({ code: 'ERR_OPTIMISTIC_LOCK_CONFLICT' });
  }
  await expect(engine.propose(ctx, { ...update(a, { id: generateUlid() }), action: 'freeze' })).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });
  expect(engine.gitRepo.getHeadSha()).toBe(sha);
  expect(engine.indexDb.getEntryMeta(b.id)?.body_plain).toBe('v1');
});

it('禁止以原 ID 跨空间写入，重建后仍能读取原记录', async () => {
  for (const a of [entry({ audience: 'private', owner_id: 'a' }), entry({ audience: 'workspace' })]) {
    await engine.propose(ctx, input(a));
    const next = a.audience === 'private' ? { audience: 'family' as const, owner_id: undefined } : { domain: 'work' };
    await expect(engine.propose(ctx, update(a,next))).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });
    engine.indexDb.close();
    rebuildIndex(dir);
    engine.indexDb = new IndexDatabase(engine.paths.indexDbFile);
    expect(engine.indexDb.getEntryMeta(a.id)).toMatchObject({ version: 1, audience: a.audience, domain: a.domain, body_plain: 'v1' });
  }
});

it('同一基线的审批只生效一次，过期提案保留并返回冲突', async () => {
  const a = entry();
  await engine.propose(ctx,input(a));
  engine.setDryRun(true);
  const first = await queue(update(a));
  const stale = await queue({ ...update(a), body: '过期' });
  expect((await approve(first)).status).toBe(200);
  const res = await approve(stale);
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: 'ERR_OPTIMISTIC_LOCK_CONFLICT' });
  expect(engine.controlDb.getProposal(stale)?.status).toBe('PENDING');
  expect(engine.indexDb.getEntryMeta(a.id)?.body_plain).toBe('v2');
});

it.each([true,false])('跨 ID 取代保留来源和附件，与索引重建一致 dryRun=%s', async (dryRun) => {
  engine.setDryRun(dryRun);
  const cap = await engine.capture(ctx, { domain:'home', kind:'note', content:'来源', audience:'family', idempotency_key:'source' });
  const a = entry({type:'entity', attachments:['a'.repeat(64)]});
  const b = entry({type:'entity',version:2,supersedes_id:a.id});
  for (const p of [input(a,{source_capture_ids:[cap.capture_id]}), update(a,b)]) {
    if (dryRun) expect((await approve(await queue(p))).status).toBe(200);
    else expect((await engine.propose(ctx,p)).status).toBe('COMMITTED');
  }
  for (const rebuild of [false,true]) {
    if (rebuild) {
      engine.indexDb.close();
      rebuildIndex(dir);
      engine.indexDb = new IndexDatabase(engine.paths.indexDbFile);
    }
    const result = await engine.get(ctx,{ ids:[a.id,b.id] });
    expect(result.items[0]?.frontmatter).toMatchObject({stage:'superseded',source:{client_id:'daily',capture_ids:[cap.capture_id]},attachments:a.attachments});
    expect(result.items[1]?.frontmatter.stage).toBe('archived');
    expect(engine.indexDb.listRecentCaptures(true)).toHaveLength(0);
    expect(engine.context(ctx).entities_directory.map(x=>x.id)).toEqual([b.id]);
  }
});

it('批量查询实体关联仅取匹配的记录，移除关联和删除保持同步', async () => {
  const entities = Array.from({ length: 3 }, () => entry({ type: 'entity' }));
  const targets = entities.map(e => e.id);
  for (const fm of [...entities, ...Array.from({ length: 97 }, () => entry())]) {
    engine.indexDb.upsertEntry(fm, '测试', 'seed');
  }
  expect(engine.indexDb.listRelatedEntries(targets)).toHaveLength(0);
  const related = entry({ relations: targets.map(target_id => ({ target_id, rel: 'belongs_to' })) });
  engine.indexDb.upsertEntry(related, '关联', 'seed');
  expect(engine.indexDb.listRelatedEntries(targets)).toHaveLength(1);
  expect((await engine.get(ctx, { ids: targets })).items.map(i => i.slice_entries?.length)).toEqual([1,1,1]);
  engine.indexDb.upsertEntry({ ...related, relations: [] }, '更新', 'seed');
  expect(engine.indexDb.listRelatedEntries(targets)).toHaveLength(0);
  engine.indexDb.upsertEntry(related, '关联', 'seed');
  engine.indexDb.deleteEntry(related.id);
  expect(engine.indexDb.listRelatedEntries(targets)).toHaveLength(0);
});

it('L2 并发审批只发布获批版本，重复创建不能替换密文', async () => {
  const fm = entry({ sensitivity: 'L2' });
  const left = await queue(input(fm, { body: '密文甲' }));
  const right = await queue(input(fm, { body: '密文乙' }));
  await keyring.unlock('testing-passphrase-2026');
  const result = await Promise.all([approve(left), approve(right)]);
  expect(result.map(r => r.status).sort()).toEqual([200, 409]);
  const winner = result[0]!.status === 200 ? '密文甲' : '密文乙';
  const pending = result[0]!.status === 200 ? right : left;
  expect(engine.controlDb.getProposal(pending)?.status).toBe('PENDING');
  expect((await engine.vaultStore.unsealArchived(fm.id)).body).toBe(winner);
  const sha = engine.gitRepo.getHeadSha();
  await expect(engine.propose(ctx, input(entry({ id: fm.id })))).rejects.toMatchObject({ code: 'ERR_OPTIMISTIC_LOCK_CONFLICT' });
  expect((await approve(pending)).status).toBe(409);
  expect((await engine.vaultStore.unsealArchived(fm.id)).body).toBe(winner);
  expect(engine.gitRepo.getHeadSha()).toBe(sha);
  expect(engine.indexDb.getEntryMeta(fm.id)?.body_plain).toBeNull();
});

it('解密失败仍扣一次，重复使用被拒绝', async () => {
  const target = entry({ sensitivity: 'L2' });
  engine.indexDb.upsertEntry(target, null, 'seed');
  await keyring.unlock('testing-passphrase-2026');
  const { ticket_id } = engine.requestAccess(ctx, {
    mode: 'consume', target_ids: [target.id], intent: '缺密文的测试', idempotency_key: 'read-failure',
  });
  engine.approveTicket(ticket_id, 15, 1);
  const read = () => engine.get(ctx, { ids: [target.id], ticket_id });
  await expect(read()).rejects.toMatchObject({ code: 'ERR_STORAGE_FAILURE' });
  await expect(read()).rejects.toMatchObject({ code: 'ERR_TICKET_SCOPE_VIOLATION' });
  expect(engine.controlDb.getAccessTicket(ticket_id)?.used_reads).toBe(1);
  expect(engine.auditStore.verifyMonthChain('2026-12')).toMatchObject({ valid: true, count: 4 });
});

it('两个来源字段都只能归拢当前凭证可见的流水', async () => {
  const cap = await engine.capture(ctx, {
    domain: 'home', kind: 'note', content: '仅本人', audience: 'private', idempotency_key: 'private',
  });
  const family = { user: ctx.user, client: { ...ctx.client, allowed_audiences: ['family' as const] } };
  const original = entry();
  const source = { ...original.source, capture_ids: [cap.capture_id] };
  for (const proposal of [
    input(original, { source_capture_ids: [cap.capture_id] }),
    input({ ...original, source }),
  ]) {
    await expect(engine.propose(family, proposal)).rejects.toMatchObject({ code: 'ERR_SPACE_FORBIDDEN' });
    expect(engine.indexDb.listRecentCaptures(true)).toHaveLength(1);
    expect(engine.indexDb.getEntryMeta(original.id)).toBeNull();
  }
});

it.each(['git', 'index', 'control', 'vault'])('归档发布在 %s 出错后保留原密文、版本和待审批状态，允许原单重试', async (failure) => {
  await keyring.unlock('testing-passphrase-2026');
  const fm = entry({ sensitivity: 'L2' });
  await engine.approveProposal(await queue(input(fm)));
  const steward = { ...ctx, client: { ...ctx.client, can_curate: true } };
  const { ticket_id } = engine.requestAccess(steward, {
    mode: 'curate', target_ids: [fm.id], intent: '更新', idempotency_key: 'modify',
  });
  engine.approveTicket(ticket_id);
  const pending = await engine.propose(steward, { ...update(fm), ticket_id });
  if (pending.status !== 'QUEUED') throw new Error('expected queue');
  const id = pending.proposal_id;
  const head = engine.gitRepo.getHeadSha();
  const sealedPath = join(engine.paths.vaultL2ArchivedDir, fm.id + '.sealed');
  const original = readFileSync(sealedPath);
  const gitHook = join(engine.paths.repoDir, '.git/hooks/pre-commit');
  const blockedTemp = sealedPath + '.tmp.' + process.pid;

  if (failure === 'git') writeFileSync(gitHook, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  if (failure === 'index') engine.indexDb.db.exec(
    "CREATE TRIGGER fail_change BEFORE UPDATE ON entries_meta BEGIN SELECT RAISE(ABORT,'test'); END",
  );
  if (failure === 'control') engine.controlDb.db.exec(
    "CREATE TRIGGER fail_change BEFORE UPDATE ON proposals_queue BEGIN SELECT RAISE(ABORT,'test'); END",
  );
  if (failure === 'vault') mkdirSync(blockedTemp);
  await expect(engine.approveProposal(id)).rejects.toThrow();
  expect(readFileSync(sealedPath)).toEqual(original);
  expect(engine.gitRepo.getHeadSha()).toBe(head);
  expect(engine.indexDb.getEntryMeta(fm.id)?.version).toBe(1);
  expect(engine.gitRepo.readEntryFile('entries/family/' + fm.id + '.md').frontmatter.version).toBe(1);
  expect(engine.controlDb.getProposal(id)?.status).toBe('PENDING');
  expect(existsSync(join(engine.paths.stateDir, 'archive-pending.json'))).toBe(false);
  engine.controlDb.db.exec('DROP TRIGGER IF EXISTS fail_change');
  engine.indexDb.db.exec('DROP TRIGGER IF EXISTS fail_change');
  if (failure === 'git') rmSync(gitHook);
  if (failure === 'vault') rmSync(blockedTemp, { recursive: true });
  expect(await engine.approveProposal(id)).toBe(fm.id);
  expect((await engine.vaultStore.unsealArchived(fm.id)).version).toBe(2);
  expect(engine.indexDb.getEntryMeta(fm.id)?.version).toBe(2);
}, 15000);

it('控制库提交前进程退出，重启恢复之前的 Git、密文与索引', async () => {
  await keyring.unlock('testing-passphrase-2026');
  const fm = entry({ sensitivity: 'L2' });
  await engine.approveProposal(await queue(input(fm)));
  const head = engine.gitRepo.getHeadSha();
  const paths = engine.paths;
  const original = readFileSync(join(paths.vaultL2ArchivedDir, fm.id + '.sealed'));
  engine.close();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { ControlDatabase, IndexDatabase, GitArchiveRepo, resolveDataPaths, publishArchive } from '@fkb/storage';
    const paths = resolveDataPaths(process.argv[1]);
    const gitRepo = new GitArchiveRepo(paths.repoDir);
    const controlDb = new ControlDatabase(paths.controlDbFile);
    const indexDb = new IndexDatabase(paths.indexDbFile);
    const frontmatter = JSON.parse(process.argv[2]);
    publishArchive({ paths, gitRepo, controlDb, indexDb }, [{ frontmatter, body: '' }],
      { message: 'interrupted', actorUserId: 'ops', actorClientId: 'test' }, () => {}, () => {
        writeFileSync(join(paths.vaultL2ArchivedDir, frontmatter.id + '.sealed'), 'interrupted');
        process.exit(43);
      });
  `, dir, JSON.stringify({ ...fm, version: 2 })], { cwd: new URL('../', import.meta.url), encoding: 'utf8' });
  expect(child.status, child.stderr).toBe(43);
  const marker = join(paths.stateDir, 'archive-pending.json');
  expect(existsSync(marker)).toBe(true);
  expect(rebuildIndex(dir).gitHead).toBe(head);
  expect(existsSync(marker)).toBe(false);
  expect(readFileSync(join(paths.vaultL2ArchivedDir, fm.id + '.sealed'))).toEqual(original);
  engine = new FkbCoreEngine({ dataDir: dir, keyring });
  expect(engine.indexDb.getEntryMeta(fm.id)?.version).toBe(1);
  expect((await engine.vaultStore.unsealArchived(fm.id)).version).toBe(1);
});

it('首条归档失败时回收新增文件、批次和幂等回执，同键可安全重试', async () => {
  const p = input(entry(), { batch_id: 'retry' });
  const steward = { ...ctx, client: { ...ctx.client, can_curate: true } };
  engine.controlDb.db.exec("CREATE TRIGGER fail_idem BEFORE INSERT ON idempotency_store BEGIN SELECT RAISE(ABORT,'test-idem'); END");
  await expect(engine.propose(steward, p)).rejects.toThrow('test-idem');
  expect(engine.gitRepo.getHeadSha()).toBeNull();
  expect(engine.gitRepo.listEntryFiles()).toHaveLength(0);
  expect(engine.controlDb.listBatchCommits('retry')).toEqual([]);
  expect(engine.indexDb.getEntryMeta(p.frontmatter.id)).toBeNull();
  engine.controlDb.db.exec('DROP TRIGGER fail_idem');
  const success = await engine.propose(steward, p);
  expect(await engine.propose(steward, p)).toEqual(success);
  expect(engine.controlDb.listBatchCommits('retry')).toHaveLength(1);
});

it('派生库已提交但控制库最终提交失败时停用索引，恢复后不保留半份归档', async () => {
  const original = entry();
  await engine.propose(ctx, input(original));
  const previous = engine.gitRepo.getHeadSha();
  engine.controlDb.db.exec(`
    CREATE TABLE parent_test(id INTEGER PRIMARY KEY);
    CREATE TABLE deferred_test(id INTEGER REFERENCES parent_test(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_commit AFTER INSERT ON idempotency_store
    BEGIN INSERT INTO deferred_test VALUES(1); END;
  `);
  await expect(engine.propose(ctx, update(original))).rejects.toThrow('ERR_ARCHIVE_RECOVERY_REQUIRED');
  expect(engine.indexDb.db.open).toBe(false);
  const marker = join(engine.paths.stateDir, 'archive-pending.json');
  expect(existsSync(marker)).toBe(true);
  engine.close();
  expect(rebuildIndex(dir).gitHead).toBe(previous);
  engine = new FkbCoreEngine({ dataDir: dir, keyring });
  expect(engine.indexDb.getEntryMeta(original.id)?.version).toBe(1);
  expect(existsSync(marker)).toBe(false);
});

it('批次回滚后重建失败不复用旧索引，重试成功前不追加流水', async () => {
  const steward = { ...ctx, client: { ...ctx.client, can_curate: true } };
  const original = entry();
  await engine.propose(steward, input(original, { batch_id: 'broken-rebuild' }));
  const search = () => engine.search(ctx, {
    query: 'v1', limit: 10, include_recent_captures: false, unconsolidated_only: false,
  });
  expect(search().total).toBe(1);
  const blocker = `${engine.paths.indexDbFile}.rebuilding.${process.pid}`;
  mkdirSync(blocker);
  expect(() => engine.rollbackBatch('broken-rebuild')).toThrow(/EISDIR|EPERM/);
  expect(engine.gitRepo.listEntryFiles()).toEqual([]);
  expect(engine.controlDb.listBatchCommits('broken-rebuild')[0]?.reverted_at).toBe(now);
  expect(engine.indexDb.db.open).toBe(false);
  expect(search).toThrow('ERR_INDEX_RECOVERY_REQUIRED');
  expect(() => engine.context(ctx)).toThrow('ERR_INDEX_RECOVERY_REQUIRED');
  await expect(engine.get(ctx, { ids: [original.id] })).rejects.toThrow('ERR_INDEX_RECOVERY_REQUIRED');
  await expect(engine.propose(ctx, input(entry()))).rejects.toThrow('ERR_INDEX_RECOVERY_REQUIRED');
  expect(() => engine.reconcileIndex()).toThrow(/EISDIR|EPERM/);
  expect(engine.indexDb.db.open).toBe(false);
  const capture = { kind: 'note' as const, domain: 'home', content: '临时流水', idempotency_key: generateUlid() };
  await expect(engine.capture(ctx, capture)).rejects.toThrow('ERR_INDEX_RECOVERY_REQUIRED');
  expect(engine.captureStore.readAllActiveCaptures()).toEqual([]);
  expect(() => engine.rollbackBatch('broken-rebuild')).toThrow('ERR_INDEX_RECOVERY_REQUIRED');

  rmSync(blocker, { recursive: true });
  expect(engine.reconcileIndex().entriesIndexed).toBe(0);
  expect(search().total).toBe(0);
  expect((await engine.capture(ctx, capture)).status).toBe('CAPTURED');
  expect(engine.captureStore.readAllActiveCaptures()).toHaveLength(1);
});

it.each([false, true])('解密过程中批次被撤回，不返回读取开始时缓存的旧条目，重建失败=%s', async (fail) => {
  await keyring.unlock('testing-passphrase-2026');
  const sealed = entry({ sensitivity: 'L2' });
  await engine.approveProposal(await queue(input(sealed)));
  const { ticket_id } = engine.requestAccess(ctx, {
    mode: 'consume', target_ids: [sealed.id], intent: '混合读取', idempotency_key: generateUlid(),
  });
  engine.approveTicket(ticket_id);
  const removed = entry();
  await engine.propose({ ...ctx, client: { ...ctx.client, can_curate: true } },
    input(removed, { batch_id: 'during-read' }));
  const pending = engine.get(ctx, { ids: [removed.id, sealed.id], ticket_id });
  if (fail) {
    mkdirSync(`${engine.paths.indexDbFile}.rebuilding.${process.pid}`);
    expect(() => engine.rollbackBatch('during-read')).toThrow(/EISDIR|EPERM/);
  } else {
    expect(engine.rollbackBatch('during-read').revertedShas).toHaveLength(1);
  }
  await expect(pending).rejects.toMatchObject({
    code: 'ERR_OPTIMISTIC_LOCK_CONFLICT', message: expect.stringContaining(fail ? '索引已停用' : '索引已重建'),
  });
  expect(engine.controlDb.getAccessTicket(ticket_id)?.used_reads).toBe(1);
  const audit = readFileSync(join(engine.paths.auditDir, 'audit-2026-12.jsonl'), 'utf8');
  expect(JSON.parse(audit.trimEnd().split('\n').at(-1)!)).toMatchObject({
    action: 'TICKET_CONSUME', result: `INDEX_INVALIDATED:${ticket_id}`,
  });
});

it('管理面重建失败明确返回 503，保留重建入口并在成功后恢复访问', async () => {
  const steward = { ...ctx, client: { ...ctx.client, can_curate: true } };
  await engine.propose(steward, input(entry(), { batch_id: 'recovery' }));
  const { app: admin, adminCookie } = adminAuth;
  const post = (path: string) => admin.request(path, { method: 'POST', headers: { Cookie: adminCookie } });
  const blocker = `${engine.paths.indexDbFile}.rebuilding.${process.pid}`;
  mkdirSync(blocker);
  const rollback = await post('/batches/recovery/rollback');
  expect(rollback.status).toBe(503);
  expect(await rollback.json()).toMatchObject({ code: 'ERR_INDEX_RECOVERY_REQUIRED' });
  expect((await admin.request('/', { headers: { Cookie: adminCookie } })).status).toBe(503);
  expect((await post('/ops/reconcile')).status).toBe(503);
  expect((await post('/batches/recovery/rollback')).status).toBe(503);
  rmSync(blocker, { recursive: true });
  expect((await post('/ops/reconcile')).status).toBe(200);
  expect((await admin.request('/', { headers: { Cookie: adminCookie } })).status).toBe(200);
});

it('批次先撤回一条再遇冲突时 API 返回 409，表单提示冲突提交和已撤回数量', async () => {
  const steward = { ...ctx, client: { ...ctx.client, can_curate: true } };
  const conflict = entry(), removable = entry();
  await engine.propose(steward, input(conflict, { batch_id: 'partial' }));
  const conflictSha = engine.gitRepo.getHeadSha()!;
  await engine.propose(steward, input(removable, { batch_id: 'partial' }));
  const removedSha = engine.gitRepo.getHeadSha()!;
  await engine.propose(ctx, update(conflict));
  const { app: admin, adminCookie } = adminAuth;
  const path = '/batches/partial/rollback?tab=governance';
  const api = await admin.request(path, { method: 'POST', headers: { Cookie: adminCookie } });
  expect(api.status).toBe(409);
  expect(await api.json()).toMatchObject({
    status: 'ROLLBACK_CONFLICT', batch_id: 'partial', conflictSha, revertedShas: [removedSha],
  });
  expect(engine.indexDb.getEntryMeta(conflict.id)?.version).toBe(2);
  expect(engine.indexDb.getEntryMeta(removable.id)).toBeNull();
  expect(engine.controlDb.listBatchCommits('partial').map(row => row.reverted_at)).toEqual([now, null]);

  const html = await admin.request(path, { method: 'POST', headers: { Cookie: adminCookie, Accept: 'text/html' } });
  expect(html.status).toBe(303);
  const params = new URL(html.headers.get('location')!, 'http://localhost').searchParams;
  expect(params.get('tab')).toBe('governance');
  expect(params.has('msg')).toBe(false);
  expect(params.get('err')).toContain(conflictSha);
  expect(params.get('err')).toMatch(/已撤回 0 个提交.*人工处理/);

  await engine.propose(steward, input(entry(), { batch_id: 'clean' }));
  const ok = await admin.request('/batches/clean/rollback', { method: 'POST', headers: { Cookie: adminCookie } });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ status: 'ROLLED_BACK', batch_id: 'clean' });
});

it('控制库已提交但恢复文件未清理，重建保留已确认版本和原回执', async () => {
  const p = input(entry());
  const saved = await engine.propose(ctx, p);
  const marker = join(engine.paths.stateDir, 'archive-pending.json');
  writeFileSync(marker, JSON.stringify({
    id: engine.controlDb.getState('last_archive_transaction'), parent: null,
    files: engine.gitRepo.listEntryFiles(), previous: [],
  }));
  const head = engine.gitRepo.getHeadSha();
  engine.close();
  expect(rebuildIndex(dir).gitHead).toBe(head);
  engine = new FkbCoreEngine({ dataDir: dir, keyring });
  expect(engine.indexDb.getEntryMeta(p.frontmatter.id)?.version).toBe(1);
  expect(await engine.propose(ctx, p)).toEqual(saved);
  expect(existsSync(marker)).toBe(false);
});
