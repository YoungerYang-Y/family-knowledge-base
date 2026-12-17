import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canAccessSpace, type FkbCoreEngine } from '@fkb/core';
import { hasConfirmedPersonalTotp, type ProposalQueueRow } from '@fkb/storage';
import { Hono, type Context } from 'hono';
import type { ServerLifecycleCoordinator } from './lifecycle.js';
import type { AuthKeySourceOptions } from './admin/auth-key.js';
import {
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
import { registerAdminAuth, setNoStoreHeaders } from './admin/routes/auth.js';
import { registerKnowledgeRoutes } from './admin/routes/knowledge.js';
import { registerReviewRoutes, renderProposalPreviewWithMeta } from './admin/routes/review.js';
import { registerSystemRoutes } from './admin/routes/system.js';
import { registerTodoRoutes } from './admin/routes/todos.js';
import { collectDashboardStats, DashboardStatsCache, loadRecentAudits } from './admin/stats.js';
import { buildTodoBoardState, parseTodoFilterQuery } from './admin/todos.js';
import { renderAdminDashboard } from './admin/ui/layout.js';

export interface AdminAppOptions extends AuthKeySourceOptions {
  engine: FkbCoreEngine;
  /** 可选的可信非回环客户端 IP 解析钩子（默认取内核 socket 对端地址，忽略伪造转发头）。 */
  resolveVerifiedClientIp?: (c: Context) => string | null | undefined;
  /** 可选的服务生命周期协调器，用于优雅停机排空。 */
  lifecycle?: ServerLifecycleCoordinator;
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
  'security',
]);

