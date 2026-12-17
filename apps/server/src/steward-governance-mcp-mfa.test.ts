import { FkbCoreEngine } from '@fkb/core';
import { generateAuthSecretKeyHex } from '@fkb/crypto';
import { generateUlid } from '@fkb/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPublicApp } from './index.js';
import {
  callMcpTool,
  createStewardHarness,
  makeAdminCtx,
  makeTestFrontmatter,
  readAuditMonth,
  scanDirForPlaintextStrings,
  STEWARD_TEST_PASS,
  type StewardTestHarness,
} from './steward-test-helpers.js';

describe('FKB v1.8 Steward Governance — Mode B MFA, /mcp L3, Conflict Pre-Check & Quota', () => {
  let h: StewardTestHarness;

  beforeEach(async () => {
    h = await createStewardHarness();
    await h.keyring.unlock(STEWARD_TEST_PASS);
  });

  afterEach(() => {
    h.cleanup();
  });

  it('1. End-to-end /mcp L3 detection (not -32602), Mode B batch tickets, replay, rate-limit isolation & INV-03 zero leak', async () => {
    const l3Cases: Array<{ tool: string; args: Record<string, unknown> }> = [
      {
        tool: 'request_access',
        args: { action: 'approve', ticket_ids: [generateUlid()], totp: 'fkb_rec_ABCDEF1234567890', idempotency_key: 'l3-totp-1' },
      },
      {
        tool: 'propose',
        args: {
          action: 'update_decision_execution',
          target_id: generateUlid(),
          execution_status: 'validated',
          validation_scope: { environment: `AGE-SECRET-KEY-1${'Q'.repeat(58)}`, coverage: 'unit' },
          idempotency_key: 'l3-valscope-1',
        },
      },
      {
        tool: 'propose',
        args: { action: 'reject_proposals', proposal_ids: [generateUlid()], reason: '包含身份证 11010519491231002X', idempotency_key: 'l3-reason-1' },
      },
      {
        tool: 'request_access',
        args: { action: 'request', mode: 'consume', target_ids: [generateUlid()], intent: '查卡号 4111 1111 1111 1111', idempotency_key: 'l3-intent-1' },
      },
    ];
    for (const tc of l3Cases) {
      const res = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.arbiter, tc.tool, tc.args);
      expect(res.rpcError).toBeUndefined();
      expect(res.isError).toBe(true);
      expect(res.data.code).toBe('ERR_L3_RAW_FORBIDDEN');
    }

    const l2Id = generateUlid();
    const l2p = await h.engine.propose(makeAdminCtx({ can_curate: true, can_arbitrate: true, can_read_l2: true }), {
      action: 'create',
      frontmatter: makeTestFrontmatter({ id: l2Id, sensitivity: 'L2', stub_title: '家庭保险单号' }),
      body: '保单号 INS-2026-8899',
      change_summary: '建L2保险',
      source_capture_ids: [],
      idempotency_key: 'seed-ins-l2',
    });
    if (l2p.status === 'QUEUED') {
      await h.engine.approveProposal(l2p.proposal_id, { userId: 'u_admin', verifiedSession: true });
    }

    // Legacy request_access omitting action replays identically (INV-09)
    const t1 = await callMcpTool<{ ticket_id: string }>(h.publicApp, h.tokens.daily, 'request_access', {
      mode: 'consume',
      target_ids: [l2Id],
      intent: '查保单1',
      idempotency_key: 'legacy-req-1',
    });
    const t1Replay = await callMcpTool<{ ticket_id: string }>(h.publicApp, h.tokens.daily, 'request_access', {
      action: 'request',
      mode: 'consume',
      target_ids: [l2Id],
      intent: '查保单1',
      idempotency_key: 'legacy-req-1',
    });
    expect(t1Replay.data.ticket_id).toBe(t1.data.ticket_id);

    const t2 = await callMcpTool<{ ticket_id: string }>(h.publicApp, h.tokens.daily, 'request_access', {
      mode: 'consume',
      target_ids: [l2Id],
      intent: '查保单2',
      idempotency_key: 'legacy-req-2',
    });

    // Missing totp -> ERR_MFA_REQUIRED
    const noTotp = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.arbiter, 'request_access', {
      action: 'approve',
      ticket_ids: [t1.data.ticket_id, t2.data.ticket_id],
      ttl_minutes: 1440,
      max_reads: 50,
      idempotency_key: 'modeb-nototp',
    });
    expect(noTotp.data.code).toBe('ERR_MFA_REQUIRED');

    // Valid Mode B batch approve + idempotent replay without totp
    const code1 = h.totp(0);
    const okApprove = await callMcpTool<{ status: string; tickets: Array<{ max_reads?: number }> }>(
      h.publicApp,
      h.tokens.arbiter,
      'request_access',
      {
        action: 'approve',
        ticket_ids: [t1.data.ticket_id, t2.data.ticket_id],
        totp: code1,
        ttl_minutes: 1440,
        max_reads: 50,
        idempotency_key: 'modeb-ok-batch',
      },
    );
    expect(okApprove.data.status).toBe('TICKETS_UPDATED');
    expect(okApprove.data.tickets).toHaveLength(2);
    expect(okApprove.data.tickets[0]!.max_reads).toBe(50);

    const replayApprove = await callMcpTool<{ status: string }>(h.publicApp, h.tokens.arbiter, 'request_access', {
      action: 'approve',
      ticket_ids: [t1.data.ticket_id, t2.data.ticket_id],
      ttl_minutes: 1440,
      max_reads: 50,
      idempotency_key: 'modeb-ok-batch',
    });
    expect(replayApprove.data.status).toBe('TICKETS_UPDATED');

    // Reused step -> ERR_MFA_INVALID { reason: 'reused_step' }
    const t3 = await callMcpTool<{ ticket_id: string }>(h.publicApp, h.tokens.daily, 'request_access', {
      mode: 'consume',
      target_ids: [l2Id],
      intent: '查保单3',
      idempotency_key: 'legacy-req-3',
    });
    const reused = await callMcpTool<{ code: string; details?: { reason?: string } }>(
      h.publicApp,
      h.tokens.arbiter,
      'request_access',
      { action: 'approve', ticket_ids: [t3.data.ticket_id], totp: code1, idempotency_key: 'modeb-reused' },
    );
    expect(reused.data).toMatchObject({ code: 'ERR_MFA_INVALID', details: { reason: 'reused_step' } });

    // 5 wrong attempts -> ERR_MFA_RATE_LIMITED, does NOT block :8788 Web login
    for (let i = 0; i < 5; i++) {
      const bad = await callMcpTool<{ code: string; details?: { banned_until?: string } }>(
        h.publicApp,
        h.tokens.arbiter,
        'request_access',
        { action: 'approve', ticket_ids: [t3.data.ticket_id], totp: '000000', idempotency_key: `modeb-bad-${i}` },
      );
      if (i < 4) expect(bad.data.code).toBe('ERR_MFA_INVALID');
      else {
        expect(bad.data.code).toBe('ERR_MFA_RATE_LIMITED');
        expect(bad.data.details?.banned_until).toBeTruthy();
      }
    }
    const webLogin = await h.adminApp.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: 'u_admin', passphrase: h.adminPassphrase }),
    });
    expect(webLogin.status).toBe(200);

    // INV-03 zero disk leak on reject_proposals.reason, request_access(deny).reason, and TOTP code
    const secretRejectReason = 'REJECT_L2_SECRET_AMOUNT_98765';
    const secretDenyReason = 'DENY_L2_SECRET_DIAGNOSIS_54321';
    const propToReject = await callMcpTool<{ proposal_id: string }>(h.publicApp, h.tokens.member, 'propose', {
      action: 'create',
      frontmatter: makeTestFrontmatter({ stub_title: '待驳回提案', importance: 'high' }, { userId: 'u_member_01', clientId: 'c_member_wb' }),
      body: '待驳回内容',
      change_summary: '待驳回',
      source_capture_ids: [],
      idempotency_key: 'prop-to-reject',
    });
    await callMcpTool(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'reject_proposals',
      proposal_ids: [propToReject.data.proposal_id],
      reason: secretRejectReason,
      idempotency_key: 'rej-secret-1',
    });
    await callMcpTool(h.publicApp, h.tokens.arbiter, 'request_access', {
      action: 'deny',
      ticket_ids: [t3.data.ticket_id],
      reason: secretDenyReason,
      idempotency_key: 'deny-secret-1',
    });

    h.engine.controlDb.db.pragma('wal_checkpoint(TRUNCATE)');
    h.engine.indexDb.db.pragma('wal_checkpoint(TRUNCATE)');
    expect(scanDirForPlaintextStrings(h.sandboxDir, [secretRejectReason, secretDenyReason, code1])).toEqual([]);
    const monthAudits = readAuditMonth(h.engine, '2026-12');
    expect(monthAudits.some((a) => a.action === 'PROPOSAL_REJECTED' && Boolean(a.sealed_detail))).toBe(true);
    expect(monthAudits.some((a) => a.action === 'TICKET_DENIED')).toBe(true);
  });

  it('2. Intra-batch write-set / observation ancestor conflict & stale base_version reject BEFORE burning TOTP', async () => {
    const arbCtx = makeAdminCtx({ can_curate: true, can_arbitrate: true, can_read_l2: true });
    // Seed an L2 entry (for Mode B deprecate) and an L1 fact + observation referencing it
    const l2Id = generateUlid();
    const qL2 = await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({ id: l2Id, sensitivity: 'L2', stub_title: '冲突测L2' }),
      body: 'L2密文',
      change_summary: '建L2',
      source_capture_ids: [],
      idempotency_key: 'conf-l2',
    });
    if (qL2.status === 'QUEUED') await h.engine.approveProposal(qL2.proposal_id, { userId: 'u_admin', verifiedSession: true });

    const factId = generateUlid();
    await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({ id: factId, stub_title: '冲突测源事实' }),
      body: '源事实v1',
      change_summary: '建源事实',
      source_capture_ids: [],
      idempotency_key: 'conf-fact',
    });
    const factRev = (await h.engine.get(arbCtx, { ids: [factId] })).items[0]!.revision!;

    // Queue 2 proposals targeting the SAME L2 entry (overlapping write-set)
    const depA = await callMcpTool<{ proposal_id: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'deprecate',
      target_id: l2Id,
      base_version: 1,
      frontmatter: makeTestFrontmatter({ id: l2Id, version: 2, stage: 'deprecated', sensitivity: 'L2', stub_title: '作废A' }),
      body: 'L2密文',
      change_summary: '作废A',
      source_capture_ids: [],
      idempotency_key: 'conf-dep-a',
    });
    const editB = await callMcpTool<{ proposal_id: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'supersede',
      target_id: l2Id,
      base_version: 1,
      frontmatter: makeTestFrontmatter({ id: l2Id, version: 2, sensitivity: 'L2', stub_title: '修改B' }),
      body: 'L2密文v2',
      change_summary: '修改B',
      source_capture_ids: [],
      idempotency_key: 'conf-edit-b',
    });

    // Queue an observation referencing factId + a proposal superseding factId (observation ancestor conflict)
    const obsP = await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({
        stub_title: '观察依赖冲突',
        importance: 'high',
        knowledge_kind: 'observation',
        confidence: 'inferred',
        evidence: [{ ...factRev, role: 'supports' }],
      }),
      body: '观察正文',
      change_summary: '观察',
      source_capture_ids: [],
      idempotency_key: 'conf-obs',
    });
    const factEditP = await callMcpTool<{ proposal_id: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'supersede',
      target_id: factId,
      base_version: 1,
      frontmatter: makeTestFrontmatter({ id: factId, version: 2, importance: 'high', stub_title: '改源事实' }),
      body: '源事实v2',
      change_summary: '改源事实',
      source_capture_ids: [],
      idempotency_key: 'conf-fact-edit',
    });
    const allIds = [
      depA.data.proposal_id,
      editB.data.proposal_id,
      obsP.status === 'QUEUED' ? obsP.proposal_id : '',
      factEditP.data.proposal_id,
    ];
    const prev = await callMcpTool<{ proposals: Array<{ proposal_id: string; review_digest: string }> }>(
      h.publicApp,
      h.tokens.arbiter,
      'get',
      { proposal_ids: allIds },
    );
    const dig = new Map(prev.data.proposals.map((p) => [p.proposal_id, p.review_digest]));
    const freshCode = h.totp(0);

    // 1) Overlapping write-set fails with 409 without burning freshCode
    const overlapRes = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'approve_proposals',
      approvals: [
        { proposal_id: depA.data.proposal_id, review_digest: dig.get(depA.data.proposal_id)! },
        { proposal_id: editB.data.proposal_id, review_digest: dig.get(editB.data.proposal_id)! },
      ],
      totp: freshCode,
      idempotency_key: 'conf-overlap-1',
    });
    expect(overlapRes.data.code).toBe('ERR_OPTIMISTIC_LOCK_CONFLICT');

    // 2) Observation ancestor conflict fails with 409 without burning freshCode
    const obsConfRes = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'approve_proposals',
      approvals: [
        { proposal_id: depA.data.proposal_id, review_digest: dig.get(depA.data.proposal_id)! },
        { proposal_id: allIds[2]!, review_digest: dig.get(allIds[2]!)! },
        { proposal_id: factEditP.data.proposal_id, review_digest: dig.get(factEditP.data.proposal_id)! },
      ],
      totp: freshCode,
      idempotency_key: 'conf-obs-1',
    });
    expect(obsConfRes.data.code).toBe('ERR_OPTIMISTIC_LOCK_CONFLICT');

    // 3) Stale base_version on factEditP (update factId to v2 first) rejects before burning freshCode
    await h.engine.propose(arbCtx, {
      action: 'supersede',
      target_id: factId,
      base_version: 1,
      frontmatter: makeTestFrontmatter({ id: factId, version: 2, stub_title: '并发推进到v2' }),
      body: '并发v2',
      change_summary: '并发v2',
      source_capture_ids: [],
      idempotency_key: 'conf-fact-bump',
    });
    const staleRes = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'approve_proposals',
      approvals: [
        { proposal_id: depA.data.proposal_id, review_digest: dig.get(depA.data.proposal_id)! },
        { proposal_id: factEditP.data.proposal_id, review_digest: dig.get(factEditP.data.proposal_id)! },
      ],
      totp: freshCode,
      idempotency_key: 'conf-stale-1',
    });
    expect(staleRes.data.code).toBe('ERR_OPTIMISTIC_LOCK_CONFLICT');

    // Proof that freshCode was NEVER burned: single valid Mode B approval with same freshCode succeeds!
    const okAfterRejects = await callMcpTool<{ status: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'approve_proposals',
      approvals: [{ proposal_id: depA.data.proposal_id, review_digest: dig.get(depA.data.proposal_id)! }],
      totp: freshCode,
      idempotency_key: 'conf-valid-after',
    });
    expect(okAfterRejects.isError).toBe(false);
    expect(okAfterRejects.data.status).toBe('GOVERNANCE_APPLIED');
  });

  it('3. Mode B mfa_not_bound, auth_key_unavailable, deleted-target PENDING ticket & daily write quota exemptions', async () => {
    const arbCtx = makeAdminCtx({ can_curate: true, can_arbitrate: true, can_read_l2: true });
    const delL2Id = generateUlid();
    const qDel = await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({ id: delL2Id, sensitivity: 'L2', stub_title: '将被删除的L2' }),
      body: '待删L2',
      change_summary: '建待删L2',
      source_capture_ids: [],
      idempotency_key: 'seed-del-l2',
    });
    if (qDel.status === 'QUEUED') await h.engine.approveProposal(qDel.proposal_id, { userId: 'u_admin', verifiedSession: true });

    const delTick = await callMcpTool<{ ticket_id: string }>(h.publicApp, h.tokens.daily, 'request_access', {
      mode: 'consume',
      target_ids: [delL2Id],
      intent: '查待删L2',
      idempotency_key: 'del-tick-1',
    });
    h.engine.adminDeleteEntry(delL2Id, 'u_admin');

    // Deleted-target PENDING ticket: narrow coding cred -> ERR_SPACE_FORBIDDEN; full arbiter approve -> ERR_NOT_FOUND; deny -> OK
    const codingDenyDel = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.coding, 'request_access', {
      action: 'deny',
      ticket_ids: [delTick.data.ticket_id],
      idempotency_key: 'coding-del-deny',
    });
    expect(codingDenyDel.data.code).toBe('ERR_SPACE_FORBIDDEN');

    const arbApproveDel = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.arbiter, 'request_access', {
      action: 'approve',
      ticket_ids: [delTick.data.ticket_id],
      totp: h.totp(0),
      idempotency_key: 'arb-del-approve',
    });
    expect(arbApproveDel.data.code).toBe('ERR_NOT_FOUND');

    const arbDenyDel = await callMcpTool<{ status: string }>(h.publicApp, h.tokens.arbiter, 'request_access', {
      action: 'deny',
      ticket_ids: [delTick.data.ticket_id],
      idempotency_key: 'arb-del-deny',
    });
    expect(arbDenyDel.isError).toBe(false);
    expect(arbDenyDel.data.status).toBe('TICKETS_UPDATED');

    // Seed another live L2 ticket for mfa_not_bound & auth_key_unavailable checks
    const liveL2Id = generateUlid();
    const qLive = await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({ id: liveL2Id, sensitivity: 'L2', stub_title: 'MFA故障测L2' }),
      body: '密文',
      change_summary: '建L2',
      source_capture_ids: [],
      idempotency_key: 'seed-mfa-l2',
    });
    if (qLive.status === 'QUEUED') await h.engine.approveProposal(qLive.proposal_id, { userId: 'u_admin', verifiedSession: true });
    const liveTick = await callMcpTool<{ ticket_id: string }>(h.publicApp, h.tokens.daily, 'request_access', {
      mode: 'consume',
      target_ids: [liveL2Id],
      intent: '查活L2',
      idempotency_key: 'live-tick-1',
    });

    // mfa_not_bound: active admin without confirmed TOTP (keep a backup effective admin so system isn't DR restricted)
    h.engine.controlDb.db.prepare(
      `INSERT INTO users (user_id, display_name, role, allowed_workspaces_json, l2_arbiter_user_id, status, created_at, admin_password_hash, web_state, totp_secret_enc, totp_binding_id, totp_confirmed_at, mfa_ever_bound)
       VALUES ('u_admin_bk2', 'Backup', 'admin', '["coding"]', 'u_admin_bk2', 'ACTIVE', '2026-12-17T00:00:00Z', 'h', 'ACTIVE', 'enc', 'b_bk2', '2026-12-17T00:00:00Z', 1)`,
    ).run();
    const origBind = h.engine.controlDb.getUser('u_admin')!.totp_binding_id;
    h.engine.controlDb.db.prepare("UPDATE users SET totp_binding_id = NULL WHERE user_id = 'u_admin'").run();
    const notBound = await callMcpTool<{ code: string; details?: { reason?: string } }>(
      h.publicApp,
      h.tokens.arbiter,
      'request_access',
      { action: 'approve', ticket_ids: [liveTick.data.ticket_id], totp: '123456', idempotency_key: 'mfa-not-bound-1' },
    );
    expect(notBound.data).toMatchObject({ code: 'ERR_MFA_INVALID', details: { reason: 'mfa_not_bound' } });
    h.engine.controlDb.db.prepare("UPDATE users SET totp_binding_id = ? WHERE user_id = 'u_admin'").run(origBind);

    // auth_key_unavailable: open engine with wrong authSecretKey -> ERR_UNAUTHORIZED { reason: 'auth_key_unavailable' } without rate limit increment
    const badKeyEngine = new FkbCoreEngine({
      dataDir: h.sandboxDir,
      keyring: h.keyring,
      authKey: { authSecretKey: generateAuthSecretKeyHex() },
      now: () => new Date(h.nowMs()),
    });
    try {
      const badKeyApp = createPublicApp({ engine: badKeyEngine });
      const badKeyRes = await callMcpTool<{ code: string; details?: { reason?: string } }>(
        badKeyApp,
        h.tokens.arbiter,
        'request_access',
        { action: 'approve', ticket_ids: [liveTick.data.ticket_id], totp: h.totp(0), idempotency_key: 'bad-key-1' },
      );
      expect(badKeyRes.data).toMatchObject({ code: 'ERR_UNAUTHORIZED', details: { reason: 'auth_key_unavailable' } });
    } finally {
      badKeyEngine.close();
    }

    // Daily write quota = 1: first capture counts once, replay counts 0, second new key blocked, deny exempt
    const quotaToken = h.issueCred({
      clientId: 'c_quota_one',
      userId: 'u_admin',
      label: 'Quota One',
      audiences: ['private', 'family', 'workspace'],
      canArbitrate: true,
      dailyWriteQuota: 1,
    });
    expect((await callMcpTool(h.publicApp, quotaToken, 'capture', { content: '第一条', domain: 'home', kind: 'note', idempotency_key: 'q1-1' })).isError).toBe(false);
    expect((await callMcpTool(h.publicApp, quotaToken, 'capture', { content: '第一条', domain: 'home', kind: 'note', idempotency_key: 'q1-1' })).isError).toBe(false);
    expect((await callMcpTool<{ code: string }>(h.publicApp, quotaToken, 'capture', { content: '第二条', domain: 'home', kind: 'note', idempotency_key: 'q1-2' })).data.code).toBe('ERR_QUOTA_EXCEEDED');
    expect((await callMcpTool(h.publicApp, quotaToken, 'request_access', { action: 'deny', ticket_ids: [liveTick.data.ticket_id], idempotency_key: 'q1-deny' })).isError).toBe(false);
  });
});
