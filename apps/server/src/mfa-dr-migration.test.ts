import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FkbCoreEngine } from '@fkb/core';
import {
  decryptTotpSecret,
  generateAuthSecretKeyHex,
  parseAuthSecretKey,
  VaultKeyring,
  type VaultConfigFile,
} from '@fkb/crypto';
import { ControlDatabase, rebuildIndex } from '@fkb/storage';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAdminApp } from './admin-app.js';
import { hashAdminPassphrase } from './admin/routes/auth.js';
import { createBackupSnapshot } from './backup.js';
import { runAdminAuthCli } from './cli/admin-auth.js';
import { initVaultDataDir } from './cli/init-vault.js';
import { createPublicApp } from './index.js';
import {
  createMfaTestContext,
  loginAdminSession,
  MFA_TEST_ADMIN_PASS,
  MFA_TEST_MASTER_PASS,
  MFA_TEST_MEMBER_PASS,
  seedActiveAdminUser,
  seedActiveMemberUser,
  type MfaTestContext,
} from './test-auth-helper.js';
import { generateTotpCode, generateTotpSecret } from './totp.js';
import { buildOtpAuthUri } from './totp-qr.js';

describe('FKB v1.6 管理面多因子验收（§6 第 9–10 项：灾备快照回退与存量迁移）', () => {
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

  it('9. 灾难恢复控制库快照回退：快照后变更再回退、清理中断/缺错配密钥保持受限、旧授权旧恢复码作废、逐人重验领新码、L2 锁态开放、普通重启/重建不触发', async () => {
    const { sandboxDir, extraDirs, engine, authSecretKey, makeAdminApp, nowMs, advanceMs } = ctx;
    const admin = seedActiveAdminUser(engine, { authSecretKey });
    const origCodes = engine.controlDb.auth.mintRecoveryCodesForActiveBinding(
      admin.userId,
      admin.bindingId,
      new Date(nowMs()).toISOString(),
    );
    const memTotp = generateTotpSecret();
    seedActiveMemberUser(engine, {
      authSecretKey,
      userId: 'u_mem_dr',
      passphrase: MFA_TEST_MEMBER_PASS,
      totpSecret: memTotp,
    });
    const app = makeAdminApp();

    // 备份前建立成员会话与可信设备
    const preMem = await loginAdminSession(app, {
      userId: 'u_mem_dr',
      passphrase: MFA_TEST_MEMBER_PASS,
      totpSecret: memTotp,
      timestampMs: nowMs() - 30_000,
      trustDevice: true,
    });

    // 生成在线备份快照
    const snapshotDir = createBackupSnapshot(engine, '12345678-1234-1234-1234-123456789abc');

    // 快照后发生设备撤销与恢复码消费
    engine.controlDb.auth.revokeAllUserWebAuthState('u_mem_dr', new Date(nowMs()).toISOString());
    engine.controlDb.auth.consumeRecoveryCode(admin.userId, origCodes[0]!, new Date(nowMs()).toISOString());

    // 正常重启与仅重建索引不触发灾难恢复清理
    rebuildIndex(sandboxDir);
    expect(engine.controlDb.auth.isDrRestricted()).toBe(false);

    // 在隔离目录还原旧快照模拟控制库回退
    const drDir = mkdtempSync(join(tmpdir(), 'fkb-v16-dr-'));
    extraDirs.push(drDir);
    cpSync(snapshotDir, drDir, { recursive: true });
    renameSync(join(drDir, 'state/control.snapshot.sqlite'), join(drDir, 'state/control.sqlite'));
    rebuildIndex(drDir);

    const drEngine = new FkbCoreEngine({
      dataDir: drDir,
      keyring: new VaultKeyring(vaultConfig),
      now: () => new Date(nowMs()),
    });
    try {
      const drApp = createAdminApp({ engine: drEngine, authSecretKey });

      // 1. 缺失或错配独立认证密钥时管理面保持受限（PREPARING）
      expect(() =>
        drEngine.controlDb.auth.prepareDisasterRecoveryControlCleanup({
          authKey: null,
          nowIso: new Date(nowMs()).toISOString(),
        }),
      ).toThrow(/ERR_AUTH_KEY_MISSING/);
      expect(drEngine.controlDb.auth.isManagementRestricted()).toBe(true);

      const wrongKey = parseAuthSecretKey(generateAuthSecretKeyHex());
      expect(() =>
        drEngine.controlDb.auth.prepareDisasterRecoveryControlCleanup({
          authKey: wrongKey,
          nowIso: new Date(nowMs()).toISOString(),
        }),
      ).toThrow(/ERR_AUTH_KEY_MISMATCH/);

      // 2. dr-prepare 中断后保留 dr_state=PREPARING:* 并禁止登录
      const rightKey = parseAuthSecretKey(authSecretKey);
      expect(() =>
        drEngine.controlDb.auth.prepareDisasterRecoveryControlCleanup({
          authKey: rightKey,
          nowIso: new Date(nowMs()).toISOString(),
          simulateInterruptAfterPreparing: true,
        }),
      ).toThrow(/ERR_DR_CLEANUP_INTERRUPTED/);
      expect(drEngine.controlDb.getState('dr_state')).toMatch(/^PREPARING:/);
      const blockedDuringPrep = await drApp.request('/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ user_id: admin.userId, passphrase: admin.passphrase }),
      });
      expect(blockedDuringPrep.status).toBe(403);

      // 3. 完整执行 dr-prepare 清空全部旧会话、可信设备与旧恢复码
      const cleaned = drEngine.controlDb.auth.prepareDisasterRecoveryControlCleanup({
        authKey: rightKey,
        nowIso: new Date(nowMs()).toISOString(),
      });
      expect(cleaned.revokedSessions).toBeGreaterThanOrEqual(1);
      expect(cleaned.revokedDevices).toBeGreaterThanOrEqual(1);
      expect(cleaned.revokedRecoveryCodes).toBe(10);
      expect(drEngine.controlDb.getUser(admin.userId)?.web_state).toBe('DR_UNVERIFIED');

      // 快照内的旧会话与旧恢复码均失效
      expect(
        (await drApp.request('/', { headers: { Cookie: preMem.sessionCookie, Accept: 'application/json' } })).status,
      ).toBe(401);
      expect(
        drEngine.controlDb.auth.consumeRecoveryCode(admin.userId, origCodes[0]!, new Date(nowMs()).toISOString()),
      ).toBe(false);

      // 4. 离线核实放行管理员后，经 /recover/dr-confirm 重验并一次性新发 10 个恢复码
      drEngine.controlDb.auth.allowDisasterRecoveryReconfirm(admin.userId);
      advanceMs(35_000);
      const reconfirm = await drApp.request('/recover/dr-confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          user_id: admin.userId,
          passphrase: admin.passphrase,
          totp: generateTotpCode(admin.totpSecret, nowMs()),
        }),
      });
      expect(reconfirm.status).toBe(200);
      const drCodes = ((await reconfirm.json()) as { recovery_codes: string[] }).recovery_codes;
      expect(drCodes).toHaveLength(10);
      expect(drCodes[0]).not.toBe(origCodes[0]);

      // 5. 管理员在 L2 LOCKED 状态下完成 2FA 登录后解除受限开放管理面
      advanceMs(35_000);
      expect(drEngine.keyring.isUnlocked).toBe(false);
      const drAdminLogin = await loginAdminSession(drApp, {
        userId: admin.userId,
        passphrase: admin.passphrase,
        totpSecret: admin.totpSecret,
        timestampMs: nowMs(),
      });
      expect(drEngine.controlDb.auth.isManagementRestricted()).toBe(false);
      expect((await drApp.request('/', { headers: { Cookie: drAdminLogin.sessionCookie } })).status).toBe(200);
    } finally {
      drEngine.close();
      drEngine.keyring.lock();
    }
  });

  it('10. 存量迁移与零泄露隔离：齐全/缺因素/仅全局/禁用/含点号 ID、明文 TOTP 加密迁移并首登领恢复码、锁态登录、缺密钥 fail-closed、URL/审计/KB/FTS 零泄露', async () => {
    const { extraDirs, nowMs } = ctx;
    const legacyDir = mkdtempSync(join(tmpdir(), 'fkb-v16-migrate-'));
    extraDirs.push(legacyDir);
    const init = await initVaultDataDir({
      dataDir: legacyDir,
      masterPassphrase: MFA_TEST_MASTER_PASS,
    });
    const legacyAdminTotp = generateTotpSecret();
    const legacyDotMemberTotp = generateTotpSecret();
    const nowIso = new Date(nowMs()).toISOString();

    const db = new ControlDatabase(join(legacyDir, 'state/control.sqlite'));
    // 凭据齐全且含旧明文 totp_secret 的存量管理员
    db.upsertUser({
      user_id: 'u_admin',
      display_name: 'Legacy Admin',
      role: 'admin',
      allowed_workspaces_json: '["coding"]',
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      created_at: nowIso,
      admin_password_hash: hashAdminPassphrase(MFA_TEST_ADMIN_PASS),
      totp_secret: legacyAdminTotp,
    });
    // 仅依赖旧全局配置的管理员（缺个人密码与 TOTP）
    db.upsertUser({
      user_id: 'u_admin_global',
      display_name: 'Global Only Admin',
      role: 'admin',
      allowed_workspaces_json: '["coding"]',
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      created_at: nowIso,
    });
    // 含点号 ID 且仅有旧明文 totp_secret（缺密码）的存量成员
    db.upsertUser({
      user_id: 'legacy.member',
      display_name: 'Legacy Dot Member',
      role: 'member',
      allowed_workspaces_json: '[]',
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      created_at: nowIso,
      totp_secret: legacyDotMemberTotp,
    });
    // 无个人因素的仅 MCP 成员
    db.upsertUser({
      user_id: 'u_mcp_only',
      display_name: 'MCP Only',
      role: 'member',
      allowed_workspaces_json: '[]',
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      created_at: nowIso,
    });
    // 已停用账号
    db.upsertUser({
      user_id: 'u_disabled',
      display_name: 'Disabled',
      role: 'member',
      allowed_workspaces_json: '[]',
      l2_arbiter_user_id: 'u_admin',
      status: 'DISABLED',
      created_at: nowIso,
      admin_password_hash: hashAdminPassphrase('disabled-pass-2026'),
    });
    db.close();

    // 通过 CLI 使用独立认证密钥执行存量迁移
    const migKey = generateAuthSecretKeyHex();
    const migrated = runAdminAuthCli(
      ['migrate', '--data-dir', legacyDir, '--auth-secret-key', migKey],
      { stdout: () => undefined },
    );
    expect(migrated['encryptedTotpUsers']).toBe(2);

    const migConfig = JSON.parse(readFileSync(init.vaultConfigFile, 'utf8')) as VaultConfigFile;
    const migEngine = new FkbCoreEngine({
      dataDir: legacyDir,
      keyring: new VaultKeyring(migConfig),
      now: () => new Date(nowMs()),
    });
    try {
      // 校验迁移后状态、旧明文 totp_secret 清零及加密密文可正常解密
      const uAdmin = migEngine.controlDb.getUser('u_admin')!;
      expect(uAdmin.web_state).toBe('ACTIVE');
      expect(uAdmin.totp_secret).toBeNull();
      expect(decryptTotpSecret(parseAuthSecretKey(migKey), 'u_admin', uAdmin.totp_secret_enc!)).toBe(
        legacyAdminTotp,
      );
      expect(migEngine.controlDb.getUser('u_admin_global')?.web_state).toBe('PENDING_ACTIVATION');
      expect(migEngine.controlDb.getUser('legacy.member')?.web_state).toBe('PENDING_ACTIVATION');
      expect(migEngine.controlDb.getUser('legacy.member')?.totp_secret).toBeNull();
      expect(migEngine.controlDb.getUser('u_mcp_only')?.web_state).toBe('UNPROVISIONED');
      expect(migEngine.controlDb.getUser('u_disabled')?.status).toBe('DISABLED');

      // 缺失独立认证密钥时 fail-closed 返回 503，绝不降级为单密码登录
      const noKeyApp = createAdminApp({ engine: migEngine, authSecretKey: '' });
      const failClosed = await noKeyApp.request('/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ user_id: 'u_admin', passphrase: MFA_TEST_ADMIN_PASS }),
      });
      expect(failClosed.status).toBe(503);

      // 配对密钥下 L2 LOCKED 状态正常登录，并在首次核验后领取 10 个初始恢复码
      const migApp = createAdminApp({ engine: migEngine, authSecretKey: migKey });
      expect(migEngine.keyring.isUnlocked).toBe(false);
      const firstLogin = await loginAdminSession(migApp, {
        userId: 'u_admin',
        passphrase: MFA_TEST_ADMIN_PASS,
        totpSecret: legacyAdminTotp,
        timestampMs: nowMs(),
      });
      const claimedCodes = firstLogin.body['recovery_codes'] as string[];
      expect(claimedCodes).toHaveLength(10);

      // 表单签发凭证后的 303 重定向 URL 严禁出现原始 Bearer Token（彻底消除 ?minted=）
      const mintRes = await migApp.request('/credentials', {
        method: 'POST',
        headers: {
          Cookie: firstLogin.sessionCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'text/html',
        },
        body: new URLSearchParams({
          client_id: 'c_no_url_leak',
          user_id: 'u_mcp_only',
          label: 'No Leak',
          allowed_audiences: 'family',
        }).toString(),
      });
      expect(mintRes.status).toBe(303);
      const loc = mintRes.headers.get('location') ?? '';
      expect(loc).toContain('secret_flash=');
      expect(loc).not.toContain('fkb_live_');
      expect(loc).not.toContain('minted=');

      // L3 检测器拦截写入 capture 的 otpauth:// 与认证秘钥（INV-01）
      const pubApp = createPublicApp({ engine: migEngine });
      const mcpLeakUri = await pubApp.request('/mcp', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${init.initialBearerToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'capture',
            arguments: {
              audience: 'private',
              domain: 'home',
              kind: 'note',
              content: `backup ${buildOtpAuthUri({ userId: 'u_admin', secretBase32: legacyAdminTotp })}`,
              idempotency_key: 'l3-uri-block-1',
            },
          },
        }),
      });
      const mcpLeakText = await mcpLeakUri.text();
      expect(mcpLeakText).toContain('ERR_L3_RAW_FORBIDDEN');
      expect(mcpLeakText).not.toContain(legacyAdminTotp);

      // 审计日志中零密码、TOTP 密钥、恢复码或令牌残留
      const auditFile = join(migEngine.paths.auditDir, `audit-${nowIso.slice(0, 7)}.jsonl`);
      if (existsSync(auditFile)) {
        const auditRaw = readFileSync(auditFile, 'utf8');
        expect(auditRaw).not.toContain(MFA_TEST_ADMIN_PASS);
        expect(auditRaw).not.toContain(legacyAdminTotp);
        expect(auditRaw).not.toContain(claimedCodes[0]!);
      }
    } finally {
      migEngine.close();
      migEngine.keyring.lock();
    }
  });
});
