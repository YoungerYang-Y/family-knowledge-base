import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FkbCoreEngine } from '@fkb/core';
import type {
  AccessTicketRow,
  CaptureRecentRow,
  ClientCredentialRow,
  EntryMetaRow,
  ProposalQueueRow,
  UserRow,
} from '@fkb/storage';
import { Hono } from 'hono';
import { registerAdminAuth } from './admin/routes/auth.js';
import { registerKnowledgeRoutes } from './admin/routes/knowledge.js';
import { registerReviewRoutes, renderProposalPreview } from './admin/routes/review.js';
import { registerSystemRoutes } from './admin/routes/system.js';
import { collectDashboardStats, loadRecentAudits } from './admin/stats.js';
import { renderAdminDashboard } from './admin/ui/layout.js';
import { AdminAttemptGuard } from './totp.js';

export interface AdminAppOptions {
  engine: FkbCoreEngine;
  totpSecret?: string;
  /** 可选全局管理面登录口令（若暴露到本机回环以外强烈建议配置） */
  adminPassphrase?: string;
  attemptGuard?: AdminAttemptGuard;
}

const VALID_TABS = new Set([
  'overview',
  'proposals',
  'tickets',
  'captures',
  'entries',
  'access',
  'governance',
]);

/** 组装 Hono 管理控制台应用 */
export function createAdminApp(opts: AdminAppOptions): Hono {
  const { engine, totpSecret, adminPassphrase } = opts;
  const guard = opts.attemptGuard ?? new AdminAttemptGuard();
  const app = new Hono();

  const currentDir = dirname(fileURLToPath(import.meta.url));
  const cssCandidates = [
    join(currentDir, 'assets', 'admin.css'),
    join(currentDir, '..', 'dist', 'assets', 'admin.css'),
  ];
  let cachedAdminCss: string | null = null;
  app.get('/assets/admin.css', (c) => {
    if (cachedAdminCss === null) {
      const found = cssCandidates.find((p) => existsSync(p));
      cachedAdminCss = found ? readFileSync(found, 'utf8') : '';
    }
    return c.body(cachedAdminCss, 200, {
      'Content-Type': 'text/css; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    });
  });

  const authTools = registerAdminAuth(app, { guard, totpSecret, adminPassphrase });

  app.get('/', async (c) => {
    const proposalsRaw = engine.controlDb.listPendingProposals();
    const proposalPreviews = await Promise.all(
      proposalsRaw.map((p) => renderProposalPreview(engine, p)),
    );

    const resolvedProposals = engine.controlDb.db
      .prepare(
        `SELECT * FROM proposals_queue WHERE status != 'PENDING' ORDER BY COALESCE(resolved_at, created_at) DESC LIMIT 20`,
      )
      .all() as ProposalQueueRow[];
    const pendingTickets = engine.controlDb.db
      .prepare(`SELECT * FROM access_tickets WHERE status = 'PENDING' ORDER BY created_at ASC`)
      .all() as AccessTicketRow[];
    const recentTickets = engine.controlDb.db
      .prepare(`SELECT * FROM access_tickets WHERE status != 'PENDING' ORDER BY created_at DESC LIMIT 20`)
      .all() as AccessTicketRow[];
    const entries = engine.indexDb.db
      .prepare(`SELECT * FROM entries_meta WHERE stage != 'deleted' ORDER BY recorded_at DESC LIMIT 200`)
      .all() as EntryMetaRow[];
    const captures = engine.indexDb.db
      .prepare(`SELECT * FROM captures_recent ORDER BY recorded_at DESC LIMIT 150`)
      .all() as CaptureRecentRow[];
    const users = engine.controlDb.db
      .prepare(`SELECT * FROM users ORDER BY created_at ASC`)
      .all() as UserRow[];
    const credentials = engine.controlDb.db
      .prepare(`SELECT * FROM client_credentials ORDER BY created_at DESC`)
      .all() as ClientCredentialRow[];
    const recentBatches = engine.controlDb.db
      .prepare(
        `SELECT batch_id, client_id, COUNT(*) AS cnt, MAX(committed_at) AS last_at
         FROM auto_commit_batches WHERE reverted_at IS NULL
         GROUP BY batch_id, client_id ORDER BY last_at DESC LIMIT 20`,
      )
      .all() as Array<{ batch_id: string; client_id: string; cnt: number; last_at: string }>;

    const ym = new Date().toISOString().slice(0, 7);
    const stats = collectDashboardStats(engine, entries, captures, ym);
    const recentAudits = loadRecentAudits(engine, ym);

    const requestedTab = c.req.query('tab');
    const activeTab = requestedTab && VALID_TABS.has(requestedTab) ? requestedTab : 'overview';

    return c.html(
      renderAdminDashboard({
        unlocked: engine.keyring.isUnlocked,
        dryRun: engine.dryRun,
        flash: c.req.query('msg'),
        errorFlash: c.req.query('err'),
        mintedToken: c.req.query('minted'),
        mintedClientId: c.req.query('minted_client'),
        activeTab,
        hasSessionAuth: Boolean(adminPassphrase),
        totpRequired: Boolean(totpSecret),
        stats,
        proposals: proposalsRaw.map((row, idx) => ({ row, previewHtml: proposalPreviews[idx] ?? '' })),
        resolvedProposals,
        pendingTickets,
        recentTickets,
        captures,
        entries,
        users,
        credentials,
        recentBatches,
        recentAudits,
      }),
    );
  });

  registerReviewRoutes(app, engine, authTools);
  registerKnowledgeRoutes(app, engine);
  registerSystemRoutes(app, engine, guard);

  return app;
}
