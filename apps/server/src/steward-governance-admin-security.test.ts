import { encryptTotpSecret, generateTotpCode, parseAuthSecretKey } from '@fkb/crypto';
import { generateUlid } from '@fkb/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAdminAuthCli } from './cli/admin-auth.js';
import {
  callMcpTool,
  createStewardHarness,
  makeAdminCtx,
  makeTestFrontmatter,
  readAuditMonth,
  STEWARD_TEST_PASS,
  type StewardTestHarness,
} from './steward-test-helpers.js';
import { loginAdminSession } from './test-auth-helper.js';
import { generateTotpSecret } from './totp.js';

describe('FKB v1.8 Security Regressions — :8788 P0/P1/P2 Hardening', () => {
  let h: StewardTestHarness;

  beforeEach(async () => {
    h = await createStewardHarness();
    await h.keyring.unlock(STEWARD_TEST_PASS);
  });

  afterEach(() => {
    h.cleanup();
  });

  it('P0-01: rejects invalid/XSS client_id in API & ControlDb, and renders data-confirm without inline JS interpolation', async () => {
    const xssClientId = "x');alert(1)//";
    const badRes = await h.adminApp.request('/credentials', {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: xssClientId,
        user_id: 'u_admin',
        label: 'XSS Attempt',
        allowed_audiences: ['family'],
      }),
    });
    expect(badRes.status).toBe(400);

    expect(() =>
      h.engine.controlDb.upsertClientCredential({
        client_id: xssClientId,
        user_id: 'u_admin',
        label: 'Direct Storage Bypass',
        auth_type: 'bearer',
        secret_hash: 'h_bad',
        allowed_audiences_json: '["family"]',
        workspace_whitelist_json: null,
        can_curate: 0,
        can_arbitrate: 0,
        can_read_l2: 0,
        rate_limit_rpm: 60,
        daily_write_quota: 100,
        revoked_at: null,
        created_at: new Date(h.nowMs()).toISOString(),
      }),
    ).toThrow(/Invalid client_id format/i);

    // Seed a batch with single quote in batch_id to verify governance tab also avoids inline JS string concat
    h.engine.controlDb.recordBatchCommit({
      commit_sha: 'a'.repeat(40),
      batch_id: "b');alert(2)//",
      entry_id: generateUlid(),
      previous_entry_id: null,
      client_id: 'c_admin_arbiter',
      committed_at: new Date(h.nowMs()).toISOString(),
      commit_source: 'approve',
    });

    const accessHtml = await (
      await h.adminApp.request('/?tab=access', { headers: { Cookie: h.adminCookie, Accept: 'text/html' } })
    ).text();
    expect(accessHtml).toContain('onsubmit="return confirm(this.dataset.confirm)"');
    expect(accessHtml).not.toMatch(/onsubmit="return confirm\('/);

    const govHtml = await (
      await h.adminApp.request('/?tab=governance', {
        headers: { Cookie: h.adminCookie, Accept: 'text/html' },
      })
    ).text();
    expect(govHtml).toContain('onsubmit="return confirm(this.dataset.confirm)"');
    expect(govHtml).not.toMatch(/onsubmit="return confirm\('/);
  });

  it('P0-02: :8788 member never decrypts L2; admin defers L2 preview off-tab, audits on proposals tab, and blocks cross-space merge_source', async () => {
    const memberSecretBody = '成员私有L2绝密内容_P002_MEMBER';
    const memberL2Id = generateUlid();
    const memberCtx = {
      user: {
        user_id: 'u_member_01',
        display_name: 'Partner',
        role: 'member' as const,
        allowed_workspaces: [],
        l2_arbiter_user_id: 'u_admin',
      },
      client: {
        client_id: 'c_member_wb',
        user_id: 'u_member_01',
        label: 'Member WB',
        allowed_audiences: ['private' as const, 'family' as const],
        workspace_whitelist: [] as string[],
        can_curate: false,
        can_arbitrate: false,
        can_read_l2: false,
      },
    };
    const memberProp = await h.engine.propose(memberCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter(
        {
          id: memberL2Id,
          sensitivity: 'L2',
          audience: 'private',
          owner_id: 'u_member_01',
          stub_title: '成员私有L2提案',
        },
        { userId: 'u_member_01', clientId: 'c_member_wb' },
      ),
      body: memberSecretBody,
      change_summary: '新建成员私有L2',
      idempotency_key: 'p002-member-l2',
    });
    expect(memberProp.status).toBe('QUEUED');

    const { sessionCookie: memberCookie } = await loginAdminSession(h.adminApp, {
      userId: 'u_member_01',
      passphrase: 'member-pass-2026',
    });
    const memProposalsHtml = await (
      await h.adminApp.request('/?tab=proposals', {
        headers: { Cookie: memberCookie, Accept: 'text/html' },
      })
    ).text();
    expect(memProposalsHtml).toContain('新建成员私有L2');
    expect(memProposalsHtml).not.toContain('成员私有L2提案');
    expect(memProposalsHtml).not.toContain(memberSecretBody);

    // Admin family L2 proposal: overview tab must defer decrypt (zero PROPOSAL_L2_PREVIEWED audit);
    // proposals tab decrypts and writes PROPOSAL_L2_PREVIEWED audit.
    const adminSecretBody = '家庭L2绝密正文_P002_ADMIN';
    const famL2Prop = await h.engine.propose(makeAdminCtx({ can_curate: true, can_arbitrate: true, can_read_l2: true }), {
      action: 'create',
      frontmatter: makeTestFrontmatter({ sensitivity: 'L2', stub_title: '家庭L2审批正文测试' }),
      body: adminSecretBody,
      change_summary: '建家庭L2',
      idempotency_key: 'p002-fam-l2',
    });
    expect(famL2Prop.status).toBe('QUEUED');

    const overviewHtml = await (
      await h.adminApp.request('/', { headers: { Cookie: h.adminCookie, Accept: 'text/html' } })
    ).text();
    expect(overviewHtml).not.toContain(adminSecretBody);
    expect(overviewHtml).toContain('fkb-l2-deferred-preview');
    expect(readAuditMonth(h.engine, '2026-12').filter((a) => a.action === 'PROPOSAL_L2_PREVIEWED')).toHaveLength(0);

    const propHtml = await (
      await h.adminApp.request('/?tab=proposals', {
        headers: { Cookie: h.adminCookie, Accept: 'text/html' },
      })
    ).text();
    expect(propHtml).toContain(adminSecretBody);
    expect(
      readAuditMonth(h.engine, '2026-12').some((a) => a.action === 'PROPOSAL_L2_PREVIEWED'),
    ).toBe(true);

    // Cross-space merge_source_id stored in a crafted proposal payload must not leak foreign private body
    const foreignPrivId = generateUlid();
    const foreignSecret = '他人私有实体绝密内容_P002_FOREIGN';
    const foreignCreate = await h.engine.propose(memberCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter(
        {
          id: foreignPrivId,
          type: 'entity',
          sensitivity: 'L1',
          audience: 'private',
          owner_id: 'u_member_01',
          stub_title: '成员私有实体',
        },
        { userId: 'u_member_01', clientId: 'c_member_wb' },
      ),
      body: foreignSecret,
      change_summary: '建成员私有实体',
      idempotency_key: 'p002-foreign-ent',
    });
    expect(foreignCreate.status).toBe('COMMITTED');

    const keepEntId = generateUlid();
    const famEnt = await h.engine.propose(makeAdminCtx({ can_curate: true }), {
      action: 'create',
      frontmatter: makeTestFrontmatter({ id: keepEntId, type: 'entity', stub_title: '家庭实体A' }),
      body: '家庭实体正文',
      change_summary: '建家庭实体',
      idempotency_key: 'p002-fam-ent',
    });
    expect(famEnt.status).toBe('COMMITTED');

    const craftedPropId = generateUlid();
    h.engine.controlDb.insertProposal({
      proposal_id: craftedPropId,
      proposer_user_id: 'u_admin',
      proposer_client_id: 'c_admin_arbiter',
      exception_type: 'DESTRUCTIVE',
      target_entry_id: keepEntId,
      target_audience: 'family',
      target_owner_id: null,
      target_domain: 'home',
      base_version: 1,
      old_summary_line: '家庭实体A',
      new_summary_line: '越权合并探测',
      source_line: 'u_admin@c_admin_arbiter',
      proposed_action: 'merge_entity',
      arbiter_user_id: 'u_admin',
      payload_ref: JSON.stringify({
        action: 'merge_entity',
        target_id: keepEntId,
        base_version: 1,
        merge_source_id: foreignPrivId,
        merge_source_version: 1,
        frontmatter: makeTestFrontmatter({ id: keepEntId, version: 2, type: 'entity', stub_title: '家庭实体A' }),
        body: '合并正文',
        change_summary: '越权合并探测',
        source_capture_ids: [],
        idempotency_key: 'p002-crafted',
      }),
      created_at: new Date(h.nowMs()).toISOString(),
    });

    const craftedHtml = await (
      await h.adminApp.request('/?tab=proposals', {
        headers: { Cookie: h.adminCookie, Accept: 'text/html' },
      })
    ).text();
    expect(craftedHtml).not.toContain(foreignSecret);
  });

  it('P1-01: :8788 review POST routes hard-reject L3 payloads with 403 ERR_L3_RAW_FORBIDDEN before touching rate limits', async () => {
    const l3Totp = 'fkb_rec_ABCDEF1234567890';
    const propRes = await h.adminApp.request('/proposals/01J00000000000000000000099/approve', {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ totp: l3Totp }),
    });
    expect(propRes.status).toBe(403);
    expect(await propRes.json()).toMatchObject({ code: 'ERR_L3_RAW_FORBIDDEN' });

    const tickRes = await h.adminApp.request('/tickets/01J00000000000000000000099/approve', {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ totp: l3Totp }),
    });
    expect(tickRes.status).toBe(403);
    expect(await tickRes.json()).toMatchObject({ code: 'ERR_L3_RAW_FORBIDDEN' });

    const rlCount = h.engine.controlDb.db.prepare('SELECT COUNT(*) AS cnt FROM auth_rate_limits').get() as {
      cnt: number;
    };
    expect(rlCount.cnt).toBe(0);
  });

  it('P1-02: :8788 masks unauthorized workspace ticket target titles and rejects approval with 403 without burning TOTP', async () => {
    const secretWsId = generateUlid();
    h.engine.indexDb.upsertEntry(
      makeTestFrontmatter({
        id: secretWsId,
        sensitivity: 'L2',
        audience: 'workspace',
        domain: 'secret',
        stub_title: '机密工作区标题不可泄露',
      }),
      null,
      'sha-ws-secret',
    );
    // Grant u_member_01 access to workspace:secret to create ticket assigned to u_admin (who only has workspace:coding)
    h.engine.controlDb.db
      .prepare("UPDATE users SET allowed_workspaces_json = '[\"secret\"]' WHERE user_id = 'u_member_01'")
      .run();
    const memSecretTok = h.issueCred({
      clientId: 'c_mem_secret',
      userId: 'u_member_01',
      label: 'Member Secret WS',
      audiences: ['workspace'],
      workspaceWhitelist: ['secret'],
    });
    const req = await callMcpTool<{ ticket_id: string }>(
      h.publicApp,
      memSecretTok,
      'request_access',
      { mode: 'consume', target_ids: [secretWsId], intent: '查机密工作区', idempotency_key: 'p102-ws-ticket' },
    );
    expect(req.isError).toBe(false);
    const ticketId = req.data.ticket_id;

    // :8788 tickets tab masks title
    const html = await (
      await h.adminApp.request('/?tab=tickets', { headers: { Cookie: h.adminCookie, Accept: 'text/html' } })
    ).text();
    expect(html).toContain('[无权访问工作区条目]');
    expect(html).not.toContain('机密工作区标题不可泄露');

    // :8788 POST /tickets/:id/approve rejects with 403 ERR_SPACE_FORBIDDEN BEFORE consuming TOTP
    const code = h.totp(0);
    const res = await h.adminApp.request(`/tickets/${ticketId}/approve`, {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ totp: code }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'ERR_SPACE_FORBIDDEN' });
    const usedSteps = h.engine.controlDb.db
      .prepare("SELECT COUNT(*) AS cnt FROM totp_used_steps WHERE purpose = 'APPROVE_TICKET'")
      .get() as { cnt: number };
    expect(usedSteps.cnt).toBe(0);
  });

  it('P1-03: member with personal TOTP can approve own private existing-L2 deprecate on :8788, while unbound member gets mfa_not_bound', async () => {
    const memberCtx = {
      user: {
        user_id: 'u_member_01',
        display_name: 'Partner',
        role: 'member' as const,
        allowed_workspaces: [],
        l2_arbiter_user_id: 'u_admin',
      },
      client: {
        client_id: 'c_member_wb',
        user_id: 'u_member_01',
        label: 'Member WB',
        allowed_audiences: ['private' as const, 'family' as const],
        workspace_whitelist: [] as string[],
        can_curate: true,
        can_arbitrate: false,
        can_read_l2: false,
      },
    };
    const privL2Id = generateUlid();
    const cProp = await h.engine.propose(memberCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter(
        {
          id: privL2Id,
          sensitivity: 'L2',
          audience: 'private',
          owner_id: 'u_member_01',
          stub_title: '成员私有L2待作废',
        },
        { userId: 'u_member_01', clientId: 'c_member_wb' },
      ),
      body: '成员私有L2内容',
      change_summary: '建私有L2',
      idempotency_key: 'p103-create',
    });
    if (cProp.status !== 'QUEUED') throw new Error('expected QUEUED');
    await h.engine.approveProposal(cProp.proposal_id, { userId: 'u_member_01', verifiedSession: true });

    const curTick = h.engine.requestAccess(memberCtx, {
      mode: 'curate',
      target_ids: [privL2Id],
      intent: '作废本人私有L2',
      idempotency_key: 'p103-tick',
    });
    h.engine.controlDb.approveAccessTicketIfPending(
      curTick.ticket_id,
      new Date(h.nowMs() + 600_000).toISOString(),
      5,
    );

    const depProp = await h.engine.propose(memberCtx, {
      action: 'deprecate',
      target_id: privL2Id,
      base_version: 1,
      ticket_id: curTick.ticket_id,
      frontmatter: makeTestFrontmatter(
        {
          id: privL2Id,
          version: 2,
          stage: 'deprecated',
          sensitivity: 'L2',
          audience: 'private',
          owner_id: 'u_member_01',
          stub_title: '成员私有L2待作废',
        },
        { userId: 'u_member_01', clientId: 'c_member_wb' },
      ),
      body: '成员私有L2内容',
      change_summary: '作废私有L2',
      idempotency_key: 'p103-dep',
    });
    if (depProp.status !== 'QUEUED') throw new Error('expected QUEUED');

    // Member without TOTP bound -> 403 mfa_not_bound
    const { sessionCookie: memCookieNoMfa } = await loginAdminSession(h.adminApp, {
      userId: 'u_member_01',
      passphrase: 'member-pass-2026',
    });
    const noBind = await h.adminApp.request(`/proposals/${depProp.proposal_id}/approve`, {
      method: 'POST',
      headers: { Cookie: memCookieNoMfa, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ totp: '123456' }),
    });
    expect(noBind.status).toBe(403);
    expect(await noBind.json()).toMatchObject({ code: 'ERR_MFA_INVALID', details: { reason: 'mfa_not_bound' } });

    // Bind personal TOTP for u_member_01 and approve with valid 6-digit TOTP -> 200 APPROVED
    const memTotpSecret = generateTotpSecret();
    const authKey = parseAuthSecretKey(h.authSecretKey);
    const nowIso = new Date(h.nowMs()).toISOString();
    h.engine.controlDb.db
      .prepare(
        `UPDATE users SET totp_secret_enc = ?, totp_binding_id = ?, totp_confirmed_at = ?, mfa_ever_bound = 1
         WHERE user_id = 'u_member_01'`,
      )
      .run(encryptTotpSecret(authKey, 'u_member_01', memTotpSecret), generateUlid(), nowIso);

    const { sessionCookie: memCookieWithMfa } = await loginAdminSession(h.adminApp, {
      userId: 'u_member_01',
      passphrase: 'member-pass-2026',
      totpSecret: memTotpSecret,
      timestampMs: h.nowMs() - 30_000,
    });
    const okApprove = await h.adminApp.request(`/proposals/${depProp.proposal_id}/approve`, {
      method: 'POST',
      headers: { Cookie: memCookieWithMfa, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ totp: generateTotpCode(memTotpSecret, h.nowMs()) }),
    });
    expect(okApprove.status).toBe(200);
    expect(h.engine.indexDb.getEntryMeta(privL2Id)?.stage).toBe('deprecated');
  });

  it('P2-03: runAdminAuthCli rejects single-dash flags, stray positional args, and non-positive TTLs', () => {
    expect(() => runAdminAuthCli(['list-credentials', '--data-dir', h.sandboxDir, '-bad'])).toThrow(
      /unexpected argument/i,
    );
    expect(() => runAdminAuthCli(['list-credentials', '--data-dir', h.sandboxDir, 'stray'])).toThrow(
      /unexpected argument/i,
    );
    expect(() =>
      runAdminAuthCli(['issue-activation', '--data-dir', h.sandboxDir, '--user-id', 'u_admin', '--ttl-hours', '0']),
    ).toThrow(/positive number/i);
    expect(() =>
      runAdminAuthCli(['issue-reset', '--data-dir', h.sandboxDir, '--user-id', 'u_admin', '--ttl-minutes', 'abc']),
    ).toThrow(/positive number/i);
  });
});
