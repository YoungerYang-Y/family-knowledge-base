import { VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createMfaTestContext,
  loginAdminSession,
  MFA_TEST_MASTER_PASS,
  MFA_TEST_MEMBER_PASS,
  seedActiveAdminUser,
  seedActiveMemberUser,
  type MfaTestContext,
} from './test-auth-helper.js';
import { generateTotpCode, generateTotpSecret } from './totp.js';

describe('FKB v1.6 管理面多因子验收（§6 第 4–5 项：会话/可信设备与管理员保护）', () => {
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

  it('4. 会话 8h 与可信设备 30 天不续期：成员可信设备边界、管理员禁止设备信任、全部权限变更立即撤销旧会话与设备', async () => {
    const { engine, authSecretKey, makeAdminApp, nowMs, advanceMs } = ctx;
    const admin = seedActiveAdminUser(engine, { authSecretKey });
    const memTotp = generateTotpSecret();
    seedActiveMemberUser(engine, {
      authSecretKey,
      userId: 'u_mem_dev',
      passphrase: MFA_TEST_MEMBER_PASS,
      totpSecret: memTotp,
    });
    const app = makeAdminApp();

    // 管理员即使传 trust_device: true 也绝不生成可信设备
    const adminLogin = await loginAdminSession(app, {
      userId: admin.userId,
      passphrase: admin.passphrase,
      totpSecret: admin.totpSecret,
      timestampMs: nowMs(),
      trustDevice: true,
    });
    expect(adminLogin.trustedDeviceCookie).toBeNull();
    expect(engine.controlDb.auth.listUserTrustedDevices(admin.userId, nowMs())).toEqual([]);

    // 普通成员勾选 trust_device 后获得 8 小时会话与 30 天固定到期可信设备
    const memLogin1 = await loginAdminSession(app, {
      userId: 'u_mem_dev',
      passphrase: MFA_TEST_MEMBER_PASS,
      totpSecret: memTotp,
      timestampMs: nowMs(),
      trustDevice: true,
    });
    expect(memLogin1.trustedDeviceCookie).toMatch(/^fkb_trusted_dev=/);
    const origDevExpiry = engine.controlDb.auth.listUserTrustedDevices('u_mem_dev', nowMs())[0]!.expires_at;

    // 8 小时 + 1 秒后会话过期，但可信设备免除第二步（仍需输入个人密码）
    advanceMs(8 * 60 * 60 * 1000 + 1000);
    expect(
      (await app.request('/', { headers: { Cookie: memLogin1.sessionCookie, Accept: 'application/json' } })).status,
    ).toBe(401);

    const memLogin2 = await loginAdminSession(app, {
      userId: 'u_mem_dev',
      passphrase: MFA_TEST_MEMBER_PASS,
      trustedDeviceCookie: memLogin1.trustedDeviceCookie!,
    });
    expect(memLogin2.body['trusted_device_used']).toBe(true);
    // 日常登录绝不延长原 30 天固定到期时间
    expect(engine.controlDb.auth.listUserTrustedDevices('u_mem_dev', nowMs())[0]!.expires_at).toBe(origDevExpiry);

    // 超过 30 天后可信设备失效，恢复要求输入动态码
    advanceMs(30 * 24 * 60 * 60 * 1000);
    const step1After30d = await app.request('/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Cookie: memLogin1.trustedDeviceCookie!,
      },
      body: JSON.stringify({ user_id: 'u_mem_dev', passphrase: MFA_TEST_MEMBER_PASS }),
    });
    expect(((await step1After30d.json()) as { status: string }).status).toBe('MFA_REQUIRED');

    // 重新登录后验证修改密码立即撤销全部旧会话与可信设备
    const memLogin3 = await loginAdminSession(app, {
      userId: 'u_mem_dev',
      passphrase: MFA_TEST_MEMBER_PASS,
      totpSecret: memTotp,
      timestampMs: nowMs(),
      trustDevice: true,
    });
    advanceMs(35_000);
    const chgPass = await app.request('/account/password', {
      method: 'POST',
      headers: { Cookie: memLogin3.sessionCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        current_passphrase: MFA_TEST_MEMBER_PASS,
        new_passphrase: 'member-new-pass-2026',
        totp: generateTotpCode(memTotp, nowMs()),
      }),
    });
    expect(chgPass.status).toBe(200);
    expect(engine.controlDb.auth.listUserWebSessions('u_mem_dev', nowMs())).toEqual([]);
    expect(engine.controlDb.auth.listUserTrustedDevices('u_mem_dev', nowMs())).toEqual([]);

    // 角色变更同样立即撤销旧会话与可信设备
    const memLogin4 = await loginAdminSession(app, {
      userId: 'u_mem_dev',
      passphrase: 'member-new-pass-2026',
      totpSecret: memTotp,
      timestampMs: nowMs() + 35_000,
      trustDevice: true,
    });
    advanceMs(70_000);
    const adminLogin2 = await loginAdminSession(app, {
      userId: admin.userId,
      passphrase: admin.passphrase,
      totpSecret: admin.totpSecret,
      timestampMs: nowMs(),
    });
    const promoteRes = await app.request('/users', {
      method: 'POST',
      headers: { Cookie: adminLogin2.sessionCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: 'u_mem_dev', display_name: 'Promoted', role: 'admin' }),
    });
    expect(promoteRes.status).toBe(201);
    expect(
      (await app.request('/', { headers: { Cookie: memLogin4.sessionCookie, Accept: 'application/json' } })).status,
    ).toBe(401);
    expect(engine.controlDb.auth.listUserTrustedDevices('u_mem_dev', nowMs())).toEqual([]);
  });

  it('5. 最后一位有效管理员保护与零管理员离线初始化：待绑定不计入、并发降级保底一名、零管理员仅放行受限初始化且 L2 解锁时拒解受限', async () => {
    const { engine, authSecretKey, makeAdminApp, nowMs, advanceMs } = ctx;
    const admin1 = seedActiveAdminUser(engine, { authSecretKey, userId: 'u_admin' });
    const app = makeAdminApp();
    const { sessionCookie: admin1Cookie } = await loginAdminSession(app, {
      userId: admin1.userId,
      passphrase: admin1.passphrase,
      totpSecret: admin1.totpSecret,
      timestampMs: nowMs() - 30_000,
    });

    // 禁止停用或降级唯一有效管理员
    const disSelf = await app.request('/users/u_admin/status', {
      method: 'POST',
      headers: { Cookie: admin1Cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ status: 'DISABLED' }),
    });
    expect(disSelf.status).toBe(409);

    // 新增处于 PENDING_MFA_BIND 的第二位管理员仍不计入有效人数
    engine.controlDb.upsertUser({
      user_id: 'u_admin_2',
      display_name: 'Admin 2',
      role: 'admin',
      allowed_workspaces_json: '["coding"]',
      l2_arbiter_user_id: 'u_admin_2',
      status: 'ACTIVE',
      created_at: new Date(nowMs()).toISOString(),
      web_state: 'PENDING_MFA_BIND',
    });
    const demoteWithPending = await app.request('/users', {
      method: 'POST',
      headers: { Cookie: admin1Cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: 'u_admin', display_name: 'Admin', role: 'member' }),
    });
    expect(demoteWithPending.status).toBe(409);

    // 第二位管理员激活绑定完成后，并发降级事务至少保留一名有效管理员
    const admin2 = seedActiveAdminUser(engine, {
      authSecretKey,
      userId: 'u_admin_2',
      passphrase: 'admin2-pass-2026',
    });
    const { sessionCookie: admin2Cookie } = await loginAdminSession(app, {
      userId: admin2.userId,
      passphrase: admin2.passphrase,
      totpSecret: admin2.totpSecret,
      timestampMs: nowMs() - 30_000,
    });

    const [r1, r2] = await Promise.all([
      app.request('/users', {
        method: 'POST',
        headers: { Cookie: admin1Cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ user_id: 'u_admin_2', display_name: 'A2', role: 'member' }),
      }),
      app.request('/users', {
        method: 'POST',
        headers: { Cookie: admin2Cookie, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ user_id: 'u_admin', display_name: 'A1', role: 'member' }),
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 409]);
    expect(engine.controlDb.auth.countEffectiveAdmins()).toBe(1);

    // 零启用管理员场景：离线 bootstrap-admin 仅创建全新 ID 的 PENDING_ACTIVATION 管理员且不发 Bearer
    engine.controlDb.db.exec("UPDATE users SET status = 'DISABLED' WHERE role = 'admin'");
    expect(engine.controlDb.auth.isManagementRestricted()).toBe(true);

    // 禁止复用已停用的原用户 ID
    expect(() =>
      engine.controlDb.auth.bootstrapNewPendingAdminOffline({
        userId: 'u_admin',
        displayName: 'Reused',
        nowIso: new Date(nowMs()).toISOString(),
      }),
    ).toThrow(/ERR_USER_ALREADY_EXISTS/);

    const booted = engine.controlDb.auth.bootstrapNewPendingAdminOffline({
      userId: 'u_admin_boot',
      displayName: 'Boot Admin',
      nowIso: new Date(nowMs()).toISOString(),
    });
    expect(booted.user.web_state).toBe('PENDING_ACTIVATION');
    expect(engine.controlDb.listClientCredentials().some((c) => c.user_id === 'u_admin_boot')).toBe(false);

    // 激活并绑定离线引导创建的新管理员
    const bootAct = await app.request('/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        user_id: 'u_admin_boot',
        activation_code: booted.activationCode,
        passphrase: 'boot-admin-pass-2026',
      }),
    });
    const bootActJson = (await bootAct.json()) as { flow_token: string; secret_base32: string };
    await app.request('/activate/bind', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        flow_token: bootActJson.flow_token,
        totp: generateTotpCode(bootActJson.secret_base32, nowMs()),
      }),
    });

    // L2 密钥环处于解锁态时拒绝解除受限模式（403）
    advanceMs(35_000);
    await engine.keyring.unlock(MFA_TEST_MASTER_PASS);
    const unlockedLogin = await app.request('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ user_id: 'u_admin_boot', passphrase: 'boot-admin-pass-2026' }),
    });
    expect(unlockedLogin.status).toBe(403);

    // 锁定 L2 密钥环后，完成 2FA 登录即可解除受限模式
    engine.keyring.lock();
    const okBootLogin = await loginAdminSession(app, {
      userId: 'u_admin_boot',
      passphrase: 'boot-admin-pass-2026',
      totpSecret: bootActJson.secret_base32,
      timestampMs: nowMs(),
    });
    expect(engine.controlDb.auth.isManagementRestricted()).toBe(false);
    expect((await app.request('/', { headers: { Cookie: okBootLogin.sessionCookie } })).status).toBe(200);
  });
});
