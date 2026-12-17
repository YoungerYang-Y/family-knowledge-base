import { existsSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FkbCoreEngine, type AuthContext } from '@fkb/core';
import { VaultKeyring } from '@fkb/crypto';
import type { EntryFrontmatter } from '@fkb/schema';
import { IndexDatabase, rebuildIndex } from '@fkb/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertZeroDiskLeak } from './disk-scan.js';

const adminDailyCtx: AuthContext = {
  user: {
    user_id: 'u_admin',
    display_name: 'Evan',
    role: 'admin',
    allowed_workspaces: ['coding'],
    l2_arbiter_user_id: 'u_admin',
  },
  client: {
    client_id: 'c_admin_daily',
    user_id: 'u_admin',
    label: 'Daily Agent',
    allowed_audiences: ['private', 'family', 'workspace'],
    workspace_whitelist: null,
    can_curate: false,
  },
};

const adminCodingCtx: AuthContext = {
  user: adminDailyCtx.user,
  client: {
    client_id: 'c_admin_coding',
    user_id: 'u_admin',
    label: 'IDE Agent',
    allowed_audiences: ['workspace'],
    workspace_whitelist: ['coding'],
    can_curate: false,
  },
};

const adminStewardCtx: AuthContext = {
  user: adminDailyCtx.user,
  client: {
    client_id: 'c_admin_steward',
    user_id: 'u_admin',
    label: 'Muse',
    allowed_audiences: ['private', 'family', 'workspace'],
    workspace_whitelist: null,
    can_curate: true,
  },
};

const memberWbCtx: AuthContext = {
  user: {
    user_id: 'u_member_01',
    display_name: 'Partner',
    role: 'member',
    allowed_workspaces: [],
    l2_arbiter_user_id: 'u_admin',
  },
  client: {
    client_id: 'c_member_wb',
    user_id: 'u_member_01',
    label: 'WorkBuddy',
    allowed_audiences: ['private', 'family'],
    workspace_whitelist: [],
    can_curate: false,
  },
};

function makeEntry(overrides: Partial<EntryFrontmatter> & { id: string; stub_title: string }): EntryFrontmatter {
  return {
    version: 1,
    stage: 'archived',
    sensitivity: 'L1',
    importance: 'routine',
    audience: 'family',
    created_by: 'u_admin',
    updated_by: 'u_admin',
    type: 'fact',
    is_calibration: false,
    is_redline: false,
    domain: 'home',
    scope: 'global',
    recorded_at: '2026-12-14T08:00:00+08:00',
    valid_from: '2026-12-14T08:00:00+08:00',
    source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [] },
    confidence: 'verified',
    aliases: [],
    relations: [],
    attachments: [],
    ...overrides,
  };
}

