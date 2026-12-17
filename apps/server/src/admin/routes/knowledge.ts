import type { FkbCoreEngine } from '@fkb/core';
import type { Context, Hono } from 'hono';
import { buildAdminAuthContext, buildUserAuthContext } from '../helpers.js';
import type { AdminAuthTools } from './auth.js';
import { registerKnowledgeCaptureRoutes } from './knowledge-captures.js';
import { registerKnowledgeEntryRoutes } from './knowledge-entries.js';

/** 挂载日常流水与知识条目管理路由（统一走引擎规则与安全校验） */
export function registerKnowledgeRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
): void {
  const resolveActorCtx = (c: Context) => {
    const sessionUser = authTools.getSessionUser(c);
    return sessionUser ? buildUserAuthContext(sessionUser) : buildAdminAuthContext(engine);
  };
  const loadClientLabels = (): Map<string, string> =>
    new Map(engine.controlDb.listClientCredentials().map((r) => [r.client_id, r.label]));

  registerKnowledgeCaptureRoutes(app, engine, authTools, resolveActorCtx, loadClientLabels);
  registerKnowledgeEntryRoutes(app, engine, authTools, resolveActorCtx, loadClientLabels);
}
