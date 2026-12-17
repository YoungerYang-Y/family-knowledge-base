import { canAccessSpace, type AuthContext, type FkbCoreEngine } from '@fkb/core';
import {
  FkbError,
  TodoPriorityEnum,
  TodoQuadrantEnum,
  TodoStatusEnum,
} from '@fkb/schema';
import { generateUlid } from '@fkb/storage';
import type { Context, Hono } from 'hono';
import {
  parseAudience,
  parseEntryType,
  parseImportance,
  parseTagsInput,
  respondError,
  respondFkbError,
  respondOrRedirect,
} from '../helpers.js';
import {
  filterAndPaginateCaptures,
  loadAuthorizedCaptures,
  loadVisibleActiveProjects,
  parseCaptureFilterQuery,
} from '../pagination.js';
import { renderCaptureItemsHtml } from '../ui/tabs/captures.js';
import type { AdminAuthTools } from './auth.js';

/** 挂载日常流水查询、写入与转归档/待办路由 */
export function registerKnowledgeCaptureRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
  resolveActorCtx: (c: Context) => AuthContext,
  loadClientLabels: () => Map<string, string>,
): void {
  /** 服务端真分页局部刷新：日常流水列表（严格先执行空间可见性投影） */
  app.get('/partials/captures', (c) => {
    c.header('Cache-Control', 'no-store');
    const viewerCtx = resolveActorCtx(c);
    const visibleCaptures = loadAuthorizedCaptures(engine, viewerCtx);
    const { projects: visibleProjects } = loadVisibleActiveProjects(engine, viewerCtx);
    const filter = parseCaptureFilterQuery(c.req.query());
    const { items, meta } = filterAndPaginateCaptures(visibleCaptures, filter);
    const clientLabels = loadClientLabels();
    return c.json({
      itemsHtml: renderCaptureItemsHtml(items, clientLabels, visibleProjects),
      ...meta,
    });
  });

  app.post('/captures', async (c) => {
    const body = await c.req.parseBody();
    const content = String(body['content'] ?? '').trim();
    const domain = String(body['domain'] ?? 'home').trim() || 'home';
    const kind = body['kind'] === 'event' ? 'event' : 'note';
    const audience = parseAudience(body['audience'], 'family');

    if (!content) {
      return respondError(c, { error: 'Missing content' }, '流水内容不能为空', 400);
    }

    const adminCtx = resolveActorCtx(c);
    try {
      const res = await engine.capture(adminCtx, {
        content,
        domain,
        kind,
        audience,
        idempotency_key: `admin-cap-${generateUlid()}`,
      });
      const msg =
        res.status === 'SEALED_PENDING_ARCHIVE'
          ? `流水命中敏感熔断，已加密转入审批队列（ID: ${res.capture_id}）`
          : `流水已记录（ID: ${res.capture_id}）`;
      return respondOrRedirect(c, { ...res }, msg, 201);
    } catch (err) {
      if (err instanceof FkbError) return respondFkbError(c, err);
      throw err;
    }
  });

  app.post('/captures/:id/promote', async (c) => {
    const captureId = c.req.param('id');
    const cap = engine.indexDb.getCaptureRecent(captureId);
    if (!cap) {
      return respondError(c, { error: 'Capture not found' }, '未找到该流水记录', 404);
    }

    const body = await c.req.parseBody();
    const stubTitle = String(body['stub_title'] ?? '').trim() || cap.content_l1.slice(0, 32);
    const type = parseEntryType(body['type'], 'fact');
    const importance = type === 'todo' ? 'routine' : parseImportance(body['importance']);
    const tags = parseTagsInput(body['tags']);

    const sessionUser = authTools.getSessionUser(c);
    if (type === 'todo' && !sessionUser) {
      return respondError(c, { code: 'ERR_UNAUTHORIZED', error: '请先登录管理面用户会话' }, '请先登录管理面用户会话', 401);
    }

    const adminCtx = resolveActorCtx(c);
    if (
      !canAccessSpace(adminCtx, {
        audience: cap.audience,
        owner_id: cap.owner_id ?? undefined,
        domain: cap.domain,
      })
    ) {
      return respondError(c, { error: 'Forbidden space capture' }, '无权操作该空间流水', 403);
    }

    let todoExt: Record<string, unknown> | undefined;
    if (type === 'todo') {
      const rawStatus = String(body['todo_status'] ?? body['status'] ?? 'todo').trim() || 'todo';
      const rawQuadrant = String(body['todo_quadrant'] ?? body['quadrant'] ?? 'q2').trim() || 'q2';
      const rawPriority = String(body['todo_priority'] ?? body['priority'] ?? 'medium').trim() || 'medium';
      const statusParsed = TodoStatusEnum.safeParse(rawStatus);
      const quadParsed = TodoQuadrantEnum.safeParse(rawQuadrant);
      const prioParsed = TodoPriorityEnum.safeParse(rawPriority);
      if (!statusParsed.success || !quadParsed.success || !prioParsed.success) {
        return respondError(c, { code: 'ERR_INVALID_ARGUMENT', error: '无效的待办状态、象限或优先级' }, '无效的待办状态、象限或优先级', 400);
      }
      const projectId = String(body['project_id'] ?? '').trim();
      const assigneeId = String(body['assignee_id'] ?? '').trim();
      const dueAt = String(body['due_at'] ?? '').trim();
      const scheduledAt = String(body['scheduled_at'] ?? '').trim();
      todoExt = {
        status: statusParsed.data,
        quadrant: quadParsed.data,
        priority: prioParsed.data,
        ...(projectId ? { project_id: projectId } : {}),
        ...(assigneeId ? { assignee_id: assigneeId } : {}),
        ...(dueAt ? { due_at: dueAt } : {}),
        ...(scheduledAt ? { scheduled_at: scheduledAt } : {}),
      };
    }

    const nowIso = engine.currentTime().toISOString();
    const newId = generateUlid();

    try {
      const res = await engine.propose(adminCtx, {
        action: 'create',
        change_summary:
          type === 'todo'
            ? `从流水转待办：${stubTitle}`.slice(0, 80)
            : `从流水 ${captureId} 整理归档：${stubTitle}`.slice(0, 80),
        source_capture_ids: [captureId],
        idempotency_key: `admin-promote-${generateUlid()}`,
        frontmatter: {
          id: newId,
          version: 1,
          stage: 'archived',
          sensitivity: 'L1',
          importance,
          audience: cap.audience,
          ...(cap.audience === 'private' ? { owner_id: cap.owner_id ?? adminCtx.user.user_id } : {}),
          created_by: adminCtx.user.user_id,
          updated_by: adminCtx.user.user_id,
          type,
          is_calibration: false,
          is_redline: false,
          domain: cap.domain,
          scope: 'global',
          recorded_at: nowIso,
          valid_from: nowIso,
          source: {
            user_id: adminCtx.user.user_id,
            client_id: 'admin-ui',
            capture_ids: [captureId],
          },
          confidence: 'verified',
          aliases: [],
          tags,
          relations: [],
          attachments: [],
          stub_title: stubTitle,
          ...(todoExt ? { ext: todoExt } : {}),
        },
        body: cap.content_l1,
      });
      const msg =
        res.status === 'COMMITTED'
          ? `流水 ${captureId} 已直接归档为条目 ${res.entry_id}`
          : res.status === 'QUEUED'
            ? type === 'todo'
              ? `待办提案已进入审批队列（${res.proposal_id}）`
              : `流水 ${captureId} 已提交归档提案 ${res.proposal_id}（待审批）`
            : `流水 ${captureId} 已处理`;
      return respondOrRedirect(c, { ...res }, msg, 201);
    } catch (err) {
      if (err instanceof FkbError) return respondFkbError(c, err);
      throw err;
    }
  });
}
