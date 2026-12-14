import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FkbCoreEngine } from '@fkb/core';
import { VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import { MCP_TOOL_NAMES } from '@fkb/schema';
import { serializeEntryMarkdown } from '@fkb/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAdminApp } from './admin-app.js';
import { generateBearerToken, hashBearerToken, SlidingWindowLimiter } from './auth-gateway.js';
import { runGenesisBootstrap } from './cli/bootstrap.js';
import { compileCanonicalSkill } from './cli/compile-skill.js';
import { initVaultDataDir } from './cli/init-vault.js';
import { createPublicApp } from './index.js';
import { formatWebhookPayload, runMaintenancePatrol, runPatrolOnce } from './patrol.js';
import { AdminAttemptGuard, generateTotpCode, generateTotpSecret } from './totp.js';

describe('@fkb/server Step 3 integration', () => {
  let sandboxDir: string;
  let adminToken: string;
  let engine: FkbCoreEngine;
  let keyring: VaultKeyring;

  beforeEach(async () => {
    sandboxDir = mkdtempSync(join(tmpdir(), 'fkb-server-test-'));
    const init = await initVaultDataDir({
      dataDir: sandboxDir,
      masterPassphrase: 'server-test-passphrase-2026',
    });
    adminToken = init.initialBearerToken;
    const vaultConfig = JSON.parse(readFileSync(init.vaultConfigFile, 'utf8')) as VaultConfigFile;
    keyring = new VaultKeyring(vaultConfig);
    engine = new FkbCoreEngine({
      dataDir: sandboxDir,
      keyring,
      now: () => new Date('2026-12-14T10:00:00+08:00'),
    });
  });

  afterEach(() => {
    engine.close();
    keyring.lock();
    rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('enforces Bearer auth, RPM limit, and exposes strictly 6 MCP tools over POST /mcp', async () => {
    const limiter = new SlidingWindowLimiter();
    const app = createPublicApp({ engine, limiter });

    // 1. Missing/bad token -> 401
    const unauth = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(unauth.status).toBe(401);

    // 2. Valid Bearer -> tools/list returns strictly 6 tools
    const listRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listJson.result.tools.map((t) => t.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());

    // 3. Call capture + search over /mcp
    const capRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'capture',
          arguments: {
            content: '测试通过 HTTP MCP 写入流水',
            domain: 'home',
            kind: 'note',
            idempotency_key: 'http-cap-1',
          },
        },
      }),
    });
    expect(capRes.status).toBe(200);
    const capBody = (await capRes.json()) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(capBody.result.content[0]!.text).status).toBe('CAPTURED');

    // 4. GET /mcp is handled by MCP transport (not Hono 404) and still requires Bearer
    const getUnauth = await app.request('/mcp', { method: 'GET' });
    expect(getUnauth.status).toBe(401);
    const getAuth = await app.request('/mcp', {
      method: 'GET',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(getAuth.status).not.toBe(404);
  });

  it('POST /api/attachments deduplicates valid files and hard-blocks forbidden MIME & L3 secrets', async () => {
    const app = createPublicApp({ engine });

    const makeUpload = (name: string, type: string, content: Uint8Array | string) => {
      const form = new FormData();
      const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
      form.append('file', new File([buf], name, { type }));
      return app.request('/api/attachments', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: form,
      });
    };

    // Valid PNG (with real PNG magic bytes) upload + dedup
    const validPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const r1 = await makeUpload('receipt.png', 'image/png', validPng);
    expect(r1.status).toBe(201);
    const j1 = (await r1.json()) as { sha256: string; deduplicated: boolean };
    expect(j1.deduplicated).toBe(false);

    const r2 = await makeUpload('receipt-copy.png', 'image/png', validPng);
    expect(r2.status).toBe(201);
    expect(((await r2.json()) as { deduplicated: boolean }).deduplicated).toBe(true);

    // Spoofed PNG (HTML payload pretending to be image/png) -> 400
    const spoofedPng = await makeUpload('fake.png', 'image/png', '<script>alert(1)</script>');
    expect(spoofedPng.status).toBe(400);

    // Forbidden HTML -> 400
    const badMime = await makeUpload('evil.html', 'text/html', '<script>alert(1)</script>');
    expect(badMime.status).toBe(400);

    // Forbidden L3 filename -> 403
    const l3Name = await makeUpload('身份证扫描件.png', 'image/png', validPng);
    expect(l3Name.status).toBe(403);

    // Forbidden L3 text content -> 403
    const l3Text = await makeUpload('notes.txt', 'text/plain', '卡号 4111 1111 1111 1111');
    expect(l3Text.status).toBe(403);
  });

  it('Admin SSR UI manages vault unlock/lock, TOTP ticket approval with IP ban, and proposal approval', async () => {
    const totpSecret = generateTotpSecret();
    const guard = new AdminAttemptGuard({ maxFailures: 5 });
    const adminApp = createAdminApp({ engine, totpSecret, attemptGuard: guard });

    // SSR dashboard renders 4 modules
    const dash = await adminApp.request('/');
    expect(dash.status).toBe(200);
    const html = await dash.text();
    expect(html).toContain('LOCKED');
    expect(html).toContain('例外审批队列');
    expect(html).toContain('L2 访问票据放行台');

    // Unlock & lock vault
    const unlockForm = new FormData();
    unlockForm.append('passphrase', 'server-test-passphrase-2026');
    const unlockRes = await adminApp.request('/vault/unlock', { method: 'POST', body: unlockForm });
    expect(unlockRes.status).toBe(200);
    expect(engine.keyring.isUnlocked).toBe(true);

    // Seed an L2 entry and request ticket
    const l2Id = '01J00000000000000000000011';
    const ctx = {
      user: {
        user_id: 'u_admin',
        display_name: 'Admin',
        role: 'admin' as const,
        allowed_workspaces: ['coding'],
        l2_arbiter_user_id: 'u_admin',
      },
      client: {
        client_id: 'c_admin_daily',
        user_id: 'u_admin',
        label: 'Daily',
        allowed_audiences: ['private', 'family', 'workspace'] as Array<'private' | 'family' | 'workspace'>,
        workspace_whitelist: null,
        can_curate: false,
      },
    };
    const l2Fm = {
      id: l2Id,
      version: 1,
      stage: 'archived' as const,
      sensitivity: 'L2' as const,
      importance: 'high' as const,
      audience: 'family' as const,
      created_by: 'u_admin',
      updated_by: 'u_admin',
      type: 'fact' as const,
      is_calibration: false,
      is_redline: false,
      domain: 'home',
      scope: 'global',
      recorded_at: '2026-12-14T08:00:00+08:00',
      valid_from: '2026-12-14T08:00:00+08:00',
      source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [] },
      confidence: 'verified' as const,
      aliases: [],
      relations: [],
      attachments: [],
      stub_title: '退烧药剂量',
    };
    engine.indexDb.upsertEntry(l2Fm, null, 'sha-l2');
    const ticket = engine.requestAccess(ctx, {
      mode: 'consume',
      target_ids: [l2Id],
      intent: '查剂量',
      idempotency_key: 'adm-t1',
    });

    // Wrong TOTP -> 401; valid TOTP -> 200 APPROVED
    const badForm = new FormData();
    badForm.append('totp', '000000');
    const badRes = await adminApp.request(`/tickets/${ticket.ticket_id}/approve`, {
      method: 'POST',
      body: badForm,
    });
    expect(badRes.status).toBe(401);

    const goodForm = new FormData();
    goodForm.append('totp', generateTotpCode(totpSecret));
    const goodRes = await adminApp.request(`/tickets/${ticket.ticket_id}/approve`, {
      method: 'POST',
      body: goodForm,
    });
    expect(goodRes.status).toBe(200);
    expect(engine.controlDb.getAccessTicket(ticket.ticket_id)?.status).toBe('APPROVED');

    // Approve L2-fused capture proposal -> archives into vault_l2/archived + index stub + clears sessionEcho
    const fused = await engine.capture(ctx, {
      content: '定制柜尾款 9500 元待付',
      domain: 'home',
      kind: 'event',
      audience: 'family',
      idempotency_key: 'adm-l2-cap-1',
    });
    expect(fused.status).toBe('SEALED_PENDING_ARCHIVE');
    const pendingProp = engine.controlDb.listPendingProposals('u_admin')[0]!;
    const propApprove = await adminApp.request(`/proposals/${pendingProp.proposal_id}/approve`, {
      method: 'POST',
    });
    expect(propApprove.status).toBe(200);
    expect(engine.vaultStore.hasArchived(fused.capture_id)).toBe(true);
    expect(engine.indexDb.getEntryMeta(fused.capture_id)?.body_plain).toBeNull();
    expect(engine.sessionEcho.size).toBe(0);

    // Issue a new credential via POST /credentials and verify it authenticates on /mcp
    const mintRes = await adminApp.request('/credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'c_admin_coding_minted',
        user_id: 'u_admin',
        label: 'Minted Coding',
        allowed_audiences: ['workspace'],
        workspace_whitelist: ['coding'],
      }),
    });
    expect(mintRes.status).toBe(201);
    const { bearer_token: mintedToken } = (await mintRes.json()) as { bearer_token: string };

    // Revoke original credential
    const revRes = await adminApp.request('/credentials/c_admin_daily/revoke', { method: 'POST' });
    expect(revRes.status).toBe(200);

    // Revoked token rejected with 401; newly minted token succeeds with 200
    const pubApp = createPublicApp({ engine });
    const afterRevoke = await pubApp.request('/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(afterRevoke.status).toBe(401);

    const mintedCheck = await pubApp.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mintedToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(mintedCheck.status).toBe(200);

    // Admin global session cookie + POST /users + unlocked L2 preview + browser PRG redirect
    const protectedAdmin = createAdminApp({
      engine,
      adminPassphrase: 'super-admin-pass-2026',
    });
    expect((await protectedAdmin.request('/')).status).toBe(401);

    const loginForm = new FormData();
    loginForm.append('passphrase', 'super-admin-pass-2026');
    const loginRes = await protectedAdmin.request('/login', { method: 'POST', body: loginForm });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get('set-cookie')!;
    expect(setCookie).toContain('fkb_admin_sess=');
    const cookieHeader = setCookie.split(';')[0]!;

    // Create a member user via POST /users with browser Accept: text/html -> 303 redirect
    const userForm = new FormData();
    userForm.append('user_id', 'u_member_01');
    userForm.append('display_name', 'Partner');
    userForm.append('role', 'member');
    userForm.append('l2_arbiter_user_id', 'u_admin');
    const userRes = await protectedAdmin.request('/users', {
      method: 'POST',
      headers: { Cookie: cookieHeader, Accept: 'text/html' },
      body: userForm,
    });
    expect(userRes.status).toBe(303);

    // Unlocked dashboard shows decrypted L2 quarantine preview
    await engine.capture(ctx, {
      content: '装修三期预算 32000 元预览测试',
      domain: 'home',
      kind: 'note',
      audience: 'family',
      idempotency_key: 'adm-l2-preview',
    });
    const authedDash = await protectedAdmin.request('/', { headers: { Cookie: cookieHeader } });
    expect(authedDash.status).toBe(200);
    expect(await authedDash.text()).toContain('装修三期预算 32000 元预览测试');
  });

  it('runPatrolOnce triggers steward-offline, queue-backlog, and L3-pointer-expiring alerts', async () => {
    engine.controlDb.setState('last_steward_sync_at', '2026-12-10T00:00:00+08:00');
    engine.controlDb.insertProposal({
      proposal_id: '01J00000000000000000000201',
      proposer_user_id: 'u_admin',
      proposer_client_id: 'c_admin_daily',
      exception_type: 'HIGH_IMPORTANCE',
      target_entry_id: null,
      base_version: null,
      old_summary_line: null,
      new_summary_line: '旧提案',
      source_line: 'test',
      payload_ref: '{}',
      arbiter_user_id: 'u_admin',
      created_at: '2026-12-01T00:00:00+08:00',
    });
    engine.indexDb.upsertEntry(
      {
        id: '01J00000000000000000000012',
        version: 1,
        stage: 'archived',
        sensitivity: 'L3_POINTER',
        importance: 'high',
        audience: 'family',
        created_by: 'u_admin',
        updated_by: 'u_admin',
        type: 'ledger',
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
        stub_title: '护照指针卡',
        ext: {
          asset_name: '护照',
          holder_label: 'Evan',
          masked_hint: '尾号 8821',
          vault_pointer: '1Password://Family/Passport',
          expires_at: '2027-04-15',
          alert_days_before: 180,
        },
      },
      '指针说明',
      'sha-ptr',
    );

    const alerts = await runPatrolOnce(engine, undefined, new Date('2026-12-14T10:00:00+08:00'));
    expect(alerts.map((a) => a.code)).toEqual([
      'STEWARD_OFFLINE',
      'QUEUE_BACKLOG',
      'L3_POINTER_EXPIRING',
    ]);
    expect(formatWebhookPayload('feishu', alerts[0]!)).toHaveProperty('msg_type', 'text');
    expect(formatWebhookPayload('wecom', alerts[0]!)).toHaveProperty('msgtype', 'text');
    expect(formatWebhookPayload('bark', alerts[0]!)).toHaveProperty('title');

    // Monthly auto-compaction compacts >= 12-month consolidated shard but skips unconsolidated shard
    engine.captureStore.appendCapture({
      id: '01J00000000000000000000801',
      recorded_at: '2025-10-05T10:00:00+08:00',
      user_id: 'u_admin',
      client_id: 'c_admin_daily',
      audience: 'family',
      domain: 'home',
      kind: 'note',
      content: '超过12个月已整理流水',
    });
    engine.indexDb.upsertCaptureRecent({
      id: '01J00000000000000000000801',
      user_id: 'u_admin',
      client_id: 'c_admin_daily',
      audience: 'family',
      owner_id: null,
      domain: 'home',
      kind: 'note',
      content_l1: '超过12个月已整理流水',
      recorded_at: '2025-10-05T10:00:00+08:00',
      consolidated: 1,
    });
    const patrolRes = await runMaintenancePatrol(
      engine,
      undefined,
      new Date('2026-12-14T10:00:00+08:00'),
    );
    expect(patrolRes.compactedMonths).toEqual(['2025-10']);
    expect(engine.captureStore.readTombstones('2025-10')).toHaveLength(1);
  });

  it('P1 runGenesisBootstrap validates L3, seals L2 directly, commits once, and blocks rerun; compileCanonicalSkill strips/keeps Steward section', async () => {
    const initDir = join(sandboxDir, 'init-data');
    mkdirSync(join(initDir, 'family'), { recursive: true });

    const l1Md = serializeEntryMarkdown(
      {
        id: '01J00000000000000000000301',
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
        source: { user_id: 'u_admin', client_id: 'bootstrap', capture_ids: [] },
        confidence: 'verified',
        aliases: [],
        relations: [],
        attachments: [],
        stub_title: '创世 L1 条目',
      },
      '创世正文',
    );
    writeFileSync(join(initDir, 'family', '01.md'), l1Md, 'utf8');

    const dryRes = await runGenesisBootstrap({ dataDir: sandboxDir, sourceDir: initDir, dryRun: true });
    expect(dryRes).toMatchObject({ dryRun: true, totalFiles: 1, l1Count: 1, l2Count: 0 });

    // Close engine's DB handles before running offline bootstrap rebuild
    engine.close();
    const realRes = await runGenesisBootstrap({ dataDir: sandboxDir, sourceDir: initDir, dryRun: false });
    expect(realRes.totalFiles).toBe(1);
    expect(realRes.gitCommitSha).toBeTruthy();

    // Anti-rerun guard
    await expect(
      runGenesisBootstrap({ dataDir: sandboxDir, sourceDir: initDir, dryRun: false }),
    ).rejects.toThrow('ERR_BOOTSTRAP_ALREADY_DONE');

    // Reopen engine so afterEach close is clean
    engine = new FkbCoreEngine({ dataDir: sandboxDir, keyring });

    // Canonical skill compilation
    const canonical = readFileSync(resolve('ops/skill/SKILL.canonical.md'), 'utf8');
    const daily = compileCanonicalSkill(canonical, 'daily');
    const steward = compileCanonicalSkill(canonical, 'steward');
    expect(daily).not.toContain('Steward Mode');
    expect(steward).toContain('Steward Mode');
    expect(steward).not.toContain('STEWARD_EXTENSION_BEGIN');

    // Token format sanity
    const tok = generateBearerToken();
    expect(tok).toMatch(/^fkb_live_[A-Za-z0-9]{32}$/);
    expect(hashBearerToken(tok)).toMatch(/^[a-f0-9]{64}$/);
  });
});
