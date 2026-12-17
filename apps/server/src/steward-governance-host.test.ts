import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { generateUlid } from '@fkb/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCompileSkillCli } from './cli/compile-skill.js';
import {
  callMcpTool,
  createStewardHarness,
  makeAdminCtx,
  makeTestFrontmatter,
  readAuditMonth,
  STEWARD_TEST_PASS,
  type StewardTestHarness,
} from './steward-test-helpers.js';

describe('FKB v1.8 Post-Commit Fault Injection, Host State Machine & Skill Compilation Matrix', () => {
  let h: StewardTestHarness;

  beforeEach(async () => {
    h = await createStewardHarness();
    await h.keyring.unlock(STEWARD_TEST_PASS);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    h.cleanup();
  });

  async function queueFamilyProposal(opts: {
    id?: string;
    sensitivity?: 'L1' | 'L2';
    action?: 'create' | 'deprecate';
    targetId?: string;
    baseVersion?: number;
    title: string;
    body: string;
    idem: string;
  }): Promise<{ proposalId: string; digest: string }> {
    const fm = makeTestFrontmatter({
      ...(opts.id ? { id: opts.id } : {}),
      ...(opts.action === 'deprecate' ? { version: (opts.baseVersion ?? 1) + 1, stage: 'deprecated' } : {}),
      sensitivity: opts.sensitivity ?? 'L1',
      importance: 'high',
      stub_title: opts.title,
    });
    const res = await h.engine.propose(makeAdminCtx({ can_curate: true, can_arbitrate: true, can_read_l2: true }), {
      action: opts.action ?? 'create',
      ...(opts.targetId ? { target_id: opts.targetId, base_version: opts.baseVersion ?? 1 } : {}),
      frontmatter: fm,
      body: opts.body,
      change_summary: `测试 ${opts.title}`,
      source_capture_ids: [],
      idempotency_key: opts.idem,
    });
    if (res.status !== 'QUEUED') throw new Error(`Expected QUEUED, got ${res.status}`);
    const pv = await callMcpTool<{ proposals: Array<{ review_digest?: string }> }>(
      h.publicApp,
      h.tokens.arbiter,
      'get',
      { proposal_ids: [res.proposal_id] },
    );
    return { proposalId: res.proposal_id, digest: pv.data.proposals[0]!.review_digest! };
  }

  it('1. Post-commit fault injection: ArchivePostCommitError(journal_remove), ArchivePostCommitError(index_scrub) & quarantine delete failure + Mode B step retention', async () => {
    // 1a. ArchivePostCommitError('journal_remove')
    const p1 = await queueFamilyProposal({
      sensitivity: 'L1',
      title: 'JournalRemove故障单',
      body: 'L1 正文',
      idem: 'fi-journal-1',
    });
    const origSetState = h.engine.controlDb.setState.bind(h.engine.controlDb);
    let removedOnce = false;
    const setStateSpy = vi.spyOn(h.engine.controlDb, 'setState').mockImplementation((k, v, now) => {
      origSetState(k, v, now);
      if (k === 'last_archive_transaction' && !removedOnce) {
        removedOnce = true;
        rmSync(join(h.engine.paths.stateDir, 'archive-pending.json'));
      }
    });

    const r1 = await callMcpTool<{
      code: string;
      details: { commit_state: string; cleanup_pending: boolean; results: Array<{ proposal_id: string }> };
    }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'approve_proposals',
      approvals: [{ proposal_id: p1.proposalId, review_digest: p1.digest }],
      idempotency_key: 'fi-app-journal',
    });
    setStateSpy.mockRestore();
    expect(r1.isError).toBe(true);
    expect(r1.data.code).toBe('ERR_STORAGE_FAILURE');
    expect(r1.data.details.commit_state).toBe('complete');
    expect(r1.data.details.cleanup_pending).toBe(true);
    expect(r1.data.details.results.map((r) => r.proposal_id)).toEqual([p1.proposalId]);
    expect(h.engine.controlDb.listPendingApprovalCleanups()).toHaveLength(1);

    h.reopenEngine();
    expect(h.engine.controlDb.listPendingApprovalCleanups()).toHaveLength(0);
    expect(
      readAuditMonth(h.engine, '2026-12').filter(
        (a) => a.action === 'PROPOSAL_APPROVED' && a.result.includes(p1.proposalId),
      ),
    ).toHaveLength(1);

    // 1b. ArchivePostCommitError('index_scrub') on L2 create
    const l2Id = generateUlid();
    const p2 = await queueFamilyProposal({
      id: l2Id,
      sensitivity: 'L2',
      title: 'IndexScrub故障单',
      body: 'L2 正文_SCRUB',
      idem: 'fi-scrub-1',
    });
    const scrubSpy = vi
      .spyOn(h.engine.indexDb, 'scrubDeletedPlaintext')
      .mockImplementationOnce(() => {
        throw new Error('INJECTED_INDEX_SCRUB_FAIL');
      });

    const r2 = await callMcpTool<{
      code: string;
      details: { commit_state: string; cleanup_pending: boolean; results: Array<{ proposal_id: string }> };
    }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'approve_proposals',
      approvals: [{ proposal_id: p2.proposalId, review_digest: p2.digest }],
      idempotency_key: 'fi-app-scrub',
    });
    scrubSpy.mockRestore();
    expect(r2.isError).toBe(true);
    expect(r2.data.code).toBe('ERR_STORAGE_FAILURE');
    expect(r2.data.details.commit_state).toBe('complete');
    expect(r2.data.details.results.map((r) => r.proposal_id)).toEqual([p2.proposalId]);

    h.reopenEngine();
    expect(h.engine.controlDb.listPendingApprovalCleanups()).toHaveLength(0);

    // 1c. Quarantine delete failure during Mode B existing-L2 deprecate + Mode B TOTP step remains consumed after restart
    const p3 = await queueFamilyProposal({
      id: l2Id,
      action: 'deprecate',
      targetId: l2Id,
      baseVersion: 1,
      sensitivity: 'L2',
      title: 'IndexScrub故障单',
      body: 'L2 正文_SCRUB',
      idem: 'fi-quarantine-dep',
    });
    const delSpy = vi
      .spyOn(h.engine.vaultStore, 'deleteQuarantine')
      .mockImplementationOnce(() => {
        throw new Error('INJECTED_QUARANTINE_DELETE_FAIL');
      });
    const usedCode = h.totp(0);
    const r3 = await callMcpTool<{
      code: string;
      details: { commit_state: string; cleanup_pending: boolean; results: Array<{ proposal_id: string }> };
    }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'approve_proposals',
      approvals: [{ proposal_id: p3.proposalId, review_digest: p3.digest }],
      totp: usedCode,
      idempotency_key: 'fi-app-quarantine',
    });
    delSpy.mockRestore();
    expect(r3.isError).toBe(true);
    expect(r3.data.code).toBe('ERR_STORAGE_FAILURE');
    expect(r3.data.details.commit_state).toBe('complete');
    expect(r3.data.details.results.map((r) => r.proposal_id)).toEqual([p3.proposalId]);

    // Restart drains quarantine delete & writes audit; reusing same TOTP step on another Mode B request still fails reused_step
    h.reopenEngine();
    expect(h.engine.controlDb.listPendingApprovalCleanups()).toHaveLength(0);
    const extraEntryId = generateUlid();
    const l2Extra = await queueFamilyProposal({
      id: extraEntryId,
      sensitivity: 'L2',
      title: '验证TOTP步留存',
      body: 'L2 步留存正文',
      idem: 'fi-step-seed',
    });
    await callMcpTool(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'approve_proposals',
      approvals: [{ proposal_id: l2Extra.proposalId, review_digest: l2Extra.digest }],
      idempotency_key: 'fi-step-app',
    });
    const p4 = await queueFamilyProposal({
      id: extraEntryId,
      action: 'deprecate',
      targetId: extraEntryId,
      baseVersion: 1,
      sensitivity: 'L2',
      title: '验证TOTP步留存',
      body: 'L2 步留存正文',
      idem: 'fi-step-dep',
    });
    const replayStep = await callMcpTool<{ code: string; details?: { reason?: string } }>(
      h.publicApp,
      h.tokens.arbiter,
      'propose',
      {
        action: 'approve_proposals',
        approvals: [{ proposal_id: p4.proposalId, review_digest: p4.digest }],
        totp: usedCode,
        idempotency_key: 'fi-step-replay',
      },
    );
    expect(replayStep.isError).toBe(true);
    expect(replayStep.data.code).toBe('ERR_MFA_INVALID');
    expect(replayStep.data.details?.reason).toBe('reused_step');
  });

  it('2. Simulated host interaction state machine: cancel, concurrent version conflict re-preview, non-popup card stop & Mode B :8788 fallback', async () => {
    // 2a. User cancels confirmation -> 0 commits, proposal remains PENDING
    const pCancel = await queueFamilyProposal({
      sensitivity: 'L1',
      title: '宿主取消确认提案',
      body: '不应提交',
      idem: 'host-cancel-1',
    });
    const ctxResp = await callMcpTool<{ approval_queue: { proposals: Array<{ proposal_id: string }> } }>(
      h.publicApp,
      h.tokens.arbiter,
      'context',
      { include_approval_queue: true },
    );
    expect(ctxResp.data.approval_queue.proposals.some((p) => p.proposal_id === pCancel.proposalId)).toBe(true);
    const decide = (): 'confirm' | 'cancel' => 'cancel';
    let approveCalls = 0;
    if (decide() === 'confirm') {
      approveCalls++;
      await callMcpTool(h.publicApp, h.tokens.arbiter, 'propose', {
        action: 'approve_proposals',
        approvals: [{ proposal_id: pCancel.proposalId, review_digest: pCancel.digest }],
        idempotency_key: 'host-cancel-never',
      });
    }
    expect(approveCalls).toBe(0);
    expect(h.engine.controlDb.getProposal(pCancel.proposalId)?.status).toBe('PENDING');

    // 2b. Concurrent version update after preview -> 409 conflict -> host re-proposes & re-previews -> succeeds
    const targetId = generateUlid();
    const seedRes = await h.engine.propose(makeAdminCtx({ can_curate: true }), {
      action: 'create',
      frontmatter: makeTestFrontmatter({ id: targetId, stub_title: '并发目标v1' }),
      body: 'v1',
      change_summary: 'v1',
      idempotency_key: 'host-conc-v1',
    });
    expect(seedRes.status).toBe('COMMITTED');

    const staleDep = await queueFamilyProposal({
      id: targetId,
      action: 'deprecate',
      targetId,
      baseVersion: 1,
      title: '并发目标v1',
      body: 'v1',
      idem: 'host-conc-dep-v1',
    });
    // Concurrent update bumps target to v2
    await h.engine.propose(makeAdminCtx({ can_curate: true }), {
      action: 'supersede',
      target_id: targetId,
      base_version: 1,
      frontmatter: makeTestFrontmatter({ id: targetId, version: 2, stub_title: '并发目标v2' }),
      body: 'v2',
      change_summary: '并发更新',
      idempotency_key: 'host-conc-v2',
    });

    const staleTry = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'approve_proposals',
      approvals: [{ proposal_id: staleDep.proposalId, review_digest: staleDep.digest }],
      idempotency_key: 'host-conc-stale-app',
    });
    expect(staleTry.isError).toBe(true);
    expect(staleTry.data.code).toBe('ERR_OPTIMISTIC_LOCK_CONFLICT');

    // Host replaces stale proposal with fresh base_version=2, re-previews new digest, then approves
    const replaced = await h.engine.propose(makeAdminCtx({ can_curate: true, can_arbitrate: true }), {
      action: 'deprecate',
      target_id: targetId,
      base_version: 2,
      replaces_proposal_id: staleDep.proposalId,
      frontmatter: makeTestFrontmatter({ id: targetId, version: 3, stage: 'deprecated', stub_title: '并发目标v2' }),
      body: 'v2',
      change_summary: '重提最新基线作废',
      idempotency_key: 'host-conc-dep-v2',
    });
    if (replaced.status !== 'QUEUED') throw new Error('expected QUEUED');
    const freshPv = await callMcpTool<{ proposals: Array<{ review_digest: string }> }>(
      h.publicApp,
      h.tokens.arbiter,
      'get',
      { proposal_ids: [replaced.proposal_id] },
    );
    const freshApp = await callMcpTool<{ status: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'approve_proposals',
      approvals: [{ proposal_id: replaced.proposal_id, review_digest: freshPv.data.proposals[0]!.review_digest }],
      idempotency_key: 'host-conc-fresh-app',
    });
    expect(freshApp.isError).toBe(false);
    expect(freshApp.data.status).toBe('GOVERNANCE_APPLIED');

    // 2c. Non-private-input host hitting Mode B stops without resubmitting and waits for :8788 completion
    const l2Id = generateUlid();
    const l2Create = await queueFamilyProposal({
      id: l2Id,
      sensitivity: 'L2',
      title: '非私密宿主回退测试',
      body: 'L2 回退正文',
      idem: 'host-fb-create',
    });
    await callMcpTool(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'approve_proposals',
      approvals: [{ proposal_id: l2Create.proposalId, review_digest: l2Create.digest }],
      idempotency_key: 'host-fb-create-app',
    });
    const l2Dep = await queueFamilyProposal({
      id: l2Id,
      action: 'deprecate',
      targetId: l2Id,
      baseVersion: 1,
      sensitivity: 'L2',
      title: '非私密宿主回退测试',
      body: 'L2 回退正文',
      idem: 'host-fb-dep',
    });
    const modeBPreview = await callMcpTool<{ proposals: Array<{ is_l2: boolean; proposed_action: string }> }>(
      h.publicApp,
      h.tokens.arbiter,
      'get',
      { proposal_ids: [l2Dep.proposalId] },
    );
    expect(modeBPreview.data.proposals[0]).toMatchObject({ is_l2: true, proposed_action: 'deprecate' });
    // Host has no private input channel -> stops & instructs user to approve on :8788
    const adminFallback = await h.adminApp.request(`/proposals/${l2Dep.proposalId}/approve`, {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ totp: h.totp(1) }),
    });
    expect(adminFallback.status).toBe(200);
    expect(h.engine.controlDb.getProposal(l2Dep.proposalId)?.status).toBe('APPROVED');
  });

  it('3. Compiled SKILL.canonical.md enforces YAML frontmatter and capability-accurate L2 fuse / skip rules across 000..111', () => {
    const skillPath = resolve('ops/skill/SKILL.canonical.md');
    const compile = (variant: 'daily' | 'steward' | 'arbiter', caps: string) =>
      runCompileSkillCli(['--variant', variant, '--capabilities', caps, '--in', skillPath], { stdout: () => {} })
        .compiled;

    const c100 = compile('steward', '100');
    const c101 = compile('steward', '101');
    const c010 = compile('arbiter', '010');
    const c110 = compile('arbiter', '110');
    const c011 = compile('arbiter', '011');
    const c111 = compile('arbiter', '111');

    // YAML frontmatter present in compiled skills
    for (const doc of [c100, c101, c010, c110, c011, c111]) {
      expect(doc.startsWith('---\nname: fkb\n')).toBe(true);
    }

    // Steward (100/101) must NOT instruct replacing [L2 熔断捕获]
    expect(c100).not.toContain('[L2 熔断捕获]');
    expect(c101).not.toContain('[L2 熔断捕获]');

    // Arbiter without can_read_l2 (010/110) must include non-dependent [LOCKED_L2] skip guidance
    expect(c010).toContain('未开 `can_read_l2` 时仅可审批 L1 提案与票据');
    expect(c110).toContain('未开 `can_read_l2` 时仅可审批 L1 提案与票据');
    expect(c010).toContain('检索遇 `[LOCKED_L2]` 若回答不依赖则直接跳过基于 L1 作答');

    // Arbiter with can_read_l2 (011/111) includes [L2 熔断捕获] replacement scope
    expect(c011).toContain('[L2 熔断捕获]');
    expect(c111).toContain('[L2 熔断捕获]');
    expect(c111).not.toContain('L2 非阻塞申领');
  });
});
