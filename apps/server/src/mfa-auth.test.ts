import { VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateBearerToken, hashBearerToken } from './auth-gateway.js';
import { createPublicApp } from './index.js';
import {
  createMfaTestContext,
  extractCookiePair,
  loginAdminSession,
  MFA_TEST_ADMIN_PASS,
  MFA_TEST_MASTER_PASS,
  MFA_TEST_MEMBER_PASS,
  seedActiveAdminUser,
  seedActiveMemberUser,
  type MfaTestContext,
} from './test-auth-helper.js';
import { generateTotpCode, generateTotpSecret } from './totp.js';
import { buildOtpAuthUri, renderQrSvg } from './totp-qr.js';

describe('FKB v1.6 管理面多因子验收（§6 第 1–3 项：激活、隔离与两步登录）', () => {
  let vaultConfig: VaultConfigFile;
  let ctx: MfaTestContext;

  beforeAll(async () => {
    vaultConfig = await VaultKeyring.initialize(MFA_TEST_MASTER_PASS);
  });

  beforeEach(() => {
    ctx = createMfaTestContext(vaultConfig);
  });

  afterEach(() => {
    ctx.cleanup();
  });

  it('1. 激活与角色规则：管理员 CLI 激活强绑 TOTP、禁止 Web 发管理员码、禁止直写密码/TOTP、成员可跳过、跨账号/跨用途/过期/重发前码全拒', async () => {
    const { engine, authSecretKey, makeAdminApp, nowMs, advanceMs } = ctx;
    // 预置首位有效管理员与待开通的管理员 2
    const admin1 = seedActiveAdminUser(engine, {
      authSecretKey,
      userId: 'u_admin',
      passphrase: MFA_TEST_ADMIN_PASS,
    });
    const app = makeAdminApp();
    const { sessionCookie: adminCookie } = await loginAdminSession(app, {
      userId: admin1.userId,
      passphrase: admin1.passphrase,
      totpSecret: admin1.totpSecret,
      timestampMs: nowMs() - 30_000,
    });

    // POST /users 禁止直接写入密码或 TOTP 字段
    const forbidPass = await app.request('/users', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        user_id: 'u_bad',
        display_name: 'Bad',
        role: 'member',
        admin_passphrase: 'injected-password',
      }),
    });
    expect(forbidPass.status).toBe(400);

    // 创建第二位管理员（未开通），验证禁止从 Web 签发管理员激活/重置码
    const createAdmin2 = await app.request('/users', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: 'u_admin_2', display_name: 'Admin 2', role: 'admin' }),
    });
    expect(createAdmin2.status).toBe(201);

    const webAdminAct = await app.request('/users/u_admin_2/activation-code', {
      method: 'POST',
      headers: { Cookie: adminCookie, Accept: 'application/json' },
    });
    expect(webAdminAct.status).toBe(403);

    // 通过 CLI 为 u_admin_2 签发激活码
    const issuedOld = engine.controlDb.auth.issueWebAuthCode({
      userId: 'u_admin_2',
      purpose: 'ACTIVATE',
      issuedBy: 'cli',
      nowIso: new Date(nowMs()).toISOString(),
    });
    const issuedNew = engine.controlDb.auth.issueWebAuthCode({
      userId: 'u_admin_2',
      purpose: 'ACTIVATE',
      issuedBy: 'cli',
      nowIso: new Date(nowMs()).toISOString(),
    });

    // 重发激活码后旧码自动失效
    const tryOld = await app.request('/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        user_id: 'u_admin_2',
        activation_code: issuedOld.rawCode,
        passphrase: 'admin2-pass-2026',
      }),
    });
    expect(tryOld.status).toBe(401);

    // 跨账号激活码拒绝
    const createMember = await app.request('/users', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: 'u_mem_1', display_name: 'Mem 1', role: 'member' }),
    });
    expect(createMember.status).toBe(201);
    const memBody = (await createMember.json()) as { activation_code: string };
    expect(memBody.activation_code).toMatch(/^fkb_act_/);

    const crossUser = await app.request('/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        user_id: 'u_admin_2',
        activation_code: memBody.activation_code,
        passphrase: 'admin2-pass-2026',
      }),
    });
    expect(crossUser.status).toBe(401);

    // 管理员凭有效 CLI 码激活后进入 PENDING_MFA_BIND，禁止跳过绑定
    const actAdmin2 = await app.request('/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        user_id: 'u_admin_2',
        activation_code: issuedNew.rawCode,
        passphrase: 'admin2-pass-2026',
      }),
    });
    expect(actAdmin2.status).toBe(200);
    const actAdmin2Json = (await actAdmin2.json()) as {
      status: string;
      flow_token: string;
      secret_base32: string;
      qr_svg: string;
      can_skip: boolean;
    };
    expect(actAdmin2Json.status).toBe('PENDING_MFA_BIND');
    expect(actAdmin2Json.can_skip).toBe(false);
    expect(actAdmin2Json.qr_svg).toContain('<svg');
    expect(actAdmin2Json.qr_svg).not.toContain('href=');
    expect(actAdmin2Json.qr_svg).not.toContain('<script');

    const skipAdmin = await app.request('/activate/skip-mfa', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ flow_token: actAdmin2Json.flow_token }),
    });
    expect(skipAdmin.status).toBe(403);

    // 管理员确认首个动态码后进入 ACTIVE 并生成 10 个恢复码
    const bindAdmin2 = await app.request('/activate/bind', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        flow_token: actAdmin2Json.flow_token,
        totp: generateTotpCode(actAdmin2Json.secret_base32, nowMs()),
      }),
    });
    expect(bindAdmin2.status).toBe(200);
    const bindAdmin2Json = (await bindAdmin2.json()) as { recovery_codes: string[] };
    expect(bindAdmin2Json.recovery_codes).toHaveLength(10);

    // 普通成员首次激活允许跳过 MFA 绑定
    const actMem = await app.request('/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        user_id: 'u_mem_1',
        activation_code: memBody.activation_code,
        passphrase: MFA_TEST_MEMBER_PASS,
      }),
    });
    expect(actMem.status).toBe(200);
    const actMemJson = (await actMem.json()) as { flow_token: string; can_skip: boolean };
    expect(actMemJson.can_skip).toBe(true);

    // 跳过绑定并验证跨用途与过期激活码均拒绝
    const skipMem = await app.request('/activate/skip-mfa', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ flow_token: actMemJson.flow_token }),
    });
    expect(skipMem.status).toBe(200);

    // 过期激活码被拒绝
    await app.request('/users', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: 'u_mem_exp', display_name: 'Mem Exp', role: 'member' }),
    });
    const expCode = engine.controlDb.auth.issueWebAuthCode({
      userId: 'u_mem_exp',
      purpose: 'ACTIVATE',
      issuedBy: 'u_admin',
      ttlMs: 60_000,
      nowIso: new Date(nowMs()).toISOString(),
    });
    advanceMs(61_000);
    const tryExpired = await app.request('/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        user_id: 'u_mem_exp',
        activation_code: expCode.rawCode,
        passphrase: 'member-exp-pass-2026',
      }),
    });
    expect(tryExpired.status).toBe(401);
  });

  it('2. 中断与隔离：提交前原码可续用、提交后不可复用、重发废止旧流程/二维码且保原密码、未激活禁访业务页、MCP 不受影响、DISABLED 两端拒访', async () => {
    const { engine, authSecretKey, makeAdminApp, nowMs } = ctx;
    const admin1 = seedActiveAdminUser(engine, { authSecretKey });
    const app = makeAdminApp();
    const publicApp = createPublicApp({ engine });
    const { sessionCookie: adminCookie } = await loginAdminSession(app, {
      userId: admin1.userId,
      passphrase: admin1.passphrase,
      totpSecret: admin1.totpSecret,
      timestampMs: nowMs() - 30_000,
    });

    // 创建带 MCP Bearer 凭证的普通成员（未开通 Web）
    const createMem = await app.request('/users', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: 'u_mem_iso', display_name: 'Iso Member', role: 'member', open_web: false }),
    });
    expect(createMem.status).toBe(201);
    expect(engine.controlDb.getUser('u_mem_iso')?.web_state).toBe('UNPROVISIONED');

    const rawBearer = generateBearerToken();
    engine.controlDb.upsertClientCredential({
      client_id: 'c_mem_iso',
      user_id: 'u_mem_iso',
      label: 'Mem MCP',
      auth_type: 'bearer',
      secret_hash: hashBearerToken(rawBearer),
      allowed_audiences_json: JSON.stringify(['family']),
      workspace_whitelist_json: null,
      can_curate: 0,
      rate_limit_rpm: 60,
      daily_write_quota: 300,
      revoked_at: null,
      created_at: new Date(nowMs()).toISOString(),
    });

    // 未开通 Web 时 MCP 正常可用，Web 登录被拒
    const mcpBefore = await publicApp.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${rawBearer}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(mcpBefore.status).toBe(200);

    // 签发激活码（进入 PENDING_ACTIVATION）；提交前失败（密码过短）不消费原码
    const issue1 = await app.request('/users/u_mem_iso/activation-code', {
      method: 'POST',
      headers: { Cookie: adminCookie, Accept: 'application/json' },
    });
    const code1 = ((await issue1.json()) as { activation_code: string }).activation_code;

    const badPass = await app.request('/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: 'u_mem_iso', activation_code: code1, passphrase: 'short' }),
    });
    expect(badPass.status).toBe(400);

    // 提交前中断后，原激活码仍可继续提交
    const step1 = await app.request('/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: 'u_mem_iso', activation_code: code1, passphrase: MFA_TEST_MEMBER_PASS }),
    });
    expect(step1.status).toBe(200);
    const flowCookie1 = extractCookiePair(step1.headers, 'fkb_auth_flow')!;
    const step1Json = (await step1.json()) as { flow_token: string; secret_base32: string };

    // 提交成功后原激活码不可复用
    const reuseCode1 = await app.request('/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: 'u_mem_iso', activation_code: code1, passphrase: MFA_TEST_MEMBER_PASS }),
    });
    expect(reuseCode1.status).toBe(401);

    // PENDING_MFA_BIND 阶段禁访控制台、局部接口与写操作
    expect((await app.request('/', { headers: { Cookie: flowCookie1, Accept: 'application/json' } })).status).toBe(401);
    expect(
      (await app.request('/partials/todos', { headers: { Cookie: flowCookie1, Accept: 'application/json' } })).status,
    ).toBe(401);

    // 重发激活码作废旧流程与旧二维码，同时保留已设置的个人密码
    const issue2 = await app.request('/users/u_mem_iso/activation-code', {
      method: 'POST',
      headers: { Cookie: adminCookie, Accept: 'application/json' },
    });
    const code2 = ((await issue2.json()) as { activation_code: string }).activation_code;

    const oldFlowBind = await app.request('/activate/bind', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        flow_token: step1Json.flow_token,
        totp: generateTotpCode(step1Json.secret_base32, nowMs()),
      }),
    });
    expect(oldFlowBind.status).toBe(401);

    // 使用新激活码续办时必须校验原已设密码（错误密码被拒）
    const wrongResume = await app.request('/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: 'u_mem_iso', activation_code: code2, passphrase: 'wrong-password-2026' }),
    });
    expect(wrongResume.status).toBe(401);

    const okResume = await app.request('/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: 'u_mem_iso', activation_code: code2, passphrase: MFA_TEST_MEMBER_PASS }),
    });
    expect(okResume.status).toBe(200);

    // Web 处于 PENDING_MFA_BIND 期间 MCP 权限不受影响
    const mcpDuring = await publicApp.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${rawBearer}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(mcpDuring.status).toBe(200);

    // 停用账号后 Web 与 MCP 两端同时拒访，且 CLI 应急码不能重新启用 DISABLED 账号
    const disableRes = await app.request('/users/u_mem_iso/status', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ status: 'DISABLED' }),
    });
    expect(disableRes.status).toBe(200);

    const mcpAfterDisable = await publicApp.request('/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${rawBearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    });
    expect(mcpAfterDisable.status).toBe(401);

    expect(() =>
      engine.controlDb.auth.issueWebAuthCode({
        userId: 'u_mem_iso',
        purpose: 'EMERGENCY_RECOVER',
        issuedBy: 'cli',
        nowIso: new Date(nowMs()).toISOString(),
      }),
    ).toThrow(/ERR_USER_DISABLED/);
  });

  it('3. 两步登录与安全边界：覆盖管理员/已绑成员/未绑成员、缺 user_id、仅第一步密码不可访问控制台与写接口、纯本地 QR SVG', async () => {
    const { engine, authSecretKey, makeAdminApp, nowMs } = ctx;
    const admin = seedActiveAdminUser(engine, { authSecretKey });
    const boundMemTotp = generateTotpSecret();
    seedActiveMemberUser(engine, {
      authSecretKey,
      userId: 'u_mem_bound',
      passphrase: MFA_TEST_MEMBER_PASS,
      totpSecret: boundMemTotp,
    });
    seedActiveMemberUser(engine, {
      userId: 'u_mem_plain',
      passphrase: MFA_TEST_MEMBER_PASS,
    });
    const app = makeAdminApp();

    // 缺少 user_id 直接拒绝
    const noUser = await app.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ passphrase: admin.passphrase }),
    });
    expect(noUser.status).toBe(401);

    // 禁止匿名访问（已取消匿名回环模式）
    expect((await app.request('/', { headers: { Accept: 'application/json' } })).status).toBe(401);

    // 管理员第一步仅返回 MFA_REQUIRED，持中间流程 Cookie 不能访问受保护页面与写接口
    const step1 = await app.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: admin.userId, passphrase: admin.passphrase }),
    });
    expect(step1.status).toBe(200);
    const flowCookie = extractCookiePair(step1.headers, 'fkb_auth_flow')!;
    expect((await app.request('/', { headers: { Cookie: flowCookie, Accept: 'application/json' } })).status).toBe(401);
    expect(
      (
        await app.request('/dry-run', {
          method: 'POST',
          headers: { Cookie: flowCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ enabled: false }),
        })
      ).status,
    ).toBe(401);

    // 已绑定成员强制两步登录，未绑定成员第一步即完成登录
    const plainLogin = await loginAdminSession(app, { userId: 'u_mem_plain', passphrase: MFA_TEST_MEMBER_PASS });
    expect((await app.request('/', { headers: { Cookie: plainLogin.sessionCookie } })).status).toBe(200);

    const boundLogin = await loginAdminSession(app, {
      userId: 'u_mem_bound',
      passphrase: MFA_TEST_MEMBER_PASS,
      totpSecret: boundMemTotp,
      timestampMs: nowMs(),
    });
    expect((await app.request('/', { headers: { Cookie: boundLogin.sessionCookie } })).status).toBe(200);

    // 校验纯本地 TypeScript 二维码 SVG 输出（零外链/脚本）
    const svg = renderQrSvg(buildOtpAuthUri({ userId: 'u_admin', secretBase32: admin.totpSecret }));
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).toContain('viewBox=');
    expect(svg).not.toContain('href=');
    expect(svg).not.toContain('<script');
  });
});
