import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FkbCoreEngine, type AuthContext } from '@fkb/core';
import { generateAuthSecretKeyHex, VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createAdminApp } from './admin-app.js';
import { runAdminAuthCli } from './cli/admin-auth.js';
import { initVaultWithDelivery, runInitVaultCli } from './cli/init-vault.js';
import {
  createGracefulShutdownHandler,
  createPublicApp,
  ServerLifecycleCoordinator,
} from './index.js';
import { createAuthenticatedTestAdmin } from './test-auth-helper.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const MASTER_PASS = 'v17-container-passphrase-2026';

describe('FKB v1.7 容器化交付、停机排空、公私入口隔离与静态契约验收', () => {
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

  it('首装凭据交付：仅写数据目录外 0600 文件、stdout 零口令/Bearer、拒绝已存在/目录内/过宽权限、中断保现场且可经 CLI 轮换恢复', async () => {
    const base = mkTemp('fkb-v17-init-');
    const dataDir = join(base, 'data');
    const secretsDir = join(base, 'secrets');
    const deliveryDir = join(base, 'delivery');
    mkdirSync(secretsDir, { mode: 0o700 });
    mkdirSync(deliveryDir, { mode: 0o700 });

    const passFile = join(secretsDir, 'master.pass');
    writeFileSync(passFile, `${MASTER_PASS}\n`, { mode: 0o600 });
    const deliveryFile = join(deliveryDir, 'initial-bearer.json');

    // 1. 口令文件权限过宽（0644）在改动 dataDir 前即拒绝
    chmodSync(passFile, 0o644);
    await expect(
      initVaultWithDelivery({ dataDir, passphraseFile: passFile, deliveryFile }),
    ).rejects.toThrow(/ERR_PASSPHRASE_FILE_UNSAFE/);
    expect(existsSync(dataDir)).toBe(false);
    chmodSync(passFile, 0o400);

    // 2. 交付路径位于 dataDir 内部时在改动 dataDir 前即拒绝
    await expect(
      initVaultWithDelivery({
        dataDir,
        passphraseFile: passFile,
        deliveryFile: join(dataDir, 'config', 'leak.json'),
      }),
    ).rejects.toThrow(/ERR_UNSAFE_DELIVERY_PATH/);
    expect(existsSync(dataDir)).toBe(false);

    // 3. 交付父目录权限过宽（0755）时拒绝
    chmodSync(deliveryDir, 0o755);
    await expect(
      initVaultWithDelivery({ dataDir, passphraseFile: passFile, deliveryFile }),
    ).rejects.toThrow(/ERR_DELIVERY_DIR_UNSAFE/);
    chmodSync(deliveryDir, 0o700);

    // 4. 正常 CLI 执行仅打印脱敏摘要，stdout 零口令与 Bearer 泄露
    const stdoutLines: string[] = [];
    await runInitVaultCli(
      ['--data-dir', dataDir, '--passphrase-file', passFile, '--delivery-file', deliveryFile],
      { stdout: (line) => stdoutLines.push(line) },
    );
    const printed = stdoutLines.join('\n');
    expect(printed).not.toContain(MASTER_PASS);
    expect(printed).not.toContain('fkb_live_');
    expect(statSync(deliveryFile).mode & 0o777).toBe(0o600);
    const delivered = JSON.parse(readFileSync(deliveryFile, 'utf8')) as { initialBearerToken: string; initialClientId: string };
    expect(delivered.initialBearerToken).toMatch(/^fkb_live_/);

    // 5. 交付文件已存在或数据目录已初始化时拒绝覆盖
    const originalDeliveryBytes = readFileSync(deliveryFile, 'utf8');
    await expect(
      initVaultWithDelivery({ dataDir, passphraseFile: passFile, deliveryFile }),
    ).rejects.toThrow(/ERR_ALREADY_INITIALIZED/);
    expect(readFileSync(deliveryFile, 'utf8')).toBe(originalDeliveryBytes);

    // 6. 交付写入中断时保留已初始化现场、零 Bearer 回显，可经 rotate-credential 轮换恢复
    const dataDir2 = join(base, 'data2');
    const deliveryFile2 = join(deliveryDir, 'failed-delivery.json');
    await expect(
      initVaultWithDelivery({
        dataDir: dataDir2,
        passphraseFile: passFile,
        deliveryFile: deliveryFile2,
        beforeWriteDelivery: () => {
          throw new Error('simulated disk full');
        },
      }),
    ).rejects.toThrow(/ERR_DELIVERY_WRITE_FAILED/);
    expect(existsSync(join(dataDir2, 'state/control.sqlite'))).toBe(true);
    expect(existsSync(deliveryFile2)).toBe(false);

    // 禁止重跑 init-vault；运维经 admin-auth CLI 轮换凭证并交付至新的 0600 文件
    await expect(
      initVaultWithDelivery({ dataDir: dataDir2, passphraseFile: passFile, deliveryFile: deliveryFile2 }),
    ).rejects.toThrow(/ERR_ALREADY_INITIALIZED/);

    const rotatedOut: string[] = [];
    const rotatedDelivery = join(deliveryDir, 'rotated-bearer.json');
    runAdminAuthCli(
      ['rotate-credential', '--data-dir', dataDir2, '--client-id', 'c_admin_daily', '--delivery-file', rotatedDelivery],
      { stdout: (s) => rotatedOut.push(s) },
    );
    expect(rotatedOut.join('\n')).not.toContain('fkb_live_');
    expect(statSync(rotatedDelivery).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(rotatedDelivery, 'utf8')).bearer_token).toMatch(/^fkb_live_/);
  });

  it('优雅停机排空：L2 异步写入在途时拒绝新写(503)、等待在途写入与巡检全部落盘后再锁密钥环与关库、重复信号幂等、超时不强关 DB', async () => {
    const dir = mkTemp('fkb-v17-drain-');
    const engine = new FkbCoreEngine({ dataDir: dir, keyring: new VaultKeyring(vaultConfig) });
    writeFileSync(engine.paths.vaultConfigFile, JSON.stringify(vaultConfig), { mode: 0o600 });
    const lifecycle = new ServerLifecycleCoordinator();
    const publicApp = createPublicApp({ engine, lifecycle });

    const ctx: AuthContext = {
      user: {
        user_id: 'u_admin',
        display_name: 'Admin',
        role: 'admin',
        allowed_workspaces: ['coding'],
        l2_arbiter_user_id: 'u_admin',
      },
      client: {
        client_id: 'c_admin_daily',
        user_id: 'u_admin',
        label: 'Daily',
        allowed_audiences: ['private', 'family', 'workspace'],
        workspace_whitelist: null,
        can_curate: false,
      },
    };

    let releaseWrite!: () => void;
    const writeBarrier = new Promise<void>((r) => {
      releaseWrite = r;
    });

    // 模拟在途异步 L2 提案（含 age 加密、proposals_queue 与幂等入库）
    const nowIso = '2026-12-15T10:00:00+08:00';
    const inFlightL2 = lifecycle.trackTask(async () => {
      await writeBarrier;
      return engine.propose(ctx, {
        action: 'create',
        frontmatter: {
          id: '01J00000000000000000009911',
          version: 1,
          stage: 'archived',
          sensitivity: 'L2',
          importance: 'routine',
          audience: 'private',
          owner_id: 'u_admin',
          created_by: 'u_admin',
          updated_by: 'u_admin',
          type: 'fact',
          is_calibration: false,
          is_redline: false,
          domain: 'finance',
          scope: 'global',
          recorded_at: nowIso,
          valid_from: nowIso,
          source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [] },
          confidence: 'verified',
          aliases: [],
          relations: [],
          attachments: [],
          stub_title: '排空期间完成落盘的 L2 提案',
        },
        body: '银行卡尾号 8848 资产记录',
        change_summary: 'graceful drain test',
        source_capture_ids: [],
        idempotency_key: 'drain-l2-idem-1',
      });
    });

    let serverClosed = false;
    let closeIdleCalls = 0;
    let backupHandlerRemoved = false;
    let finishCloseCallback: (() => void) | undefined;
    const shutdown = createGracefulShutdownHandler({
      engine,
      lifecycle,
      servers: [
        {
          closeIdleConnections() {
            closeIdleCalls++;
            // 模拟在途请求完成后第二次 closeIdleConnections() 主动释放 Keep-Alive 套接字，触发 server.close 回调
            if (closeIdleCalls >= 2) {
              serverClosed = true;
              finishCloseCallback?.();
            }
          },
          close(cb) {
            finishCloseCallback = () => cb?.();
          },
        },
      ],
      removeBackupHandler: () => {
        backupHandlerRemoved = true;
      },
      drainTimeoutMs: 5_000,
    });

    // 重复触发 SIGTERM / SIGINT 必须复用同一次停机 Promise
    const p1 = shutdown();
    const p2 = shutdown();
    expect(p1).toBe(p2);
    expect(backupHandlerRemoved).toBe(true);
    expect(lifecycle.isDraining()).toBe(true);

    // 排空期间：新的 /mcp 写入返回 503 ERR_SERVER_SHUTTING_DOWN，/health 保持 200
    const rejectedMcp = await publicApp.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(rejectedMcp.status).toBe(503);
    expect(rejectedMcp.headers.get('connection')).toBe('close');
    expect(((await rejectedMcp.json()) as { code: string }).code).toBe('ERR_SERVER_SHUTTING_DOWN');
    expect((await publicApp.request('/health')).status).toBe(200);

    // L2 写入在途期间数据库必须保持打开
    expect(engine.controlDb.db.open).toBe(true);

    // 放行在途 L2 写入：落盘密文、提案与幂等回执后，再二次关闭空闲连接并锁定密钥环、关闭数据库
    releaseWrite();
    const [proposeRes, outcome] = await Promise.all([inFlightL2, p1]);
    expect(proposeRes.status).toBe('QUEUED');
    expect(outcome).toEqual({ drained: true, remainingTasks: 0 });
    expect(closeIdleCalls).toBeGreaterThanOrEqual(2);
    expect(serverClosed).toBe(true);
    expect(engine.keyring.isUnlocked).toBe(false);
    expect(engine.controlDb.db.open).toBe(false);
    expect(readdirSync(engine.paths.vaultL2QuarantineDir).filter((f) => f.endsWith('.sealed'))).toHaveLength(1);

    // 校验排空超时时绝不提前关闭仍有在途写任务的数据库
    const dir2 = mkTemp('fkb-v17-drain-timeout-');
    const engine2 = new FkbCoreEngine({ dataDir: dir2, keyring: new VaultKeyring(vaultConfig) });
    const lifecycle2 = new ServerLifecycleCoordinator();
    let releaseStuck!: () => void;
    const stuckTask = lifecycle2.trackTask(
      () =>
        new Promise<void>((r) => {
          releaseStuck = r;
        }),
    );
    const logs: string[] = [];
    const timeoutShutdown = createGracefulShutdownHandler({
      engine: engine2,
      lifecycle: lifecycle2,
      servers: [],
      removeBackupHandler: () => undefined,
      drainTimeoutMs: 40,
      onTimeoutLog: (m) => logs.push(m),
    });

    const timeoutOutcome = await timeoutShutdown();
    expect(timeoutOutcome).toEqual({ drained: false, remainingTasks: 1 });
    expect(logs[0]).toContain('ERR_SHUTDOWN_DRAIN_TIMEOUT');
    expect(engine2.controlDb.db.open).toBe(true);

    releaseStuck();
    await stuckTask;
    engine2.close();
  });

  it('公私入口隔离与私网 HTTPS：公网仅放行 /health /mcp /api/attachments 且管理路径 404；私网 HTTPS 设置 Secure Cookie 并拦截跨源写入', async () => {
    const dir = mkTemp('fkb-v17-routes-');
    const engine = new FkbCoreEngine({ dataDir: dir, keyring: new VaultKeyring(vaultConfig) });
    writeFileSync(engine.paths.vaultConfigFile, JSON.stringify(vaultConfig), { mode: 0o600 });
    try {
      const publicApp = createPublicApp({ engine });
      expect((await publicApp.request('/health')).status).toBe(200);
      expect((await publicApp.request('/mcp', { method: 'POST' })).status).toBe(401);
      expect((await publicApp.request('/api/attachments', { method: 'POST' })).status).toBe(401);
      for (const adminPath of ['/', '/login', '/users', '/vault/unlock', '/recover', '/partials/todos']) {
        expect((await publicApp.request(adminPath)).status).toBe(404);
      }

      const authSecretKey = generateAuthSecretKeyHex();
      const { app: adminApp, adminCookie, adminPassphrase } = await createAuthenticatedTestAdmin(engine, {
        authSecretKey,
      });

      // Tailscale Serve 透传 X-Forwarded-Proto: https 时，Set-Cookie 自动启用 Secure 属性
      const httpsStep1 = await adminApp.request('/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Host: 'fkb.tailnet.ts.net',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'fkb.tailnet.ts.net',
          Origin: 'https://fkb.tailnet.ts.net',
        },
        body: JSON.stringify({ user_id: 'u_admin', passphrase: adminPassphrase }),
      });
      expect(httpsStep1.status).toBe(200);
      expect(httpsStep1.headers.get('set-cookie')).toContain('Secure');

      // 经 Tailscale Serve 发起的跨源写请求返回 403 拦截
      const crossOriginWrite = await adminApp.request('/dry-run', {
        method: 'POST',
        headers: {
          Cookie: adminCookie,
          'Content-Type': 'application/json',
          Host: '127.0.0.1:8788',
          'X-Forwarded-Host': 'fkb.tailnet.ts.net',
          Origin: 'https://evil.example.com',
        },
        body: JSON.stringify({ enabled: false }),
      });
      expect(crossOriginWrite.status).toBe(403);
    } finally {
      engine.close();
      engine.keyring.lock();
    }
  });

  it('容器与部署配置静态契约：Dockerfile、.dockerignore、compose.yaml、Caddyfile 与 ops/ 目录零 .ts 约束', () => {
    const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain('FROM node:22-bookworm-slim AS builder');
    expect(dockerfile).toContain('FROM node:22-bookworm-slim AS runtime');
    expect(dockerfile).toContain('pnpm install --frozen-lockfile');
    expect(dockerfile).toContain('USER fkb');
    expect(dockerfile).toContain('ENTRYPOINT ["node", "apps/server/dist/index.js"]');
    expect(dockerfile).toContain('apps/server/dist/cli/admin-auth.js');
    expect(dockerfile).toContain('apps/server/dist/cli/backup-request.js');
    expect(dockerfile).toContain('apps/server/dist/assets/admin.css');

    const dockerignore = readFileSync(join(REPO_ROOT, '.dockerignore'), 'utf8');
    for (const pattern of ['.git', '.env', '.env.*', '*.sqlite', '*.key', 'node_modules', '.fkb-dev-data']) {
      expect(dockerignore).toContain(pattern);
    }

    const composeYaml = readFileSync(join(REPO_ROOT, 'ops/compose/compose.yaml'), 'utf8');
    expect(composeYaml).toContain('"127.0.0.1:8787:8787"');
    expect(composeYaml).toContain('"127.0.0.1:8788:8788"');
    expect(composeYaml).toContain('create_host_path: false');
    expect(composeYaml).toContain('read_only: true');
    expect(composeYaml).toContain('no-new-privileges:true');
    expect(composeYaml).toContain('- ALL');
    expect(composeYaml).toContain('stop_grace_period: 45s');
    const composeNonComments = composeYaml
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(composeNonComments).not.toContain('docker.sock');
    expect(composeNonComments).not.toContain(':latest');

    const caddy = readFileSync(join(REPO_ROOT, 'ops/caddy/Caddyfile.example'), 'utf8');
    const caddyNonComments = caddy
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(caddyNonComments).toContain('handle /mcp');
    expect(caddyNonComments).toContain('handle /api/attachments');
    expect(caddyNonComments).toContain('handle /health');
    expect(caddyNonComments).toContain('respond "Not Found" 404');
    expect(caddyNonComments).not.toContain('8788');

    // 校验 AGENTS.md 目录物理边界：ops/ 下严禁存在任何 .ts 文件
    const walkTs = (dir: string): string[] => {
      const found: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) found.push(...walkTs(full));
        else if (entry.name.endsWith('.ts')) found.push(full);
      }
      return found;
    };
    expect(walkTs(join(REPO_ROOT, 'ops'))).toEqual([]);
  });
});
