import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FkbCoreEngine } from '@fkb/core';
import { VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import { FkbError } from '@fkb/schema';
import {
  CasAttachmentStore,
  preflightProductionDataDir,
  rebuildIndex,
} from '@fkb/storage';
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { createAdminApp } from './admin-app.js';
import { ingestAttachment, parseBoundedAttachmentUpload } from './attachments.js';
import {
  authenticateBearer,
  SlidingWindowLimiter,
  type AuthenticatedSession,
} from './auth-gateway.js';
import { installBackupSignalHandler } from './backup.js';
import { ServerLifecycleCoordinator, type ClosableServer, type ShutdownOutcome } from './lifecycle.js';
import { handleMcpHttpRequest } from './mcp-handler.js';
import { createWebhookNotifier, runPatrolOnce, type WebhookProvider } from './patrol.js';

export { ServerLifecycleCoordinator } from './lifecycle.js';

export interface PublicAppOptions {
  engine: FkbCoreEngine;
  casStore?: CasAttachmentStore;
  limiter?: SlidingWindowLimiter;
  lifecycle?: ServerLifecycleCoordinator;
}

export function createPublicApp(opts: PublicAppOptions): Hono {
  const { engine } = opts;
  const casStore = opts.casStore ?? new CasAttachmentStore(engine.paths.casSha256Dir);
  const limiter = opts.limiter ?? new SlidingWindowLimiter();
  const app = new Hono();

  if (opts.lifecycle) {
    app.use('*', opts.lifecycle.httpMiddleware());
  }

  const authenticatePublicRequest = (
    c: Context,
  ): { ok: true; session: AuthenticatedSession } | { ok: false; response: Response } => {
    let session: AuthenticatedSession;
    try {
      session = authenticateBearer(engine.controlDb, c.req.header('authorization'));
    } catch (err) {
      const payload =
        err instanceof FkbError
          ? err.toPayload()
          : { code: 'ERR_UNAUTHORIZED', message: 'Unauthorized' };
      return { ok: false, response: c.json(payload, 401) };
    }
    if (!limiter.checkRpm(session.ctx.client.client_id, session.rateLimitRpm)) {
      return {
        ok: false,
        response: c.json(
          { code: 'ERR_QUOTA_EXCEEDED', message: 'Rate limit exceeded (RPM)' },
          429,
        ),
      };
    }
    return { ok: true, session };
  };

  app.get('/health', (c) => {
    return c.json({ status: 'ok', service: 'fkb-server' });
  });

  app.all('/mcp', async (c) => {
    const auth = authenticatePublicRequest(c);
    if (!auth.ok) return auth.response;
    if (!engine.indexDb.db.open) {
      return c.json(
        { code: 'ERR_INDEX_RECOVERY_REQUIRED', message: '索引暂不可用，请等待管理员重建。' },
        503,
      );
    }

    return handleMcpHttpRequest(c.req.raw, {
      engine,
      ctx: auth.session.ctx,
      limiter,
      dailyWriteQuota: auth.session.dailyWriteQuota,
    });
  });

  app.post('/api/attachments', async (c) => {
    const auth = authenticatePublicRequest(c);
    if (!auth.ok) return auth.response;

    try {
      const upload = await parseBoundedAttachmentUpload(c.req.raw);
      const stored = ingestAttachment(casStore, upload);
      return c.json(stored, 201);
    } catch (err) {
      if (err instanceof FkbError) {
        const isTooLarge = Boolean(
          err.details &&
            typeof err.details === 'object' &&
            (err.details as { tooLarge?: boolean }).tooLarge,
        );
        const status = err.code === 'ERR_L3_RAW_FORBIDDEN' ? 403 : isTooLarge ? 413 : 400;
        return c.json(err.toPayload(), status);
      }
      return c.json({ code: 'ERR_INVALID_ARGUMENT', message: 'Failed to process attachment' }, 400);
    }
  });

  return app;
}

export function createApp(): Hono {
  const app = new Hono();
  app.get('/health', (c) => c.json({ status: 'ok', service: 'fkb-server' }));
  return app;
}

export function createProductionEngine(
  dataDir: string,
  idempotencyHmacKey?: string,
  opts?: { expectedUid?: number; authKeyFile?: string; authSecretKey?: string },
): FkbCoreEngine {
  // v1.7 §2.4：在重建索引、补建目录或可写开库之前，先执行只读预检
  const { paths } = preflightProductionDataDir(dataDir, {
    idempotencyHmacKey,
    expectedUid: opts?.expectedUid,
  });

  const vaultConfig = JSON.parse(readFileSync(paths.vaultConfigFile, 'utf8')) as VaultConfigFile;
  const keyring = new VaultKeyring(vaultConfig); // 启动保持 LOCKED（INV-02）。

  // 打开索引、启动监听和巡检前，从归档与活跃流水完整恢复派生状态。
  rebuildIndex(paths.root);
  return new FkbCoreEngine({
    dataDir: paths.root,
    keyring,
    idempotencyHmacKey,
    ...(opts?.authKeyFile !== undefined || opts?.authSecretKey !== undefined
      ? {
          authKey: {
            ...(opts.authKeyFile !== undefined ? { authKeyFile: opts.authKeyFile } : {}),
            ...(opts.authSecretKey !== undefined ? { authSecretKey: opts.authSecretKey } : {}),
          },
        }
      : {}),
  });
}

export function createGracefulShutdownHandler(opts: {
  engine: FkbCoreEngine;
  lifecycle: ServerLifecycleCoordinator;
  servers: ClosableServer[];
  removeBackupHandler: () => void;
  patrolTimer?: ReturnType<typeof setInterval>;
  drainTimeoutMs?: number;
  onTimeoutLog?: (msg: string) => void;
}): () => Promise<ShutdownOutcome> {
  return () =>
    opts.lifecycle.shutdown({
      drainTimeoutMs: opts.drainTimeoutMs ?? 25_000,
      servers: opts.servers,
      stopAccepting: () => {
        opts.removeBackupHandler();
        if (opts.patrolTimer) clearInterval(opts.patrolTimer);
      },
      onDrained: () => {
        opts.engine.keyring.lock();
        opts.engine.close();
      },
      onTimeout: (remainingTasks, remainingServers) => {
        const log = opts.onTimeoutLog ?? ((m: string) => console.error(m));
        log(
          `ERR_SHUTDOWN_DRAIN_TIMEOUT: ${remainingTasks} in-flight task(s) and ${remainingServers} unclosed server(s) did not finish before deadline; refusing premature DB close and aborting clean switchover`,
        );
      },
    });
}

export function bootProductionServer(): void {
  if (process.env['FKB_ADMIN_MASTER_PASS'] || process.env['FKB_ADMIN_TOTP_SECRET']) {
    console.warn(
      'Notice: FKB_ADMIN_MASTER_PASS and FKB_ADMIN_TOTP_SECRET are retired in v1.6 and ignored; personal account MFA is enforced.',
    );
  }

  const engine = createProductionEngine(
    process.env['FKB_DATA_DIR'] ?? '/var/lib/fkb',
    process.env['FKB_IDEMPOTENCY_HMAC_KEY'],
    {
      authKeyFile: process.env['FKB_AUTH_KEY_FILE'],
      authSecretKey: process.env['FKB_AUTH_SECRET_KEY'],
    },
  );
  const lifecycle = new ServerLifecycleCoordinator();
  const removeBackupHandler = installBackupSignalHandler(engine, lifecycle);
  const publicApp = createPublicApp({ engine, lifecycle });
  const adminApp = createAdminApp({
    engine,
    lifecycle,
  });

  const publicPort = Number(process.env['FKB_PORT'] ?? 8787);
  const publicHost = process.env['FKB_HOST'] ?? '127.0.0.1';
  const adminPort = Number(process.env['FKB_ADMIN_PORT'] ?? 8788);
  const adminHost = process.env['FKB_ADMIN_HOST'] ?? '127.0.0.1';

  const publicServer = serve(
    { fetch: publicApp.fetch, port: publicPort, hostname: publicHost },
    () => {
      console.log(`fkb-server (public) listening on http://${publicHost}:${publicPort}`);
    },
  );
  const adminServer = serve(
    { fetch: adminApp.fetch, port: adminPort, hostname: adminHost },
    () => {
      console.log(`fkb-server (admin) listening on http://${adminHost}:${adminPort}`);
    },
  );

  const webhookUrl = process.env['FKB_WEBHOOK_URL'];
  const webhookProvider = (process.env['FKB_WEBHOOK_PROVIDER'] ?? 'feishu') as WebhookProvider;
  const notifier = webhookUrl
    ? createWebhookNotifier({ url: webhookUrl, provider: webhookProvider })
    : undefined;

  const patrolTimer = setInterval(() => {
    if (lifecycle.isDraining()) return;
    void lifecycle
      .trackTask(() => runPatrolOnce(engine, notifier))
      .catch((err) => {
        console.error('Patrol check failed:', err instanceof Error ? err.message : String(err));
      });
  }, 60 * 60 * 1000);
  patrolTimer.unref();

  const drainTimeoutMs = Number(process.env['FKB_SHUTDOWN_DRAIN_TIMEOUT_MS'] ?? 25_000);
  const shutdown = createGracefulShutdownHandler({
    engine,
    lifecycle,
    servers: [publicServer as unknown as ClosableServer, adminServer as unknown as ClosableServer],
    removeBackupHandler,
    patrolTimer,
    drainTimeoutMs: Number.isFinite(drainTimeoutMs) && drainTimeoutMs > 0 ? drainTimeoutMs : 25_000,
  });

  const handleSignal = (): void => {
    void shutdown().then((outcome) => {
      process.exitCode = outcome.drained ? 0 : 1;
    });
  };

  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1]!)).href;

if (isMainModule) {
  bootProductionServer();
}
