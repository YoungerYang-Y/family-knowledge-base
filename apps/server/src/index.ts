import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FkbCoreEngine } from '@fkb/core';
import { VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import { FkbError } from '@fkb/schema';
import { CasAttachmentStore, rebuildIndex, resolveDataPaths } from '@fkb/storage';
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
import { handleMcpHttpRequest } from './mcp-handler.js';
import { createWebhookNotifier, runPatrolOnce, type WebhookProvider } from './patrol.js';

export interface PublicAppOptions {
  engine: FkbCoreEngine;
  casStore?: CasAttachmentStore;
  limiter?: SlidingWindowLimiter;
}

export function createPublicApp(opts: PublicAppOptions): Hono {
  const { engine } = opts;
  const casStore = opts.casStore ?? new CasAttachmentStore(engine.paths.casSha256Dir);
  const limiter = opts.limiter ?? new SlidingWindowLimiter();
  const app = new Hono();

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
      return c.json({ code: 'ERR_INDEX_RECOVERY_REQUIRED', message: '索引暂不可用，请等待管理员重建。' }, 503);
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
          err.details && typeof err.details === 'object' && (err.details as { tooLarge?: boolean }).tooLarge,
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
): FkbCoreEngine {
  const paths = resolveDataPaths(dataDir);
  const vaultConfig = JSON.parse(readFileSync(paths.vaultConfigFile, 'utf8')) as VaultConfigFile;
  const keyring = new VaultKeyring(vaultConfig); // 启动保持 LOCKED（INV-02）。

  // 打开索引、启动监听和巡检前，从归档与活跃流水完整恢复派生状态。
  // 流水追加不会改变 Git HEAD，不能仅以 HEAD 相同判定索引完整。
  rebuildIndex(paths.root);
  return new FkbCoreEngine({
    dataDir: paths.root,
    keyring,
    idempotencyHmacKey,
  });
}

export function bootProductionServer(): void {
  const engine = createProductionEngine(
    process.env['FKB_DATA_DIR'] ?? '/var/lib/fkb',
    process.env['FKB_IDEMPOTENCY_HMAC_KEY'],
  );
  const removeBackupHandler = installBackupSignalHandler(engine);
  const publicApp = createPublicApp({ engine });
  const adminApp = createAdminApp({
    engine,
    totpSecret: process.env['FKB_ADMIN_TOTP_SECRET'],
    adminPassphrase: process.env['FKB_ADMIN_MASTER_PASS'],
  });

  const publicPort = Number(process.env['FKB_PORT'] ?? 8787);
  const publicHost = process.env['FKB_HOST'] ?? '127.0.0.1';
  const adminPort = Number(process.env['FKB_ADMIN_PORT'] ?? 8788);
  const adminHost = process.env['FKB_ADMIN_HOST'] ?? '127.0.0.1';

  const publicServer = serve({ fetch: publicApp.fetch, port: publicPort, hostname: publicHost }, () => {
    console.log(`fkb-server (public) listening on http://${publicHost}:${publicPort}`);
  });
  const adminServer = serve({ fetch: adminApp.fetch, port: adminPort, hostname: adminHost }, () => {
    console.log(`fkb-server (admin) listening on http://${adminHost}:${adminPort}`);
  });

  const webhookUrl = process.env['FKB_WEBHOOK_URL'];
  const webhookProvider = (process.env['FKB_WEBHOOK_PROVIDER'] ?? 'feishu') as WebhookProvider;
  const notifier = webhookUrl
    ? createWebhookNotifier({ url: webhookUrl, provider: webhookProvider })
    : undefined;

  const patrolTimer = setInterval(() => {
    void runPatrolOnce(engine, notifier).catch((err) => {
      console.error('Patrol check failed:', err instanceof Error ? err.message : String(err));
    });
  }, 60 * 60 * 1000);
  patrolTimer.unref();

  const shutdown = (): void => {
    removeBackupHandler();
    clearInterval(patrolTimer);
    engine.keyring.lock();
    publicServer.close();
    adminServer.close();
    engine.close();
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1]!)).href;

if (isMainModule) {
  bootProductionServer();
}
