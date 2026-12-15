import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canAccessSpace, type FkbCoreEngine } from '@fkb/core';
import type { ProposalQueueRow } from '@fkb/storage';
import { Hono } from 'hono';
import { registerAdminAuth } from './admin/routes/auth.js';
import { registerKnowledgeRoutes } from './admin/routes/knowledge.js';
import { registerReviewRoutes, renderProposalPreview } from './admin/routes/review.js';
import { registerSystemRoutes } from './admin/routes/system.js';
import { registerTodoRoutes } from './admin/routes/todos.js';
import {
  buildAdminAuthContext,
  buildUserAuthContext,
  canReadAdminProposalContent,
  parseSourceClientId,
  respondIndexUnavailable,
} from './admin/helpers.js';
import {
  collectVisibleActiveProjects,
  filterAndPaginateCaptures,
  filterAndPaginateEntries,
  loadAuthorizedCaptures,
  loadAuthorizedEntries,
  parseCaptureFilterQuery,
  parseEntryFilterQuery,
} from './admin/pagination.js';
import { collectDashboardStats, DashboardStatsCache, loadRecentAudits } from './admin/stats.js';
import {
  buildTodoBoardState,
  createEmptyTodoBoardState,
  parseTodoFilterQuery,
} from './admin/todos.js';
import { renderAdminDashboard } from './admin/ui/layout.js';
import { AdminAttemptGuard } from './totp.js';

export interface AdminAppOptions {
  engine: FkbCoreEngine;
  totpSecret?: string;
  /** 可选全局管理面登录口令（若暴露到本机回环以外强烈建议配置） */
  adminPassphrase?: string;
  /** 强制所有路由要求绑定 user_id 的管理面会话 */
  requireUserSession?: boolean;
  attemptGuard?: AdminAttemptGuard;
}

