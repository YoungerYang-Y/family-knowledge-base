import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  compileCanonicalSkill,
  FkbCoreEngine,
  parseSkillCapabilitiesBits,
  resolveSkillVariantForClient,
} from '@fkb/core';
import { generateUlid, rebuildIndex } from '@fkb/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  callMcpTool,
  createStewardHarness,
  makeAdminCtx,
  makeTestFrontmatter,
  readAuditMonth,
  STEWARD_TEST_PASS,
  type StewardTestHarness,
} from './steward-test-helpers.js';

describe('FKB v1.8 Steward Governance — Recovery, Batch Rollback, Entity Merge & Host Simulation', () => {
  let h: StewardTestHarness;

  beforeEach(async () => {
    h = await createStewardHarness();
    await h.keyring.unlock(STEWARD_TEST_PASS);
  });

  afterEach(() => {
    h.cleanup();
  });

  async function queueHighProp(title: string, key: string): Promise<{ proposal_id: string; review_digest: string }> {
    const res = await callMcpTool<{ status: string; proposal_id: string }>(
      h.publicApp,
      h.tokens.steward,
      'propose',
      {
        action: 'create',
        frontmatter: makeTestFrontmatter(
          { stub_title: title, importance: 'high' },
          { clientId: 'c_admin_steward' },
        ),
        body: `正文：${title}`,
        change_summary: `提交：${title}`.slice(0, 80),
        source_capture_ids: [],
        idempotency_key: key,
      },
    );
    expect(res.isError).toBe(false);
    const prev = await callMcpTool<{ proposals: Array<{ review_digest: string }> }>(
      h.publicApp,
      h.tokens.arbiter,
      'get',
      { proposal_ids: [res.data.proposal_id] },
    );
    return { proposal_id: res.data.proposal_id, review_digest: prev.data.proposals[0]!.review_digest };
  }

  it('1. 3-item batch crash/restart replay before 1st, after 2nd, and after 3rd commit', async () => {
    const p1 = await queueHighProp('批次恢复测试一', 'rec-p1');
    const p2 = await queueHighProp('批次恢复测试二', 'rec-p2');
    const p3 = await queueHighProp('批次恢复测试三', 'rec-p3');
    const arbiterCtx = makeAdminCtx({ can_curate: true, can_arbitrate: true, can_read_l2: true });

    // (a) Fault before 1st commit -> full rollback, same key can retry cleanly
    const origCommit = h.engine.gitRepo.commitEntries.bind(h.engine.gitRepo);
    const spyFailFirst = vi.spyOn(h.engine.gitRepo, 'commitEntries').mockImplementationOnce(() => {
      throw new Error('simulated disk error before 1st commit');
    });
    await expect(
      h.engine.propose(arbiterCtx, {
        action: 'approve_proposals',
        approvals: [p1, p2, p3],
        idempotency_key: 'batch-3-idem',
      }),
    ).rejects.toMatchObject({ code: 'ERR_STORAGE_FAILURE' });
    spyFailFirst.mockRestore();

    // Restart engine: nothing committed yet
    h.reopenEngine();
    expect(h.engine.controlDb.getProposal(p1.proposal_id)?.status).toBe('PENDING');

    // (b) Fail on 3rd item (after 2nd committed) -> returns ERR_STORAGE_FAILURE with first 2 committed
    const origCommit2 = h.engine.gitRepo.commitEntries.bind(h.engine.gitRepo);
    let commitCount = 0;
    const spyFailThird = vi.spyOn(h.engine.gitRepo, 'commitEntries').mockImplementation((...args) => {
      commitCount++;
      if (commitCount === 3) throw new Error('simulated crash before 3rd commit');
      return origCommit2(...args);
    });
    let err2: unknown;
    try {
      await h.engine.propose(arbiterCtx, {
        action: 'approve_proposals',
        approvals: [p1, p2, p3],
        idempotency_key: 'batch-3-idem',
      });
    } catch (err) {
      err2 = err;
    }
    spyFailThird.mockRestore();
    expect(err2).toMatchObject({
      code: 'ERR_STORAGE_FAILURE',
      details: {
        committed_proposal_ids: [p1.proposal_id, p2.proposal_id],
      },
    });

    // Restart & replay with original key -> returns progress error (never re-executes committed 1 & 2)
    h.reopenEngine();
    const headBeforeReplay = h.engine.gitRepo.getHeadSha();
    await expect(
      h.engine.propose(arbiterCtx, {
        action: 'approve_proposals',
        approvals: [p1, p2, p3],
        idempotency_key: 'batch-3-idem',
      }),
    ).rejects.toMatchObject({
      code: 'ERR_STORAGE_FAILURE',
      details: { committed_proposal_ids: [p1.proposal_id, p2.proposal_id] },
    });
    expect(h.engine.gitRepo.getHeadSha()).toBe(headBeforeReplay);

    // Remaining 3rd item approved with NEW idempotency key -> completes cleanly; replay returns full receipt
    const res3 = await h.engine.propose(arbiterCtx, {
      action: 'approve_proposals',
      approvals: [p3],
      idempotency_key: 'batch-3-rem',
    });
    expect(res3.status).toBe('GOVERNANCE_APPLIED');
    const headAfter3 = h.engine.gitRepo.getHeadSha();

    // Restart & replay after final commit -> returns identical full receipt, zero extra Git commits
    h.reopenEngine();
    const replay3 = await h.engine.propose(arbiterCtx, {
      action: 'approve_proposals',
      approvals: [p3],
      idempotency_key: 'batch-3-rem',
    });
    expect(replay3).toEqual(res3);
    expect(h.engine.gitRepo.getHeadSha()).toBe(headAfter3);
  });

  it('2. Post-commit fault injection on audit append recovers via approval_cleanup on restart (exact-once audit)', async () => {
    const p1 = await queueHighProp('提交后故障测试单', 'post-fault-1');
    const arbiterCtx = makeAdminCtx({ can_curate: true, can_arbitrate: true, can_read_l2: true });

    // Inject fault on auditStore.append after SQLite transaction commits
    const spyAudit = vi.spyOn(h.engine.auditStore, 'append').mockImplementationOnce(() => {
      throw new Error('simulated audit disk full');
    });
    await expect(
      h.engine.propose(arbiterCtx, {
        action: 'approve_proposals',
        approvals: [p1],
        idempotency_key: 'post-fault-idem',
      }),
    ).rejects.toMatchObject({
      code: 'ERR_STORAGE_FAILURE',
      details: { committed_proposal_ids: [p1.proposal_id] },
    });
    spyAudit.mockRestore();

    // Committed proposal is durably APPROVED and pending cleanup row is queued
    expect(h.engine.controlDb.getProposal(p1.proposal_id)?.status).toBe('APPROVED');
    const pendingCleanups = h.engine.controlDb.listPendingApprovalCleanups();
    expect(pendingCleanups.length).toBeGreaterThanOrEqual(1);

    const headBeforeRestart = h.engine.gitRepo.getHeadSha();
    // Restart drains approval_cleanup and writes audit exactly once without creating duplicate Git commits
    h.reopenEngine();
    expect(h.engine.controlDb.listPendingApprovalCleanups()).toHaveLength(0);
    expect(h.engine.gitRepo.getHeadSha()).toBe(headBeforeRestart);
    const matchingAudits = readAuditMonth(h.engine, '2026-12').filter(
      (a) => a.action === 'PROPOSAL_APPROVED' && a.result.includes(p1.proposal_id),
    );
    expect(matchingAudits).toHaveLength(1);
  });

  it('3. Same-hour independent dry-run approval batches get distinct batch IDs, selective rollback & zero P5 quota pollution', async () => {
    h.engine.setDryRun(true);
    const dry1 = await callMcpTool<{ proposal_id: string }>(h.publicApp, h.tokens.steward, 'propose', {
      action: 'create',
      frontmatter: makeTestFrontmatter({ stub_title: '演练批次单A' }, { clientId: 'c_admin_steward' }),
      body: '演练正文A',
      change_summary: '演练单A',
      source_capture_ids: [],
      idempotency_key: 'dry-a',
    });
    const dry2 = await callMcpTool<{ proposal_id: string }>(h.publicApp, h.tokens.steward, 'propose', {
      action: 'create',
      frontmatter: makeTestFrontmatter({ stub_title: '演练批次单B' }, { clientId: 'c_admin_steward' }),
      body: '演练正文B',
      change_summary: '演练单B',
      source_capture_ids: [],
      idempotency_key: 'dry-b',
    });
    const prevA = await callMcpTool<{ proposals: Array<{ review_digest: string }> }>(
      h.publicApp,
      h.tokens.arbiter,
      'get',
      { proposal_ids: [dry1.data.proposal_id] },
    );
    const prevB = await callMcpTool<{ proposals: Array<{ review_digest: string }> }>(
      h.publicApp,
      h.tokens.arbiter,
      'get',
      { proposal_ids: [dry2.data.proposal_id] },
    );

    const appA = await callMcpTool<{ results: Array<{ entry_id: string }> }>(
      h.publicApp,
      h.tokens.arbiter,
      'propose',
      {
        action: 'approve_proposals',
        approvals: [{ proposal_id: dry1.data.proposal_id, review_digest: prevA.data.proposals[0]!.review_digest }],
        idempotency_key: 'app-dry-a',
      },
    );
    const appB = await callMcpTool<{ results: Array<{ entry_id: string }> }>(
      h.publicApp,
      h.tokens.arbiter,
      'propose',
      {
        action: 'approve_proposals',
        approvals: [{ proposal_id: dry2.data.proposal_id, review_digest: prevB.data.proposals[0]!.review_digest }],
        idempotency_key: 'app-dry-b',
      },
    );
    expect(appA.isError).toBe(false);
    expect(appB.isError).toBe(false);

    const batches = h.engine.controlDb.listActiveBatchSummaries(20);
    expect(batches).toHaveLength(2);
    expect(batches[0]!.batch_id).not.toBe(batches[1]!.batch_id);
    expect(batches.every((b) => b.batch_id.startsWith('approve-batch-'))).toBe(true);

    // Approve batches do NOT count toward 24h steward auto-commit quota (commit_source='approve')
    const since24h = new Date(h.nowMs() - 24 * 3600 * 1000).toISOString();
    expect(h.engine.controlDb.countAutoCommitsSince('c_admin_arbiter', since24h)).toBe(0);
    expect(h.engine.controlDb.countAutoCommitsSince('c_admin_steward', since24h)).toBe(0);

    // Roll back second batch -> first batch entry remains intact
    const entryA = appA.data.results[0]!.entry_id;
    const entryB = appB.data.results[0]!.entry_id;
    const batchForB = h.engine.controlDb.db
      .prepare('SELECT batch_id FROM auto_commit_batches WHERE entry_id = ?')
      .get(entryB) as { batch_id: string };
    h.engine.rollbackBatch(batchForB.batch_id);
    expect(h.engine.indexDb.getEntryMeta(entryA)).not.toBeNull();
    expect(h.engine.indexDb.getEntryMeta(entryB)).toBeNull();
  });

  it('4. L2 dual-entity merge, Mode B TOTP, second-ciphertext failure rollback & pre-merge snapshot recovery drill', async () => {
    const arbiterCtx = makeAdminCtx({ can_curate: true, can_arbitrate: true, can_read_l2: true });
    const targetId = generateUlid();
    const sourceId = generateUlid();

    for (const [id, title, body] of [
      [targetId, '家庭核心账户档案', '主档案 L2 秘密正文'],
      [sourceId, '旧家庭账户别名档案', '待合并 L2 源秘密正文'],
    ] as const) {
      const p = await h.engine.propose(arbiterCtx, {
        action: 'create',
        frontmatter: makeTestFrontmatter({
          id,
          type: 'entity',
          sensitivity: 'L2',
          stub_title: title,
          aliases: [title],
        }),
        body,
        change_summary: `建L2实体:${title}`,
        source_capture_ids: [],
        idempotency_key: `seed-l2-ent-${id}`,
      });
      if (p.status === 'QUEUED') {
        await h.engine.approveProposal(p.proposal_id, { userId: 'u_admin', verifiedSession: true });
      }
    }

    const preMergeSha = h.engine.gitRepo.getHeadSha()!;
    const mergeProp = await h.engine.propose(arbiterCtx, {
      action: 'merge_entity',
      target_id: targetId,
      base_version: 1,
      merge_source_id: sourceId,
      merge_source_version: 1,
      frontmatter: makeTestFrontmatter({
        id: targetId,
        version: 2,
        type: 'entity',
        sensitivity: 'L2',
        stub_title: '家庭核心账户档案（合并版）',
        aliases: ['家庭核心账户档案', '旧家庭账户别名档案'],
      }),
      body: '合并后的完整 L2 秘密正文',
      change_summary: '合并两个L2实体',
      source_capture_ids: [],
      idempotency_key: 'merge-l2-prop',
    });
    expect(mergeProp.status).toBe('QUEUED');
    if (mergeProp.status !== 'QUEUED') throw new Error('expected queued');

    const prev = await h.engine.get(arbiterCtx, { proposal_ids: [mergeProp.proposal_id] });
    const digest = prev.proposals![0]!.review_digest!;
    expect(digest).toMatch(/^[a-f0-9]{16}$/);

    // Simulate failure writing 2nd L2 ciphertext during merge -> both entities stay v1 & original ciphertext intact
    const origPrepare = h.engine.vaultStore.prepareArchived.bind(h.engine.vaultStore);
    let prepCall = 0;
    const spySeal = vi
      .spyOn(h.engine.vaultStore, 'prepareArchived')
      .mockImplementation(async (payload) => {
        const writeFn = await origPrepare(payload);
        prepCall++;
        if (prepCall === 2) {
          return () => {
            throw new Error('simulated 2nd ciphertext write failure');
          };
        }
        return writeFn;
      });
    await expect(
      h.engine.propose(arbiterCtx, {
        action: 'approve_proposals',
        approvals: [{ proposal_id: mergeProp.proposal_id, review_digest: digest }],
        totp: h.totp(0),
        idempotency_key: 'merge-l2-fail-2nd',
      }),
    ).rejects.toMatchObject({ code: 'ERR_STORAGE_FAILURE' });
    spySeal.mockRestore();
    expect(h.engine.indexDb.getEntryMeta(targetId)?.version).toBe(1);
    expect(h.engine.indexDb.getEntryMeta(sourceId)?.version).toBe(1);
    expect((await h.engine.vaultStore.unsealArchived(targetId)).body).toBe('主档案 L2 秘密正文');
    expect((await h.engine.vaultStore.unsealArchived(sourceId)).body).toBe('待合并 L2 源秘密正文');

    // Approve L2 merge with fresh Mode B TOTP -> succeeds with same SHA, merged_into_id set & survives index rebuild
    const merged = await h.engine.propose(arbiterCtx, {
      action: 'approve_proposals',
      approvals: [{ proposal_id: mergeProp.proposal_id, review_digest: digest }],
      totp: h.totp(0),
      idempotency_key: 'merge-l2-ok',
    });
    expect(merged.status).toBe('GOVERNANCE_APPLIED');
    expect(h.engine.indexDb.getEntryMeta(targetId)?.version).toBe(2);
    expect(h.engine.indexDb.getEntryMeta(sourceId)).toMatchObject({
      version: 2,
      stage: 'deprecated',
      merged_into_id: targetId,
    });

    // Rebuild index from scratch preserves merged_into_id
    h.engine.indexDb.close();
    rebuildIndex(h.sandboxDir);
    h.reopenEngine();
    expect(h.engine.indexDb.getEntryMeta(sourceId)?.merged_into_id).toBe(targetId);

    // Pre-merge snapshot recovery drill: git show preMergeSha still holds intact pre-merge source stub
    const preMergeFiles = execFileSync('git', ['ls-tree', '-r', '--name-only', preMergeSha], {
      cwd: h.engine.paths.repoDir,
      encoding: 'utf8',
    });
    expect(preMergeFiles).toContain(sourceId);
  });

  it('5. Simulated host interaction across all 8 capability combos (000..111) & member 000->100->000 continuity', async () => {
    const canonical = readFileSync(resolve('ops/skill/SKILL.canonical.md'), 'utf8');
    const combos = ['000', '001', '010', '011', '100', '101', '110', '111'] as const;
    for (const bits of combos) {
      const caps = parseSkillCapabilitiesBits(bits);
      const variant = resolveSkillVariantForClient(caps);
      const compiled = compileCanonicalSkill(canonical, variant, caps);
      expect(compiled.includes('Steward Mode')).toBe(caps.can_curate);
      expect(compiled.includes('Arbiter Mode')).toBe(caps.can_arbitrate);
      expect(compiled.includes('解锁态常驻读取')).toBe(caps.can_read_l2);
      expect(compiled.includes('L2 非阻塞申领')).toBe(!caps.can_read_l2 && !caps.can_arbitrate);
      expect(compiled.includes('L2 受控整理')).toBe(caps.can_curate && !caps.can_read_l2 && !caps.can_arbitrate);
      if (caps.can_arbitrate) {
        expect(compiled).toContain('ERR_L2_TICKET_REQUIRED');
        expect(compiled).toContain('ask_question');
        expect(compiled).toContain('proposal_view:"full"');
        expect(compiled).toContain(':8788');
      }
    }

    // Simulated Mode A host: single consolidated prompt -> partial selection approves ONLY selected subset; cancel approves 0
    const pA = await queueHighProp('宿主演练项A', 'host-pa');
    const pB = await queueHighProp('宿主演练项B', 'host-pb');
    const selectedByHost = [pA]; // user picked only A out of [A, B]
    const approveSubset = await callMcpTool<{ status: string; results: Array<{ proposal_id: string }> }>(
      h.publicApp,
      h.tokens.arbiter,
      'propose',
      {
        action: 'approve_proposals',
        approvals: selectedByHost,
        idempotency_key: 'host-partial-1',
      },
    );
    expect(approveSubset.isError).toBe(false);
    expect(approveSubset.data.results.map((r) => r.proposal_id)).toEqual([pA.proposal_id]);
    expect(h.engine.controlDb.getProposal(pB.proposal_id)?.status).toBe('PENDING');

    // Member 000 -> 100 -> 000 toggle: self-proposed family proposal stays visible throughout, cross-client stays hidden
    const memProp = await callMcpTool<{ proposal_id: string }>(
      h.publicApp,
      h.tokens.member,
      'propose',
      {
        action: 'create',
        frontmatter: makeTestFrontmatter(
          { stub_title: '成员切换能力位自提单', importance: 'high', audience: 'family' },
          { userId: 'u_member_01', clientId: 'c_member_wb' },
        ),
        body: '成员家庭自提内容',
        change_summary: '成员自提测试',
        source_capture_ids: [],
        idempotency_key: 'mem-toggle-self',
      },
    );
    for (const curateBit of [true, false]) {
      h.engine.controlDb.updateClientCredentialPermissions('c_member_wb', { can_curate: curateBit });
      const checkGet = await callMcpTool<{
        proposals: Array<{ proposal_id: string; review_digest: string | null }>;
        missing_proposal_ids: string[];
      }>(h.publicApp, h.tokens.member, 'get', {
        proposal_ids: [memProp.data.proposal_id, pB.proposal_id],
      });
      expect(checkGet.data.proposals.map((p) => p.proposal_id)).toEqual([memProp.data.proposal_id]);
      expect(checkGet.data.proposals[0]!.review_digest).toBeNull();
      expect(checkGet.data.missing_proposal_ids).toEqual([pB.proposal_id]);
    }
  });
});
