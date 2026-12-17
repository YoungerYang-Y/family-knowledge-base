import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Script } from 'node:vm';
import { FkbCoreEngine } from '@fkb/core';
import { generateAuthSecretKeyHex, VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import { EntryFrontmatterSchema, MCP_TOOL_NAMES } from '@fkb/schema';
import { serializeEntryMarkdown } from '@fkb/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAdminApp } from './admin-app.js';
import { generateBearerToken, hashBearerToken, SlidingWindowLimiter } from './auth-gateway.js';
import { runGenesisBootstrap } from './cli/bootstrap.js';
import { compileCanonicalSkill } from './cli/compile-skill.js';
import { initVaultDataDir } from './cli/init-vault.js';
import { createPublicApp } from './index.js';
import { formatWebhookPayload, runMaintenancePatrol, runPatrolOnce } from './patrol.js';
import {
  createAuthenticatedTestAdmin,
  loginAdminSession,
  seedActiveAdminUser,
  seedActiveMemberUser,
} from './test-auth-helper.js';
import { generateTotpCode } from './totp.js';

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

  it('索引停用时 MCP 鉴权后返回 503，重建后同一服务恢复可用', async () => {
    const app = createPublicApp({ engine });
    const list = () => app.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    engine.indexDb.close();
    expect((await app.request('/mcp')).status).toBe(401);
    const unavailable = await list();
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({ code: 'ERR_INDEX_RECOVERY_REQUIRED' });
    engine.reconcileIndex();
    expect((await list()).status).toBe(200);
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

    const initialized = await app.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: {
          protocolVersion: '2025-03-26', capabilities: {},
          clientInfo: { name: 'fkb-regression', version: '1.0.0' },
        },
      }),
    });
    expect(initialized.status).toBe(200);
    expect(await initialized.json()).toMatchObject({ result: { serverInfo: { name: 'fkb-server' } } });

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
    const listJson = (await listRes.json()) as {
      result: {
        tools: Array<{
          name: string;
          inputSchema: {
            type: string;
            properties: Record<string, Record<string, unknown>>;
            required?: string[];
          };
        }>;
      };
    };
    expect(listJson.result.tools.map((t) => t.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    const schemas = Object.fromEntries(listJson.result.tools.map((tool) => [tool.name, tool.inputSchema]));
    expect(schemas.context?.properties).toHaveProperty('domain');
    expect(schemas.context?.properties).toHaveProperty('include_approval_queue');
    expect(schemas.capture?.required).toEqual(expect.arrayContaining(['content', 'domain', 'idempotency_key']));
    expect(schemas.request_access?.required).toEqual(['idempotency_key']);
    expect(schemas.request_access?.properties).toHaveProperty('action');
    expect(schemas.request_access?.properties).toHaveProperty('ticket_ids');
    expect(schemas.search?.required).toContain('query');
    expect(schemas.search?.properties.limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 20, default: 10 });
    expect(schemas.search?.properties).toMatchObject({
      todo_statuses: { type: 'array' },
      todo_quadrants: { type: 'array' },
      project_id: { type: 'string' },
      without_project: { type: 'boolean' },
      assignee_id: { type: 'string' },
      unassigned: { type: 'boolean' },
      due_after: { type: 'string' },
      due_before: { type: 'string' },
    });
    expect(schemas.get?.required ?? []).toEqual([]);
    expect(schemas.get?.properties.ids).toMatchObject({ type: 'array', minItems: 1, maxItems: 10 });
    expect(schemas.get?.properties.proposal_ids).toMatchObject({ type: 'array', minItems: 1, maxItems: 10 });
    expect(schemas.get?.properties.ticket_ids).toMatchObject({ type: 'array', minItems: 1, maxItems: 10 });
    expect(schemas.get?.properties.revisions).toMatchObject({
      type: 'array',
      items: { type: 'object', required: ['entry_id', 'version', 'content_hash'] },
    });
    expect(schemas.propose?.required).toEqual(expect.arrayContaining(['action', 'idempotency_key']));
    expect(schemas.propose?.required).toHaveLength(2);
    expect(schemas.propose?.properties.frontmatter).toMatchObject({
      type: 'object',
      properties: { id: { type: 'string' }, source: { type: 'object' }, tags: { type: 'array' } },
    });
    const repeatedList = await app.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(repeatedList.status).toBe(200);
    expect(await repeatedList.json()).toEqual(listJson);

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

    // 4. GET /mcp still requires Bearer, and returns 405 Method Not Allowed on stateless endpoint
    const getUnauth = await app.request('/mcp', { method: 'GET' });
    expect(getUnauth.status).toBe(401);
    const getAuth = await app.request('/mcp', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        Accept: 'text/event-stream',
      },
    });
    expect(getAuth.status).toBe(405);
    expect(getAuth.headers.get('allow')).toBe('POST');
  });

  it('keeps cross-field validation after MCP discovery and rejects invalid proposals before writing', async () => {
    const app = createPublicApp({ engine });
    const id = '01J00000000000000000000044';
    const frontmatter = {
      id,
      version: 1,
      stage: 'archived',
      sensitivity: 'L1',
      importance: 'routine',
      audience: 'family',
      created_by: 'u_admin',
      updated_by: 'u_admin',
      type: 'fact',
      domain: 'home',
      recorded_at: '2026-12-14T10:00:00+08:00',
      valid_from: '2026-12-14T10:00:00+08:00',
      source: { user_id: 'u_admin', client_id: 'c_admin_daily' },
      stub_title: '周末整理计划',
      tags: ['# #周末', '周末'],
    };
    const proposal = {
      action: 'create',
      frontmatter,
      body: '周末整理客厅。',
      change_summary: '归档整理计划',
      idempotency_key: 'mcp-prop-validation',
    };
    const call = async (name: string, args: unknown) => {
      const response = await app.request('/mcp', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    };

    for (const [name, args] of [
      ['search', { query: '', occurred_after: frontmatter.valid_from, occurred_before: frontmatter.valid_from }],
      ['get', { ids: [id], ticket_id: id, revisions: [{ entry_id: id, version: 1, content_hash: 'a'.repeat(64) }] }],
      ['propose', { ...proposal, action: 'freeze' }],
      ['propose', { ...proposal, frontmatter: { ...frontmatter, audience: 'private' } }],
    ] as const) {
      const result = await call(name, args);
      expect(result.result.isError, name).toBe(true);
    }
    expect(engine.controlDb.listPendingProposals()).toEqual([]);
    expect(engine.indexDb.getEntryMeta(id)).toBeNull();
    expect(engine.controlDb.db.prepare('SELECT COUNT(*) AS n FROM idempotency_store').get()).toEqual({ n: 0 });

    // 直接提交既有参数的客户端与重新发现工具的客户端共用同一校验路径。
    const result = await call('propose', proposal);
    expect(result.result.isError).not.toBe(true);
    const queued = engine.controlDb.listPendingProposals();
    expect(queued).toHaveLength(1);
    const stored = JSON.parse(queued[0]!.payload_ref) as { frontmatter: { tags: string[] } };
    expect(stored.frontmatter.tags).toEqual(EntryFrontmatterSchema.parse(frontmatter).tags);
    expect(stored.frontmatter.tags).toEqual(['周末']);
  });

  it('rejects client-filled governance fields over MCP without storing proposals', async () => {
    const app = createPublicApp({ engine });
    const frontmatter = {
      id: '01J00000000000000000000045',
      version: 1,
      stage: 'archived',
      sensitivity: 'L1',
      importance: 'routine',
      audience: 'family',
      created_by: 'u_admin',
      updated_by: 'u_admin',
      type: 'fact',
      domain: 'home',
      recorded_at: '2026-12-14T10:00:00+08:00',
      valid_from: '2026-12-14T10:00:00+08:00',
      source: { user_id: 'u_admin', client_id: 'c_admin_daily' },
      stub_title: '服务端字段拒绝回归',
    };
    const proposal = {
      action: 'create', frontmatter, body: '普通归档正文。',
      change_summary: '验证客户端字段边界', idempotency_key: 'mcp-forged-fields',
    };
    for (const args of [
      { ...proposal, confirmed_by: 'u_admin' },
      { ...proposal, frontmatter: { ...frontmatter, confirmed_by: 'u_admin' } },
      { ...proposal, frontmatter: { ...frontmatter, derived_by: 'u_admin' } },
      { ...proposal, frontmatter: { ...frontmatter, ext: { confirmed_by: 'u_admin' } } },
      { ...proposal, frontmatter: { ...frontmatter, type: 'todo', ext: { status: 'done', quadrant: 'q2', completed_at: '2026-12-14T10:00:00+08:00' } } },
      ...['verified_sources', 'ancestor_revisions'].map((key) => ({
        ...proposal,
        frontmatter: {
          ...frontmatter,
          evidence: [{ entry_id: frontmatter.id, version: 1, content_hash: 'a'.repeat(64), role: 'supports', [key]: [] }],
        },
      })),
    ]) {
      const response = await app.request('/mcp', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'propose', arguments: args } }),
      });
      expect(response.status).toBe(200);
      const result = (await response.json()) as { result: { isError?: boolean } };
      expect(result.result.isError).toBe(true);
      expect(engine.controlDb.listPendingProposals()).toEqual([]);
    }
    expect(engine.controlDb.db.prepare('SELECT COUNT(*) AS n FROM idempotency_store').get()).toEqual({ n: 0 });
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

  it('Admin SSR UI manages vault unlock/lock, TOTP ticket approval, proposal approval, and member activation', async () => {
    const {
      app: adminApp,
      adminCookie,
      adminTotpSecret,
    } = await createAuthenticatedTestAdmin(engine);

    // Unauthenticated access is always rejected in v1.6 (no anonymous loopback mode)
    expect((await adminApp.request('/')).status).toBe(401);

    // SSR dashboard renders core modules
    const dash = await adminApp.request('/', { headers: { Cookie: adminCookie } });
    expect(dash.status).toBe(200);
    const html = await dash.text();
    expect(html).toContain('LOCKED');
    expect(html).toContain('例外审批队列');
    expect(html).toContain('L2 访问票据放行台');

    // Verify all inline <script> blocks in SSR Dashboard & Login HTML are syntactically valid JS
    const scriptMatches = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g));
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const m of scriptMatches) {
      expect(() => new Script(m[1] ?? '')).not.toThrow();
    }
    const loginHtml = await (await adminApp.request('/login')).text();
    const loginScripts = Array.from(loginHtml.matchAll(/<script>([\s\S]*?)<\/script>/g));
    expect(loginScripts.length).toBeGreaterThan(0);
    for (const m of loginScripts) {
      expect(() => new Script(m[1] ?? '')).not.toThrow();
    }

    // Unlock & lock vault
    const unlockForm = new FormData();
    unlockForm.append('passphrase', 'server-test-passphrase-2026');
    const unlockRes = await adminApp.request('/vault/unlock', {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: unlockForm,
    });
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

    // Wrong TOTP -> 401; valid fresh personal TOTP -> 200 APPROVED
    const badForm = new FormData();
    badForm.append('totp', '000000');
    const badRes = await adminApp.request(`/tickets/${ticket.ticket_id}/approve`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: badForm,
    });
    expect(badRes.status).toBe(401);

    const goodForm = new FormData();
    goodForm.append('totp', generateTotpCode(adminTotpSecret, engine.currentTime().getTime()));
    const goodRes = await adminApp.request(`/tickets/${ticket.ticket_id}/approve`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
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
      headers: { Cookie: adminCookie },
    });
    expect(propApprove.status).toBe(200);
    expect(engine.vaultStore.hasArchived(fused.capture_id)).toBe(true);
    expect(engine.indexDb.getEntryMeta(fused.capture_id)?.body_plain).toBeNull();
    expect(engine.sessionEcho.size).toBe(0);

    // Issue a new credential via POST /credentials and verify it authenticates on /mcp
    const mintRes = await adminApp.request('/credentials', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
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
    const revRes = await adminApp.request('/credentials/c_admin_daily/revoke', {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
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

    // Create a member user via POST /users with browser Accept: text/html -> 303 redirect (no raw code in URL!)
    const userForm = new FormData();
    userForm.append('user_id', 'u_member_01');
    userForm.append('display_name', 'Partner');
    userForm.append('role', 'member');
    userForm.append('l2_arbiter_user_id', 'u_admin');
    const userRes = await adminApp.request('/users', {
      method: 'POST',
      headers: { Cookie: adminCookie, Accept: 'text/html' },
      body: userForm,
    });
    expect(userRes.status).toBe(303);
    expect(userRes.headers.get('location') ?? '').not.toContain('fkb_act_');

    // Unlocked dashboard shows decrypted L2 quarantine preview
    await engine.capture(ctx, {
      content: '装修三期预算 32000 元预览测试',
      domain: 'home',
      kind: 'note',
      audience: 'family',
      idempotency_key: 'adm-l2-preview',
    });
    const authedDash = await adminApp.request('/', { headers: { Cookie: adminCookie } });
    expect(authedDash.status).toBe(200);
    expect(await authedDash.text()).not.toContain('装修三期预算 32000 元预览测试');
    const proposalsDash = await adminApp.request('/?tab=proposals', { headers: { Cookie: adminCookie } });
    expect(proposalsDash.status).toBe(200);
    expect(await proposalsDash.text()).toContain('装修三期预算 32000 元预览测试');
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

  it('Admin UI extended management supports captures, promote, entry creation/lifecycle, user toggle, credential rotate, and ops', async () => {
    engine.setDryRun(false);
    const { app: adminApp, adminCookie } = await createAuthenticatedTestAdmin(engine);
    const authHeaders = { Cookie: adminCookie };

    // 1. Admin capture blocks L3 raw secret (INV-01) and accepts normal L1 note
    const l3Form = new FormData();
    l3Form.append('content', '银行卡号 4111 1111 1111 1111');
    l3Form.append('domain', 'home');
    l3Form.append('kind', 'note');
    l3Form.append('audience', 'private');
    const l3Res = await adminApp.request('/captures', { method: 'POST', headers: authHeaders, body: l3Form });
    expect(l3Res.status).toBe(403);

    const capForm = new FormData();
    capForm.append('content', '玄关鞋柜第二层放了备用雨伞');
    capForm.append('domain', 'home');
    capForm.append('kind', 'note');
    capForm.append('audience', 'family');
    const capRes = await adminApp.request('/captures', { method: 'POST', headers: authHeaders, body: capForm });
    expect(capRes.status).toBe(201);
    const capJson = (await capRes.json()) as { capture_id: string; status: string };
    expect(capJson.status).toBe('CAPTURED');

    // 2. Promote capture -> formal archived entry (dry_run=false commits directly)
    const promForm = new FormData();
    promForm.append('stub_title', '备用雨伞位置');
    promForm.append('type', 'fact');
    const promRes = await adminApp.request(`/captures/${capJson.capture_id}/promote`, {
      method: 'POST',
      headers: authHeaders,
      body: promForm,
    });
    expect(promRes.status).toBe(201);
    const promJson = (await promRes.json()) as { status: string; entry_id: string };
    expect(promJson.status).toBe('COMMITTED');

    // 3. Create entry directly + freeze/unfreeze lifecycle
    const entryForm = new FormData();
    entryForm.append('stub_title', '客厅加湿器滤芯型号');
    entryForm.append('audience', 'family');
    entryForm.append('domain', 'home');
    entryForm.append('type', 'fact');
    entryForm.append('importance', 'routine');
    entryForm.append('aliases', '加湿器,滤芯');
    entryForm.append('tags', '#家电, 客厅, 家电');
    entryForm.append('body', '使用小米无雾加湿器 3 Pro 滤芯。');
    const entryRes = await adminApp.request('/entries', { method: 'POST', headers: authHeaders, body: entryForm });
    expect(entryRes.status).toBe(201);
    const entryJson = (await entryRes.json()) as { entry_id: string };
    expect(JSON.parse(engine.indexDb.getEntryMeta(entryJson.entry_id)?.tags_json ?? '[]')).toEqual([
      '家电',
      '客厅',
    ]);

    // Verify search(tag) filters by normalized tag
    const adminCtx = {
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
    const tagSearch = engine.search(adminCtx, {
      query: '',
      tag: '#家电',
      include_recent_captures: false,
      unconsolidated_only: false,
      limit: 10,
    });
    expect(tagSearch.results.map((r) => r.id)).toContain(entryJson.entry_id);
    expect(tagSearch.results.find((r) => r.id === entryJson.entry_id)?.tags).toEqual(['家电', '客厅']);

    const freezeForm = new FormData();
    freezeForm.append('action', 'freeze');
    const freezeRes = await adminApp.request(`/entries/${entryJson.entry_id}/lifecycle`, {
      method: 'POST',
      headers: authHeaders,
      body: freezeForm,
    });
    expect(freezeRes.status).toBe(200);
    expect(engine.indexDb.getEntryMeta(entryJson.entry_id)?.stage).toBe('frozen');

    const unfreezeForm = new FormData();
    unfreezeForm.append('action', 'unfreeze');
    const unfreezeRes = await adminApp.request(`/entries/${entryJson.entry_id}/lifecycle`, {
      method: 'POST',
      headers: authHeaders,
      body: unfreezeForm,
    });
    expect(unfreezeRes.status).toBe(200);
    expect(engine.indexDb.getEntryMeta(entryJson.entry_id)?.stage).toBe('archived');

    // 3b. Inline edit updates title, tags, and body with version bump
    const editForm = new FormData();
    editForm.append('stub_title', '客厅加湿器滤芯型号（已核对）');
    editForm.append('tags', '#家电, 耗材');
    editForm.append('aliases', '加湿器,滤芯');
    editForm.append('body', '使用小米无雾加湿器 3 Pro 滤芯，每 6 个月更换。');
    const editRes = await adminApp.request(`/entries/${entryJson.entry_id}/edit`, {
      method: 'POST',
      headers: authHeaders,
      body: editForm,
    });
    expect(editRes.status).toBe(200);
    const editedMeta = engine.indexDb.getEntryMeta(entryJson.entry_id);
    expect(editedMeta?.stub_title).toBe('客厅加湿器滤芯型号（已核对）');
    expect(JSON.parse(editedMeta?.tags_json ?? '[]')).toEqual(['家电', '耗材']);

    // 4. Last admin cannot be disabled (409), while a member can be disabled & re-enabled + credential rotation
    const disableAdminForm = new FormData();
    disableAdminForm.append('status', 'DISABLED');
    expect(
      (await adminApp.request('/users/u_admin/status', { method: 'POST', headers: authHeaders, body: disableAdminForm }))
        .status,
    ).toBe(409);

    seedActiveMemberUser(engine, { userId: 'u_toggle_member', passphrase: 'member-toggle-pass' });
    const disableMemberForm = new FormData();
    disableMemberForm.append('status', 'DISABLED');
    const uRes = await adminApp.request('/users/u_toggle_member/status', {
      method: 'POST',
      headers: authHeaders,
      body: disableMemberForm,
    });
    expect(uRes.status).toBe(200);
    expect(engine.controlDb.getUser('u_toggle_member')?.status).toBe('DISABLED');

    const enableForm = new FormData();
    enableForm.append('status', 'ACTIVE');
    await adminApp.request('/users/u_toggle_member/status', {
      method: 'POST',
      headers: authHeaders,
      body: enableForm,
    });
    expect(engine.controlDb.getUser('u_toggle_member')?.status).toBe('ACTIVE');

    const rotRes = await adminApp.request('/credentials/c_admin_daily/rotate', {
      method: 'POST',
      headers: authHeaders,
    });
    expect(rotRes.status).toBe(200);
    const rotJson = (await rotRes.json()) as { bearer_token: string };
    expect(rotJson.bearer_token).toMatch(/^fkb_live_/);

    // 5. Ops reconcile & patrol + Dashboard HTML renders new visual overview & captures
    engine.indexDb.db.exec('DELETE FROM entries_meta');
    expect(engine.indexDb.listNonDeletedEntries()).toHaveLength(0);
    const recRes = await adminApp.request('/ops/reconcile', { method: 'POST', headers: authHeaders });
    expect(recRes.status).toBe(200);
    expect(
      engine.indexDb.listNonDeletedEntries().some((e) => e.stub_title.includes('客厅加湿器滤芯型号')),
    ).toBe(true);
    const patRes = await adminApp.request('/ops/patrol', { method: 'POST', headers: authHeaders });
    expect(patRes.status).toBe(200);

    const dashHtml = await (await adminApp.request('/', { headers: authHeaders })).text();
    expect(dashHtml).toContain('近 7 日知识写入趋势');
    expect(dashHtml).toContain('流水整理进度');
    expect(dashHtml).toContain('玄关鞋柜第二层放了备用雨伞');
    expect(dashHtml).toContain('客厅加湿器滤芯型号');
    expect(dashHtml).toContain('哈希链校验通过');

    // 6. On-demand L2 decrypt endpoint requires unlocked vault, returns no-store, and logs audit
    const l2EntryId = '01J00000000000000000000099';
    await engine.vaultStore.sealArchived({
      id: l2EntryId,
      version: 1,
      body: '机密退烧药剂量：每次 5ml',
    });
    engine.indexDb.upsertEntry(
      {
        id: l2EntryId,
        version: 1,
        stage: 'archived',
        sensitivity: 'L2',
        importance: 'high',
        audience: 'family',
        created_by: 'u_admin',
        updated_by: 'u_admin',
        type: 'fact',
        is_calibration: false,
        is_redline: false,
        domain: 'health',
        scope: 'global',
        recorded_at: '2026-12-14T10:00:00+08:00',
        valid_from: '2026-12-14T10:00:00+08:00',
        source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [] },
        confidence: 'verified',
        aliases: [],
        relations: [],
        attachments: [],
        stub_title: '退烧药记录',
      },
      null,
      'sha-l2-test',
    );

    // Locked -> 423, and GET / never leaks L2 plaintext
    const lockedDec = await adminApp.request(`/entries/${l2EntryId}/decrypt`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(lockedDec.status).toBe(423);
    const htmlWithL2 = await (await adminApp.request('/', { headers: authHeaders })).text();
    expect(htmlWithL2).not.toContain('机密退烧药剂量');

    // Unlocked -> 200 with Cache-Control: no-store
    await engine.keyring.unlock('server-test-passphrase-2026');
    const unlockedDec = await adminApp.request(`/entries/${l2EntryId}/decrypt`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(unlockedDec.status).toBe(200);
    expect(unlockedDec.headers.get('cache-control')).toBe('no-store');
    expect((await unlockedDec.json()) as { body: string }).toMatchObject({
      body: '机密退烧药剂量：每次 5ml',
    });
  });

  it('v1.2-v1.4 Admin UI enforces user_id session binding, private isolation, decision execution updates, and domain packs', async () => {
    engine.setDryRun(false);
    const { app: adminApp, adminCookie } = await createAuthenticatedTestAdmin(engine);

    // Create u_member_01 via /users (rejects direct admin_passphrase; issues activation code instead)
    const directPassRejected = await adminApp.request('/users', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: 'u_member_01',
        display_name: 'Partner',
        role: 'member',
        allowed_workspaces: [],
        l2_arbiter_user_id: 'u_admin',
        admin_passphrase: 'forbidden-direct-write',
      }),
    });
    expect(directPassRejected.status).toBe(400);

    const createMemberRes = await adminApp.request('/users', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: 'u_member_01',
        display_name: 'Partner',
        role: 'member',
        allowed_workspaces: [],
        l2_arbiter_user_id: 'u_admin',
      }),
    });
    expect(createMemberRes.status).toBe(201);
    const { activation_code } = (await createMemberRes.json()) as { activation_code: string };
    expect(activation_code).toMatch(/^fkb_act_/);

    // Member self-activates and skips initial MFA
    const actRes = await adminApp.request('/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: 'u_member_01',
        activation_code,
        passphrase: 'member-personal-pass-2026',
      }),
    });
    expect(actRes.status).toBe(200);
    const { flow_token } = (await actRes.json()) as { flow_token: string };
    const skipRes = await adminApp.request('/activate/skip-mfa', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flow_token }),
    });
    expect(skipRes.status).toBe(200);

    // Login as u_member_01
    const { sessionCookie: memberCookie } = await loginAdminSession(adminApp, {
      userId: 'u_member_01',
      passphrase: 'member-personal-pass-2026',
    });

    // Member cannot invoke admin-only ops routes -> 403
    expect(
      (await adminApp.request('/vault/lock', { method: 'POST', headers: { Cookie: memberCookie } })).status,
    ).toBe(403);

    // Propose a private member decision and a family decision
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
        label: 'WB',
        allowed_audiences: ['private', 'family'] as Array<'private' | 'family'>,
        workspace_whitelist: [],
        can_curate: false,
      },
    };
    const privDecId = '01J99900000000000000000001';
    const famDecId = '01J99900000000000000000002';
    const privQueued = await engine.propose(memberCtx, {
      action: 'create',
      frontmatter: {
        id: privDecId,
        version: 1,
        stage: 'archived',
        sensitivity: 'L1',
        importance: 'routine',
        audience: 'private',
        owner_id: 'u_member_01',
        created_by: 'u_member_01',
        updated_by: 'u_member_01',
        type: 'decision',
        is_calibration: false,
        is_redline: false,
        domain: 'home',
        scope: 'global',
        recorded_at: '2026-12-14T10:00:00+08:00',
        valid_from: '2026-12-14T10:00:00+08:00',
        source: { user_id: 'u_member_01', client_id: 'c_member_wb', capture_ids: [] },
        confidence: 'verified',
        aliases: [],
        relations: [],
        attachments: [],
        stub_title: '成员私密健身决定',
      },
      body: '成员私密健身正文 556677',
      change_summary: '私密健身决定',
      source_capture_ids: [],
      idempotency_key: 'srv-priv-dec',
    });
    expect(privQueued.status).toBe('QUEUED');
    if (privQueued.status !== 'QUEUED') throw new Error('expected queued');

    const famQueued = await engine.propose(memberCtx, {
      action: 'create',
      frontmatter: {
        id: famDecId,
        version: 1,
        stage: 'archived',
        sensitivity: 'L1',
        importance: 'routine',
        audience: 'family',
        created_by: 'u_member_01',
        updated_by: 'u_member_01',
        type: 'decision',
        is_calibration: false,
        is_redline: false,
        domain: 'home',
        scope: 'global',
        recorded_at: '2026-12-14T10:00:00+08:00',
        valid_from: '2026-12-14T10:00:00+08:00',
        source: { user_id: 'u_member_01', client_id: 'c_member_wb', capture_ids: [] },
        confidence: 'verified',
        aliases: [],
        relations: [],
        attachments: [],
        stub_title: '家庭周末出行决定',
      },
      body: '家庭周末去植物园。',
      change_summary: '家庭出行决定',
      source_capture_ids: [],
      idempotency_key: 'srv-fam-dec',
    });
    expect(famQueued.status).toBe('QUEUED');
    if (famQueued.status !== 'QUEUED') throw new Error('expected queued');

    // Unauthenticated request always rejected with 401
    const unauthRes = await adminApp.request(`/proposals/${famQueued.proposal_id}/approve`, {
      method: 'POST',
    });
    expect(unauthRes.status).toBe(401);

    // Admin CANNOT view or approve member's private decision (403 + hidden from GET /)
    const adminDash = await (await adminApp.request('/', { headers: { Cookie: adminCookie } })).text();
    expect(adminDash).not.toContain('成员私密健身正文 556677');
    const adminApprovePriv = await adminApp.request(`/proposals/${privQueued.proposal_id}/approve`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(adminApprovePriv.status).toBe(403);

    // Member CANNOT approve family decision (403), CAN approve own private decision (200)
    const memberApproveFam = await adminApp.request(`/proposals/${famQueued.proposal_id}/approve`, {
      method: 'POST',
      headers: { Cookie: memberCookie },
    });
    expect(memberApproveFam.status).toBe(403);

    const memberApprovePriv = await adminApp.request(`/proposals/${privQueued.proposal_id}/approve`, {
      method: 'POST',
      headers: { Cookie: memberCookie },
    });
    expect(memberApprovePriv.status).toBe(200);

    // Member updates own private decision execution status to not_started via HTTP route
    const execRes = await adminApp.request(`/decisions/${privDecId}/execution`, {
      method: 'POST',
      headers: { Cookie: memberCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ execution_status: 'not_started' }),
    });
    expect(execRes.status).toBe(200);
    const readPriv = await engine.get(memberCtx, { ids: [privDecId] });
    expect(readPriv.items[0]?.decision_state).toMatchObject({
      confirmed: true,
      confirmed_by: 'u_member_01',
      execution_status: 'not_started',
    });

    // Admin saves a v1.4 domain pack rule via POST /domain-packs (member gets 403)
    const packBody = JSON.stringify({
      pack_id: 'home-open-decisions',
      domain: 'home',
      question: '家庭还有哪些未决事项',
      purpose: '汇总决定与约束',
      filter: { include_pending_confirmations: true, max_items: 10, max_chars: 2000 },
    });
    expect(
      (
        await adminApp.request('/domain-packs', {
          method: 'POST',
          headers: { Cookie: memberCookie, 'Content-Type': 'application/json' },
          body: packBody,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await adminApp.request('/domain-packs', {
          method: 'POST',
          headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
          body: packBody,
        })
      ).status,
    ).toBe(201);
    expect(engine.indexDb.getDomainPack('home-open-decisions')?.question).toBe('家庭还有哪些未决事项');

    // Verify Admin UI pagination controls, DECISION_CONFIRM badge label, and recursive CAS stats
    const publicApp = createPublicApp({ engine });
    const attForm = new FormData();
    attForm.append(
      'file',
      new File(['# wiring note'], 'wiring.md', { type: 'text/markdown' }),
    );
    const attRes = await publicApp.request('/api/attachments', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: attForm,
    });
    expect(attRes.status).toBe(201);

    const dashHtml = await (
      await adminApp.request('/?tab=overview', { headers: { Cookie: adminCookie } })
    ).text();
    expect(dashHtml).toContain('id="pager-proposals"');
    expect(dashHtml).toContain('id="pager-credentials"');
    expect(dashHtml).toContain('id="pager-users"');
    expect(dashHtml).toContain('决定待确认');
    expect(dashHtml).toContain('1 文件');
  });

  it('Review regressions (P0-01, P0-02, P0-03, P1-09, P1-10): Admin space isolation, fail-closed L2 reject, personal TOTP, writable frontmatter', async () => {
    const authSecretKey = generateAuthSecretKeyHex();
    const seededAdmin = seedActiveAdminUser(engine, {
      authSecretKey,
      userId: 'u_admin',
      passphrase: 'admin-pw-rev',
      allowedWorkspaces: ['coding'],
    });
    seedActiveMemberUser(engine, {
      userId: 'u_member_01',
      displayName: 'Member',
      passphrase: 'member-pw-rev',
      allowedWorkspaces: [],
      l2ArbiterUserId: 'u_admin',
    });

    const adminApp = createAdminApp({ engine, authSecretKey });

    // Admin step-1 password without step-2 TOTP returns MFA_REQUIRED and does NOT grant session
    const step1Only = await adminApp.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'u_admin', passphrase: 'admin-pw-rev' }),
    });
    expect(step1Only.status).toBe(200);
    const step1Json = (await step1Only.json()) as { status: string; flow_token: string };
    expect(step1Json.status).toBe('MFA_REQUIRED');
    expect((await adminApp.request('/')).status).toBe(401);

    const { sessionCookie: adminCookie } = await loginAdminSession(adminApp, {
      userId: 'u_admin',
      passphrase: 'admin-pw-rev',
      totpSecret: seededAdmin.totpSecret,
      timestampMs: engine.currentTime().getTime() - 30_000,
    });

    // Member logs in without TOTP (unbound member)
    const { sessionCookie: memberCookie } = await loginAdminSession(adminApp, {
      userId: 'u_member_01',
      passphrase: 'member-pw-rev',
    });

    // P0-01: Seed workspace/coding L1 entry & capture — member (allowed_workspaces=[]) MUST NOT see or mutate them
    const adminCtx = {
      user: {
        user_id: 'u_admin',
        display_name: 'Admin',
        role: 'admin' as const,
        allowed_workspaces: ['coding'],
        l2_arbiter_user_id: 'u_admin',
      },
      client: {
        client_id: 'c_admin_test',
        user_id: 'u_admin',
        label: 'Admin Test',
        allowed_audiences: ['private', 'family', 'workspace'] as Array<'private' | 'family' | 'workspace'>,
        workspace_whitelist: null,
        can_curate: false,
      },
    };
    const codingCap = await engine.capture(adminCtx, {
      content: 'CODING_SECRET_CAPTURE_8811',
      domain: 'coding',
      kind: 'note',
      audience: 'workspace',
      idempotency_key: 'p001-coding-cap',
    });
    expect(codingCap.status).toBe('CAPTURED');

    const codingEntryId = '01JP001C0D1000000000000001';
    const codingEntryProp = await engine.propose(adminCtx, {
      action: 'create',
      frontmatter: {
        id: codingEntryId,
        version: 1,
        stage: 'archived',
        sensitivity: 'L1',
        importance: 'high',
        audience: 'workspace',
        created_by: 'u_admin',
        updated_by: 'u_admin',
        type: 'fact',
        is_calibration: false,
        is_redline: false,
        domain: 'coding',
        scope: 'global',
        recorded_at: engine.currentTime().toISOString(),
        valid_from: engine.currentTime().toISOString(),
        source: { user_id: 'u_admin', client_id: 'c_admin_test', capture_ids: [] },
        confidence: 'verified',
        aliases: [],
        tags: [],
        relations: [],
        attachments: [],
        stub_title: 'CODING_SECRET_TITLE_7722',
      },
      body: 'CODING_SECRET_BODY_7722',
      change_summary: 'seed coding entry',
      source_capture_ids: [],
      idempotency_key: 'p001-coding-entry',
    });
    if (codingEntryProp.status === 'QUEUED') {
      await engine.approveProposal(codingEntryProp.proposal_id, {
        userId: 'u_admin',
        verifiedSession: true,
      });
    }

    const memberDash = await (await adminApp.request('/', { headers: { Cookie: memberCookie } })).text();
    expect(memberDash).not.toContain('CODING_SECRET_CAPTURE_8811');
    expect(memberDash).not.toContain('CODING_SECRET_TITLE_7722');

    // Member attempting to edit unauthorized workspace entry or promote unauthorized capture -> 403
    const memberEditForm = new FormData();
    memberEditForm.append('stub_title', '篡改尝试');
    memberEditForm.append('body', '不应成功');
    const memberEditRes = await adminApp.request(`/entries/${codingEntryId}/edit`, {
      method: 'POST',
      headers: { Cookie: memberCookie },
      body: memberEditForm,
    });
    expect(memberEditRes.status).toBe(403);

    if (codingCap.status === 'CAPTURED') {
      const promoteForm = new FormData();
      promoteForm.append('stub_title', '越权归档尝试');
      const memberPromoteRes = await adminApp.request(`/captures/${codingCap.capture_id}/promote`, {
        method: 'POST',
        headers: { Cookie: memberCookie },
        body: promoteForm,
      });
      expect(memberPromoteRes.status).toBe(403);
    }

    // P1-10: Admin editing & lifecycle-updating an origin_verified=true entry succeeds
    expect(engine.indexDb.getEntryMeta(codingEntryId)?.origin_verified).toBe(1);
    const adminEditForm = new FormData();
    adminEditForm.append('stub_title', 'CODING_UPDATED_TITLE');
    adminEditForm.append('body', 'CODING_UPDATED_BODY');
    const adminEditRes = await adminApp.request(`/entries/${codingEntryId}/edit`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: adminEditForm,
    });
    expect(adminEditRes.status).toBe(200);

    const freezeForm = new FormData();
    freezeForm.append('action', 'freeze');
    const adminFreezeRes = await adminApp.request(`/entries/${codingEntryId}/lifecycle`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: freezeForm,
    });
    expect(adminFreezeRes.status).toBe(200);

    // P0-02: Sealed L2 proposal in family space — member CANNOT reject it
    const sealedCap = await engine.capture(adminCtx, {
      content: '家庭银行卡号与大额理财敏感记录 6222021234567890123',
      domain: 'finance',
      kind: 'note',
      audience: 'family',
      sensitivity_hint: 'L2',
      idempotency_key: 'p002-l2-cap',
    });
    expect(sealedCap.status).toBe('SEALED_PENDING_ARCHIVE');
    const l2Prop = engine.controlDb
      .listPendingProposals()
      .find((p) => p.exception_type === 'SENSITIVITY_FUSE');
    expect(l2Prop).toBeDefined();
    expect(l2Prop!.target_audience).toBe('family');
    expect(l2Prop!.target_domain).toBe('finance');

    const memberRejectL2 = await adminApp.request(`/proposals/${l2Prop!.proposal_id}/reject`, {
      method: 'POST',
      headers: { Cookie: memberCookie },
    });
    expect(memberRejectL2.status).toBe(403);
    expect(engine.controlDb.getProposal(l2Prop!.proposal_id)?.status).toBe('PENDING');
    expect(readFileSync(l2Prop!.payload_ref, 'utf8').length).toBeGreaterThan(0);

    // Admin CAN reject it cleanly (200), and second reject returns 404
    const adminRejectL2 = await adminApp.request(`/proposals/${l2Prop!.proposal_id}/reject`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(adminRejectL2.status).toBe(200);
    expect(engine.controlDb.getProposal(l2Prop!.proposal_id)?.status).toBe('REJECTED');
    const secondReject = await adminApp.request(`/proposals/${l2Prop!.proposal_id}/reject`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(secondReject.status).toBe(404);

    // P1-09: Pending ticket approval form renders TOTP input and enforces fresh personal TOTP
    const ticketId = '01JP109T0TP000000000000001';
    engine.controlDb.insertAccessTicket({
      ticket_id: ticketId,
      user_id: 'u_admin',
      client_id: 'c_admin_test',
      mode: 'consume',
      target_ids_json: JSON.stringify([codingEntryId]),
      intent: '验证个人 TOTP 放行',
      arbiter_user_id: 'u_admin',
      created_at: engine.currentTime().toISOString(),
    });
    const adminDashTickets = await (
      await adminApp.request('/?tab=tickets', { headers: { Cookie: adminCookie } })
    ).text();
    expect(adminDashTickets).toContain('name="totp"');

    const approveTicketNoTotp = await adminApp.request(`/tickets/${ticketId}/approve`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: new FormData(),
    });
    expect(approveTicketNoTotp.status).toBe(401);

    const approveTicketForm = new FormData();
    approveTicketForm.append('totp', generateTotpCode(seededAdmin.totpSecret, engine.currentTime().getTime()));
    const approveTicketWithTotp = await adminApp.request(`/tickets/${ticketId}/approve`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: approveTicketForm,
    });
    expect(approveTicketWithTotp.status).toBe(200);

    // P0-03: Disabling all users NEVER reverts AdminApp to anonymous access
    const userOnlyAuthApp = createAdminApp({ engine, authSecretKey });
    expect((await userOnlyAuthApp.request('/')).status).toBe(401);
    engine.controlDb.db.prepare("UPDATE users SET status = 'DISABLED'").run();
    expect((await userOnlyAuthApp.request('/')).status).toBe(401);
  });

  it('Admin UI server-side pagination slices SSR entries/captures and enforces INV-04 space isolation on /partials/*', async () => {
    engine.setDryRun(false);
    const { app: adminApp, adminCookie } = await createAuthenticatedTestAdmin(engine, {
      passphrase: 'admin-page-pass',
    });
    seedActiveMemberUser(engine, {
      userId: 'u_member_01',
      displayName: 'Member',
      passphrase: 'member-page-pass',
      allowedWorkspaces: [],
      l2ArbiterUserId: 'u_admin',
    });
    const { sessionCookie: memberCookie } = await loginAdminSession(adminApp, {
      userId: 'u_member_01',
      passphrase: 'member-page-pass',
    });

    const adminCtx = {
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
        label: 'Admin Daily',
        allowed_audiences: ['private', 'family', 'workspace'] as Array<'private' | 'family' | 'workspace'>,
        workspace_whitelist: null,
        can_curate: false,
      },
    };
    const memberCtx = {
      user: {
        user_id: 'u_member_01',
        display_name: 'Member',
        role: 'member' as const,
        allowed_workspaces: [],
        l2_arbiter_user_id: 'u_admin',
      },
      client: {
        client_id: 'c_member_daily',
        user_id: 'u_member_01',
        label: 'Member Daily',
        allowed_audiences: ['private', 'family'] as Array<'private' | 'family'>,
        workspace_whitelist: [],
        can_curate: false,
      },
    };

    const makeFm = (
      idx: number,
      opts: {
        audience: 'family' | 'private' | 'workspace';
        domain: string;
        owner_id?: string;
        user_id: string;
        tags?: string[];
        title: string;
      },
    ) => ({
      id: `01JPAG0000000000000000${String(idx).padStart(4, '0')}`,
      version: 1,
      stage: 'archived' as const,
      sensitivity: 'L1' as const,
      importance: 'routine' as const,
      audience: opts.audience,
      ...(opts.owner_id ? { owner_id: opts.owner_id } : {}),
      created_by: opts.user_id,
      updated_by: opts.user_id,
      type: 'fact' as const,
      is_calibration: false,
      is_redline: false,
      domain: opts.domain,
      scope: 'global',
      recorded_at: `2026-12-14T10:${String(idx).padStart(2, '0')}:00+08:00`,
      valid_from: `2026-12-14T10:${String(idx).padStart(2, '0')}:00+08:00`,
      source: { user_id: opts.user_id, client_id: 'c_admin_daily', capture_ids: [] },
      confidence: 'verified' as const,
      aliases: [],
      tags: opts.tags ?? [],
      relations: [],
      attachments: [],
      stub_title: opts.title,
    });

    // Seed 18 family entries + 3 workspace/coding entries + 2 member private entries = 23 total
    // Admin sees 21 (18 family + 3 coding); Member sees 20 (18 family + 2 member private)
    for (let i = 1; i <= 18; i++) {
      engine.indexDb.upsertEntry(
        makeFm(i, {
          audience: 'family',
          domain: 'home',
          user_id: 'u_admin',
          tags: i <= 3 ? ['滤网'] : ['家居'],
          title: `家庭测试条目 #${i}`,
        }),
        `家庭测试正文 #${i}`,
        `sha-fam-${i}`,
      );
    }
    for (let i = 19; i <= 21; i++) {
      engine.indexDb.upsertEntry(
        makeFm(i, {
          audience: 'workspace',
          domain: 'coding',
          user_id: 'u_admin',
          tags: ['工程'],
          title: `CODING_ISOLATED_ENTRY_${i}`,
        }),
        `CODING_ISOLATED_BODY_${i}`,
        `sha-code-${i}`,
      );
    }
    for (let i = 22; i <= 23; i++) {
      engine.indexDb.upsertEntry(
        makeFm(i, {
          audience: 'private',
          domain: 'home',
          owner_id: 'u_member_01',
          user_id: 'u_member_01',
          tags: ['私密'],
          title: `MEMBER_PRIVATE_ENTRY_${i}`,
        }),
        `MEMBER_PRIVATE_BODY_${i}`,
        `sha-priv-${i}`,
      );
    }

    // Seed 14 family captures + 2 workspace/coding captures
    for (let i = 1; i <= 14; i++) {
      await engine.capture(adminCtx, {
        content: `日常流水分页测试 #${i}`,
        domain: 'home',
        kind: 'note',
        audience: 'family',
        idempotency_key: `pag-cap-fam-${i}`,
      });
    }
    for (let i = 1; i <= 2; i++) {
      await engine.capture(adminCtx, {
        content: `CODING_ISOLATED_CAPTURE_${i}`,
        domain: 'coding',
        kind: 'note',
        audience: 'workspace',
        idempotency_key: `pag-cap-code-${i}`,
      });
    }
    await engine.capture(memberCtx, {
      content: 'MEMBER_PRIVATE_CAPTURE_1',
      domain: 'home',
      kind: 'note',
      audience: 'private',
      idempotency_key: 'pag-cap-priv-1',
    });

    // 1. Admin GET /?tab=entries renders ONLY 15 entry items & 12 capture items in SSR HTML, while badges keep true authorized totals (21 entries)
    const adminHtml = await (
      await adminApp.request('/?tab=entries', { headers: { Cookie: adminCookie } })
    ).text();
    expect((adminHtml.match(/<details class="entry-item /g) ?? []).length).toBe(15);
    expect((adminHtml.match(/<div class="capture-item /g) ?? []).length).toBe(12);
    expect(adminHtml).toMatch(/data-tab="entries"[\s\S]*?<span class="rounded-full[^>]*>21<\/span>/);
    expect(adminHtml).toContain('data-server-mode="1"');
    expect(adminHtml).not.toContain('MEMBER_PRIVATE_ENTRY_22');
    expect(adminHtml).not.toContain('MEMBER_PRIVATE_CAPTURE_1');

    // 2. Partial entries pagination (page 2 returns remaining 6 items) + tag filter + Cache-Control: no-store
    const page2Res = await adminApp.request('/partials/entries?epage=2&esize=15', {
      headers: { Cookie: adminCookie },
    });
    expect(page2Res.status).toBe(200);
    expect(page2Res.headers.get('cache-control')).toBe('no-store');
    const page2Json = (await page2Res.json()) as {
      itemsHtml: string;
      totalItems: number;
      matchedCount: number;
      page: number;
      size: number;
      totalPages: number;
    };
    expect(page2Json).toMatchObject({ totalItems: 21, matchedCount: 21, page: 2, size: 15, totalPages: 2 });
    expect((page2Json.itemsHtml.match(/<details class="entry-item /g) ?? []).length).toBe(6);

    const tagFilterRes = await adminApp.request('/partials/entries?etag=%E6%BB%A4%E7%BD%91', {
      headers: { Cookie: adminCookie },
    });
    const tagFilterJson = (await tagFilterRes.json()) as { matchedCount: number; totalItems: number; itemsHtml: string };
    expect(tagFilterJson).toMatchObject({ totalItems: 21, matchedCount: 3 });
    expect((tagFilterJson.itemsHtml.match(/<details class="entry-item /g) ?? []).length).toBe(3);

    // 3. INV-04 space isolation on /partials/entries & /partials/captures for member
    const memberCodingEntries = await (
      await adminApp.request('/partials/entries?eq=CODING_ISOLATED', {
        headers: { Cookie: memberCookie },
      })
    ).json() as { totalItems: number; matchedCount: number; itemsHtml: string };
    expect(memberCodingEntries).toMatchObject({ totalItems: 20, matchedCount: 0, itemsHtml: '' });

    const memberCodingCaptures = await (
      await adminApp.request('/partials/captures?cq=CODING_ISOLATED', {
        headers: { Cookie: memberCookie },
      })
    ).json() as { totalItems: number; matchedCount: number; itemsHtml: string };
    expect(memberCodingCaptures).toMatchObject({ totalItems: 15, matchedCount: 0, itemsHtml: '' });

    const memberCapturesPage2 = await (
      await adminApp.request('/partials/captures?cpage=2&csize=12', {
        headers: { Cookie: memberCookie },
      })
    ).json() as { totalItems: number; matchedCount: number; page: number; totalPages: number; itemsHtml: string };
    expect(memberCapturesPage2).toMatchObject({ totalItems: 15, matchedCount: 15, page: 2, totalPages: 2 });
    expect((memberCapturesPage2.itemsHtml.match(/<div class="capture-item /g) ?? []).length).toBe(3);
  });
});
