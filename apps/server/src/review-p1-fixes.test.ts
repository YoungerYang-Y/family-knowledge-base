import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FkbCoreEngine } from '@fkb/core';
import {
  generateAuthSecretKeyHex,
  parseAuthSecretKey,
  VaultKeyring,
  type VaultConfigFile,
} from '@fkb/crypto';
import { rebuildIndex } from '@fkb/storage';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hashAdminPassphrase } from './admin/routes/auth.js';
import { runAdminAuthCli } from './cli/admin-auth.js';
import { initVaultDataDir, initVaultWithDelivery } from './cli/init-vault.js';
import { runReconcileCli } from './cli/reconcile.js';
import {
  createGracefulShutdownHandler,
  createProductionEngine,
  ServerLifecycleCoordinator,
} from './index.js';
import {
  createMfaTestContext,
  loginAdminSession,
  MFA_TEST_MASTER_PASS,
  MFA_TEST_MEMBER_PASS,
  seedActiveAdminUser,
  seedActiveMemberUser,
} from './test-auth-helper.js';
import { generateTotpSecret } from './totp.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const MASTER_PASS = 'review-p1-master-pass-2026';

describe('v1.6–v1.7 实施审查 P1 回归验收（01–05、07–08）', () => {
  let vaultConfig: VaultConfigFile;
  const dirsToClean: string[] = [];

  beforeAll(async () => {
    vaultConfig = await VaultKeyring.initialize(MASTER_PASS);
  });

  afterEach(() => {
    while (dirsToClean.length > 0) {
      rmSync(dirsToClean.pop()!, { recursive: true, force: true });
    }
  });

  function mkTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirsToClean.push(dir);
    return dir;
  }

  it('01. Compose 模板与手册统一显式传递 --env-file ops/compose/fkb.env，且插值变量全量覆盖', () => {
    const compose = readFileSync(join(REPO_ROOT, 'ops/compose/compose.yaml'), 'utf8');
    const envExample = readFileSync(join(REPO_ROOT, 'ops/compose/fkb.env.example'), 'utf8');
    const deployDoc = readFileSync(join(REPO_ROOT, 'docs/runbooks/deployment-2c2g.md'), 'utf8');

    expect(compose).toContain('--env-file ops/compose/fkb.env -p fkb -f ops/compose/compose.yaml');
    expect(deployDoc).toContain('docker compose --env-file ops/compose/fkb.env -p fkb -f ops/compose/compose.yaml config');
    expect(deployDoc).toContain('docker compose --env-file ops/compose/fkb.env -p fkb -f ops/compose/compose.yaml up -d');

    const definedVars = new Set(
      envExample
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#') && line.includes('='))
        .map((line) => line.split('=')[0]!),
    );
    const interpolatedVars = Array.from(compose.matchAll(/\$\{([A-Z0-9_]+)(?::[?-][^}]*)?\}/g)).map(
      (m) => m[1]!,
    );
    expect(interpolatedVars.length).toBeGreaterThanOrEqual(5);
    for (const v of interpolatedVars) {
      expect(definedVars.has(v)).toBe(true);
    }
  });

  it('02. init-vault 写入前拒绝任何非空数据目录（残留流水/附件/密文均保原状且无交付文件），空目录首装成功', async () => {
    const base = mkTemp('fkb-p1-02-');
    const secretsDir = join(base, 'secrets');
    const deliveryDir = join(base, 'delivery');
    mkdirSync(secretsDir, { mode: 0o700 });
    mkdirSync(deliveryDir, { mode: 0o700 });
    const passFile = join(secretsDir, 'master.pass');
    writeFileSync(passFile, `${MASTER_PASS}\n`, { mode: 0o600 });

    const cases: Array<{ label: string; relPath: string; content: string }> = [
      { label: 'captures', relPath: 'streams/captures/2026-12.jsonl', content: '{"id":"old"}\n' },
      { label: 'cas', relPath: 'cas/sha256/ab/abcdef.png', content: 'old-binary' },
      { label: 'vault_l2', relPath: 'vault_l2/archived/old.sealed', content: '-----BEGIN AGE-----' },
    ];

    for (const c of cases) {
      const dataDir = join(base, `nonempty-${c.label}`);
      const target = join(dataDir, c.relPath);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, c.content, { mode: 0o600 });
      const deliveryFile = join(deliveryDir, `delivery-${c.label}.json`);

      await expect(
        initVaultWithDelivery({ dataDir, passphraseFile: passFile, deliveryFile }),
      ).rejects.toThrow(/ERR_ALREADY_INITIALIZED/);

      // 原残留文件内容不变，未建 config/state/repo，未建交付文件
      expect(readFileSync(target, 'utf8')).toBe(c.content);
      expect(existsSync(join(dataDir, 'config'))).toBe(false);
      expect(existsSync(join(dataDir, 'state'))).toBe(false);
      expect(existsSync(deliveryFile)).toBe(false);
    }

    // 已存在但完全为空的目录首装正常成功
    const emptyDir = join(base, 'empty-dir');
    mkdirSync(emptyDir, { mode: 0o700 });
    const okDelivery = join(deliveryDir, 'ok.json');
    const summary = await initVaultWithDelivery({
      dataDir: emptyDir,
      passphraseFile: passFile,
      deliveryFile: okDelivery,
    });
    expect(summary.status).toBe('INITIALIZED');
    expect(existsSync(okDelivery)).toBe(true);
  });

  it('03. 启动预检与离线重建均校验 cas/sha256 存在性、类型与属主，异常时在补建与换索引前失败；仅缺索引仍能重建', async () => {
    const base = mkTemp('fkb-p1-03-');
    const seedDir = join(base, 'seed');
    await initVaultDataDir({ dataDir: seedDir, masterPassphrase: MASTER_PASS });
    const initEngine = createProductionEngine(seedDir);
    initEngine.close();
    const originalIndexBytes = readFileSync(join(seedDir, 'state/index.sqlite'));

    // 1. 缺失 cas/sha256
    const missingDir = join(base, 'missing-sha256');
    cpSync(seedDir, missingDir, { recursive: true });
    rmSync(join(missingDir, 'cas/sha256'), { recursive: true, force: true });
    expect(() => createProductionEngine(missingDir)).toThrow(/ERR_PREFLIGHT_MISSING_DATA.*cas\/sha256/);
    expect(() => runReconcileCli(['--rebuild-index', '--data-dir', missingDir])).toThrow(/ERR_PREFLIGHT_MISSING_DATA.*cas\/sha256/);
    expect(() => rebuildIndex(missingDir)).toThrow(/ERR_PREFLIGHT_MISSING_DATA.*cas\/sha256/);
    expect(existsSync(join(missingDir, 'cas/sha256'))).toBe(false);
    expect(readFileSync(join(missingDir, 'state/index.sqlite'))).toEqual(originalIndexBytes);

    // 2. cas/sha256 被替换为普通文件或符号链接
    const fileDir = join(base, 'file-sha256');
    cpSync(seedDir, fileDir, { recursive: true });
    rmSync(join(fileDir, 'cas/sha256'), { recursive: true, force: true });
    writeFileSync(join(fileDir, 'cas/sha256'), 'not-a-dir');
    expect(() => createProductionEngine(fileDir)).toThrow(/ERR_PREFLIGHT_INVALID_LAYOUT/);
    expect(() => rebuildIndex(fileDir)).toThrow(/ERR_PREFLIGHT_INVALID_LAYOUT/);

    const linkDir = join(base, 'link-sha256');
    cpSync(seedDir, linkDir, { recursive: true });
    rmSync(join(linkDir, 'cas/sha256'), { recursive: true, force: true });
    symlinkSync(base, join(linkDir, 'cas/sha256'));
    expect(() => createProductionEngine(linkDir)).toThrow(/ERR_PREFLIGHT_INVALID_LAYOUT/);
    expect(() => rebuildIndex(linkDir)).toThrow(/ERR_PREFLIGHT_INVALID_LAYOUT/);

    // 3. 属主 UID 不匹配
    const wrongUid = (process.getuid?.() ?? 0) + 9999;
    expect(() => createProductionEngine(seedDir, undefined, { expectedUid: wrongUid })).toThrow(/ERR_PREFLIGHT_BAD_OWNER/);
    expect(() => rebuildIndex(seedDir, { expectedUid: wrongUid })).toThrow(/ERR_PREFLIGHT_BAD_OWNER/);

    // 4. 仅缺派生索引 state/index.sqlite 时能无损重建
    const noIdxDir = join(base, 'no-index');
    cpSync(seedDir, noIdxDir, { recursive: true });
    rmSync(join(noIdxDir, 'state/index.sqlite'), { force: true });
    runReconcileCli(['--rebuild-index', '--data-dir', noIdxDir]);
    expect(existsSync(join(noIdxDir, 'state/index.sqlite'))).toBe(true);
  });

  it('04. 存量迁移区分首次升级与已迁移重跑：重跑保留待激活/待绑定/灾备核实进度及有效会话、设备与流程', () => {
    const dir = mkTemp('fkb-p1-04-');
    const engine = new FkbCoreEngine({ dataDir: dir, keyring: new VaultKeyring(vaultConfig) });
    const nowIso = '2026-12-16T08:00:00.000Z';
    const nowMs = Date.parse(nowIso);
    const authKeyHex = generateAuthSecretKeyHex();
    const authKey = parseAuthSecretKey(authKeyHex);

    try {
      // 1. 构造 pre-v1.6 存量管理员（含旧明文 totp_secret，未置 v16_auth_migrated_at）
      engine.controlDb.upsertUser({
        user_id: 'u_admin',
        display_name: 'Admin',
        role: 'admin',
        allowed_workspaces_json: '["coding"]',
        l2_arbiter_user_id: 'u_admin',
        status: 'ACTIVE',
        created_at: nowIso,
        admin_password_hash: hashAdminPassphrase('admin-pass-2026'),
        totp_secret: generateTotpSecret(),
      });

      const first = engine.controlDb.auth.migrateLegacyWebAuth({
        configDir: engine.paths.configDir,
        authKey,
        nowIso,
      });
      expect(first.encryptedTotpUsers).toBe(1);
      expect(first.restricted).toBe(true);
      expect(engine.controlDb.getState('v16_auth_migrated_at')).toBe(nowIso);

      // 管理员解除受限并建立活跃会话，同时新增待激活、待绑定、灾备待核实成员及可信设备、中间流程
      engine.controlDb.auth.clearBootstrapAndDrRestriction(nowIso);
      const adminSess = engine.controlDb.auth.createWebSession({ userId: 'u_admin', nowIso });

      engine.controlDb.auth.saveUserAccountByAdmin({
        userId: 'u_pending_act',
        displayName: 'Pending Act',
        role: 'member',
        allowedWorkspaces: [],
        l2ArbiterUserId: 'u_admin',
        openWebForNewMember: true,
        nowIso,
      });
      engine.controlDb.upsertUser({
        user_id: 'u_pending_bind',
        display_name: 'Pending Bind',
        role: 'member',
        allowed_workspaces_json: '[]',
        l2_arbiter_user_id: 'u_admin',
        status: 'ACTIVE',
        created_at: nowIso,
        admin_password_hash: hashAdminPassphrase('member-pass-2026'),
        web_state: 'PENDING_MFA_BIND',
      });
      engine.controlDb.upsertUser({
        user_id: 'u_dr_member',
        display_name: 'DR Member',
        role: 'member',
        allowed_workspaces_json: '[]',
        l2_arbiter_user_id: 'u_admin',
        status: 'ACTIVE',
        created_at: nowIso,
        admin_password_hash: hashAdminPassphrase('member-pass-2026'),
        web_state: 'DR_UNVERIFIED',
      });
      const dev = engine.controlDb.auth.createTrustedDevice({ userId: 'u_pending_bind', nowIso });
      const flow = engine.controlDb.auth.createWebAuthFlow({
        userId: 'u_pending_bind',
        purpose: 'ACTIVATE_BIND',
        nowIso,
      });

      const sessionSecretBefore = readFileSync(join(engine.paths.configDir, 'admin-session.key'), 'utf8');

      // 2. 重跑 migrate：必须保持幂等，绝不退化 PENDING_ACTIVATION 为 UNPROVISIONED，也不清会话/设备/流程
      const rerun = engine.controlDb.auth.migrateLegacyWebAuth({
        configDir: engine.paths.configDir,
        authKey,
        nowIso: '2026-12-16T08:10:00.000Z',
      });
      expect(rerun.migratedUsers).toBe(0);
      expect(rerun.restricted).toBe(false);
      expect(engine.controlDb.getUser('u_pending_act')?.web_state).toBe('PENDING_ACTIVATION');
      expect(engine.controlDb.getUser('u_pending_bind')?.web_state).toBe('PENDING_MFA_BIND');
      expect(engine.controlDb.getUser('u_dr_member')?.web_state).toBe('DR_UNVERIFIED');
      expect(engine.controlDb.auth.getValidWebSession(adminSess.rawToken, nowMs)).not.toBeNull();
      expect(engine.controlDb.auth.verifyTrustedDeviceForMember('u_pending_bind', dev.rawToken, nowMs)).not.toBeNull();
      expect(engine.controlDb.auth.getValidWebAuthFlow(flow.rawToken, 'ACTIVATE_BIND', nowMs)).not.toBeNull();
      expect(readFileSync(join(engine.paths.configDir, 'admin-session.key'), 'utf8')).toBe(sessionSecretBefore);
    } finally {
      engine.close();
    }
  });

  it('05. 停机排空等待双 HTTP 服务关闭：0 在途任务但服务关闭耗时 80ms > 10ms 期限时报错且不提前关库，重复信号不重复关库', async () => {
    const dir = mkTemp('fkb-p1-05-');
    const engine = new FkbCoreEngine({ dataDir: dir, keyring: new VaultKeyring(vaultConfig) });
    const lifecycle = new ServerLifecycleCoordinator();
    const timeoutLogs: string[] = [];
    let slowCloseTimer: ReturnType<typeof setTimeout> | undefined;

    try {
      const slowShutdown = createGracefulShutdownHandler({
        engine,
        lifecycle,
        servers: [
          {
            close(cb) {
              slowCloseTimer = setTimeout(() => cb?.(), 80);
            },
          },
          {
            close(cb) {
              cb?.();
            },
          },
        ],
        removeBackupHandler: () => undefined,
        drainTimeoutMs: 10,
        onTimeoutLog: (m) => timeoutLogs.push(m),
      });

      const outcome = await slowShutdown();
      expect(outcome).toEqual({ drained: false, remainingTasks: 0, remainingServers: 1 });
      expect(timeoutLogs).toHaveLength(1);
      expect(timeoutLogs[0]).toContain('ERR_SHUTDOWN_DRAIN_TIMEOUT');
      expect(engine.controlDb.db.open).toBe(true);

      // 正常双服务均关闭后才触发一次 onDrained，重复信号复用同一次 Promise 且不重复关库
      let drainedCalls = 0;
      const lifecycle2 = new ServerLifecycleCoordinator();
      const s1 = { close: (cb?: () => void) => setTimeout(() => cb?.(), 15) };
      const s2 = { close: (cb?: () => void) => setTimeout(() => cb?.(), 20) };
      const pA = lifecycle2.shutdown({
        drainTimeoutMs: 2_000,
        servers: [s1, s2],
        onDrained: () => {
          drainedCalls++;
        },
      });
      const pB = lifecycle2.shutdown({
        drainTimeoutMs: 2_000,
        servers: [s1, s2],
        onDrained: () => {
          drainedCalls++;
        },
      });
      expect(pA).toBe(pB);
      expect(await pA).toEqual({ drained: true, remainingTasks: 0 });
      expect(drainedCalls).toBe(1);
    } finally {
      if (slowCloseTimer) clearTimeout(slowCloseTimer);
      engine.close();
    }
  });

  it('07. 干净环境准备受限密钥目录：缺目录或权限过宽拒绝写入，按手册准备 0750/0700 后生成 0600 密钥且重复执行不覆盖', () => {
    const base = mkTemp('fkb-p1-07-');
    const etcFkb = join(base, 'etc/fkb');
    const authDir = join(etcFkb, 'auth');
    const keyPath = join(authDir, 'admin-auth.key');

    // 未提前准备目录时直接报错，不自动以不可控权限静默建目录
    expect(() => runAdminAuthCli(['generate-auth-key', '--out', keyPath], { stdout: () => undefined })).toThrow(
      /ERR_DELIVERY_DIR_MISSING/,
    );

    // 目录权限为 0755（如 Docker 自动创建的宽松目录）时拒绝写入
    mkdirSync(etcFkb, { recursive: true, mode: 0o750 });
    mkdirSync(authDir, { mode: 0o755 });
    chmodSync(authDir, 0o755);
    expect(() => runAdminAuthCli(['generate-auth-key', '--out', keyPath], { stdout: () => undefined })).toThrow(
      /ERR_DELIVERY_DIR_UNSAFE/,
    );

    // 按手册将 auth 目录收紧至 0700 后成功生成 0600 密钥文件，属主正确且 stdout 不回显明文
    chmodSync(authDir, 0o700);
    const out: string[] = [];
    runAdminAuthCli(['generate-auth-key', '--out', keyPath], { stdout: (s) => out.push(s) });
    const rawKey = readFileSync(keyPath, 'utf8');
    expect(rawKey.trim()).toMatch(/^[a-f0-9]{64}$/);
    expect(out.join('\n')).not.toContain(rawKey.trim());
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    if (process.getuid) {
      expect(statSync(keyPath).uid).toBe(process.getuid());
    }

    // 重复执行必须报错且绝不覆盖原密钥
    expect(() => runAdminAuthCli(['generate-auth-key', '--out', keyPath], { stdout: () => undefined })).toThrow(
      /ERR_DELIVERY_FILE_EXISTS/,
    );
    expect(readFileSync(keyPath, 'utf8')).toBe(rawKey);
    expect(readdirSync(authDir)).toEqual(['admin-auth.key']);
  });

  it('08. DR_UNVERIFIED 成员隐藏激活按钮并提示离线核实与 /recover，签发激活码接口拒绝该状态；普通未开通/待绑定成员仍正常签发', async () => {
    const ctx = createMfaTestContext(await VaultKeyring.initialize(MFA_TEST_MASTER_PASS));
    try {
      const { engine, authSecretKey, makeAdminApp, nowMs } = ctx;
      const admin = seedActiveAdminUser(engine, { authSecretKey });
      seedActiveMemberUser(engine, { userId: 'u_dr_mem', passphrase: MFA_TEST_MEMBER_PASS });
      engine.controlDb.stmt("UPDATE users SET web_state = 'DR_UNVERIFIED' WHERE user_id = 'u_dr_mem'").run();

      const app = makeAdminApp();
      const { sessionCookie } = await loginAdminSession(app, {
        userId: admin.userId,
        passphrase: admin.passphrase,
        totpSecret: admin.totpSecret,
        timestampMs: nowMs() - 30_000,
      });

      // 1. 成员页 HTML 对 DR_UNVERIFIED 隐藏激活码表单，展示 CLI 离线核实与 /recover 指引
      const pageRes = await app.request('/?tab=access', { headers: { Cookie: sessionCookie } });
      expect(pageRes.status).toBe(200);
      const html = await pageRes.text();
      expect(html).not.toContain('/users/u_dr_mem/activation-code');
      expect(html).toContain('需 CLI 离线核实后赴 /recover 重验');

      // 2. 签发激活码接口拒绝 DR_UNVERIFIED 状态
      const denyRes = await app.request('/users/u_dr_mem/activation-code', {
        method: 'POST',
        headers: { Cookie: sessionCookie, Accept: 'application/json' },
      });
      expect(denyRes.status).toBe(400);

      // 3. 普通成员首次开通（UNPROVISIONED）与待绑定续办（PENDING_MFA_BIND）仍可正常签发
      await app.request('/users', {
        method: 'POST',
        headers: { Cookie: sessionCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ user_id: 'u_unprov', display_name: 'Unprov', role: 'member', open_web: false }),
      });
      const okUnprov = await app.request('/users/u_unprov/activation-code', {
        method: 'POST',
        headers: { Cookie: sessionCookie, Accept: 'application/json' },
      });
      expect(okUnprov.status).toBe(201);

      engine.controlDb.stmt("UPDATE users SET web_state = 'PENDING_MFA_BIND' WHERE user_id = 'u_unprov'").run();
      const okBindResume = await app.request('/users/u_unprov/activation-code', {
        method: 'POST',
        headers: { Cookie: sessionCookie, Accept: 'application/json' },
      });
      expect(okBindResume.status).toBe(201);
    } finally {
      ctx.cleanup();
    }
  });
});