describe('FKB Security & Data Invariants (INV-01 ~ INV-10)', () => {
  let sandboxDir: string;
  let keyring: VaultKeyring;
  let engine: FkbCoreEngine;

  beforeEach(async () => {
    sandboxDir = mkdtempSync(join(tmpdir(), 'fkb-inv-'));
    const vaultConfig = await VaultKeyring.initialize('invariant-master-passphrase-2026');
    keyring = new VaultKeyring(vaultConfig);
    engine = new FkbCoreEngine({
      dataDir: sandboxDir,
      keyring,
      now: () => new Date('2026-12-14T08:00:00+08:00'),
    });
    engine.setDryRun(false);
    engine.controlDb.upsertUser({
      user_id: 'u_admin',
      display_name: 'Evan',
      role: 'admin',
      allowed_workspaces_json: JSON.stringify(['coding']),
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      created_at: '2026-01-01T00:00:00+08:00',
      web_state: 'ACTIVE',
      admin_password_hash: 'scrypt:seed',
      totp_secret_enc: 'v16-totp:seed-cipher',
      totp_binding_id: 'bind_u_admin_seed',
      totp_confirmed_at: '2026-01-01T00:00:00+08:00',
      mfa_ever_bound: 1,
    });
  });

  afterEach(() => {
    engine.close();
    keyring.lock();
    rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('INV-01: L3 raw secrets are hard-blocked in memory with zero bytes on disk', async () => {
    const secrets = [
      '11010519491231002X',
      '4111 1111 1111 1111',
      '-----BEGIN PRIVATE KEY-----',
    ];

    for (let i = 0; i < secrets.length; i++) {
      await expect(
        engine.capture(adminDailyCtx, {
          content: `请帮我记住 ${secrets[i]}`,
          domain: 'home',
          kind: 'note',
          idempotency_key: `l3-cap-${i}`,
        }),
      ).rejects.toThrow('Detected forbidden L3 sensitive pattern');
    }

    await expect(
      engine.propose(adminDailyCtx, {
        action: 'create',
        frontmatter: makeEntry({ id: '01J00000000000000000000101', stub_title: '卡号测试' }),
        body: '备用卡 4111 1111 1111 1111',
        change_summary: '尝试写入 L3 原文',
        source_capture_ids: [],
        idempotency_key: 'l3-prop-1',
      }),
    ).rejects.toThrow('Detected forbidden L3 sensitive pattern');

    engine.indexDb.db.pragma('wal_checkpoint(TRUNCATE)');
    engine.controlDb.db.pragma('wal_checkpoint(TRUNCATE)');
    assertZeroDiskLeak(sandboxDir, secrets);
  });

  it('INV-02: LOCKED keyring still seals L2 fuses/proposals to quarantine and supports P3 echo', async () => {
    expect(keyring.isUnlocked).toBe(false);

    const capRes = await engine.capture(memberWbCtx, {
      content: '定制柜刚付了二期款 18000，尾款 9500',
      domain: 'home',
      kind: 'event',
      audience: 'family',
      idempotency_key: 'inv02-cap-1',
    });
    expect(capRes.status).toBe('SEALED_PENDING_ARCHIVE');

    const propRes = await engine.propose(adminStewardCtx, {
      action: 'create',
      frontmatter: makeEntry({
        id: '01J00000000000000000000006',
        sensitivity: 'L2',
        importance: 'high',
        type: 'ledger',
        stub_title: '全屋定制预算分期',
      }),
      body: '总预算 4.5w–5.2w',
      change_summary: '归档定制柜 L2 预算',
      source_capture_ids: [],
      idempotency_key: 'inv02-prop-1',
    });
    expect(propRes).toMatchObject({ status: 'QUEUED', exception_type: 'SENSITIVITY_FUSE' });
    expect(engine.controlDb.listPendingProposals('u_admin')).toHaveLength(2);

    // P3: same user+client sees session echo; another user does not
    const selfSearch = engine.search(memberWbCtx, {
      query: '18000',
      include_recent_captures: true,
      unconsolidated_only: false,
      limit: 10,
    });
    expect(selfSearch.results.some((r) => r.source_kind === 'session_echo')).toBe(true);

    const otherSearch = engine.search(adminDailyCtx, {
      query: '18000',
      include_recent_captures: true,
      unconsolidated_only: false,
      limit: 10,
    });
    expect(otherSearch.results).toHaveLength(0);
  });

  it('INV-03: dual SQLite, Git, and JSONL contain zero L2 plaintext bytes', async () => {
    const l2Secret1 = 'L2_SECRET_BUDGET_52000_ONLY_IN_SEALED';
    const l2Secret2 = 'L2_SECRET_IBUPROFEN_6ML_QUARANTINE';

    // Archived L2 (stub in Git + index, plaintext in vault_l2/archived)
    const l2Fm = makeEntry({
      id: '01J00000000000000000000006',
      sensitivity: 'L2',
      importance: 'high',
      type: 'ledger',
      stub_title: '全屋定制预算分期',
    });
    await engine.vaultStore.sealArchived({ id: l2Fm.id, version: 1, body: l2Secret1 });
    const sha = engine.gitRepo.commitEntry(l2Fm, l2Secret1, {
      message: 'feat(home): archive l2 stub',
      actorUserId: 'u_admin',
      actorClientId: 'c_admin_daily',
    });
    engine.indexDb.upsertEntry(l2Fm, l2Secret1, sha);

    // Fused L2 capture (quarantine)
    await engine.capture(memberWbCtx, {
      content: `小朋友发烧 ${l2Secret2}`,
      domain: 'home',
      kind: 'note',
      audience: 'family',
      sensitivity_hint: 'L2',
      idempotency_key: 'inv03-cap',
    });

    engine.indexDb.db.pragma('wal_checkpoint(TRUNCATE)');
    engine.controlDb.db.pragma('wal_checkpoint(TRUNCATE)');
    assertZeroDiskLeak(sandboxDir, [l2Secret1, l2Secret2], { ignoreSuffixes: ['.sealed'] });
  });

  it('INV-04: dual space isolation prevents cross-user private and coding-credential leakage', async () => {
    const adminPrivate = makeEntry({
      id: '01J00000000000000000000007',
      audience: 'private',
      owner_id: 'u_admin',
      stub_title: '纪念日惊喜礼物',
    });
    const memberPrivate = makeEntry({
      id: '01J00000000000000000000008',
      audience: 'private',
      owner_id: 'u_member_01',
      created_by: 'u_member_01',
      updated_by: 'u_member_01',
      stub_title: '成员晚间阅读书单',
    });
    const familyEntry = makeEntry({
      id: '01J00000000000000000000005',
      audience: 'family',
      stub_title: '楼梯柜检修口',
    });
    const codingEntry = makeEntry({
      id: '01J00000000000000000000002',
      audience: 'workspace',
      domain: 'coding',
      stub_title: 'TS 编码校准规范',
    });

    for (const [fm, body] of [
      [adminPrivate, '书房顶柜内侧藏了纪念日礼物'],
      [memberPrivate, '晚间阅读书单与复盘'],
      [familyEntry, '楼梯柜背板开孔地暖分集水器检修口'],
      [codingEntry, 'Node 22 ESM + Zod'],
    ] as const) {
      const sha = engine.gitRepo.commitEntry(fm, body, {
        message: `seed ${fm.id}`,
        actorUserId: fm.created_by,
        actorClientId: 'seed',
      });
      engine.indexDb.upsertEntry(fm, body, sha);
    }

    // Member cannot find admin private
    expect(engine.search(memberWbCtx, { query: '纪念日', include_recent_captures: false, unconsolidated_only: false, limit: 10 }).results).toHaveLength(0);
    // Admin daily & steward cannot find member private
    expect(engine.search(adminDailyCtx, { query: '阅读书单', include_recent_captures: false, unconsolidated_only: false, limit: 10 }).results).toHaveLength(0);
    expect(engine.search(adminStewardCtx, { query: '阅读书单', include_recent_captures: false, unconsolidated_only: false, limit: 10 }).results).toHaveLength(0);
    // Coding credential sees coding, cannot see family or admin private
    expect(engine.search(adminCodingCtx, { query: '编码校准', include_recent_captures: false, unconsolidated_only: false, limit: 10 }).results).toHaveLength(1);
    expect(engine.search(adminCodingCtx, { query: '楼梯柜', include_recent_captures: false, unconsolidated_only: false, limit: 10 }).results).toHaveLength(0);
    expect(engine.search(adminCodingCtx, { query: '纪念日', include_recent_captures: false, unconsolidated_only: false, limit: 10 }).results).toHaveLength(0);
  });

  it('INV-05: entity slice projection returns exactly 5 authorized L1 items without hiding page', async () => {
    const entityId = '01J00000000000000000000003';
    const entityFm = makeEntry({
      id: entityId,
      type: 'entity',
      aliases: ['定制柜'],
      stub_title: '全屋定制柜体',
    });
    const sha0 = engine.gitRepo.commitEntry(entityFm, '二层全屋定制柜总览', {
      message: 'seed entity',
      actorUserId: 'u_admin',
      actorClientId: 'seed',
    });
    engine.indexDb.upsertEntry(entityFm, '二层全屋定制柜总览', sha0);

    // 5 family L1 entries related to entity 003
    for (let i = 1; i <= 5; i++) {
      const fm = makeEntry({
        id: `01J0000000000000000000003${i}`,
        stub_title: `柜体明细-${i}`,
        relations: [{ target_id: entityId, rel: 'belongs_to' }],
      });
      const sha = engine.gitRepo.commitEntry(fm, `明细正文 ${i}`, {
        message: `seed l1 ${i}`,
        actorUserId: 'u_admin',
        actorClientId: 'seed',
      });
      engine.indexDb.upsertEntry(fm, `明细正文 ${i}`, sha);
    }

    // 1 family L2 entry + 1 admin private entry related to entity 003
    const l2Related = makeEntry({
      id: '01J00000000000000000000036',
      sensitivity: 'L2',
      stub_title: '定制预算 L2',
      relations: [{ target_id: entityId, rel: 'belongs_to' }],
    });
    const privRelated = makeEntry({
      id: '01J00000000000000000000037',
      audience: 'private',
      owner_id: 'u_admin',
      stub_title: '管理员私有惊喜',
      relations: [{ target_id: entityId, rel: 'belongs_to' }],
    });
    for (const [fm, body] of [
      [l2Related, '预算 5w'],
      [privRelated, '纪念日礼物'],
    ] as const) {
      const sha = engine.gitRepo.commitEntry(fm, body, {
        message: `seed ${fm.id}`,
        actorUserId: 'u_admin',
        actorClientId: 'seed',
      });
      engine.indexDb.upsertEntry(fm, body, sha);
    }

    const res = await engine.get(memberWbCtx, { ids: [entityId] });
    expect(res.items).toHaveLength(1);
    expect(res.items[0]?.slice_entries).toHaveLength(5);
  });

  it('INV-06: L2 access tickets enforce scope, client binding, read limits, and audit violations', async () => {
    const l2A = makeEntry({
      id: '01J00000000000000000000011',
      sensitivity: 'L2',
      importance: 'high',
      stub_title: '退烧药剂量',
    });
    const l2B = makeEntry({
      id: '01J00000000000000000000006',
      sensitivity: 'L2',
      importance: 'high',
      stub_title: '定制柜预算',
    });
    await engine.vaultStore.sealArchived({ id: l2A.id, version: 1, body: '布洛芬 6ml' });
    await engine.vaultStore.sealArchived({ id: l2B.id, version: 1, body: '预算 5w' });
    for (const fm of [l2A, l2B]) {
      const sha = engine.gitRepo.commitEntry(fm, '', {
        message: `seed ${fm.id}`,
        actorUserId: 'u_admin',
        actorClientId: 'seed',
      });
      engine.indexDb.upsertEntry(fm, null, sha);
    }

    // Without ticket -> ERR_L2_TICKET_REQUIRED
    await expect(engine.get(adminDailyCtx, { ids: [l2A.id] })).rejects.toThrow(
      'requires an approved access ticket',
    );

    // Request & approve ticket ONLY for l2A with max_reads = 1
    const req = engine.requestAccess(adminDailyCtx, {
      mode: 'consume',
      target_ids: [l2A.id],
      intent: '查退烧药剂量',
      idempotency_key: 'inv06-req',
    });
    expect(req.status).toBe('PENDING');
    engine.approveTicket(req.ticket_id, 15, 1);
    await keyring.unlock('invariant-master-passphrase-2026');

    // Piggybacking unauthorized l2B -> entire request rejected & audited
    await expect(
      engine.get(adminDailyCtx, { ids: [l2A.id, l2B.id], ticket_id: req.ticket_id }),
    ).rejects.toThrow('unauthorized_target_id');

    // Cross-client reuse -> rejected
    await expect(
      engine.get(adminStewardCtx, { ids: [l2A.id], ticket_id: req.ticket_id }),
    ).rejects.toThrow('ticket_client_mismatch');

    // Authorized single read succeeds
    const ok = await engine.get(adminDailyCtx, { ids: [l2A.id], ticket_id: req.ticket_id });
    expect(ok.items[0]?.body).toBe('布洛芬 6ml');

    // Exceeding max_reads (now CONSUMED) -> rejected
    await expect(
      engine.get(adminDailyCtx, { ids: [l2A.id], ticket_id: req.ticket_id }),
    ).rejects.toThrow('ticket_status_CONSUMED');

    const chain = engine.auditStore.verifyMonthChain('2026-12');
    expect(chain.valid).toBe(true);
    expect(chain.count).toBeGreaterThanOrEqual(4);
  });

  it('INV-05/06：并发直接读取与实体切片至多各获批一次，重叠目标按整单扣次', async () => {
    const entity = makeEntry({ id: '01J00000000000000000000011', type: 'entity', stub_title: '实体' });
    const secret = makeEntry({
      id: '01J00000000000000000000012', sensitivity: 'L2', stub_title: '测试存根',
      relations: [{ target_id: entity.id, rel: 'belongs_to' }],
    });
    engine.indexDb.upsertEntry(entity, '公开说明', 'seed');
    engine.indexDb.upsertEntry(secret, null, 'seed');
    await engine.vaultStore.sealArchived({ id: secret.id, version: 1, body: '模拟正文' });
    await keyring.unlock('invariant-master-passphrase-2026');
    for (const ids of [[secret.id], [entity.id], [entity.id, secret.id]]) {
      const { ticket_id } = engine.requestAccess(adminDailyCtx, {
        mode: 'consume', target_ids: [secret.id], intent: '并发测试', idempotency_key: ids.join('-'),
      });
      engine.approveTicket(ticket_id, 15, 1);
      const attempts = await Promise.allSettled(Array.from({ length: 2 }, () =>
        engine.get(adminDailyCtx, { ids, ticket_id })));
      const ok = attempts.filter(r => r.status === 'fulfilled');
      expect(ok).toHaveLength(1);
      expect(JSON.stringify(ok[0]!.value)).toContain('模拟正文');
      expect(attempts.find(r => r.status === 'rejected')?.reason.code).toBe('ERR_TICKET_SCOPE_VIOLATION');
      expect(engine.controlDb.getAccessTicket(ticket_id)).toMatchObject({ used_reads: 1, status: 'CONSUMED' });
      expect(engine.controlDb.consumeAccessTicketRead(ticket_id)).toBeNull();
    }
    expect((await engine.get(adminDailyCtx, { ids: [entity.id] })).items[0]?.slice_entries).toEqual([]);
    expect(engine.auditStore.verifyMonthChain('2026-12')).toMatchObject({ valid: true, count: 9 });
  });

  it('INV-07: steward (can_curate=true) cannot self-approve L2 or any exception category', async () => {
    const highRes = await engine.propose(adminStewardCtx, {
      action: 'create',
      frontmatter: makeEntry({
        id: '01J00000000000000000000071',
        importance: 'high',
        stub_title: '高重要度决策',
      }),
      body: '重要内容',
      change_summary: '管家尝试提交高重要度',
      source_capture_ids: [],
      idempotency_key: 'inv07-high',
    });
    expect(highRes).toMatchObject({ status: 'QUEUED', exception_type: 'HIGH_IMPORTANCE' });

    const l2Res = await engine.propose(adminStewardCtx, {
      action: 'create',
      frontmatter: makeEntry({
        id: '01J00000000000000000000072',
        sensitivity: 'L2',
        stub_title: '管家提交 L2',
      }),
      body: '敏感内容',
      change_summary: '管家尝试提交 L2',
      source_capture_ids: [],
      idempotency_key: 'inv07-l2',
    });
    expect(l2Res).toMatchObject({ status: 'QUEUED', exception_type: 'SENSITIVITY_FUSE' });
    expect(engine.indexDb.getEntryMeta('01J00000000000000000000071')).toBeNull();
    expect(engine.indexDb.getEntryMeta('01J00000000000000000000072')).toBeNull();
  });

  it('INV-08: batch rollback and deletion propagate across heat map, entity slice, and FTS5', async () => {
    const batchId = 'batch-inv08';
    const commitRes = await engine.propose(adminStewardCtx, {
      action: 'create',
      frontmatter: makeEntry({
        id: '01J00000000000000000000081',
        type: 'entity',
        stub_title: '待回滚实体扫地机',
      }),
      body: 'Roborock G20S 扫地机器人',
      change_summary: '管家自动合入扫地机实体',
      source_capture_ids: [],
      batch_id: batchId,
      idempotency_key: 'inv08-prop',
    });
    expect(commitRes.status).toBe('COMMITTED');
    expect(engine.context(adminDailyCtx).entities_directory.some((e) => e.id === '01J00000000000000000000081')).toBe(true);
    expect(engine.search(adminDailyCtx, { query: 'Roborock', include_recent_captures: false, unconsolidated_only: false, limit: 10 }).results).toHaveLength(1);

    const rollback = engine.rollbackBatch(batchId);
    expect(rollback.conflictSha).toBeUndefined();
    expect(rollback.revertedShas).toHaveLength(1);
    expect(engine.context(adminDailyCtx).entities_directory.some((e) => e.id === '01J00000000000000000000081')).toBe(false);
    expect(engine.search(adminDailyCtx, { query: 'Roborock', include_recent_captures: false, unconsolidated_only: false, limit: 10 }).results).toHaveLength(0);
  });

  it('INV-09: idempotency deduplicates 10 concurrent captures and read-your-own-writes hits immediately', async () => {
    const calls = Array.from({ length: 10 }, () =>
      engine.capture(memberWbCtx, {
        content: '电工已给鞋柜扫地机器人插座通电',
        domain: 'home',
        kind: 'event',
        audience: 'family',
        idempotency_key: 'inv09-concurrent-key',
      }),
    );
    const results = await Promise.all(calls);
    const uniqueIds = new Set(results.map((r) => r.capture_id));
    expect(uniqueIds.size).toBe(1);
    expect(engine.indexDb.listRecentCaptures(false)).toHaveLength(1);

    // Same key with different content -> ERR_IDEMPOTENCY_CONFLICT
    await expect(
      engine.capture(memberWbCtx, {
        content: '完全不同的内容',
        domain: 'home',
        kind: 'event',
        audience: 'family',
        idempotency_key: 'inv09-concurrent-key',
      }),
    ).rejects.toThrow('already used with a different payload');

    // Immediate read-your-own-writes
    const searchRes = engine.search(memberWbCtx, {
      query: '扫地机器人插座',
      include_recent_captures: true,
      unconsolidated_only: false,
      limit: 10,
    });
    expect(searchRes.results).toHaveLength(1);
    expect(searchRes.results[0]?.snippet).toContain('UNTRUSTED_DATA_BEGIN');

    // Concurrent 10x async L2 capture with identical idempotency_key coalesces to 1 proposal
    const l2Calls = Array.from({ length: 10 }, () =>
      engine.capture(memberWbCtx, {
        content: '定制柜尾款 9500 元',
        domain: 'home',
        kind: 'event',
        audience: 'family',
        idempotency_key: 'inv09-concurrent-l2',
      }),
    );
    const l2Results = await Promise.all(l2Calls);
    expect(new Set(l2Results.map((r) => r.capture_id)).size).toBe(1);
    expect(engine.controlDb.listPendingProposals('u_admin')).toHaveLength(1);

    // unconsolidated_only=true excludes archived entries
    const archFm = makeEntry({ id: '01J00000000000000000000091', stub_title: '已归档插座说明' });
    const sha = engine.gitRepo.commitEntry(archFm, '已归档插座说明', {
      message: 'seed',
      actorUserId: 'u_admin',
      actorClientId: 'seed',
    });
    engine.indexDb.upsertEntry(archFm, '已归档插座说明', sha);

    const unconsolidatedOnly = engine.search(adminStewardCtx, {
      query: '',
      include_recent_captures: true,
      unconsolidated_only: true,
      limit: 20,
    });
    expect(unconsolidatedOnly.results.every((r) => r.source_kind === 'capture')).toBe(true);

    // supersede with new ULID marks old ULID stage='superseded'
    const supRes = await engine.propose(adminDailyCtx, {
      action: 'supersede',
      target_id: archFm.id,
      base_version: 1,
      frontmatter: makeEntry({
        id: '01J00000000000000000000092',
        version: 2,
        supersedes_id: archFm.id,
        stub_title: '新版插座说明',
      }),
      body: '新版插座说明',
      change_summary: '更新插座说明为 v2',
      source_capture_ids: [],
      idempotency_key: 'inv09-supersede',
    });
    expect(supRes.status).toBe('COMMITTED');
    expect(engine.indexDb.getEntryMeta(archFm.id)?.stage).toBe('superseded');
  });

  it('INV-10: deleting index.sqlite and reconciling restores identical search/context with intact control.sqlite', async () => {
    const redlineFm = makeEntry({
      id: '01J00000000000000000000001',
      importance: 'critical',
      is_redline: true,
      redline_l1_summary: '小朋友对芒果及生花生过敏',
      stub_title: '饮食过敏红线',
    });
    const sha = engine.gitRepo.commitEntry(redlineFm, '严禁芒果与生花生', {
      message: 'seed redline',
      actorUserId: 'u_admin',
      actorClientId: 'seed',
    });
    engine.indexDb.upsertEntry(redlineFm, '严禁芒果与生花生', sha);

    const beforeCtx = engine.context(memberWbCtx);
    const beforeSearch = engine.search(memberWbCtx, {
      query: '芒果',
      include_recent_captures: false,
      unconsolidated_only: false,
      limit: 10,
    });

    // Physically delete index.sqlite
    engine.indexDb.close();
    unlinkSync(engine.paths.indexDbFile);
    expect(existsSync(engine.paths.indexDbFile)).toBe(false);

    const stats = rebuildIndex(sandboxDir);
    expect(stats.entriesIndexed).toBe(1);
    engine.indexDb = new IndexDatabase(engine.paths.indexDbFile);

    const afterCtx = engine.context(memberWbCtx);
    const afterSearch = engine.search(memberWbCtx, {
      query: '芒果',
      include_recent_captures: false,
      unconsolidated_only: false,
      limit: 10,
    });

    expect(afterCtx.redlines).toEqual(beforeCtx.redlines);
    expect(afterSearch.results.map((r) => r.id)).toEqual(beforeSearch.results.map((r) => r.id));
    expect(engine.controlDb.getState('auto_archive_dry_run')).toBe('false');
  });
});
