import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  encryptTotpSecret,
  generateAuthSecretKeyHex,
  generateTotpCode,
  parseAuthSecretKey,
  VaultKeyring,
} from '@fkb/crypto';
import { EntryFrontmatterSchema, type EntryFrontmatter } from '@fkb/schema';
import { rebuildIndex } from '@fkb/storage';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from './authz.js';
import { FkbCoreEngine } from './engine.js';

const NOW_ISO = '2026-12-17T10:00:00+08:00';
const NOW = new Date(NOW_ISO);
const PASSPHRASE = 'entity-merge-test-passphrase-2026';
const TOTP_SECRET = 'JBSWY3DPEHPK3PXP';

describe('entity-merge (v1.8 §3.3.1 L1 & L2 dual-entity merge, slice, search & rollback)', () => {
  let vaultConfig: Awaited<ReturnType<typeof VaultKeyring.initialize>>;
  const dirs: string[] = [];

  beforeAll(async () => {
    vaultConfig = await VaultKeyring.initialize(PASSPHRASE);
  });

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  async function setupEngine() {
    const dataDir = mkdtempSync(join(tmpdir(), 'fkb-merge-'));
    dirs.push(dataDir);
    const authKeyHex = generateAuthSecretKeyHex();
    const authKey = parseAuthSecretKey(authKeyHex);
    const keyring = new VaultKeyring(vaultConfig);
    await keyring.unlock(PASSPHRASE);
    const engine = new FkbCoreEngine({
      dataDir,
      keyring,
      authKey: { authSecretKey: authKeyHex },
      now: () => NOW,
    });
    engine.setDryRun(false);
    engine.controlDb.upsertUser({
      user_id: 'u_admin',
      display_name: 'Admin',
      role: 'admin',
      allowed_workspaces_json: '["coding"]',
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      created_at: NOW_ISO,
      admin_password_hash: 'scrypt:seed',
      web_state: 'ACTIVE',
      totp_secret_enc: encryptTotpSecret(authKey, 'u_admin', TOTP_SECRET),
      totp_binding_id: 'bind_admin',
      totp_confirmed_at: NOW_ISO,
      mfa_ever_bound: 1,
    });
    engine.controlDb.auth.ensureAuthKeyPairing(authKey, NOW_ISO, true);
    engine.controlDb.upsertClientCredential({
      client_id: 'c_arbiter',
      user_id: 'u_admin',
      label: 'Arbiter',
      auth_type: 'bearer',
      secret_hash: 'h_arbiter',
      allowed_audiences_json: '["private","family","workspace"]',
      workspace_whitelist_json: null,
      can_curate: 1,
      can_arbitrate: 1,
      can_read_l2: 1,
      rate_limit_rpm: 60,
      daily_write_quota: 300,
      revoked_at: null,
      created_at: NOW_ISO,
    });
    const ctx: AuthContext = {
      user: {
        user_id: 'u_admin',
        display_name: 'Admin',
        role: 'admin',
        allowed_workspaces: ['coding'],
        l2_arbiter_user_id: 'u_admin',
      },
      client: {
        client_id: 'c_arbiter',
        user_id: 'u_admin',
        label: 'Arbiter',
        allowed_audiences: ['private', 'family', 'workspace'],
        workspace_whitelist: null,
        can_curate: true,
        can_arbitrate: true,
        can_read_l2: true,
      },
    };
    return { engine, ctx, dataDir };
  }

  function makeFm(overrides: Partial<EntryFrontmatter> & { id: string; stub_title: string }): EntryFrontmatter {
    return EntryFrontmatterSchema.parse({
      version: 1,
      stage: 'archived',
      sensitivity: 'L1',
      importance: 'routine',
      audience: 'family',
      created_by: 'u_admin',
      updated_by: 'u_admin',
      type: 'entity',
      domain: 'home',
      recorded_at: NOW_ISO,
      valid_from: NOW_ISO,
      source: { user_id: 'u_admin', client_id: 'c_arbiter', capture_ids: [] },
      confidence: 'verified',
      aliases: [],
      relations: [],
      attachments: [],
      ...overrides,
    });
  }

  it('merges L1 entities with shared Git SHA, deduped aliases/relations, merged slice & search, and lossless reconcile', async () => {
    const { engine, ctx } = await setupEngine();
    const keepId = '01J00000000000000000003001';
    const srcId = '01J00000000000000000003002';
    const otherId = '01J00000000000000000003003';
    const noteOnSrcId = '01J00000000000000000003004';
    const noteOnBothId = '01J00000000000000000003005';

    const keepFm = makeFm({ id: keepId, stub_title: '全屋定制柜', aliases: ['衣柜'] });
    const srcFm = makeFm({
      id: srcId,
      stub_title: '定制橱柜旧名',
      aliases: ['旧橱柜', '衣柜'],
      relations: [
        { rel: 'relates_to', target_id: otherId },
        { rel: 'relates_to', target_id: keepId }, // self-loop after merge
      ],
    });
    const otherFm = makeFm({ id: otherId, stub_title: '客厅装修' });
    const noteOnSrc = makeFm({
      id: noteOnSrcId,
      type: 'fact',
      stub_title: '橱柜门板材质',
      relations: [{ rel: 'belongs_to', target_id: srcId }],
    });
    const noteOnBoth = makeFm({
      id: noteOnBothId,
      type: 'fact',
      stub_title: '五金件品牌',
      relations: [
        { rel: 'belongs_to', target_id: srcId },
        { rel: 'belongs_to', target_id: keepId },
      ],
    });

    for (const [fm, body] of [
      [keepFm, '保留实体正文'],
      [srcFm, '源实体独有历史词：欧松板'],
      [otherFm, '关联实体'],
      [noteOnSrc, '爱格板'],
      [noteOnBoth, '百隆铰链'],
    ] as const) {
      const res = await engine.propose(ctx, {
        action: 'create',
        frontmatter: fm,
        body,
        change_summary: `建 ${fm.stub_title}`,
        idempotency_key: `seed-${fm.id}`,
      });
      expect(res.status).toBe('COMMITTED');
    }

    // Propose merge_entity -> DESTRUCTIVE queue
    const queued = await engine.propose(ctx, {
      action: 'merge_entity',
      target_id: keepId,
      base_version: 1,
      merge_source_id: srcId,
      merge_source_version: 1,
      frontmatter: {
        ...keepFm,
        version: 2,
        aliases: ['衣柜', '主卧定制'],
      },
      body: '合并后的保留实体正文',
      change_summary: '合并重复定制柜实体',
      idempotency_key: 'merge-l1-1',
    });
    expect(queued.status).toBe('QUEUED');
    if (queued.status !== 'QUEUED') throw new Error('expected QUEUED');
    expect(queued.exception_type).toBe('DESTRUCTIVE');

    // Preview exposes current_target, merge_source, and review_digest
    const preview = await engine.get(ctx, { proposal_ids: [queued.proposal_id] });
    const propItem = preview.proposals?.[0]!;
    expect(propItem.current_target?.id).toBe(keepId);
    expect(propItem.merge_source?.id).toBe(srcId);
    expect(propItem.review_digest).toMatch(/^[a-f0-9]{16}$/);

    // Approve merge (L1 -> Mode A, no TOTP required)
    const approved = await engine.propose(ctx, {
      action: 'approve_proposals',
      approvals: [{ proposal_id: queued.proposal_id, review_digest: propItem.review_digest! }],
      idempotency_key: 'approve-merge-l1-1',
    });
    expect(approved.status).toBe('GOVERNANCE_APPLIED');
    if (approved.status !== 'GOVERNANCE_APPLIED' || approved.operation !== 'approve_proposals') {
      throw new Error('expected approve_proposals result');
    }
    expect(approved.rollback_proposal_ids).toEqual([]); // merge_entity does not join P5 rollback
    expect(approved.results[0]!.merged_source).toEqual({ id: srcId, version: 2 });

    // Both entries share the same Git commit SHA and expected versions/aliases/relations
    const keepMeta = engine.indexDb.getEntryMeta(keepId)!;
    const srcMeta = engine.indexDb.getEntryMeta(srcId)!;
    expect(keepMeta.version).toBe(2);
    expect(srcMeta.version).toBe(2);
    expect(keepMeta.git_commit_sha).toBe(srcMeta.git_commit_sha);
    expect(srcMeta.stage).toBe('deprecated');
    expect(srcMeta.merged_into_id).toBe(keepId);
    expect(JSON.parse(keepMeta.aliases_json)).toEqual(['衣柜', '主卧定制', '旧橱柜', '定制橱柜旧名']);
    expect(JSON.parse(keepMeta.relations_json)).toEqual([{ rel: 'relates_to', target_id: otherId }]);

    // Directory only shows retained entity
    const map = engine.context(ctx);
    expect(map.entities_directory.map((e) => e.id)).toContain(keepId);
    expect(map.entities_directory.map((e) => e.id)).not.toContain(srcId);

    // Entity slice on retained entity includes noteOnSrc and deduplicates noteOnBoth
    const gotKeep = await engine.get(ctx, { ids: [keepId, srcId] });
    const keepItem = gotKeep.items.find((i) => i.id === keepId)!;
    const srcItem = gotKeep.items.find((i) => i.id === srcId)!;
    expect(keepItem.slice_entries?.map((e) => e.id).sort()).toEqual([noteOnSrcId, noteOnBothId].sort());
    expect(keepItem.slice_page?.total_visible).toBe(2);
    expect(srcItem.frontmatter.stage).toBe('deprecated');
    expect(srcItem.frontmatter.merged_into_id).toBe(keepId);

    // Current search maps noteOnSrc's related_entity_ids to keepId, and old-term search guides to keepId
    const searchNote = engine.search(ctx, { query: '爱格板' });
    expect(searchNote.results[0]?.related_entity_ids).toEqual([keepId]);
    const searchOldTerm = engine.search(ctx, { query: '欧松板' });
    expect(searchOldTerm.results.some((r) => r.id === keepId)).toBe(true);

    // Historical search (as_of / include_history) surfaces deprecated source entity revision accurately
    const histSearch = engine.search(ctx, { query: '欧松板', include_history: true, as_of: NOW_ISO });
    expect(histSearch.results.some((r) => r.id === srcId)).toBe(true);

    // Reject modifying deprecated merged source independently
    await expect(
      engine.propose(ctx, {
        action: 'supersede',
        target_id: srcId,
        base_version: 2,
        frontmatter: { ...srcFm, version: 3 },
        body: '试图改已合并源',
        change_summary: '非法修改已合并源',
        idempotency_key: 'mutate-merged-src',
      }),
    ).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });

    // Rebuild index.sqlite from Git preserves merged_into_id and slice merge losslessly (INV-10)
    engine.reconcileIndex();
    expect(engine.indexDb.getEntryMeta(srcId)?.merged_into_id).toBe(keepId);
    const afterReconcile = await engine.get(ctx, { ids: [keepId] });
    expect(afterReconcile.items[0]!.slice_entries?.map((e) => e.id).sort()).toEqual(
      [noteOnSrcId, noteOnBothId].sort(),
    );
    engine.close();
  });

  it('rejects all 6 invalid merge_entity branches, scrubs sessionEcho for merged_source, and supports isolated pre-merge snapshot restore', async () => {
    const { engine, ctx, dataDir } = await setupEngine();
    const eKeep = '01J00000000000000000003201';
    const eSrc = '01J00000000000000000003202';
    const eOtherDom = '01J00000000000000000003203';
    const eFact = '01J00000000000000000003204';
    const eL2 = '01J00000000000000000003205';
    const eThird = '01J00000000000000000003206';

    for (const [fm, body] of [
      [makeFm({ id: eKeep, stub_title: '保留主实体' }), '主正文'],
      [makeFm({ id: eSrc, stub_title: '源实体' }), '源正文'],
      [makeFm({ id: eOtherDom, domain: 'health', stub_title: '跨域实体' }), '跨域'],
      [makeFm({ id: eFact, type: 'fact', stub_title: '非实体条目' }), '事实'],
      [makeFm({ id: eThird, stub_title: '第三实体' }), '第三正文'],
    ] as const) {
      expect(
        (await engine.propose(ctx, { action: 'create', frontmatter: fm, body, change_summary: 'seed', idempotency_key: `s-${fm.id}` }))
          .status,
      ).toBe('COMMITTED');
    }
    const qL2 = await engine.propose(ctx, {
      action: 'create',
      frontmatter: makeFm({ id: eL2, sensitivity: 'L2', stub_title: 'L2实体' }),
      body: 'L2密文',
      change_summary: 'seed l2',
      idempotency_key: 's-l2',
    });
    if (qL2.status !== 'QUEUED') throw new Error('expected QUEUED');
    await engine.approveProposal(qL2.proposal_id, { userId: 'u_admin', verifiedSession: true });

    const tryMerge = (keep: string, src: string, idem: string, baseVer = 1, srcVer = 1) =>
      engine.propose(ctx, {
        action: 'merge_entity',
        target_id: keep,
        base_version: baseVer,
        merge_source_id: src,
        merge_source_version: srcVer,
        frontmatter: makeFm({ id: keep, version: baseVer + 1, stub_title: '合并测试' }),
        body: '合并正文',
        change_summary: '测试拒绝分支',
        idempotency_key: idem,
      });

    // 1) Cross-domain, 2) L1+L2 sensitivity mismatch, 3) Non-entity
    await expect(tryMerge(eKeep, eOtherDom, 'rej-domain')).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });
    await expect(tryMerge(eKeep, eL2, 'rej-sens')).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });
    await expect(tryMerge(eKeep, eFact, 'rej-type')).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });

    // 4) Scheduled future cross-ID supersedes_id referencing eSrc
    const schedSupId = '01J00000000000000000003299';
    const schedSup = await engine.propose(ctx, {
      action: 'supersede',
      target_id: eSrc,
      base_version: 1,
      frontmatter: makeFm({
        id: schedSupId,
        version: 1,
        valid_from: '2027-01-01T00:00:00+08:00',
        supersedes_id: eSrc,
        stub_title: '跨ID待生效替代',
      }),
      body: '未来替代源实体',
      change_summary: 'scheduled cross supersedes',
      idempotency_key: 'pend-sup',
    });
    expect(schedSup.status).toBe('COMMITTED');
    await expect(tryMerge(eKeep, eSrc, 'rej-pend-sup')).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });
    engine.adminDeleteEntry(schedSupId, 'u_admin');

    // Snapshot dataDir BEFORE merge to verify isolated restore + rebuildIndex
    const restoreDir = mkdtempSync(join(tmpdir(), 'fkb-merge-restore-'));
    dirs.push(restoreDir);
    cpSync(dataDir, restoreDir, { recursive: true });

    // Put eSrc in sessionEcho (P2-02 regression) and execute valid merge eSrc -> eKeep
    engine.sessionEcho.put(
      {
        capture_id: eSrc,
        user_id: 'u_admin',
        client_id: 'c_arbiter',
        audience: 'family',
        domain: 'home',
        content: '源实体回显',
        recorded_at: NOW_ISO,
      },
      NOW.getTime(),
    );
    const okMerge = await tryMerge(eKeep, eSrc, 'ok-merge-1');
    if (okMerge.status !== 'QUEUED') throw new Error('expected QUEUED');
    const pv = await engine.get(ctx, { proposal_ids: [okMerge.proposal_id] });
    await engine.propose(ctx, {
      action: 'approve_proposals',
      approvals: [{ proposal_id: okMerge.proposal_id, review_digest: pv.proposals![0]!.review_digest! }],
      idempotency_key: 'ok-merge-app-1',
    });
    expect(
      engine.sessionEcho.listForSession('u_admin', 'c_arbiter', { nowMs: NOW.getTime() }).some((e) => e.capture_id === eSrc),
    ).toBe(false);

    // 5) Already-merged entity cannot be merged again
    await expect(tryMerge(eThird, eSrc, 'rej-already-merged', 1, 2)).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });
    // 6) Source entity that already has downstream merged sources (eKeep) cannot become merge_source
    await expect(tryMerge(eThird, eKeep, 'rej-has-downstream', 1, 2)).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });

    // Isolated pre-merge snapshot restore + rebuildIndex restores both active entities cleanly
    rebuildIndex(restoreDir);
    const restoredKeyring = new VaultKeyring(vaultConfig);
    await restoredKeyring.unlock(PASSPHRASE);
    const restoredEngine = new FkbCoreEngine({ dataDir: restoreDir, keyring: restoredKeyring, now: () => NOW });
    expect(restoredEngine.indexDb.getEntryMeta(eSrc)?.stage).toBe('archived');
    expect(restoredEngine.indexDb.getEntryMeta(eSrc)?.merged_into_id).toBeNull();
    expect(restoredEngine.indexDb.getEntryMeta(eKeep)?.version).toBe(1);
    restoredEngine.close();
    engine.close();
  });

  it('merges L2 entities via Mode B TOTP and restores both ciphertexts when second sealed write fails', async () => {
    const { engine, ctx } = await setupEngine();
    const keepId = '01J00000000000000000003101';
    const srcId = '01J00000000000000000003102';

    for (const [id, title, body] of [
      [keepId, 'L2 医疗档案主实体', '保留 L2 隐私正文'],
      [srcId, 'L2 医疗旧档案', '源 L2 隐私正文'],
    ] as const) {
      const q = await engine.propose(ctx, {
        action: 'create',
        frontmatter: makeFm({ id, stub_title: title, sensitivity: 'L2' }),
        body,
        change_summary: `建 ${title}`,
        idempotency_key: `seed-l2-${id}`,
      });
      if (q.status !== 'QUEUED') throw new Error('expected QUEUED');
      const pv = await engine.get(ctx, { proposal_ids: [q.proposal_id] });
      await engine.propose(ctx, {
        action: 'approve_proposals',
        approvals: [{ proposal_id: q.proposal_id, review_digest: pv.proposals![0]!.review_digest! }],
        idempotency_key: `app-l2-${id}`,
      });
    }

    const qMerge = await engine.propose(ctx, {
      action: 'merge_entity',
      target_id: keepId,
      base_version: 1,
      merge_source_id: srcId,
      merge_source_version: 1,
      frontmatter: makeFm({ id: keepId, version: 2, stub_title: 'L2 医疗档案主实体', sensitivity: 'L2' }),
      body: '合并后的 L2 隐私正文',
      change_summary: '合并 L2 医疗实体',
      idempotency_key: 'merge-l2-1',
    });
    if (qMerge.status !== 'QUEUED') throw new Error('expected QUEUED');
    const pvMerge = await engine.get(ctx, { proposal_ids: [qMerge.proposal_id] });
    const digest = pvMerge.proposals![0]!.review_digest!;

    // Without TOTP -> ERR_MFA_REQUIRED
    await expect(
      engine.propose(ctx, {
        action: 'approve_proposals',
        approvals: [{ proposal_id: qMerge.proposal_id, review_digest: digest }],
        idempotency_key: 'merge-l2-nototp',
      }),
    ).rejects.toMatchObject({ code: 'ERR_MFA_REQUIRED' });

    // Inject failure on second sealed ciphertext write -> both sides restored & TOTP not consumed
    const origPrepare = engine.vaultStore.prepareArchived.bind(engine.vaultStore);
    let callNum = 0;
    const spy = vi.spyOn(engine.vaultStore, 'prepareArchived').mockImplementation(async (payload) => {
      callNum++;
      const writer = await origPrepare(payload);
      if (callNum === 2) {
        return () => {
          throw new Error('INJECTED_SECOND_SEALED_FAIL');
        };
      }
      return writer;
    });

    const totp = generateTotpCode(TOTP_SECRET, NOW.getTime());
    await expect(
      engine.propose(ctx, {
        action: 'approve_proposals',
        approvals: [{ proposal_id: qMerge.proposal_id, review_digest: digest }],
        totp,
        idempotency_key: 'merge-l2-fail-second',
      }),
    ).rejects.toMatchObject({ code: 'ERR_STORAGE_FAILURE' });

    spy.mockRestore();
    // Both archived L2 ciphertexts & versions intact
    expect((await engine.vaultStore.unsealArchived(keepId)).body).toBe('保留 L2 隐私正文');
    expect((await engine.vaultStore.unsealArchived(srcId)).body).toBe('源 L2 隐私正文');
    expect(engine.indexDb.getEntryMeta(keepId)?.version).toBe(1);
    expect(engine.indexDb.getEntryMeta(srcId)?.version).toBe(1);

    // Same TOTP step was NOT consumed by the rolled-back failure -> succeeds now!
    const ok = await engine.propose(ctx, {
      action: 'approve_proposals',
      approvals: [{ proposal_id: qMerge.proposal_id, review_digest: digest }],
      totp,
      idempotency_key: 'merge-l2-ok',
    });
    expect(ok.status).toBe('GOVERNANCE_APPLIED');
    expect((await engine.vaultStore.unsealArchived(keepId)).body).toBe('合并后的 L2 隐私正文');
    expect((await engine.vaultStore.unsealArchived(srcId)).body).toBe('源 L2 隐私正文');
    expect(engine.indexDb.getEntryMeta(srcId)?.merged_into_id).toBe(keepId);
    engine.close();
  });
});