/** 组装 Hono 管理控制台应用（v1.6 统一个人账号与多因子认证，废止匿名模式与全局凭据） */
export function createAdminApp(opts: AdminAppOptions): Hono {
  const { engine } = opts;
  const statsCache = new DashboardStatsCache();
  const app = new Hono();

  if (opts.lifecycle) {
    app.use('*', opts.lifecycle.httpMiddleware());
  }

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
    authSecretKey: opts.authSecretKey,
    authKeyFile: opts.authKeyFile,
    resolveVerifiedClientIp: opts.resolveVerifiedClientIp,
  });

  // 保留管理面重建、锁定密钥环和吊销凭证等独立于索引的操作。
  registerSystemRoutes(app, engine, authTools, statsCache);
  app.use('*', async (c, next) => (engine.indexDb.db.open ? next() : respondIndexUnavailable(c)));

  app.get('/', async (c) => {
    setNoStoreHeaders(c);
    const activeSession = authTools.getSession(c);
    if (!activeSession) {
      return c.redirect('/login', 303);
    }
    const sessionUser = activeSession.user;
    const isMemberSession = sessionUser.role === 'member';
    const viewerCtx = buildUserAuthContext(sessionUser);
    const nowMs = engine.currentTime().getTime();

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
        if (isMemberSession) {
          if (!engine.canUserArbitrateSpace(sessionUser, space)) return false;
        }
        return canReadAdminProposalContent(engine, viewerCtx, p, timelineCache);
      }
      return false;
    };

    const requestedTab = c.req.query('tab');
    const activeTab = requestedTab && VALID_TABS.has(requestedTab) ? requestedTab : 'overview';

    const proposalsRaw = engine.controlDb.listPendingProposals().filter(canSeeProposal);
    const proposalPreviews = await Promise.all(
      proposalsRaw.map((p) =>
        renderProposalPreviewWithMeta(engine, p, viewerCtx, timelineCache, {
          allowL2Decrypt: activeTab === 'proposals',
        }),
      ),
    );
    const proposals = proposalsRaw
      .map((row, idx) => ({
        row,
        previewHtml: proposalPreviews[idx]?.previewHtml ?? '',
        requiresTotp: proposalPreviews[idx]?.requiresTotp ?? false,
      }))
      .filter(({ row }) => canSeeProposal(row));

    const resolvedProposals = engine.controlDb
      .listResolvedProposals(500)
      .filter(canSeeProposal)
      .slice(0, 200);

    const pendingTickets = isMemberSession
      ? []
      : engine.controlDb.listAccessTickets({ pending: true, arbiterUserId: sessionUser.user_id });
    const recentTickets = isMemberSession
      ? []
      : engine.controlDb.listAccessTickets({
          pending: false,
          limit: 200,
          arbiterUserId: sessionUser.user_id,
        });

    const ticketTargetSummaries: Record<
      string,
      { stub_title: string; private_masked?: boolean; deleted?: boolean }
    > = {};
    if (!isMemberSession) {
      const targetIdSet = new Set<string>();
      for (const t of [...pendingTickets, ...recentTickets]) {
        try {
          const ids = JSON.parse(t.target_ids_json);
          if (Array.isArray(ids)) {
            for (const id of ids) targetIdSet.add(String(id));
          }
        } catch {
          // ignore malformed target_ids_json
        }
      }
      for (const id of targetIdSet) {
        const meta = engine.indexDb.getEntryMeta(id);
        if (!meta) continue;
        if (meta.stage === 'deleted') {
          ticketTargetSummaries[id] = { stub_title: '[已删除条目]', deleted: true };
          continue;
        }
        if (meta.audience === 'private' && meta.owner_id !== sessionUser.user_id) {
          ticketTargetSummaries[id] = { stub_title: '[成员私有 L2 条目]', private_masked: true };
          continue;
        }
        const metaSpace = {
          audience: meta.audience as 'private' | 'family' | 'workspace',
          owner_id: meta.owner_id,
          domain: meta.domain,
        };
        if (
          !canAccessSpace(viewerCtx, {
            audience: metaSpace.audience,
            owner_id: metaSpace.owner_id ?? undefined,
            domain: metaSpace.domain,
          }) ||
          !engine.canUserArbitrateSpace(sessionUser, metaSpace)
        ) {
          ticketTargetSummaries[id] = { stub_title: '[无权访问工作区条目]', private_masked: true };
          continue;
        }
        ticketTargetSummaries[id] = { stub_title: meta.stub_title };
      }
    }

    const brokenArbiterBindings = isMemberSession
      ? undefined
      : engine.controlDb.auth.listBrokenArbiterBindings();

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
    const todoBoard = buildTodoBoardState(engine, viewerCtx, todoFilters, timelineCache, allRows);

    const { titleById: visibleProjectTitles } = collectVisibleActiveProjects(
      engine,
      viewerCtx,
      visibleEntries,
      timelineCache,
    );

    const users = isMemberSession ? [] : engine.controlDb.listUsers();
    const credentials = isMemberSession ? [] : engine.controlDb.listClientCredentials();
    const recentBatches = isMemberSession ? [] : engine.controlDb.listActiveBatchSummaries(200);

    const ym = engine.currentTime().toISOString().slice(0, 7);
    const stats = collectDashboardStats(engine, visibleEntries, visibleCaptures, ym, {
      isMemberSession,
      forceRefresh: activeTab === 'governance',
      cache: statsCache,
    });
    const recentAudits = isMemberSession ? [] : loadRecentAudits(engine, ym);

    const oneTimeSecret = authTools.flashStore.take(
      activeSession.session.session_id,
      c.req.query('secret_flash'),
      nowMs,
    );

    const activePending = engine.controlDb.auth.getActivePendingEnrollment({
      userId: sessionUser.user_id,
      nowMs,
    });
    const pendingEnrollment =
      activePending && (activePending.mode === 'MEMBER_ENABLE' || activePending.mode === 'REBIND')
        ? {
            enrollmentId: activePending.enrollment_id,
            mode: activePending.mode,
            expiresAt: activePending.expires_at,
          }
        : null;

    const accountSecurity = {
      userId: sessionUser.user_id,
      displayName: sessionUser.display_name,
      role: sessionUser.role,
      mfaBound: hasConfirmedPersonalTotp(sessionUser),
      unusedRecoveryCodes: engine.controlDb.auth.countUnusedRecoveryCodes(sessionUser.user_id),
      currentSessionId: activeSession.session.session_id,
      sessions: engine.controlDb.auth.listUserWebSessions(sessionUser.user_id, nowMs),
      trustedDevices: engine.controlDb.auth.listUserTrustedDevices(sessionUser.user_id, nowMs),
      pendingEnrollment,
    };

    return c.html(
      renderAdminDashboard({
        unlocked: engine.keyring.isUnlocked,
        dryRun: engine.dryRun,
        flash: c.req.query('msg'),
        errorFlash: c.req.query('err'),
        oneTimeSecret,
        activeTab,
        hasSessionAuth: authTools.isSessionAuthEnforced(),
        totpRequired: authTools.requiresTotpForUser(sessionUser),
        currentUserRole: sessionUser.role,
        accountSecurity,
        stats,
        proposals,
        resolvedProposals,
        pendingTickets,
        recentTickets,
        ticketTargetSummaries,
        brokenArbiterBindings,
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
