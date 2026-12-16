import { VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createMfaTestContext,
  extractCookiePair,
  loginAdminSession,
  MFA_TEST_MASTER_PASS,
  MFA_TEST_MEMBER_PASS,
  seedActiveAdminUser,
  seedActiveMemberUser,
  type MfaTestContext,
} from './test-auth-helper.js';
import { generateTotpCode, generateTotpSecret } from './totp.js';

describe('FKB v1.6 管理面多因子验收（§6 第 6–8 项：恢复换绑、防重放与限流）', () => {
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

  it('6. 恢复与换绑：10 恢复码单次有效且仅能进重绑、换绑中断保原绑定、确认后作废旧绑定与旧恢复码、30m 重置码强制动态码、CLI 应急码独立权限', async () => {
    const { engine, authSecretKey, makeAdminApp, nowMs, advanceMs } = ctx;
    const admin = seedActiveAdminUser(engine, { authSecretKey });
    const oldCodes = engine.controlDb.auth.mintRecoveryCodesForActiveBinding(
      admin.userId,
      admin.bindingId,
      new Date(nowMs()).toISOString(),
    );
    expect(oldCodes).toHaveLength(10);

    const memTotp = generateTotpSecret();
    seedActiveMemberUser(engine, {
      authSecretKey,
      userId: 'u_mem_rec',
      passphrase: MFA_TEST_MEMBER_PASS,
      totpSecret: memTotp,
    });
    const app = makeAdminApp();

    // 1. 正常换绑中途未确认时，原 TOTP 绑定与旧恢复码继续有效
    const adminLogin = await loginAdminSession(app, {
      userId: admin.userId,
      passphrase: admin.passphrase,
      totpSecret: admin.totpSecret,
      timestampMs: nowMs() - 30_000,
    });
    const rebindStart = await app.request('/account/mfa/rebind-start', {
      method: 'POST',
      headers: { Cookie: adminLogin.sessionCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        current_passphrase: admin.passphrase,
        totp: generateTotpCode(admin.totpSecret, nowMs()),
      }),
    });
    expect(rebindStart.status).toBe(200);
    // 放弃确认直接退出，下一时间步原动态码仍可登录
    advanceMs(35_000);
    const stillOldWorks = await loginAdminSession(app, {
      userId: admin.userId,
      passphrase: admin.passphrase,
      totpSecret: admin.totpSecret,
      timestampMs: nowMs(),
    });
    expect(stillOldWorks.sessionCookie).toBeTruthy();

    // 2. 一次性恢复码仅进入 RECOVERY_REBIND 重绑流程（禁入控制台），且使用一次即失效
    const recStart = await app.request('/recover/totp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        user_id: admin.userId,
        passphrase: admin.passphrase,
        recovery_code: oldCodes[0],
      }),
    });
    expect(recStart.status).toBe(200);
    const recCookie = extractCookiePair(recStart.headers, 'fkb_auth_flow')!;
    const recJson = (await recStart.json()) as { flow_token: string; secret_base32: string };
    expect((await app.request('/', { headers: { Cookie: recCookie, Accept: 'application/json' } })).status).toBe(401);

    // 同一恢复码重复提交被拒
    const reuseRec = await app.request('/recover/totp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        user_id: admin.userId,
        passphrase: admin.passphrase,
        recovery_code: oldCodes[0],
      }),
    });
    expect(reuseRec.status).toBe(401);

    // 确认重绑后作废旧 TOTP 与剩余全部旧恢复码，并新发 10 个恢复码
    const recConfirm = await app.request('/recover/bind', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        flow_token: recJson.flow_token,
        totp: generateTotpCode(recJson.secret_base32, nowMs()),
      }),
    });
    expect(recConfirm.status).toBe(200);
    const newCodes = ((await recConfirm.json()) as { recovery_codes: string[] }).recovery_codes;
    expect(newCodes).toHaveLength(10);
    expect(engine.controlDb.auth.consumeRecoveryCode(admin.userId, oldCodes[1]!, new Date(nowMs()).toISOString())).toBe(false);

    // 3. 忘记密码（30 分钟重置码）：已绑定成员仍须提交个人动态码（可信设备不能替代）
    const memTrusted = await loginAdminSession(app, {
      userId: 'u_mem_rec',
      passphrase: MFA_TEST_MEMBER_PASS,
      totpSecret: memTotp,
      timestampMs: nowMs(),
      trustDevice: true,
    });
    const resetIssued = engine.controlDb.auth.issueWebAuthCode({
      userId: 'u_mem_rec',
      purpose: 'RESET_PASSWORD',
      issuedBy: admin.userId,
      nowIso: new Date(nowMs()).toISOString(),
    });
    // 普通 Web 重置码在 /recover/emergency 上被拒绝
    const webResetOnEmg = await app.request('/recover/emergency', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        user_id: 'u_mem_rec',
        emergency_code: resetIssued.rawCode,
        new_passphrase: 'hijack-pass-2026',
      }),
    });
    expect(webResetOnEmg.status).toBe(401);

    // 仅带可信设备 Cookie 而未提供动态码时在 /recover/password 被拒绝
    const resetNoTotp = await app.request('/recover/password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Cookie: memTrusted.trustedDeviceCookie!,
      },
      body: JSON.stringify({
        user_id: 'u_mem_rec',
        reset_code: resetIssued.rawCode,
        new_passphrase: 'member-reset-pass-2026',
      }),
    });
    expect(resetNoTotp.status).toBe(401);

    // 超过 30 分钟的重置码被拒绝
    advanceMs(31 * 60 * 1000);
    const resetExpired = await app.request('/recover/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        user_id: 'u_mem_rec',
        reset_code: resetIssued.rawCode,
        new_passphrase: 'member-reset-pass-2026',
        totp: generateTotpCode(memTotp, nowMs()),
      }),
    });
    expect(resetExpired.status).toBe(401);

    // 4. 服务器本地 CLI 应急码可同时恢复丢失的密码与验证器
    const emg = engine.controlDb.auth.issueWebAuthCode({
      userId: 'u_mem_rec',
      purpose: 'EMERGENCY_RECOVER',
      issuedBy: 'cli',
      nowIso: new Date(nowMs()).toISOString(),
    });
    const emgStart = await app.request('/recover/emergency', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        user_id: 'u_mem_rec',
        emergency_code: emg.rawCode,
        new_passphrase: 'member-emg-pass-2026',
      }),
    });
    expect(emgStart.status).toBe(200);
    const emgJson = (await emgStart.json()) as { flow_token: string; secret_base32: string; can_skip: boolean };
    expect(emgJson.can_skip).toBe(false);
    const emgBind = await app.request('/recover/bind', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        flow_token: emgJson.flow_token,
        totp: generateTotpCode(emgJson.secret_base32, nowMs()),
      }),
    });
    expect(emgBind.status).toBe(200);
  });

  it('7. 动态码时间容差与原子防重放：±1 步通过/±2 拒绝、并发与重启防重放、刚登录的动态码不可立即审批 L2 票据', async () => {
    const { engine, authSecretKey, makeAdminApp, nowMs, advanceMs } = ctx;
    const admin = seedActiveAdminUser(engine, { authSecretKey });
    const app = makeAdminApp();

    // 超过 ±1 步（±2 步）被拒绝
    const step1Fail = await app.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: admin.userId, passphrase: admin.passphrase }),
    });
    const flowTokFail = ((await step1Fail.json()) as { flow_token: string }).flow_token;
    const step2Far = await app.request('/login/totp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        flow_token: flowTokFail,
        totp: generateTotpCode(admin.totpSecret, nowMs() - 60_000),
      }),
    });
    expect(step2Far.status).toBe(401);

    // -1 时间步在时钟容差内允许通过
    const loginMinus1 = await loginAdminSession(app, {
      userId: admin.userId,
      passphrase: admin.passphrase,
      totpSecret: admin.totpSecret,
      timestampMs: nowMs() - 30_000,
    });
    expect(loginMinus1.sessionCookie).toBeTruthy();

    // 同一时间步并发提交仅允许一次成功
    const sA = await app.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: admin.userId, passphrase: admin.passphrase }),
    });
    const sB = await app.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: admin.userId, passphrase: admin.passphrase }),
    });
    const tokA = ((await sA.json()) as { flow_token: string }).flow_token;
    const tokB = ((await sB.json()) as { flow_token: string }).flow_token;
    const currentCode = generateTotpCode(admin.totpSecret, nowMs());
    const [resA, resB] = await Promise.all([
      app.request('/login/totp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ flow_token: tokA, totp: currentCode }),
      }),
      app.request('/login/totp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ flow_token: tokB, totp: currentCode }),
      }),
    ]);
    expect([resA.status, resB.status].sort()).toEqual([200, 401]);
    const winnerRes = resA.status === 200 ? resA : resB;
    const winnerCookie = extractCookiePair(winnerRes.headers, 'fkb_admin_sess')!;

    // 重建应用模拟服务重启后，同一时间步仍被防重放拦截
    const restartedApp = makeAdminApp();
    const sC = await restartedApp.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: admin.userId, passphrase: admin.passphrase }),
    });
    const tokC = ((await sC.json()) as { flow_token: string }).flow_token;
    const replayAfterRestart = await restartedApp.request('/login/totp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ flow_token: tokC, totp: currentCode }),
    });
    expect(replayAfterRestart.status).toBe(401);

    // 刚用于登录的同一时间步动态码不可立即用于批准 L2 票据；下一时间步（+30s）可正常审批
    await engine.keyring.unlock(MFA_TEST_MASTER_PASS);
    const ticketId = '01J00000000000000000009901';
    engine.controlDb.insertAccessTicket({
      ticket_id: ticketId,
      user_id: 'u_admin',
      client_id: 'c_admin_daily',
      arbiter_user_id: 'u_admin',
      mode: 'consume',
      target_ids_json: JSON.stringify(['01J00000000000000000000001']),
      intent: 'replay guard test',
      max_reads: 1,
      created_at: new Date(nowMs()).toISOString(),
    });

    const approveReused = await restartedApp.request(`/tickets/${ticketId}/approve`, {
      method: 'POST',
      headers: { Cookie: winnerCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ totp: currentCode }),
    });
    expect(approveReused.status).toBe(401);

    advanceMs(30_000);
    const approveNext = await restartedApp.request(`/tickets/${ticketId}/approve`, {
      method: 'POST',
      headers: { Cookie: winnerCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ totp: generateTotpCode(admin.totpSecret, nowMs()) }),
    });
    expect(approveNext.status).toBe(200);
  });

  it('8. 共享隧道与限流：同回环甲失败 5 次封禁 15m、乙正常且不清甲计数、仅第一步成功不清计数、伪造 XFF 无效、可信非回环 IP 独立限流', async () => {
    const { engine, authSecretKey, makeAdminApp, nowMs, advanceMs } = ctx;
    const adminA = seedActiveAdminUser(engine, { authSecretKey, userId: 'u_admin_a' });
    const adminB = seedActiveAdminUser(engine, { authSecretKey, userId: 'u_admin_b' });

    // 默认回环应用（对端 IP 为回环/空）
    const loopbackApp = makeAdminApp();

    // 甲携带伪造 X-Forwarded-For 连续失败 4 次
    for (let i = 0; i < 4; i++) {
      const r = await loopbackApp.request('/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Forwarded-For': `203.0.113.${i + 1}`,
        },
        body: JSON.stringify({ user_id: adminA.userId, passphrase: 'wrong-password' }),
      });
      expect(r.status).toBe(401);
    }

    // 甲第一步密码通过绝不清零失败计数，第二步动态码错误累计至第 5 次触发 15 分钟封禁
    const aStep1 = await loopbackApp.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: adminA.userId, passphrase: adminA.passphrase }),
    });
    expect(aStep1.status).toBe(200);
    const aFlow = ((await aStep1.json()) as { flow_token: string }).flow_token;
    const aStep2Bad = await loopbackApp.request('/login/totp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ flow_token: aFlow, totp: '000000' }),
    });
    expect(aStep2Bad.status).toBe(401);

    // 甲第 6 次尝试返回 429 限流
    const aLocked = await loopbackApp.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: adminA.userId, passphrase: adminA.passphrase }),
    });
    expect(aLocked.status).toBe(429);

    // 同回环下的乙正常登录，且不会清零甲的封禁计数
    const bLogin = await loginAdminSession(loopbackApp, {
      userId: adminB.userId,
      passphrase: adminB.passphrase,
      totpSecret: adminB.totpSecret,
      timestampMs: nowMs(),
    });
    expect(bLogin.sessionCookie).toBeTruthy();

    const aStillLocked = await loopbackApp.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: adminA.userId, passphrase: adminA.passphrase }),
    });
    expect(aStillLocked.status).toBe(429);

    // 15 分钟 + 1 秒到期后甲可重新登录成功
    advanceMs(15 * 60 * 1000 + 1000);
    const aAfterBan = await loginAdminSession(loopbackApp, {
      userId: adminA.userId,
      passphrase: adminA.passphrase,
      totpSecret: adminA.totpSecret,
      timestampMs: nowMs(),
    });
    expect(aAfterBan.sessionCookie).toBeTruthy();

    // 可信非回环对端 IP 连续失败 5 次触发跨账号 IP 级 15 分钟封禁
    const ipApp = makeAdminApp({ resolveVerifiedClientIp: () => '100.64.0.42' });
    for (let i = 0; i < 5; i++) {
      await ipApp.request('/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ user_id: `u_probe_${i}`, passphrase: 'bad' }),
      });
    }
    const ipBlocked = await ipApp.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: adminB.userId, passphrase: adminB.passphrase }),
    });
    expect(ipBlocked.status).toBe(429);
  });
});
