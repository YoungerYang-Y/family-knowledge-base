import { resolve } from 'node:path';
import { generateTotpCode } from '@fkb/crypto';
import { generateUlid } from '@fkb/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAdminAuthCli } from './cli/admin-auth.js';
import { runCompileSkillCli } from './cli/compile-skill.js';
import {
  callMcpTool,
  createStewardHarness,
  makeAdminCtx,
  makeTestFrontmatter,
  readAuditMonth,
  seedActiveAdminUser,
  STEWARD_TEST_PASS,
  type StewardTestHarness,
} from './steward-test-helpers.js';
import { loginAdminSession } from './test-auth-helper.js';

describe('FKB v1.8 Steward Governance — :8788 Admin Console, Arbiter Handover & CLI Acceptance', () => {
  let h: StewardTestHarness;

  beforeEach(async () => {
    h = await createStewardHarness();
    await h.keyring.unlock(STEWARD_TEST_PASS);
  });

  afterEach(() => {
    h.cleanup();
  });

  it('1. :8788 POST /credentials (404/409/400) & POST /credentials/:id/permissions JSON/form hot-edit without rotating token + admin demotion zeroing', async () => {
    // Missing user -> 404
    const missingUser = await h.adminApp.request('/credentials', {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: 'c_ghost',
        user_id: 'u_nonexistent',
        label: 'Ghost',
        allowed_audiences: ['family'],
      }),
    });
    expect(missingUser.status).toBe(404);

    // Cross-user reuse of existing client_id -> 409
    const crossUser = await h.adminApp.request('/credentials', {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: 'c_admin_arbiter',
        user_id: 'u_member_01',
        label: 'Hijack',
        allowed_audiences: ['family'],
      }),
    });
    expect(crossUser.status).toBe(409);

    // Member cannot enable can_arbitrate or can_read_l2 -> 400
    const memPriv = await h.adminApp.request('/credentials', {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: 'c_mem_bad',
        user_id: 'u_member_01',
        label: 'Member Bad',
        allowed_audiences: ['family'],
        can_arbitrate: true,
      }),
    });
    expect(memPriv.status).toBe(400);

    // Hot-edit JSON permissions preserves secret_hash and rejects empty/non-boolean payloads
    const beforeHash = h.engine.controlDb.getClientCredential('c_admin_daily')!.secret_hash;
    const emptyEdit = await h.adminApp.request('/credentials/c_admin_daily/permissions', {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({}),
    });
    expect(emptyEdit.status).toBe(400);

    const nonBoolEdit = await h.adminApp.request('/credentials/c_admin_daily/permissions', {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ can_curate: 1 }),
    });
    expect(nonBoolEdit.status).toBe(400);

    const okJsonEdit = await h.adminApp.request('/credentials/c_admin_daily/permissions', {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ can_curate: true, can_arbitrate: true }),
    });
    expect(okJsonEdit.status).toBe(200);
    expect(await okJsonEdit.json()).toEqual({
      status: 'OK',
      client_id: 'c_admin_daily',
      can_curate: true,
      can_arbitrate: true,
      can_read_l2: false,
    });
    expect(h.engine.controlDb.getClientCredential('c_admin_daily')!.secret_hash).toBe(beforeHash);

    // HTML form hot-edit with hidden 0 + checkbox 1 (parseBody all: true)
    const formData = new URLSearchParams();
    formData.append('can_curate', '0');
    formData.append('can_curate', '1');
    formData.append('can_arbitrate', '0');
    formData.append('can_read_l2', '0');
    formData.append('can_read_l2', '1');
    const okFormEdit = await h.adminApp.request('/credentials/c_admin_daily/permissions', {
      method: 'POST',
      headers: {
        Cookie: h.adminCookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: formData.toString(),
    });
    expect(okFormEdit.status).toBe(200);
    expect(await okFormEdit.json()).toMatchObject({
      can_curate: true,
      can_arbitrate: false,
      can_read_l2: true,
    });

    // Member hot-edit: can_curate allowed, can_read_l2 rejected (400)
    const memCurateOk = await h.adminApp.request('/credentials/c_member_wb/permissions', {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ can_curate: true }),
    });
    expect(memCurateOk.status).toBe(200);
    const memL2Bad = await h.adminApp.request('/credentials/c_member_wb/permissions', {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ can_read_l2: true }),
    });
    expect(memL2Bad.status).toBe(400);

    // Revoked credential rejected (400)
    h.engine.controlDb.revokeClientCredential('c_admin_daily', new Date(h.nowMs()).toISOString());
    const revokedEdit = await h.adminApp.request('/credentials/c_admin_daily/permissions', {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ can_curate: false }),
    });
    expect(revokedEdit.status).toBe(400);

    // Admin demotion zeroes all privileged flags in same transaction
    const admin2 = seedActiveAdminUser(h.engine, {
      authSecretKey: h.authSecretKey,
      userId: 'u_admin_2',
      displayName: 'Admin 2',
      passphrase: 'admin2-pass-2026',
    });
    h.issueCred({
      clientId: 'c_admin2_full',
      userId: 'u_admin_2',
      label: 'Admin 2 Full',
      audiences: ['private', 'family'],
      canCurate: true,
      canArbitrate: true,
      canReadL2: true,
    });
    const demoteRes = await h.adminApp.request('/users', {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        user_id: admin2.userId,
        display_name: 'Admin 2 Demoted',
        role: 'member',
        l2_arbiter_user_id: 'u_admin',
      }),
    });
    expect(demoteRes.status).toBe(201);
    const credAfterDemote = h.engine.controlDb.getClientCredential('c_admin2_full')!;
    expect(credAfterDemote.can_curate).toBe(1);
    expect(credAfterDemote.can_arbitrate).toBe(0);
    expect(credAfterDemote.can_read_l2).toBe(0);
  });

  it('2. Arbiter handover on member reassignment, admin disable (409 without replacement), broken binding repair & ticket CAS/403', async () => {
    const admin2 = seedActiveAdminUser(h.engine, {
      authSecretKey: h.authSecretKey,
      userId: 'u_admin_2',
      displayName: 'Admin 2',
      passphrase: 'admin2-pass-2026',
    });
    const { sessionCookie: admin2Cookie } = await loginAdminSession(h.adminApp, {
      userId: admin2.userId,
      passphrase: admin2.passphrase,
      totpSecret: admin2.totpSecret,
      timestampMs: h.nowMs() - 30_000,
    });

    // Seed member private L2 entry and pending ticket assigned to u_admin
    const privId = generateUlid();
    h.engine.indexDb.upsertEntry(
      makeTestFrontmatter(
        {
          id: privId,
          sensitivity: 'L2',
          audience: 'private',
          owner_id: 'u_member_01',
          stub_title: '成员绝密标题不可泄露给管理员',
        },
        { userId: 'u_member_01', clientId: 'c_member_wb' },
      ),
      null,
      'sha-priv',
    );
    const tick = await callMcpTool<{ ticket_id: string }>(
      h.publicApp,
      h.tokens.member,
      'request_access',
      { mode: 'consume', target_ids: [privId], intent: '查私有条目', idempotency_key: 'handover-tick-1' },
    );
    const ticketId = tick.data.ticket_id;

    // :8788 tickets tab masks other member's private stub_title as [成员私有 L2 条目]
    const dashRes = await h.adminApp.request('/?tab=tickets', {
      headers: { Cookie: h.adminCookie, Accept: 'text/html' },
    });
    const dashHtml = await dashRes.text();
    expect(dashHtml).toContain('[成员私有 L2 条目]');
    expect(dashHtml).not.toContain('成员绝密标题不可泄露给管理员');

    // Non-owner arbiter (u_admin_2) attempting to approve gets 403 BEFORE TOTP check (does not burn TOTP step)
    const wrongArbCode = generateTotpCode(admin2.totpSecret, h.nowMs());
    const wrongArbRes = await h.adminApp.request(`/tickets/${ticketId}/approve`, {
      method: 'POST',
      headers: { Cookie: admin2Cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ totp: wrongArbCode, ttl_minutes: 60, max_reads: 5 }),
    });
    expect(wrongArbRes.status).toBe(403);

    // Disabling u_admin without replacement_arbiter_user_id -> 409 ERR_ARBITER_HANDOVER_REQUIRED
    const disNoRep = await h.adminApp.request('/users/u_admin/status', {
      method: 'POST',
      headers: { Cookie: admin2Cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ status: 'DISABLED' }),
    });
    expect(disNoRep.status).toBe(409);

    // Disabling u_admin WITH replacement_arbiter_user_id=u_admin_2 hands over user + pending ticket + writes TICKET_REASSIGNED
    const disWithRep = await h.adminApp.request('/users/u_admin/status', {
      method: 'POST',
      headers: { Cookie: admin2Cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ status: 'DISABLED', replacement_arbiter_user_id: 'u_admin_2' }),
    });
    expect(disWithRep.status).toBe(200);
    expect(h.engine.controlDb.getUser('u_member_01')?.l2_arbiter_user_id).toBe('u_admin_2');
    expect(h.engine.controlDb.getAccessTicket(ticketId)?.arbiter_user_id).toBe('u_admin_2');
    expect(
      readAuditMonth(h.engine, '2026-12').some(
        (a) => a.action === 'TICKET_REASSIGNED' && a.target_ids.includes(ticketId),
      ),
    ).toBe(true);

    // Now u_admin_2 CAN approve the handed-over ticket using the UNBURNED code from above; second approve returns 409 with zero extra audit
    const auditCountBefore = readAuditMonth(h.engine, '2026-12').filter(
      (a) => a.action === 'TICKET_APPROVED',
    ).length;
    const okApprove = await h.adminApp.request(`/tickets/${ticketId}/approve`, {
      method: 'POST',
      headers: { Cookie: admin2Cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ totp: wrongArbCode, ttl_minutes: 1440, max_reads: 50 }),
    });
    expect(okApprove.status).toBe(200);

    const dupApprove = await h.adminApp.request(`/tickets/${ticketId}/approve`, {
      method: 'POST',
      headers: { Cookie: admin2Cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ totp: generateTotpCode(admin2.totpSecret, h.nowMs() + 30_000) }),
    });
    expect(dupApprove.status).toBe(409);
    const auditCountAfter = readAuditMonth(h.engine, '2026-12').filter(
      (a) => a.action === 'TICKET_APPROVED',
    ).length;
    expect(auditCountAfter).toBe(auditCountBefore + 1);

    // Simulate broken arbiter binding after DR & repair via POST /users/:userId/repair-arbiter
    h.engine.controlDb.db
      .prepare("UPDATE users SET l2_arbiter_user_id = 'u_admin' WHERE user_id = 'u_member_01'")
      .run();
    const broken = h.engine.controlDb.auth.listBrokenArbiterBindings();
    expect(broken.totalBrokenUsers).toBeGreaterThanOrEqual(1);
    const repairRes = await h.adminApp.request('/users/u_member_01/repair-arbiter', {
      method: 'POST',
      headers: { Cookie: admin2Cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ l2_arbiter_user_id: 'u_admin_2' }),
    });
    expect(repairRes.status).toBe(200);
    expect(h.engine.controlDb.getUser('u_member_01')?.l2_arbiter_user_id).toBe('u_admin_2');
  });

  it('3. :8788 Mode B TOTP enforcement on existing L2 deprecate proposal & full diff preview', async () => {
    const arbiterCtx = makeAdminCtx({ can_curate: true, can_arbitrate: true, can_read_l2: true });
    const l2Id = generateUlid();
    const createProp = await h.engine.propose(arbiterCtx, {
      action: 'create',
      frontmatter: makeTestFrontmatter({ id: l2Id, sensitivity: 'L2', stub_title: '管理台模式B测试L2' }),
      body: '管理台模式B保密原文',
      change_summary: '建L2测试',
      source_capture_ids: [],
      idempotency_key: 'admin-modeb-seed',
    });
    if (createProp.status === 'QUEUED') {
      await h.engine.approveProposal(createProp.proposal_id, { userId: 'u_admin', verifiedSession: true });
    }

    const depProp = await h.engine.propose(arbiterCtx, {
      action: 'deprecate',
      target_id: l2Id,
      base_version: 1,
      frontmatter: makeTestFrontmatter({
        id: l2Id,
        version: 2,
        stage: 'deprecated',
        sensitivity: 'L2',
        stub_title: '管理台模式B测试L2',
      }),
      body: '管理台模式B保密原文',
      change_summary: '作废既有L2测试',
      source_capture_ids: [],
      idempotency_key: 'admin-modeb-dep',
    });
    expect(depProp.status).toBe('QUEUED');
    if (depProp.status !== 'QUEUED') throw new Error('expected queued');

    // Proposals tab renders Mode B TOTP input and full diff
    const propPage = await h.adminApp.request('/?tab=proposals', {
      headers: { Cookie: h.adminCookie, Accept: 'text/html' },
    });
    const propHtml = await propPage.text();
    expect(propHtml).toContain('模式 B 高危审批');
    expect(propHtml).toContain('name="totp"');
    expect(propHtml).toContain('管理台模式B保密原文');

    // Approve without TOTP -> 403 ERR_MFA_REQUIRED
    const noTotp = await h.adminApp.request(`/proposals/${depProp.proposal_id}/approve`, {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({}),
    });
    expect(noTotp.status).toBe(403);
    expect(await noTotp.json()).toMatchObject({ code: 'ERR_MFA_REQUIRED' });

    // Approve with valid TOTP -> 200 APPROVED
    const ok = await h.adminApp.request(`/proposals/${depProp.proposal_id}/approve`, {
      method: 'POST',
      headers: { Cookie: h.adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ totp: h.totp(0) }),
    });
    expect(ok.status).toBe(200);
    expect(h.engine.indexDb.getEntryMeta(l2Id)?.stage).toBe('deprecated');
  });

  it('4. admin-auth CLI (list-credentials, set-credential-perms) & compile-skill CLI (--variant, --capabilities)', () => {
    const out1: string[] = [];
    const listRes = runAdminAuthCli(
      ['list-credentials', '--data-dir', h.sandboxDir, '--user-id', 'u_admin'],
      { stdout: (s) => out1.push(s) },
    );
    const creds = listRes['credentials'] as Array<Record<string, unknown>>;
    expect(creds.length).toBeGreaterThanOrEqual(4);
    expect(creds.every((c) => typeof c['can_curate'] === 'boolean' && !('secret_hash' in c))).toBe(true);

    // Missing value must not swallow next flag
    expect(() =>
      runAdminAuthCli([
        'set-credential-perms',
        '--data-dir',
        h.sandboxDir,
        '--client-id',
        'c_admin_daily',
        '--can-curate',
        '--can-arbitrate',
        '1',
      ]),
    ).toThrow(/missing value/i);

    // Invalid bit value rejected
    expect(() =>
      runAdminAuthCli([
        'set-credential-perms',
        '--data-dir',
        h.sandboxDir,
        '--client-id',
        'c_admin_daily',
        '--can-curate',
        'true',
      ]),
    ).toThrow(/must be 0 or 1/i);

    // Valid set-credential-perms preserves token hash & writes cli:admin-auth audit
    const origHash = h.engine.controlDb.getClientCredential('c_admin_daily')!.secret_hash;
    const setRes = runAdminAuthCli(
      [
        'set-credential-perms',
        '--data-dir',
        h.sandboxDir,
        '--client-id',
        'c_admin_daily',
        '--can-curate',
        '1',
        '--can-arbitrate',
        '1',
        '--can-read-l2',
        '1',
      ],
      { stdout: () => {} },
    );
    expect(setRes).toEqual({
      status: 'UPDATED',
      client_id: 'c_admin_daily',
      can_curate: true,
      can_arbitrate: true,
      can_read_l2: true,
    });
    expect(h.engine.controlDb.getClientCredential('c_admin_daily')!.secret_hash).toBe(origHash);
    expect(
      readAuditMonth(h.engine, '2026-12').some(
        (a) => a.actor_client_id === 'cli:admin-auth' && a.action === 'CREDENTIAL_PERMISSIONS_UPDATED',
      ),
    ).toBe(true);

    // compile-skill CLI: valid arbiter/capabilities & invalid variant error
    const skillPath = resolve('ops/skill/SKILL.canonical.md');
    const compiledArbiter = runCompileSkillCli(
      ['--variant', 'arbiter', '--capabilities', '111', '--in', skillPath],
      { stdout: () => {} },
    );
    expect(compiledArbiter.compiled).toContain('Arbiter Mode');
    expect(compiledArbiter.compiled).not.toContain('L2 非阻塞申领');

    expect(() =>
      runCompileSkillCli(['--variant', 'superadmin', '--in', skillPath], { stdout: () => {} }),
    ).toThrow(/unknown --variant/i);
    expect(() =>
      runCompileSkillCli(['--variant', 'daily', '--capabilities', '111', '--in', skillPath], {
        stdout: () => {},
      }),
    ).toThrow(/does not match/i);
  });
});
