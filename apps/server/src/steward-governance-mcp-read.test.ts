import { UNAUTHORIZED_SPACE_MASKED_TITLE } from '@fkb/core';
import { ContextOutputSchema, MCP_TOOL_NAMES } from '@fkb/schema';
import { generateUlid } from '@fkb/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  callMcpTool,
  createStewardHarness,
  makeAdminCtx,
  makeTestFrontmatter,
  readAuditMonth,
  STEWARD_TEST_PASS,
  type StewardTestHarness,
} from './steward-test-helpers.js';

describe('FKB v1.8 Steward Governance — MCP Read, Resident L2, Queue Pagination & Preview', () => {
  let h: StewardTestHarness;

  beforeEach(async () => {
    h = await createStewardHarness();
  });

  afterEach(() => {
    h.cleanup();
  });

  it('1. Resident L2 read, mixed-space fail-before-decrypt, L2 todo restore, observation block & DR_UNVERIFIED gates', async () => {
    await h.keyring.unlock(STEWARD_TEST_PASS);
    const entityId = generateUlid();
    const famL2Id = generateUlid();
    const privL2Id = generateUlid();
    const todoL2Id = generateUlid();
    const arbCtx = makeAdminCtx({ can_curate: true, can_arbitrate: true, can_read_l2: true });

    await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({ id: entityId, type: 'entity', stub_title: '家庭药箱' }),
      body: '家庭药箱实体说明',
      change_summary: '建药箱实体',
      source_capture_ids: [],
      idempotency_key: 'seed-ent-1',
    });

    const famL2Prop = await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({ id: famL2Id, sensitivity: 'L2', stub_title: '布洛芬剂量档案', relations: [{ rel: 'belongs_to', target_id: entityId }] }),
      body: '体重 18kg 每次 6ml 间隔 6 小时',
      change_summary: '新建家庭L2药剂档案',
      source_capture_ids: [],
      idempotency_key: 'seed-faml2-1',
    });
    if (famL2Prop.status === 'QUEUED') await h.engine.approveProposal(famL2Prop.proposal_id, { userId: 'u_admin', verifiedSession: true });

    // Seed L2 todo so get(proposal_ids) verifies ciphertext stub_title/tags/ext restoration on current_target
    const todoL2Prop = await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({
        id: todoL2Id,
        type: 'todo',
        sensitivity: 'L2',
        stub_title: '带娃复查过敏源明细',
        tags: ['medical', 'urgent'],
        ext: { status: 'todo', quadrant: 'q1', priority: 'high' },
      }),
      body: '携带医保卡与既往检查单',
      change_summary: '建L2待办',
      source_capture_ids: [],
      idempotency_key: 'seed-todol2-1',
    });
    if (todoL2Prop.status === 'QUEUED') await h.engine.approveProposal(todoL2Prop.proposal_id, { userId: 'u_admin', verifiedSession: true });

    // Seed member private L2 entry + workspace:coding L2 entry
    const memL2Prop = await callMcpTool<{ proposal_id: string }>(h.publicApp, h.tokens.member, 'propose', {
      action: 'create',
      frontmatter: makeTestFrontmatter(
        { id: privL2Id, sensitivity: 'L2', audience: 'private', owner_id: 'u_member_01', stub_title: '成员私密体检报告' },
        { userId: 'u_member_01', clientId: 'c_member_wb' },
      ),
      body: '成员个人私有医疗备注 421',
      change_summary: '成员私有L2',
      source_capture_ids: [],
      idempotency_key: 'seed-meml2-1',
    });
    await h.engine.approveProposal(memL2Prop.data.proposal_id);

    // 1/1/1 unlocked: resident read of family L2 + entity slice L2 neighbor
    const resRead = await callMcpTool<{
      items: Array<{ id: string; body: string | null; locked_l2: boolean; slice_entries?: Array<{ id: string; body: string | null }> }>;
    }>(h.publicApp, h.tokens.arbiter, 'get', { ids: [entityId, famL2Id] });
    expect(resRead.isError).toBe(false);
    expect(resRead.data.items.find((i) => i.id === famL2Id)?.body).toContain('6ml');
    expect(resRead.data.items.find((i) => i.id === entityId)?.slice_entries?.some((s) => s.id === famL2Id && s.body?.includes('6ml'))).toBe(true);
    expect(readAuditMonth(h.engine, '2026-12').some((a) => a.action === 'STEWARD_L2_READ' && a.target_ids.includes(famL2Id))).toBe(true);

    // Mixed-space get(ids): credential with can_read_l2=1 but workspace_whitelist=['coding'] requesting [codingL2, famL2]
    // fails with ERR_L2_TICKET_REQUIRED listing ONLY unauthorized L2 ID before any decrypt audit
    const wsL2Id = generateUlid();
    const wsL2Prop = await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({ id: wsL2Id, audience: 'workspace', domain: 'coding', sensitivity: 'L2', stub_title: '编码L2密钥台账' }),
      body: '编码环境脱敏说明',
      change_summary: '建编码L2',
      source_capture_ids: [],
      idempotency_key: 'seed-wsl2-1',
    });
    if (wsL2Prop.status === 'QUEUED') await h.engine.approveProposal(wsL2Prop.proposal_id, { userId: 'u_admin', verifiedSession: true });
    const famAndWsNarrowTok = h.issueCred({
      clientId: 'c_admin_mix_l2',
      userId: 'u_admin',
      label: 'Mix Narrow L2',
      audiences: ['family', 'workspace'],
      workspaceWhitelist: ['coding'],
      canReadL2: true,
    });
    // Temporarily clear u_admin totp_confirmed_at (with backup admin so system stays unrestricted) to exercise
    // canAccessSpace=true & canResidentReadL2Space=false -> ERR_L2_TICKET_REQUIRED before any decrypt audit
    const beforeAuditCount = readAuditMonth(h.engine, '2026-12').filter(
      (a) => a.action === 'STEWARD_L2_READ' && a.actor_client_id === 'c_admin_mix_l2',
    ).length;
    h.engine.controlDb.db.prepare(
      `INSERT INTO users (user_id, display_name, role, allowed_workspaces_json, l2_arbiter_user_id, status, created_at, admin_password_hash, web_state, totp_secret_enc, totp_binding_id, totp_confirmed_at, mfa_ever_bound)
       VALUES ('u_admin_backup', 'Backup', 'admin', '["coding"]', 'u_admin_backup', 'ACTIVE', '2026-12-17T00:00:00Z', 'h', 'ACTIVE', 'enc', 'b_bk', '2026-12-17T00:00:00Z', 1)`,
    ).run();
    const origTotpConf = h.engine.controlDb.getUser('u_admin')!.totp_confirmed_at;
    h.engine.controlDb.db.prepare("UPDATE users SET totp_confirmed_at = NULL WHERE user_id = 'u_admin'").run();
    const mixedFail = await callMcpTool<{ code: string; details?: { target_ids?: string[] } }>(
      h.publicApp, famAndWsNarrowTok, 'get', { ids: [entityId, famL2Id] },
    );
    expect(mixedFail.isError).toBe(true);
    expect(mixedFail.data.code).toBe('ERR_L2_TICKET_REQUIRED');
    expect(mixedFail.data.details?.target_ids).toEqual([famL2Id]);
    expect(
      readAuditMonth(h.engine, '2026-12').filter((a) => a.action === 'STEWARD_L2_READ' && a.actor_client_id === 'c_admin_mix_l2').length,
    ).toBe(beforeAuditCount);
    h.engine.controlDb.db.prepare("UPDATE users SET totp_confirmed_at = ? WHERE user_id = 'u_admin'").run(origTotpConf);
    h.engine.controlDb.db.prepare("DELETE FROM users WHERE user_id = 'u_admin_backup'").run();

    // L2 todo edit proposal preview restores ciphertext stub_title/tags/ext on current_target
    const editTodoL2 = await callMcpTool<{ status: string; proposal_id: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'supersede',
      target_id: todoL2Id,
      base_version: 1,
      frontmatter: makeTestFrontmatter({
        id: todoL2Id,
        version: 2,
        type: 'todo',
        sensitivity: 'L2',
        stub_title: '带娃复查过敏源明细（已预约）',
        tags: ['medical'],
        ext: { status: 'doing', quadrant: 'q1', priority: 'high' },
      }),
      body: '周六上午 9 点门诊',
      change_summary: '更新L2待办状态',
      source_capture_ids: [],
      idempotency_key: 'arb-edit-todol2-1',
    });
    expect(editTodoL2.isError).toBe(false);
    const prevTodoL2 = await callMcpTool<{
      proposals: Array<{
        locked_l2: boolean;
        review_digest: string | null;
        current_target: { frontmatter: { stub_title: string; tags?: string[]; ext?: Record<string, unknown> }; body: string | null } | null;
      }>;
    }>(h.publicApp, h.tokens.arbiter, 'get', { proposal_ids: [editTodoL2.data.proposal_id] });
    expect(prevTodoL2.data.proposals[0]!.locked_l2).toBe(false);
    expect(prevTodoL2.data.proposals[0]!.review_digest).toMatch(/^[a-f0-9]{16}$/);
    expect(prevTodoL2.data.proposals[0]!.current_target?.frontmatter.stub_title).toBe('带娃复查过敏源明细');
    expect(prevTodoL2.data.proposals[0]!.current_target?.frontmatter.tags).toEqual(['medical', 'urgent']);
    expect(prevTodoL2.data.proposals[0]!.current_target?.frontmatter.ext).toMatchObject({ status: 'todo', quadrant: 'q1' });
    expect(prevTodoL2.data.proposals[0]!.current_target?.body).toContain('医保卡');
    expect(
      readAuditMonth(h.engine, '2026-12').some(
        (a) =>
          a.action === 'PROPOSAL_L2_PREVIEWED' &&
          a.target_ids.includes(editTodoL2.data.proposal_id) &&
          a.target_ids.includes(todoL2Id),
      ),
    ).toBe(true);

    // 1/1/0 (can_read_l2=false) cannot preview L2 plaintext or approve L2 proposal
    const noL2Prev = await callMcpTool<{ proposals: Array<{ locked_l2: boolean; review_digest: string | null }> }>(
      h.publicApp,
      h.tokens.arbiterNoL2,
      'get',
      { proposal_ids: [editTodoL2.data.proposal_id] },
    );
    expect(noL2Prev.data.proposals[0]).toMatchObject({ locked_l2: true, review_digest: null });
    const noL2Approve = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.arbiterNoL2, 'propose', {
      action: 'approve_proposals',
      approvals: [{ proposal_id: editTodoL2.data.proposal_id, review_digest: prevTodoL2.data.proposals[0]!.review_digest }],
      idempotency_key: 'nol2-bad-approve',
    });
    expect(noL2Approve.data.code).toBe('ERR_SPACE_FORBIDDEN');

    // Observation ancestor deleted -> pending proposal referencing blocked observation disappears into missing_proposal_ids
    const srcFactId = generateUlid();
    await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({ id: srcFactId, stub_title: '观察源事实' }),
      body: '源事实内容',
      change_summary: '建源事实',
      source_capture_ids: [],
      idempotency_key: 'seed-obs-src',
    });
    const srcGot = await h.engine.get(arbCtx, { ids: [srcFactId] });
    const srcRev = srcGot.items[0]!.revision!;
    const obsProp = await h.engine.propose(arbCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({
        stub_title: '归纳观察提案',
        importance: 'high',
        knowledge_kind: 'observation',
        confidence: 'inferred',
        evidence: [{ ...srcRev, role: 'supports' }],
      }),
      body: '基于源事实归纳的观察',
      change_summary: '提交观察提案',
      source_capture_ids: [],
      idempotency_key: 'seed-obs-prop',
    });
    expect(obsProp.status).toBe('QUEUED');
    h.engine.adminDeleteEntry(srcFactId, 'u_admin');
    const obsBlocked = await callMcpTool<{ proposals: unknown[]; missing_proposal_ids: string[] }>(
      h.publicApp,
      h.tokens.arbiter,
      'get',
      { proposal_ids: [obsProp.status === 'QUEUED' ? obsProp.proposal_id : ''] },
    );
    expect(obsBlocked.data.proposals).toEqual([]);
    expect(obsBlocked.data.missing_proposal_ids).toEqual([obsProp.status === 'QUEUED' ? obsProp.proposal_id : '']);

    // LOCKED state: direct L2 returns locked_l2:true without blocking L1, slice omits L2, edit existing L2 -> ERR_VAULT_LOCKED
    h.keyring.lock();
    const lockedRead = await callMcpTool<{
      items: Array<{ id: string; body: string | null; locked_l2: boolean; slice_entries?: Array<{ id: string }> }>;
    }>(h.publicApp, h.tokens.arbiter, 'get', { ids: [entityId, famL2Id] });
    expect(lockedRead.data.items.find((i) => i.id === famL2Id)).toMatchObject({ body: null, locked_l2: true });
    expect(lockedRead.data.items.find((i) => i.id === entityId)?.slice_entries?.some((s) => s.id === famL2Id)).toBeFalsy();

    const lockedEditL2 = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'supersede',
      target_id: famL2Id,
      base_version: 1,
      frontmatter: makeTestFrontmatter({ id: famL2Id, version: 2, sensitivity: 'L2', stub_title: '锁态改L2' }),
      body: '锁态改写',
      change_summary: '锁态改L2',
      source_capture_ids: [],
      idempotency_key: 'locked-edit-l2',
    });
    expect(lockedEditL2.data.code).toBe('ERR_VAULT_LOCKED');

    // DR_UNVERIFIED / management_restricted: L2 get, L2 proposal preview & governance write -> ERR_UNAUTHORIZED,
    // L1 proposal preview -> review_digest: null, L1 entity -> succeeds omitting L2 neighbor
    await h.keyring.unlock(STEWARD_TEST_PASS);
    const l1HighProp = await callMcpTool<{ proposal_id: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'create',
      frontmatter: makeTestFrontmatter({ stub_title: 'L1高重要提案', importance: 'high' }),
      body: 'L1提案正文',
      change_summary: 'L1提案',
      source_capture_ids: [],
      idempotency_key: 'seed-l1-high-dr',
    });
    h.engine.controlDb.db.prepare("UPDATE users SET web_state = 'DR_UNVERIFIED' WHERE user_id = 'u_admin'").run();

    const drL2Get = await callMcpTool<{ code: string; details?: { reason?: string } }>(h.publicApp, h.tokens.arbiter, 'get', { ids: [famL2Id] });
    expect(drL2Get.data).toMatchObject({ code: 'ERR_UNAUTHORIZED', details: { reason: 'management_restricted' } });

    const drL2Prop = await callMcpTool<{ code: string; details?: { reason?: string } }>(h.publicApp, h.tokens.arbiter, 'get', { proposal_ids: [editTodoL2.data.proposal_id] });
    expect(drL2Prop.data).toMatchObject({ code: 'ERR_UNAUTHORIZED', details: { reason: 'management_restricted' } });

    const drL1Prop = await callMcpTool<{ proposals: Array<{ review_digest: string | null }> }>(h.publicApp, h.tokens.arbiter, 'get', { proposal_ids: [l1HighProp.data.proposal_id] });
    expect(drL1Prop.isError).toBe(false);
    expect(drL1Prop.data.proposals[0]!.review_digest).toBeNull();

    const drGovWrite = await callMcpTool<{ code: string; details?: { reason?: string } }>(h.publicApp, h.tokens.arbiter, 'propose', { action: 'reject_proposals', proposal_ids: [l1HighProp.data.proposal_id], idempotency_key: 'dr-rej-1' });
    expect(drGovWrite.data).toMatchObject({ code: 'ERR_UNAUTHORIZED', details: { reason: 'management_restricted' } });

    const drL1Ent = await callMcpTool<{ items: Array<{ id: string; slice_entries?: Array<{ id: string }> }> }>(h.publicApp, h.tokens.arbiter, 'get', { ids: [entityId] });
    expect(drL1Ent.isError).toBe(false);
    expect(drL1Ent.data.items[0]!.slice_entries?.some((s) => s.id === famL2Id)).toBeFalsy();
    h.engine.controlDb.db.prepare("UPDATE users SET web_state = 'ACTIVE' WHERE user_id = 'u_admin'").run();

    // Ticket masking: foreign private masked as [成员私有 L2 条目]; self-ticket after credential narrowing masks unauthorized workspace (P1-02)
    const memTick = await callMcpTool<{ ticket_id: string }>(h.publicApp, h.tokens.member, 'request_access', {
      mode: 'consume', target_ids: [privL2Id], intent: '查自己的私有体检报告', idempotency_key: 'mem-priv-ticket-1',
    });
    const arbTickView = await callMcpTool<{ tickets: Array<{ target_entries: Array<{ id: string; stub_title: string; private_masked?: boolean }> }> }>(
      h.publicApp, h.tokens.arbiter, 'get', { ticket_ids: [memTick.data.ticket_id] },
    );
    expect(arbTickView.data.tickets[0]!.target_entries[0]).toMatchObject({ id: privL2Id, stub_title: '[成员私有 L2 条目]', private_masked: true });

    // Narrow self-ticket caller's workspace access -> self get(ticket_ids) masks unauthorized workspace stub_title
    const selfNarrowTok = h.issueCred({
      clientId: 'c_admin_narrow_self', userId: 'u_admin', label: 'Self Narrow', audiences: ['family', 'workspace'], workspaceWhitelist: ['coding'],
    });
    const wsTick = await callMcpTool<{ ticket_id: string }>(h.publicApp, selfNarrowTok, 'request_access', {
      mode: 'consume', target_ids: [wsL2Id], intent: '查编码L2', idempotency_key: 'self-narrow-tick-1',
    });
    h.engine.controlDb.db.prepare("UPDATE client_credentials SET workspace_whitelist_json = '[]' WHERE client_id = 'c_admin_narrow_self'").run();
    const selfTickAfterNarrow = await callMcpTool<{ tickets: Array<{ target_entries: Array<{ id: string; stub_title: string; domain: string | null; private_masked?: boolean }> }> }>(
      h.publicApp, selfNarrowTok, 'get', { ticket_ids: [wsTick.data.ticket_id] },
    );
    expect(selfTickAfterNarrow.data.tickets[0]!.target_entries[0]).toEqual({
      id: wsL2Id, stub_title: UNAUTHORIZED_SPACE_MASKED_TITLE, type: null, domain: null, audience: null, private_masked: true,
    });
  });

  it('2. Preview completeness (201-char session_ref, 281-char ext, depth-6 subtree) & proposal_view:"full"', async () => {
    const longRef = 's'.repeat(201);
    const longExt = 'e'.repeat(281);
    const deepSubtree = { l1: { l2: { l3: { l4: { l5: { l6: { leaf: 'deep-secret-val' } } } } } } };
    const truncProp = await callMcpTool<{ proposal_id: string }>(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'create',
      frontmatter: makeTestFrontmatter({
        stub_title: '深度裁剪测试提案',
        importance: 'high',
        source: { user_id: 'u_admin', client_id: 'c_admin_arbiter', session_ref: longRef, capture_ids: [] },
        ext: { note: longExt, deep: deepSubtree },
      }),
      body: '需要完整预览才能审批的正文',
      change_summary: '测试预览截断与完整视图',
      source_capture_ids: [],
      idempotency_key: 'trunc-prop-1',
    });

    const summaryView = await callMcpTool<{
      proposals: Array<{ preview_complete: boolean; review_digest: string | null; truncated_fields: string[] }>;
    }>(h.publicApp, h.tokens.arbiter, 'get', { proposal_ids: [truncProp.data.proposal_id] });
    const sp = summaryView.data.proposals[0]!;
    expect(sp.preview_complete).toBe(false);
    expect(sp.review_digest).toBeNull();
    expect(sp.truncated_fields.some((p) => p.includes('session_ref'))).toBe(true);
    expect(sp.truncated_fields.some((p) => p.includes('/ext'))).toBe(true);

    const fullView = await callMcpTool<{
      proposals: Array<{
        preview_complete: boolean;
        review_digest: string | null;
        truncated_fields: string[];
        full_fields?: Array<{ path: string; json: string }>;
      }>;
    }>(h.publicApp, h.tokens.arbiter, 'get', {
      proposal_ids: [truncProp.data.proposal_id],
      proposal_view: 'full',
    });
    const fp = fullView.data.proposals[0]!;
    expect(fp.preview_complete).toBe(true);
    expect(fp.truncated_fields).toEqual([]);
    expect(fp.review_digest).toMatch(/^[a-f0-9]{16}$/);
    expect(fp.full_fields?.some((f) => f.path === '/proposed_change/frontmatter/ext' && f.json.includes('deep-secret-val'))).toBe(true);
  });

  it('3. Context 1500-char steward_summary_omitted with redlines preserved, read-only heartbeat, queue pagination & tools/list', async () => {
    const beforeSync = h.engine.controlDb.getState('last_steward_sync_at');
    const ctxRes = await callMcpTool<Record<string, unknown>>(h.publicApp, h.tokens.arbiter, 'context', {
      include_approval_queue: true,
    });
    expect(ContextOutputSchema.safeParse(ctxRes.data).success).toBe(true);
    expect(h.engine.controlDb.getState('last_steward_sync_at')).toBe(beforeSync);

    // Seed 7 redlines (96 chars each) + 1 calibration -> unbounded > 1500, all 7 redlines fit (<= 1500), steward_summary omitted
    for (let i = 0; i < 7; i++) {
      const rlId = generateUlid();
      h.engine.indexDb.upsertEntry(
        makeTestFrontmatter({
          id: rlId,
          stub_title: `核心家庭红线${i}`,
          is_redline: true,
          redline_l1_summary: `红线规则${i}：严禁给家庭成员提供高敏过敏原食材与未核实药物剂量说明`.repeat(4).slice(0, 96),
        }),
        '红线正文',
        `sha-rl-${i}`,
      );
    }
    h.engine.indexDb.upsertEntry(
      makeTestFrontmatter({ id: generateUlid(), stub_title: '行为校准占位条目', is_calibration: true }),
      '校准摘要：用于触发 1500 字热地图裁剪边界但确保全部 7 条红线零丢弃且省略 steward_summary。'.repeat(2),
      'sha-cal-pad',
    );
    const tightCtx = await callMcpTool<{
      redlines: Array<{ id: string }>;
      steward_summary?: unknown;
      truncation?: { redlines: number; steward_summary_omitted?: boolean };
    }>(h.publicApp, h.tokens.arbiter, 'context', {});
    expect(tightCtx.isError).toBe(false);
    expect(ContextOutputSchema.safeParse(tightCtx.data).success).toBe(true);
    expect(tightCtx.data.redlines).toHaveLength(7);
    expect(tightCtx.data.truncation?.redlines ?? 0).toBe(0);
    expect(tightCtx.data.truncation?.steward_summary_omitted).toBe(true);
    expect(tightCtx.data.steward_summary).toBeUndefined();

    // Synthesize 5 tickets + 22 pending proposals -> <=3000 char pages & complete cursor traversal
    const l2Ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = generateUlid();
      l2Ids.push(id);
      h.engine.indexDb.upsertEntry(
        makeTestFrontmatter({ id, sensitivity: 'L2', stub_title: `长标题加密资产条目编号${i}-`.repeat(2) }),
        null,
        `sha-${i}`,
      );
    }
    for (let i = 0; i < 5; i++) {
      h.engine.requestAccess(makeAdminCtx({}, 'c_admin_daily'), {
        mode: 'consume',
        target_ids: l2Ids,
        intent: `长票据申请意图第${i}批需要核对多项敏感档案细节`.repeat(2),
        idempotency_key: `page-tick-${i}`,
      });
    }
    for (let i = 0; i < 22; i++) {
      await h.engine.propose(makeAdminCtx({ can_curate: true }, 'c_admin_steward'), {
        action: 'create',
        frontmatter: makeTestFrontmatter({ stub_title: `分页测试提案-${i}-` + '内容'.repeat(12), importance: 'high' }),
        body: `提案正文 ${i}`,
        change_summary: `分页测试变更摘要第${i}条说明`,
        source_capture_ids: [],
        idempotency_key: `page-prop-${i}`,
      });
    }

    const seenProposals = new Set<string>();
    const seenTickets = new Set<string>();
    let cursor: string | undefined;
    let firstCursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const res = await callMcpTool<{
        approval_queue: {
          proposals: Array<{ proposal_id: string }>;
          tickets: Array<{ ticket_id: string }>;
          truncated: boolean;
          next_cursor?: string;
        };
      }>(h.publicApp, h.tokens.arbiter, 'context', {
        include_approval_queue: true,
        ...(cursor ? { approval_cursor: cursor } : {}),
      });
      expect(ContextOutputSchema.safeParse(res.data).success).toBe(true);
      const q = res.data.approval_queue;
      expect(JSON.stringify(q).length).toBeLessThanOrEqual(3000);
      expect(q.proposals.length + q.tickets.length).toBeLessThanOrEqual(20);
      for (const p of q.proposals) {
        expect(seenProposals.has(p.proposal_id)).toBe(false);
        seenProposals.add(p.proposal_id);
      }
      for (const t of q.tickets) {
        expect(seenTickets.has(t.ticket_id)).toBe(false);
        seenTickets.add(t.ticket_id);
      }
      if (!firstCursor && q.next_cursor) firstCursor = q.next_cursor;
      if (!q.truncated) break;
      cursor = q.next_cursor;
    }
    expect(seenProposals.size).toBe(22);
    expect(seenTickets.size).toBe(5);

    // Mutate queue -> stale cursor returns ERR_OPTIMISTIC_LOCK_CONFLICT
    const firstPropId = Array.from(seenProposals)[0]!;
    await callMcpTool(h.publicApp, h.tokens.arbiter, 'propose', {
      action: 'reject_proposals',
      proposal_ids: [firstPropId],
      idempotency_key: 'mutate-queue-1',
    });
    const staleCursorRes = await callMcpTool<{ code: string }>(h.publicApp, h.tokens.arbiter, 'context', {
      include_approval_queue: true,
      approval_cursor: firstCursor,
    });
    expect(staleCursorRes.data.code).toBe('ERR_OPTIMISTIC_LOCK_CONFLICT');

    // tools/list strictly 6 tools
    const listRes = await h.publicApp.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${h.tokens.arbiter}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'tl-1', method: 'tools/list', params: {} }),
    });
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listJson.result.tools.map((t) => t.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
  });
});
