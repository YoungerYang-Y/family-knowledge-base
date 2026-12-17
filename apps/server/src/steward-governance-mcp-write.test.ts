import { generateUlid } from '@fkb/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  callMcpTool,
  createStewardHarness,
  makeAdminCtx,
  makeTestFrontmatter,
  STEWARD_TEST_PASS,
  type StewardTestHarness,
} from './steward-test-helpers.js';

describe('FKB v1.8 Steward Governance — MCP Write, Narrow Anti-Probing, Anti-Downgrade & Locked Batch', () => {
  let h: StewardTestHarness;

  beforeEach(async () => {
    h = await createStewardHarness();
  });

  afterEach(() => {
    h.cleanup();
  });

  it('1. 3-bit capability isolation, self-proposed family/L2 visibility & withdraw boundaries', async () => {
    const fmFam = makeTestFrontmatter(
      { stub_title: '成员家庭重要提案', importance: 'high', audience: 'family' },
      { userId: 'u_member_01', clientId: 'c_member_wb' },
    );
    const propRes = await callMcpTool<{ status: string; proposal_id: string }>(
      h.publicApp,
      h.tokens.member,
      'propose',
      {
        action: 'create',
        frontmatter: fmFam,
        body: '成员提交的家庭重要提案内容',
        change_summary: '成员提交家庭提案',
        source_capture_ids: [],
        idempotency_key: 'mem-fam-1',
      },
    );
    expect(propRes.isError).toBe(false);
    const famPropId = propRes.data.proposal_id;

    // Member (0/0/0) cannot read cross-client queue or call approve_proposals
    const ctxMem = await callMcpTool<{ approval_queue?: unknown }>(h.publicApp, h.tokens.member, 'context', {
      include_approval_queue: true,
    });
    expect(ctxMem.data.approval_queue).toBeUndefined();

    const badApprove = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.member, 'propose', {
      action: 'approve_proposals',
      approvals: [{ proposal_id: famPropId, review_digest: '0123456789abcdef' }],
      idempotency_key: 'mem-bad-approve',
    });
    expect(badApprove.data.code).toBe('ERR_SPACE_FORBIDDEN');

    // Member CAN view own family proposal via get(proposal_ids) and withdraw it, but review_digest is null
    const selfGet = await callMcpTool<{ proposals: Array<{ proposal_id: string; review_digest: string | null }> }>(
      h.publicApp,
      h.tokens.member,
      'get',
      { proposal_ids: [famPropId] },
    );
    expect(selfGet.data.proposals[0]).toMatchObject({ proposal_id: famPropId, review_digest: null });

    const withdrawOk = await callMcpTool<{ status: string; operation: string }>(
      h.publicApp,
      h.tokens.member,
      'propose',
      { action: 'withdraw', proposal_ids: [famPropId], idempotency_key: 'mem-withdraw-1' },
    );
    expect(withdrawOk.data).toMatchObject({ status: 'GOVERNANCE_APPLIED', operation: 'withdraw' });

    // Locked-state self-proposed L2 non-fuse proposal CAN be viewed & withdrawn by proposer
    const l2Prop = await callMcpTool<{ proposal_id: string }>(h.publicApp, h.tokens.member, 'propose', {
      action: 'create',
      frontmatter: makeTestFrontmatter(
        { stub_title: '成员锁态自提L2', sensitivity: 'L2', audience: 'family' },
        { userId: 'u_member_01', clientId: 'c_member_wb' },
      ),
      body: '家庭医保报销单号 99812',
      change_summary: '锁态自提L2',
      source_capture_ids: [],
      idempotency_key: 'mem-l2-locked-1',
    });
    const l2Get = await callMcpTool<{ proposals: Array<{ locked_l2: boolean; review_digest: string | null }> }>(
      h.publicApp,
      h.tokens.member,
      'get',
      { proposal_ids: [l2Prop.data.proposal_id] },
    );
    expect(l2Get.data.proposals[0]).toMatchObject({ locked_l2: true, review_digest: null });
    const l2Withdraw = await callMcpTool<{ status: string }>(h.publicApp, h.tokens.member, 'propose', {
      action: 'withdraw',
      proposal_ids: [l2Prop.data.proposal_id],
      idempotency_key: 'mem-l2-wd',
    });
    expect(l2Withdraw.data.status).toBe('GOVERNANCE_APPLIED');

    // capture_fuse CANNOT be withdrawn by normal client
    const capFuse = await callMcpTool<{ status: string }>(h.publicApp, h.tokens.member, 'capture', {
      content: '装修尾款预算 68000 元明天打款',
      domain: 'home',
      audience: 'family',
      kind: 'note',
      idempotency_key: 'mem-cap-fuse',
    });
    expect(capFuse.data.status).toBe('SEALED_PENDING_ARCHIVE');
    const fuseRow = h.engine.controlDb.listPendingProposals().find((p) => p.proposed_action === 'capture_fuse')!;
    const badFuseWd = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.member, 'propose', {
      action: 'withdraw',
      proposal_ids: [fuseRow.proposal_id],
      idempotency_key: 'mem-bad-fuse-wd',
    });
    expect(badFuseWd.data.code).toBe('ERR_SPACE_FORBIDDEN');
  });

  it('2. Anti-bypass guards: tampered digest, forged approve-batch-, stage guard, L2 anti-downgrade & replaces_proposal_id', async () => {
    await h.keyring.unlock(STEWARD_TEST_PASS);
    const arbCtx = makeAdminCtx({ can_curate: true, can_arbitrate: true, can_read_l2: true });

    // Tampered review_digest rejected
    const p1 = await callMcpTool<{ proposal_id: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'create',
      frontmatter: makeTestFrontmatter({ stub_title: '防篡改摘要测试', importance: 'high' }),
      body: '正文',
      change_summary: '摘要测试',
      source_capture_ids: [],
      idempotency_key: 'tamper-prop-1',
    });
    const badDigest = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'approve_proposals',
      approvals: [{ proposal_id: p1.data.proposal_id, review_digest: 'ffffffffffffffff' }],
      idempotency_key: 'bad-digest-1',
    });
    expect(badDigest.data.code).toBe('ERR_INVALID_ARGUMENT');

    // Forged approve-batch-* prefix blocked
    const forgedBatch = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.steward, 'propose', {
      action: 'create',
      batch_id: 'approve-batch-hack',
      frontmatter: makeTestFrontmatter({ stub_title: '伪造批号' }),
      body: 'hack',
      change_summary: '伪造批号',
      source_capture_ids: [],
      idempotency_key: 'forged-batch-1',
    });
    expect(forgedBatch.data.code).toBe('ERR_INVALID_ARGUMENT');

    // Stage guard: non-deprecate with stage:'deleted' or 'deprecated' rejected
    for (const stage of ['deleted', 'superseded', 'deprecated'] as const) {
      const badStage = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
        action: 'create',
        frontmatter: makeTestFrontmatter({ stub_title: `非法阶段-${stage}`, stage }),
        body: 'bad stage',
        change_summary: '非法阶段',
        source_capture_ids: [],
        idempotency_key: `bad-stage-${stage}`,
      });
      expect(badStage.data.code).toBe('ERR_INVALID_ARGUMENT');
    }

    // Existing archived L2 downgrade to L1 or L3_POINTER rejected with ERR_INVALID_ARGUMENT
    const l2Id = generateUlid();
    const qL2 = await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({ id: l2Id, sensitivity: 'L2', stub_title: '防降敏L2条目' }),
      body: 'L2原文',
      change_summary: '建L2',
      source_capture_ids: [],
      idempotency_key: 'anti-dg-seed',
    });
    if (qL2.status === 'QUEUED') {
      await h.engine.approveProposal(qL2.proposal_id, { userId: 'u_admin', verifiedSession: true });
    }
    const dgToL1 = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'supersede',
      target_id: l2Id,
      base_version: 1,
      frontmatter: makeTestFrontmatter({ id: l2Id, version: 2, sensitivity: 'L1', stub_title: '试图降敏L1' }),
      body: '降敏',
      change_summary: '试图降敏L1',
      source_capture_ids: [],
      idempotency_key: 'anti-dg-l1',
    });
    expect(dgToL1.data.code).toBe('ERR_INVALID_ARGUMENT');

    const dgToL3Ptr = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'supersede',
      target_id: l2Id,
      base_version: 1,
      frontmatter: makeTestFrontmatter({
        id: l2Id,
        version: 2,
        sensitivity: 'L3_POINTER',
        stub_title: '试图降敏L3指针',
        ext: { asset_name: '卡', holder_label: '家', masked_hint: '尾号1234', vault_pointer: '1Password/A', alert_days_before: 30 },
      }),
      body: '指针',
      change_summary: '试图降敏L3指针',
      source_capture_ids: [],
      idempotency_key: 'anti-dg-l3ptr',
    });
    expect(dgToL3Ptr.data.code).toBe('ERR_INVALID_ARGUMENT');

    // replaces_proposal_id on capture_fuse settles old fuse & forces L1 downgrade into SENSITIVITY_FUSE
    await callMcpTool(h.publicApp, h.tokens.member, 'capture', {
      content: '装修三期款 25000 元已付',
      domain: 'home',
      audience: 'family',
      kind: 'event',
      idempotency_key: 'fuse-for-replace',
    });
    const oldFuse = h.engine.controlDb.listPendingProposals().find((p) => p.proposed_action === 'capture_fuse')!;
    const replaced = await callMcpTool<{ status: string; exception_type: string }>(
      h.publicApp,
      h.tokens.arbiter,
      'propose',
      {
        action: 'create',
        replaces_proposal_id: oldFuse.proposal_id,
        frontmatter: makeTestFrontmatter({ stub_title: '装修三期款脱敏说明', sensitivity: 'L1' }),
        body: '三期款已结清',
        change_summary: '整理替换熔断单',
        source_capture_ids: [],
        idempotency_key: 'replace-fuse-1',
      },
    );
    expect(replaced.data).toMatchObject({ status: 'QUEUED', exception_type: 'SENSITIVITY_FUSE' });
    expect(h.engine.controlDb.getProposal(oldFuse.proposal_id)?.status).toBe('REJECTED');
  });

  it('3. Narrow coding credential anti-probing (todo project_id, decision evidence, update_decision_execution)', async () => {
    const arbCtx = makeAdminCtx({ can_curate: true, can_arbitrate: true, can_read_l2: true });
    // Seed a private project + private fact + private decision in admin's private space
    const privProjId = generateUlid();
    const privFactId = generateUlid();
    const privDecId = generateUlid();
    const wsDecId = generateUlid();

    await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({
        id: privProjId,
        type: 'project',
        audience: 'private',
        owner_id: 'u_admin',
        domain: 'coding',
        stub_title: '管理员私有项目',
      }),
      body: '私有项目',
      change_summary: '建私有项目',
      source_capture_ids: [],
      idempotency_key: 'probe-priv-proj',
    });
    await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({
        id: privFactId,
        type: 'fact',
        audience: 'private',
        owner_id: 'u_admin',
        domain: 'coding',
        stub_title: '管理员私有证据条目',
      }),
      body: '私有证据',
      change_summary: '建私有证据',
      source_capture_ids: [],
      idempotency_key: 'probe-priv-fact',
    });
    const privFactRev = (await h.engine.get(arbCtx, { ids: [privFactId] })).items[0]!.revision!;

    const qPrivDec = await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({
        id: privDecId,
        type: 'decision',
        audience: 'private',
        owner_id: 'u_admin',
        domain: 'home',
        stub_title: '管理员私有决定',
      }),
      body: '私有决定正文',
      change_summary: '建私有决定',
      source_capture_ids: [],
      idempotency_key: 'probe-priv-dec',
    });
    if (qPrivDec.status === 'QUEUED') {
      await h.engine.approveProposal(qPrivDec.proposal_id, { userId: 'u_admin', verifiedSession: true });
    }

    const qWsDec = await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({
        id: wsDecId,
        type: 'decision',
        audience: 'workspace',
        domain: 'coding',
        stub_title: '编码决定',
      }),
      body: '采用严格 ESM',
      change_summary: '建编码决定',
      source_capture_ids: [],
      idempotency_key: 'probe-ws-dec',
    });
    if (qWsDec.status === 'QUEUED') {
      await h.engine.approveProposal(qWsDec.proposal_id, { userId: 'u_admin', verifiedSession: true });
    }

    // 1) h.tokens.coding (workspace:coding only) cannot reference admin private project_id in workspace todo
    const probeTodoProj = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.coding, 'propose', {
      action: 'create',
      frontmatter: makeTestFrontmatter(
        {
          type: 'todo',
          audience: 'workspace',
          domain: 'coding',
          stub_title: '探测私有项目待办',
          ext: { status: 'todo', quadrant: 'q2', priority: 'medium', project_id: privProjId },
        },
        { userId: 'u_admin', clientId: 'c_admin_coding' },
      ),
      body: '尝试挂载跨空间项目',
      change_summary: '探测项目',
      source_capture_ids: [],
      idempotency_key: 'coding-probe-proj',
    });
    expect(probeTodoProj.isError).toBe(true);
    expect(probeTodoProj.data.code).toBe('ERR_INVALID_ARGUMENT');

    // 2) h.tokens.coding cannot use admin private entry as implementation_evidence on workspace decision
    const probeEvidence = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.coding, 'propose', {
      action: 'update_decision_execution',
      target_id: wsDecId,
      execution_status: 'implemented',
      implementation_evidence: [privFactRev],
      idempotency_key: 'coding-probe-ev',
    });
    expect(probeEvidence.isError).toBe(true);
    expect(probeEvidence.data.code).toBe('ERR_INVALID_ARGUMENT');

    // 3) h.tokens.coding calling update_decision_execution on admin private fact OR decision BOTH return ERR_SPACE_FORBIDDEN (no type side-channel)
    for (const [label, targetId] of [
      ['priv-fact', privFactId],
      ['priv-dec', privDecId],
    ] as const) {
      const probeExec = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.coding, 'propose', {
        action: 'update_decision_execution',
        target_id: targetId,
        execution_status: 'not_started',
        idempotency_key: `coding-probe-${label}`,
      });
      expect(probeExec.isError).toBe(true);
      expect(probeExec.data.code).toBe('ERR_SPACE_FORBIDDEN');
    }
  });

  it('4. Redline routing on routine fact & routine L1 todo (add/edit/remove) + LOCKED approve_proposals (pure L1 vs mixed L2)', async () => {
    for (const dryRun of [false, true]) {
      h.engine.setDryRun(dryRun);
      const todoId = generateUlid();
      // Routine L1 todo with is_redline:true -> HIGH_IMPORTANCE (not auto-commit)
      const addTodoRl = await callMcpTool<{ status: string; exception_type?: string; proposal_id?: string }>(
        h.publicApp,
        h.tokens.arbiter,
        'propose',
        {
          action: 'create',
          frontmatter: makeTestFrontmatter({
            id: todoId,
            type: 'todo',
            importance: 'routine',
            is_redline: true,
            redline_l1_summary: '出门前必查燃气阀',
            stub_title: `红线待办-${dryRun}`,
            ext: { status: 'todo', quadrant: 'q1', priority: 'high' },
          }),
          body: '每次离家检查燃气总阀',
          change_summary: '新建红线待办',
          source_capture_ids: [],
          idempotency_key: `todo-rl-add-${dryRun}`,
        },
      );
      expect(addTodoRl.data).toMatchObject({ status: 'QUEUED', exception_type: 'HIGH_IMPORTANCE' });
      await h.engine.approveProposal(addTodoRl.data.proposal_id!, { userId: 'u_admin', verifiedSession: true });

      // Editing or removing is_redline on routine L1 todo also forces HIGH_IMPORTANCE
      const rmTodoRl = await callMcpTool<{ status: string; exception_type?: string }>(
        h.publicApp,
        h.tokens.arbiter,
        'propose',
        {
          action: 'supersede',
          target_id: todoId,
          base_version: 1,
          frontmatter: makeTestFrontmatter({
            id: todoId,
            version: 2,
            type: 'todo',
            importance: 'routine',
            is_redline: false,
            stub_title: `红线待办-${dryRun}`,
            ext: { status: 'doing', quadrant: 'q1', priority: 'high' },
          }),
          body: '尝试移除待办红线',
          change_summary: '移除待办红线',
          source_capture_ids: [],
          idempotency_key: `todo-rl-rm-${dryRun}`,
        },
      );
      expect(rmTodoRl.data).toMatchObject({ status: 'QUEUED', exception_type: 'HIGH_IMPORTANCE' });
    }
    h.engine.setDryRun(false);

    // LOCKED state approve_proposals: pure L1 batch succeeds; mixed L1+L2 batch rejects whole batch with ERR_VAULT_LOCKED
    await h.keyring.unlock(STEWARD_TEST_PASS);
    const l1Prop = await callMcpTool<{ proposal_id: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'create',
      frontmatter: makeTestFrontmatter({ stub_title: '锁态纯L1待批', importance: 'high' }),
      body: '锁态可批L1正文',
      change_summary: '锁态纯L1',
      source_capture_ids: [],
      idempotency_key: 'locked-l1-prop',
    });
    const l1Prop2 = await callMcpTool<{ proposal_id: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'create',
      frontmatter: makeTestFrontmatter({ stub_title: '锁态混批L1', importance: 'high' }),
      body: '混批L1正文',
      change_summary: '混批L1',
      source_capture_ids: [],
      idempotency_key: 'locked-mix-l1',
    });
    const l2Prop = await callMcpTool<{ proposal_id: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'create',
      frontmatter: makeTestFrontmatter({ stub_title: '锁态混批L2', sensitivity: 'L2' }),
      body: '混批L2正文',
      change_summary: '混批L2',
      source_capture_ids: [],
      idempotency_key: 'locked-mix-l2',
    });
    const digests = await callMcpTool<{ proposals: Array<{ proposal_id: string; review_digest: string }> }>(
      h.publicApp,
      h.tokens.arbiter,
      'get',
      { proposal_ids: [l1Prop.data.proposal_id, l1Prop2.data.proposal_id, l2Prop.data.proposal_id] },
    );
    const byId = new Map(digests.data.proposals.map((p) => [p.proposal_id, p.review_digest]));

    h.keyring.lock();
    const okPureL1 = await callMcpTool<{ status: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'approve_proposals',
      approvals: [{ proposal_id: l1Prop.data.proposal_id, review_digest: byId.get(l1Prop.data.proposal_id)! }],
      idempotency_key: 'locked-approve-l1-ok',
    });
    expect(okPureL1.isError).toBe(false);
    expect(okPureL1.data.status).toBe('GOVERNANCE_APPLIED');

    const failMixed = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'approve_proposals',
      approvals: [
        { proposal_id: l1Prop2.data.proposal_id, review_digest: byId.get(l1Prop2.data.proposal_id)! },
        { proposal_id: l2Prop.data.proposal_id, review_digest: byId.get(l2Prop.data.proposal_id)! },
      ],
      idempotency_key: 'locked-approve-mix-fail',
    });
    expect(failMixed.isError).toBe(true);
    expect(failMixed.data.code).toBe('ERR_VAULT_LOCKED');
    expect(h.engine.controlDb.getProposal(l1Prop2.data.proposal_id)?.status).toBe('PENDING');
    expect(h.engine.controlDb.getProposal(l2Prop.data.proposal_id)?.status).toBe('PENDING');
  });
});
