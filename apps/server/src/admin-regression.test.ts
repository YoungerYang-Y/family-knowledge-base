import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FkbCoreEngine } from '@fkb/core';
import { generateAuthSecretKeyHex, VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import { EntryFrontmatterSchema } from '@fkb/schema';
import { computeEntryContentHash } from '@fkb/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAdminApp } from './admin-app.js';
import { generateBearerToken, hashBearerToken } from './auth-gateway.js';
import { initVaultDataDir } from './cli/init-vault.js';
import { createPublicApp } from './index.js';
import { createWebhookNotifier, runMaintenancePatrol } from './patrol.js';
import {
  createAuthenticatedTestAdmin,
  loginAdminSession,
  seedActiveMemberUser,
} from './test-auth-helper.js';
import { generateTotpCode, generateTotpSecret } from './totp.js';

describe('管理端权限与身份回归', () => {
  let dataDir: string;
  let engine: FkbCoreEngine;
  let keyring: VaultKeyring;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'fkb-admin-regression-'));
    const init = await initVaultDataDir({ dataDir, masterPassphrase: 'admin-regression-pass-2026' });
    keyring = new VaultKeyring(JSON.parse(readFileSync(init.vaultConfigFile, 'utf8')) as VaultConfigFile);
    engine = new FkbCoreEngine({
      dataDir,
      keyring,
      now: () => new Date('2026-12-14T10:00:00+08:00'),
    });
  });

  afterEach(() => {
    engine?.close();
    keyring?.lock();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('登录页要求必填用户 ID，未绑定成员直登，已绑定成员与管理员强制两步动态码', async () => {
    const { app, authSecretKey, adminTotpSecret, adminPassphrase } =
      await createAuthenticatedTestAdmin(engine);
    const memberTotpSecret = generateTotpSecret();
    seedActiveMemberUser(engine, {
      userId: 'u_member',
      displayName: '成员',
      passphrase: 'member-pass-1',
    });

    const html = await (await app.request('/login')).text();
    expect(html).toContain('name="user_id"');
    expect(html).toContain('required');
    expect(html).not.toContain('默认主管理员');

    // Missing user_id -> 401
    expect(
      (
        await app.request('/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ passphrase: adminPassphrase }),
        })
      ).status,
    ).toBe(401);

    // Unbound member logs in directly in Step 1
    const memberDirect = await app.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'u_member', passphrase: 'member-pass-1' }),
    });
    expect(memberDirect.status).toBe(200);
    expect((await memberDirect.json()) as { status: string }).toMatchObject({ status: 'LOGGED_IN' });

    // Admin requires Step 2 TOTP
    const adminStep1 = await app.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'u_admin', passphrase: adminPassphrase }),
    });
    expect(adminStep1.status).toBe(200);
    const adminStep1Json = (await adminStep1.json()) as { status: string; flow_token: string };
    expect(adminStep1Json.status).toBe('MFA_REQUIRED');
    const adminStep2 = await app.request('/login/totp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        flow_token: adminStep1Json.flow_token,
        totp: generateTotpCode(adminTotpSecret, engine.currentTime().getTime()),
      }),
    });
    expect(adminStep2.status).toBe(200);

    // Member with personal TOTP bound requires Step 2 TOTP
    seedActiveMemberUser(engine, {
      authSecretKey,
      userId: 'u_member_mfa',
      displayName: '绑定成员',
      passphrase: 'member-mfa-pass',
      totpSecret: memberTotpSecret,
    });
    const mfaStep1 = await app.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'u_member_mfa', passphrase: 'member-mfa-pass' }),
    });
    const mfaStep1Json = (await mfaStep1.json()) as { status: string; flow_token: string };
    expect(mfaStep1Json.status).toBe('MFA_REQUIRED');
    const mfaStep2 = await app.request('/login/totp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        flow_token: mfaStep1Json.flow_token,
        totp: generateTotpCode(memberTotpSecret, engine.currentTime().getTime()),
      }),
    });
    expect(mfaStep2.status).toBe(200);
  });

  it('成员 JSON 和表单录入按统一 actor ID 契约拒绝非法用户及裁决人 ID', async () => {
    const { app, adminCookie } = await createAuthenticatedTestAdmin(engine);
    for (const userId of ['bad.id', '../bad', 'bad id', '', 'a'.repeat(65)]) {
      for (const json of [true, false]) {
        const payload = { user_id: userId, display_name: '无效成员', role: 'member', l2_arbiter_user_id: 'u_admin' };
        const res = await app.request('/users', {
          method: 'POST',
          ...(json
            ? { headers: { Cookie: adminCookie, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
            : { headers: { Cookie: adminCookie }, body: new URLSearchParams(payload) }),
        });
        expect(res.status, `${json ? 'JSON' : '表单'}:${userId}`).toBe(400);
        expect(engine.controlDb.getUser(userId)).toBeNull();
      }
    }
    const invalidArbiter = await app.request('/users', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'u_valid', display_name: '有效成员', role: 'member', l2_arbiter_user_id: 'bad.id' }),
    });
    expect(invalidArbiter.status).toBe(400);
    expect(engine.controlDb.getUser('u_valid')).toBeNull();
    const valid = await app.request('/users', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: 'u_valid-01', display_name: '有效成员', role: 'member', l2_arbiter_user_id: 'u_admin' }),
    });
    expect(valid.status).toBe(201);
    expect(engine.controlDb.getUser('u_valid-01')?.display_name).toBe('有效成员');
  });

  it('存量含点号 ID 可登录并使用会话，篡改 Cookie 无效', async () => {
    const { app } = await createAuthenticatedTestAdmin(engine);
    seedActiveMemberUser(engine, {
      userId: 'legacy.member',
      displayName: '存量成员',
      passphrase: 'legacy-pass-1',
    });
    const { sessionCookie } = await loginAdminSession(app, {
      userId: 'legacy.member',
      passphrase: 'legacy-pass-1',
    });
    expect((await app.request('/', { headers: { Cookie: sessionCookie } })).status).toBe(200);
    expect((await app.request('/', { headers: { Cookie: `${sessionCookie}tampered` } })).status).toBe(401);
  });

  it('空间未知的旧密文提案对管理员和成员均默认隐藏', async () => {
    const proposalId = '01J00000000000000000000901';
    const payloadRef = await engine.vaultStore.sealQuarantine(proposalId, { body: 'UNKNOWN_SEALED_BODY' });
    engine.controlDb.insertProposal({
      proposal_id: proposalId,
      proposer_user_id: 'u_admin',
      proposer_client_id: 'c_admin_daily',
      exception_type: 'SENSITIVITY_FUSE',
      target_entry_id: null,
      base_version: null,
      old_summary_line: null,
      new_summary_line: 'UNKNOWN_SEALED_SUMMARY',
      source_line: 'UNKNOWN_SEALED_SOURCE',
      payload_ref: payloadRef,
      arbiter_user_id: 'u_admin',
      created_at: engine.currentTime().toISOString(),
    });
    const { app, adminCookie } = await createAuthenticatedTestAdmin(engine);
    seedActiveMemberUser(engine, { userId: 'u_member', displayName: '成员', passphrase: 'member-pass-1' });
    const { sessionCookie: memberCookie } = await loginAdminSession(app, {
      userId: 'u_member',
      passphrase: 'member-pass-1',
    });

    for (const cookie of [adminCookie, memberCookie]) {
      for (const unlocked of [true, false]) {
        if (unlocked) await keyring.unlock('admin-regression-pass-2026');
        else keyring.lock();
        expect(await (await app.request('/', { headers: { Cookie: cookie } })).text()).not.toContain(
          'UNKNOWN_SEALED_',
        );
      }
      await keyring.unlock('admin-regression-pass-2026');
      engine.controlDb.db.prepare("UPDATE proposals_queue SET status = 'REJECTED' WHERE proposal_id = ?").run(proposalId);
      expect(await (await app.request('/', { headers: { Cookie: cookie } })).text()).not.toContain(
        'UNKNOWN_SEALED_',
      );
      engine.controlDb.db.prepare("UPDATE proposals_queue SET status = 'PENDING' WHERE proposal_id = ?").run(proposalId);
    }
    expect(engine.controlDb.getProposal(proposalId)?.status).toBe('PENDING');
    expect(readFileSync(payloadRef, 'utf8')).toContain('BEGIN AGE ENCRYPTED FILE');
  }, 15000);

  it.each(['deleted', 'L2', 'private'] as const)(
    '观察祖先来源变为 %s 后，看板、提案新旧正文及摘要和计数均隐藏',
    async (change) => {
      const source = EntryFrontmatterSchema.parse({
        id: '01J00000000000000000000801',
        version: 1,
        stage: 'archived',
        sensitivity: 'L1',
        importance: 'routine',
        audience: 'family',
        created_by: 'u_admin',
        updated_by: 'u_admin',
        type: 'fact',
        domain: 'home',
        recorded_at: engine.currentTime().toISOString(),
        valid_from: engine.currentTime().toISOString(),
        source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [] },
        stub_title: 'VISIBLE_SOURCE',
      });
      engine.indexDb.upsertEntry(source, 'VISIBLE_SOURCE_BODY', 'source-sha');
      const middleBody = 'VISIBLE_MIDDLE_BODY';
      const middle = EntryFrontmatterSchema.parse({
        ...source,
        id: '01J00000000000000000000802',
        stub_title: 'VISIBLE_MIDDLE',
        relations: [{ target_id: source.id, rel: 'derived_from' }],
      });
      engine.indexDb.upsertEntry(middle, middleBody, 'middle-sha');
      const observation = EntryFrontmatterSchema.parse({
        ...source,
        id: '01J00000000000000000000803',
        stub_title: 'OBS_SECRET_ARCHIVED_TITLE',
        knowledge_kind: 'observation',
        confidence: 'inferred',
        tags: ['obs-secret-tag'],
        evidence: [
          {
            entry_id: middle.id,
            version: 1,
            content_hash: computeEntryContentHash(middle, middleBody),
            role: 'supports',
          },
        ],
      });
      engine.indexDb.upsertEntry(observation, 'OBS_SECRET_OLD_BODY', 'observation-sha');
      const pending = { ...observation, id: '01J00000000000000000000804', stub_title: 'OBS_SECRET_PENDING_TITLE' };
      for (const [id, fm, targetId, summary] of [
        ['01J00000000000000000000811', pending, null, 'OBS_SECRET_PENDING_SUMMARY'],
        ['01J00000000000000000000812', { ...observation, version: 2, knowledge_kind: 'assertion' }, observation.id, 'OBS_SECRET_DIFF_SUMMARY'],
        ['01J00000000000000000000813', observation, null, 'OBS_SECRET_HISTORY_SUMMARY'],
      ] as const) {
        engine.controlDb.insertProposal({
          proposal_id: id,
          proposer_user_id: 'u_admin',
          proposer_client_id: 'c_admin_daily',
          exception_type: 'HIGH_IMPORTANCE',
          target_entry_id: targetId,
          base_version: targetId ? 1 : null,
          old_summary_line: 'OBS_SECRET_OLD_SUMMARY',
          new_summary_line: summary,
          source_line: 'OBS_SECRET_SOURCE_LINE',
          payload_ref: JSON.stringify({ frontmatter: fm, body: 'OBS_SECRET_PENDING_BODY' }),
          arbiter_user_id: 'u_admin',
          created_at: engine.currentTime().toISOString(),
        });
      }
      engine.controlDb.db
        .prepare("UPDATE proposals_queue SET status = 'REJECTED' WHERE proposal_id = ?")
        .run('01J00000000000000000000813');

      const { app, adminCookie: cookie } = await createAuthenticatedTestAdmin(engine);
      const before = await (await app.request('/', { headers: { Cookie: cookie } })).text();
      for (const marker of [
        'OBS_SECRET_ARCHIVED_TITLE',
        'OBS_SECRET_OLD_BODY',
        'OBS_SECRET_PENDING_BODY',
        'OBS_SECRET_HISTORY_SUMMARY',
        'obs-secret-tag',
      ]) {
        expect(before.includes(marker), marker).toBe(true);
      }
      engine.indexDb.upsertEntry({ ...middle, version: 2 }, 'MIDDLE_UPDATED_BODY', 'middle-v2-sha');
      const stale = await (await app.request('/', { headers: { Cookie: cookie } })).text();
      expect(stale.includes('OBS_SECRET_ARCHIVED_TITLE')).toBe(true);
      expect(stale.includes('OBS_SECRET_PENDING_BODY')).toBe(true);
      engine.indexDb.upsertEntry(
        EntryFrontmatterSchema.parse({
          ...source,
          version: 2,
          ...(change === 'deleted'
            ? { stage: 'deleted' }
            : change === 'L2'
              ? { sensitivity: 'L2' }
              : { audience: 'private', owner_id: 'u_other' }),
        }),
        change === 'L2' ? null : 'SOURCE_CHANGED',
        'source-updated-sha',
      );
      const after = await (await app.request('/', { headers: { Cookie: cookie } })).text();
      expect(after.includes('OBS_SECRET_')).toBe(false);
      expect(after.includes('obs-secret-tag')).toBe(false);
      expect(after.includes('MIDDLE_UPDATED_BODY')).toBe(true);
      const expectedEntries = change === 'L2' ? 2 : 1;
      expect(after).toContain(`id="entry-count-label">显示 ${expectedEntries} / ${expectedEntries} 条`);
      expect(after).toContain('当前没有待裁决提案');
      expect(after).toContain('暂无历史裁决记录');
    },
  );

  it('服务端会话跨重启持久化，单用户修改密码仅令该用户旧会话失效', async () => {
    const authSecretKey = generateAuthSecretKeyHex();
    const { app: app1, adminCookie } = await createAuthenticatedTestAdmin(engine, { authSecretKey });
    seedActiveMemberUser(engine, {
      userId: 'u_member',
      displayName: '成员',
      passphrase: 'member-pass-1',
    });
    const { sessionCookie: memberCookie } = await loginAdminSession(app1, {
      userId: 'u_member',
      passphrase: 'member-pass-1',
    });

    // Simulated server restart: new createAdminApp shares control.sqlite web_sessions
    const app2 = createAdminApp({ engine, authSecretKey });
    expect((await app2.request('/', { headers: { Cookie: adminCookie } })).status).toBe(200);
    expect((await app2.request('/', { headers: { Cookie: memberCookie } })).status).toBe(200);

    // Changing u_member password invalidates ONLY u_member's old cookie; u_admin remains logged in
    const chg = await app2.request('/account/password', {
      method: 'POST',
      headers: { Cookie: memberCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        current_passphrase: 'member-pass-1',
        new_passphrase: 'member-pass-2',
      }),
    });
    expect(chg.status).toBe(200);
    expect((await app2.request('/', { headers: { Cookie: memberCookie } })).status).toBe(401);
    expect((await app2.request('/', { headers: { Cookie: adminCookie } })).status).toBe(200);
  });

  it('跨源及跨端口 POST 写请求一律 403 拦截，同源与无 Origin CLI 请求正常放行', async () => {
    const { app } = await createAuthenticatedTestAdmin(engine);
    seedActiveMemberUser(engine, { userId: 'u_csrf_member', passphrase: 'csrf-member-pass' });
    const blockedHeaders: Array<Record<string, string>> = [
      { Host: '127.0.0.1:8788', Origin: 'https://evil.example' },
      { Host: '127.0.0.1:8788', Origin: 'http://127.0.0.1:3000' },
      { Host: '127.0.0.1:8788', Origin: 'null' },
      { Host: '127.0.0.1:8788', 'Sec-Fetch-Site': 'cross-site' },
      { Host: '127.0.0.1:8788', 'Sec-Fetch-Site': 'same-site' },
    ];
    for (const extraHeaders of blockedHeaders) {
      const res = await app.request('/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...extraHeaders },
        body: JSON.stringify({ user_id: 'u_csrf_member', passphrase: 'csrf-member-pass' }),
      });
      expect(res.status, JSON.stringify(extraHeaders)).toBe(403);
    }

    // Same-origin browser request succeeds
    const sameOrigin = await app.request('/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: '127.0.0.1:8788',
        Origin: 'http://127.0.0.1:8788',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ user_id: 'u_csrf_member', passphrase: 'csrf-member-pass' }),
    });
    expect(sameOrigin.status).toBe(200);
  });

  it('普通成员会话首屏不暴露全局审计与附件计数，管理员治理页实时校验审计链', async () => {
    const { app, adminCookie } = await createAuthenticatedTestAdmin(engine);
    seedActiveMemberUser(engine, {
      userId: 'u_member',
      displayName: '成员',
      passphrase: 'member-stats-pass',
    });
    const ym = engine.currentTime().toISOString().slice(0, 7);
    engine.auditStore.append({
      timestamp: `${ym}-14T10:00:00+08:00`,
      actor_user_id: 'u_admin',
      actor_client_id: 'c_admin_daily',
      action: 'PATROL',
      target_ids: [],
      result: 'OK',
    });

    const { sessionCookie: memberCookie } = await loginAdminSession(app, {
      userId: 'u_member',
      passphrase: 'member-stats-pass',
    });

    const memberHtml = await (await app.request('/', { headers: { Cookie: memberCookie } })).text();
    expect(memberHtml).toContain('完整 (0 条)');
    const adminHtml = await (
      await app.request('/?tab=governance', { headers: { Cookie: adminCookie } })
    ).text();
    expect(adminHtml).toMatch(/完整 \(\d+ 条\)/);
    expect(adminHtml).not.toContain('完整 (0 条)');
  });

  it('POST /api/attachments 对超限 Content-Length 与超大 chunked 流中途截断并返回 413', async () => {
    const token = generateBearerToken();
    engine.controlDb.upsertClientCredential({
      client_id: 'c_attach_test',
      user_id: 'u_admin',
      label: 'Attach Test',
      auth_type: 'bearer',
      secret_hash: hashBearerToken(token),
      allowed_audiences_json: JSON.stringify(['family', 'private']),
      workspace_whitelist_json: null,
      can_curate: 0,
      rate_limit_rpm: 60,
      daily_write_quota: 300,
      revoked_at: null,
      created_at: engine.currentTime().toISOString(),
    });
    const pubApp = createPublicApp({ engine });

    const clRes = await pubApp.request('/api/attachments', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'multipart/form-data; boundary=----fkb',
        'Content-Length': String(30 * 1024 * 1024),
      },
      body: 'tiny',
    });
    expect(clRes.status).toBe(413);

    let chunksPulled = 0;
    let streamCancelled = false;
    const chunkSize = 1024 * 1024;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        if (chunksPulled > 50) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(chunkSize));
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const streamReq = new Request('http://localhost/api/attachments', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'multipart/form-data; boundary=----fkb',
      },
      body: hugeStream,
      duplex: 'half',
    });
    const streamRes = await pubApp.request(streamReq);
    expect(streamRes.status).toBe(413);
    expect(streamCancelled).toBe(true);
    expect(chunksPulled).toBeLessThan(25);
  });

  it('巡检清理 30 天过期幂等记录、隔离 Webhook 推送异常并为 Webhook 请求注入超时信号', async () => {
    engine.controlDb.putIdempotency({
      idem_key: 'idem-old-31d',
      client_id: 'c_admin_daily',
      tool_name: 'capture',
      req_hash: 'old-hash',
      response_json: '{"status":"CAPTURED"}',
      created_at: '2026-11-10T00:00:00.000Z',
    });
    engine.controlDb.putIdempotency({
      idem_key: 'idem-recent-1d',
      client_id: 'c_admin_daily',
      tool_name: 'capture',
      req_hash: 'new-hash',
      response_json: '{"status":"CAPTURED"}',
      created_at: '2026-12-13T10:00:00.000Z',
    });
    engine.controlDb.setState('last_steward_sync_at', '2026-12-10T00:00:00.000Z');

    let capturedSignal: AbortSignal | null | undefined;
    const failingWebhook = createWebhookNotifier({
      url: 'https://hooks.example.test/fkb',
      provider: 'feishu',
      timeoutMs: 2_500,
      fetchImpl: async (_url, init) => {
        capturedSignal = init?.signal;
        return new Response('bad gateway', { status: 502 });
      },
    });

    const patrolRes = await runMaintenancePatrol(engine, failingWebhook, new Date('2026-12-14T10:00:00Z'));
    expect(patrolRes.prunedIdempotencyCount).toBe(1);
    expect(engine.controlDb.getIdempotency('idem-old-31d', 'c_admin_daily')).toBeNull();
    expect(engine.controlDb.getIdempotency('idem-recent-1d', 'c_admin_daily')).not.toBeNull();
    expect(patrolRes.alerts.some((a) => a.code === 'STEWARD_OFFLINE')).toBe(true);
    expect(patrolRes.webhookFailures).toHaveLength(1);
    expect(patrolRes.webhookFailures[0]!.code).toBe('STEWARD_OFFLINE');
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
  });

  it('管理面密钥环解锁/锁定与票据批准/拒绝均写入审计哈希链且零口令残留', async () => {
    const { app, adminCookie, adminTotpSecret } = await createAuthenticatedTestAdmin(engine);
    const badForm = new FormData();
    badForm.append('passphrase', 'WRONG_SECRET_PASSPHRASE_999');
    expect(
      (await app.request('/vault/unlock', { method: 'POST', headers: { Cookie: adminCookie }, body: badForm }))
        .status,
    ).toBe(401);

    const okForm = new FormData();
    okForm.append('passphrase', 'admin-regression-pass-2026');
    expect(
      (await app.request('/vault/unlock', { method: 'POST', headers: { Cookie: adminCookie }, body: okForm }))
        .status,
    ).toBe(200);
    expect(
      (await app.request('/vault/lock', { method: 'POST', headers: { Cookie: adminCookie } })).status,
    ).toBe(200);

    engine.controlDb.insertAccessTicket({
      ticket_id: 't_audit_approve',
      user_id: 'u_admin',
      client_id: 'c_admin_daily',
      mode: 'consume',
      target_ids_json: JSON.stringify(['01J00000000000000000000991']),
      intent: '审计批准测试',
      arbiter_user_id: 'u_admin',
      created_at: engine.currentTime().toISOString(),
    });
    engine.controlDb.insertAccessTicket({
      ticket_id: 't_audit_deny',
      user_id: 'u_admin',
      client_id: 'c_admin_daily',
      mode: 'consume',
      target_ids_json: JSON.stringify(['01J00000000000000000000992']),
      intent: '审计拒绝测试',
      arbiter_user_id: 'u_admin',
      created_at: engine.currentTime().toISOString(),
    });

    const approveForm = new FormData();
    approveForm.append('totp', generateTotpCode(adminTotpSecret, engine.currentTime().getTime()));
    expect(
      (
        await app.request('/tickets/t_audit_approve/approve', {
          method: 'POST',
          headers: { Cookie: adminCookie },
          body: approveForm,
        })
      ).status,
    ).toBe(200);
    expect(
      (await app.request('/tickets/t_audit_deny/deny', { method: 'POST', headers: { Cookie: adminCookie } }))
        .status,
    ).toBe(200);

    const ym = engine.currentTime().toISOString().slice(0, 7);
    expect(engine.auditStore.verifyMonthChain(ym).valid).toBe(true);
    const rawAudit = readFileSync(join(engine.paths.auditDir, `audit-${ym}.jsonl`), 'utf8');
    expect(rawAudit).toContain('"action":"VAULT_UNLOCK_FAILED"');
    expect(rawAudit).toContain('"action":"VAULT_UNLOCKED"');
    expect(rawAudit).toContain('"action":"VAULT_LOCKED"');
    expect(rawAudit).toContain('"action":"TICKET_APPROVED"');
    expect(rawAudit).toContain('"action":"TICKET_DENIED"');
    expect(rawAudit).not.toContain('WRONG_SECRET_PASSPHRASE_999');
    expect(rawAudit).not.toContain('admin-regression-pass-2026');
    expect(rawAudit).not.toContain(adminTotpSecret);
  });
});