const VALID_TABS = new Set([
  'overview',
  'todos',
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
  const statsCache = new DashboardStatsCache();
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

  const authTools = registerAdminAuth(app, engine, {
    guard,
    totpSecret,
    adminPassphrase,
    requireUserSession: opts.requireUserSession,
  });

  // 保留管理面重建、锁定密钥环和吊销凭证等独立于索引的操作。
  registerSystemRoutes(app, engine, guard, authTools, statsCache);
  app.use('*', async (c, next) => engine.indexDb.db.open ? next() : respondIndexUnavailable(c));

  app.get('/', async (c) => {
    const sessionUser = authTools.getSessionUser(c);
    const isMemberSession = sessionUser?.role === 'member';
    const viewerCtx = sessionUser ? buildUserAuthContext(sessionUser) : buildAdminAuthContext(engine);

    // 空间与观察证据投影须先于分页、摘要和统计，避免派生正文及数量泄露。
    const { entries: visibleEntries, allRows, timelineCache } = loadAuthorizedEntries(engine, viewerCtx);
    const visibleCaptures = loadAuthorizedCaptures(engine, viewerCtx);

    const canSeeProposal = (p: ProposalQueueRow): boolean => {
      const space = engine.resolveTrustedProposalSpace(p);
      if (space) {
        if (
          !canAccessSpace(viewerCtx, {
            audience: space.audience,
            owner_id: space.owner_id ?? undefined,
            domain: space.domain,
          })
        ) {
          return false;
        }
        if (isMemberSession && sessionUser) {
          if (!engine.canUserArbitrateSpace(sessionUser, space)) return false;
        }
        return canReadAdminProposalContent(engine, viewerCtx, p, timelineCache);
      }
      // 无法确认空间时一律隐藏，指派裁决人和兼容模式不能代替读取授权。
      return false;
    };

    const proposalsRaw = engine.controlDb.listPendingProposals().filter(canSeeProposal);
    const proposalPreviews = await Promise.all(
      proposalsRaw.map((p) => renderProposalPreview(engine, p, viewerCtx, timelineCache)),
    );
    // 解密预览存在异步间隔，输出摘要和计数前再次核实来源仍可读。
    const proposals = proposalsRaw
      .map((row, idx) => ({ row, previewHtml: proposalPreviews[idx] ?? '' }))
      .filter(({ row }) => canSeeProposal(row));

    const resolvedProposals = engine.controlDb
      .listResolvedProposals(500)
      .filter(canSeeProposal)
      .slice(0, 200);

    const pendingTickets = isMemberSession
      ? []
      : engine.controlDb.listAccessTickets({ pending: true });
    const recentTickets = isMemberSession
      ? []
      : engine.controlDb.listAccessTickets({ pending: false, limit: 200 });

    const rawQuery = c.req.query();
    const entryFilters = parseEntryFilterQuery(rawQuery);
    const entriesPage = filterAndPaginateEntries(visibleEntries, entryFilters);
    const entryClients = Array.from(
      new Set(visibleEntries.map((e) => parseSourceClientId(e.source_json))),
    ).sort();

    const captureFilters = parseCaptureFilterQuery(rawQuery);
    const capturesPage = filterAndPaginateCaptures(visibleCaptures, captureFilters);
    const captureDomains = Array.from(new Set(visibleCaptures.map((cap) => cap.domain))).sort();
    const captureClients = Array.from(new Set(visibleCaptures.map((cap) => cap.client_id))).sort();

    const todoFilters = parseTodoFilterQuery(rawQuery);
    const todoBoard = sessionUser
      ? buildTodoBoardState(engine, buildUserAuthContext(sessionUser), todoFilters, timelineCache, allRows)
      : createEmptyTodoBoardState(todoFilters);

    const { titleById: visibleProjectTitles } = collectVisibleActiveProjects(
      engine,
      viewerCtx,
      visibleEntries,
      timelineCache,
    );

    const users = isMemberSession ? [] : engine.controlDb.listUsers();
    const credentials = isMemberSession ? [] : engine.controlDb.listClientCredentials();
    const recentBatches = isMemberSession ? [] : engine.controlDb.listActiveBatchSummaries(200);

    const requestedTab = c.req.query('tab');
    const activeTab = requestedTab && VALID_TABS.has(requestedTab) ? requestedTab : 'overview';

    const ym = new Date().toISOString().slice(0, 7);
    const stats = collectDashboardStats(engine, visibleEntries, visibleCaptures, ym, {
      isMemberSession,
      forceRefresh: activeTab === 'governance',
      cache: statsCache,
    });
    const recentAudits = isMemberSession ? [] : loadRecentAudits(engine, ym);

    return c.html(
      renderAdminDashboard({
        unlocked: engine.keyring.isUnlocked,
        dryRun: engine.dryRun,
        flash: c.req.query('msg'),
        errorFlash: c.req.query('err'),
        mintedToken: c.req.query('minted'),
        mintedClientId: c.req.query('minted_client'),
        activeTab,
        hasSessionAuth: authTools.isSessionAuthEnforced(),
        totpRequired: authTools.requiresTotpForUser(sessionUser),
        stats,
        proposals,
        resolvedProposals,
        pendingTickets,
        recentTickets,
        captures: capturesPage.items,
        capturesPageMeta: capturesPage.meta,
        captureFilters,
        captureDomains,
        captureClients,
        recentCaptures: visibleCaptures.slice(0, 8),
        entries: entriesPage.items,
        totalEntries: visibleEntries.length,
        entriesPageMeta: entriesPage.meta,
        entryFilters,
        entryClients,
        recentEntries: visibleEntries.slice(0, 8),
        users,
        credentials,
        recentBatches,
        recentAudits,
        todoBoard,
        visibleProjectTitles,
      }),
    );
  });

  registerReviewRoutes(app, engine, authTools);
  registerKnowledgeRoutes(app, engine, authTools);
  registerTodoRoutes(app, engine, authTools);

  return app;
}
