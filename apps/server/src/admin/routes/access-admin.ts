import type { FkbCoreEngine } from '@fkb/core';
import type { Context, Hono } from 'hono';
import { registerAccessCredentialRoutes } from './access-credentials.js';
import { registerAccessUserRoutes } from './access-users.js';
import type { AdminAuthTools } from './auth-shared.js';

/** 挂载管理员成员管理、激活/重置码签发、裁决交接及 MCP Bearer 凭证生命周期路由。 */
export function registerAccessAdminRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
  denyIfNotAdmin: (c: Context) => Response | null,
): void {
  registerAccessUserRoutes(app, engine, authTools, denyIfNotAdmin);
  registerAccessCredentialRoutes(app, engine, authTools, denyIfNotAdmin);
}
