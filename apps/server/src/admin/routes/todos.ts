import {
  canAccessSpace,
  extractTodoExt,
  rowToFrontmatterFromIndex,
  type FkbCoreEngine,
} from '@fkb/core';
import {
  FkbError,
  TodoPriorityEnum,
  TodoQuadrantEnum,
  TodoStatusEnum,
  type Audience,
  type EntryFrontmatter,
  type ProposeAction,
  type TodoPriority,
  type TodoQuadrant,
  type TodoStatus,
} from '@fkb/schema';
import { generateUlid } from '@fkb/storage';
import type { Context, Hono } from 'hono';
import {
  buildUserAuthContext,
  parseAudience,
  parseTagsInput,
  pickWritableFrontmatter,
  respondError,
  respondOrRedirect,
} from '../helpers.js';
import { buildTodoBoardState, parseTodoFilterQuery } from '../todos.js';
import { renderTodoBoardBodyHtml } from '../ui/tabs/todos.js';
import type { AdminAuthTools } from './auth.js';

async function readRequestPayload(c: Context): Promise<Record<string, unknown>> {
  const ct = (c.req.header('content-type') ?? '').toLowerCase();
  if (ct.includes('application/json')) {
    const parsed = await c.req.json();
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  }
  const parsed = await c.req.parseBody();
  return parsed as Record<string, unknown>;
}

function hasField(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
}

function parseOptionalClearableString(raw: unknown): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  const trimmed = String(raw).trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseTagsValue(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return Array.from(
      new Set(
        raw
          .map((item) => String(item).replace(/^#+/, '').trim().toLowerCase())
          .filter(Boolean),
      ),
    ).slice(0, 5);
  }
  return parseTagsInput(raw);
}

function parseTodoStatusParam(raw: unknown, fallback?: TodoStatus): TodoStatus | undefined {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = TodoStatusEnum.safeParse(String(raw).trim());
  if (!parsed.success) {
    throw new FkbError('ERR_INVALID_ARGUMENT', `无效的待办状态 "${String(raw)}"`);
  }
  return parsed.data;
}

function parseTodoQuadrantParam(raw: unknown, fallback?: TodoQuadrant): TodoQuadrant | undefined {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = TodoQuadrantEnum.safeParse(String(raw).trim());
  if (!parsed.success) {
    throw new FkbError('ERR_INVALID_ARGUMENT', `无效的四象限 "${String(raw)}"`);
  }
  return parsed.data;
}

function parseTodoPriorityParam(raw: unknown, fallback?: TodoPriority): TodoPriority | undefined {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = TodoPriorityEnum.safeParse(String(raw).trim());
  if (!parsed.success) {
    throw new FkbError('ERR_INVALID_ARGUMENT', `无效的优先级 "${String(raw)}"`);
  }
  return parsed.data;
}

function mapFkbErrorStatus(err: FkbError): 400 | 401 | 403 | 404 | 409 | 423 {
  switch (err.code) {
    case 'ERR_UNAUTHORIZED':
      return 401;
    case 'ERR_SPACE_FORBIDDEN':
    case 'ERR_L3_RAW_FORBIDDEN':
      return 403;
    case 'ERR_NOT_FOUND':
      return 404;
    case 'ERR_OPTIMISTIC_LOCK_CONFLICT':
    case 'ERR_IDEMPOTENCY_CONFLICT':
      return 409;
    case 'ERR_VAULT_LOCKED':
      return 423;
    default:
      return 400;
  }
}

/** 挂载 8788 管理台待办看板局部刷新与快捷写入路由（强制绑定登录用户会话） */
export function registerTodoRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
): void {
  app.get('/partials/todos', (c) => {
    c.header('Cache-Control', 'no-store');
    const sessionUser = authTools.getSessionUser(c);
    if (!sessionUser) {
      return c.json({ code: 'ERR_UNAUTHORIZED', error: '请先登录管理面用户会话' }, 401);
    }
    const viewerCtx = buildUserAuthContext(sessionUser);
    const filters = parseTodoFilterQuery(c.req.query());
    const board = buildTodoBoardState(engine, viewerCtx, filters);
    return c.json({
      boardHtml: renderTodoBoardBodyHtml(board),
      filters: board.filters,
      mainMeta: board.mainMeta,
      canceledMeta: board.canceledMeta,
      frozenMeta: board.frozenMeta,
      projects: board.projects,
      domains: board.domains,
      tags: board.tags,
      activeTotalCount: board.activeTotalCount,
      summary: board.summary,
      mainIds: board.mainItems.map((i) => i.id),
      canceledIds: board.canceledItems.map((i) => i.id),
      frozenIds: board.frozenItems.map((i) => i.id),
    });
  });

  app.post('/todos', async (c) => {
    const sessionUser = authTools.getSessionUser(c);
    if (!sessionUser) {
      return respondError(c, { code: 'ERR_UNAUTHORIZED', error: '请先登录管理面用户会话' }, '请先登录管理面用户会话', 401);
    }
    const body = await readRequestPayload(c);
    const stubTitle = String(body['stub_title'] ?? '').trim();
    const domain = String(body['domain'] ?? '').trim();
    if (!stubTitle || !domain) {
      return respondError(c, { code: 'ERR_INVALID_ARGUMENT', error: '标题和领域不能为空' }, '标题和领域不能为空', 400);
    }

    const audience = parseAudience(body['audience'], 'private');
    const scope = String(body['scope'] ?? 'global').trim() || 'global';
    const contentBody = typeof body['body'] === 'string' ? body['body'] : '';
    const tags = hasField(body, 'tags') ? parseTagsValue(body['tags']) : [];
    const relations = Array.isArray(body['relations'])
      ? (body['relations'] as EntryFrontmatter['relations'])
      : [];
    const idempotencyKey =
      typeof body['idempotency_key'] === 'string' && body['idempotency_key'].trim()
        ? body['idempotency_key'].trim()
        : `admin-todo-create-${generateUlid()}`;

    try {
      const status = parseTodoStatusParam(body['status'], 'todo')!;
      const quadrant = parseTodoQuadrantParam(body['quadrant'], 'q2')!;
      const priority = parseTodoPriorityParam(body['priority'], 'medium')!;
      const projectId = parseOptionalClearableString(body['project_id']);
      const assigneeId = parseOptionalClearableString(body['assignee_id']);
      const dueAt = parseOptionalClearableString(body['due_at']);
      const scheduledAt = parseOptionalClearableString(body['scheduled_at']);
      const blockedReason = parseOptionalClearableString(body['blocked_reason']);

      const actorCtx = buildUserAuthContext(sessionUser);
      const nowIso = engine.currentTime().toISOString();
      const newId = generateUlid();

      const res = await engine.propose(actorCtx, {
        action: 'create',
        change_summary: `管理台新建待办：${stubTitle}`.slice(0, 80),
        source_capture_ids: [],
        idempotency_key: idempotencyKey,
        frontmatter: {
          id: newId,
          version: 1,
          stage: 'archived',
          sensitivity: 'L1',
          importance: 'routine',
          audience,
          ...(audience === 'private' ? { owner_id: sessionUser.user_id } : {}),
          created_by: sessionUser.user_id,
          updated_by: sessionUser.user_id,
          type: 'todo',
          is_calibration: false,
          is_redline: false,
          domain,
          scope,
          recorded_at: nowIso,
          valid_from: nowIso,
          source: {
            user_id: sessionUser.user_id,
            client_id: 'admin-ui',
            capture_ids: [],
          },
          confidence: 'verified',
          aliases: [],
          tags,
          relations,
          attachments: [],
          stub_title: stubTitle,
          ext: {
            status,
            quadrant,
            priority,
            ...(projectId !== undefined ? { project_id: projectId } : {}),
            ...(assigneeId !== undefined ? { assignee_id: assigneeId } : {}),
            ...(dueAt !== undefined ? { due_at: dueAt } : {}),
            ...(scheduledAt !== undefined ? { scheduled_at: scheduledAt } : {}),
            ...(blockedReason !== undefined ? { blocked_reason: blockedReason } : {}),
          },
        },
        body: contentBody,
      });

      const msg =
        res.status === 'COMMITTED'
          ? `待办「${stubTitle}」已创建（ID: ${res.entry_id}）`
          : `待办已按隐私保护策略进入审批队列（提案 ${res.proposal_id}）`;
      return respondOrRedirect(c, { ...res }, msg, 201);
    } catch (err) {
      if (err instanceof FkbError) {
        return respondError(c, err.toPayload(), `${err.code}: ${err.message}`, mapFkbErrorStatus(err));
      }
      throw err;
    }
  });

  app.post('/todos/:id/transition', async (c) => {
    const sessionUser = authTools.getSessionUser(c);
    if (!sessionUser) {
      return respondError(c, { code: 'ERR_UNAUTHORIZED', error: '请先登录管理面用户会话' }, '请先登录管理面用户会话', 401);
    }
    const todoId = c.req.param('id');
    const existing = engine.indexDb.getEntryMeta(todoId);
    if (!existing || existing.stage === 'deleted') {
      return respondError(c, { code: 'ERR_NOT_FOUND', error: '未找到目标待办' }, '未找到目标待办', 404);
    }

    const actorCtx = buildUserAuthContext(sessionUser);
    if (
      !canAccessSpace(actorCtx, {
        audience: existing.audience as Audience,
        owner_id: existing.owner_id ?? undefined,
        domain: existing.domain,
      })
    ) {
      return respondError(c, { code: 'ERR_SPACE_FORBIDDEN', error: '无权操作该空间待办' }, '无权操作该空间待办', 403);
    }
    if (existing.type !== 'todo' || existing.sensitivity !== 'L1') {
      return respondError(
        c,
        { code: 'ERR_INVALID_ARGUMENT', error: '仅允许对可见 L1 待办执行快捷流转' },
        '仅允许对可见 L1 待办执行快捷流转',
        400,
      );
    }

    const body = await readRequestPayload(c);
    const baseVersionRaw = Number(body['base_version']);
    if (!Number.isInteger(baseVersionRaw) || baseVersionRaw < 1) {
      return respondError(
        c,
        { code: 'ERR_INVALID_ARGUMENT', error: '缺少合法的 base_version' },
        '缺少合法的 base_version',
        400,
      );
    }

    const rawAction = String(body['action'] ?? 'supersede').trim();
    if (rawAction !== 'supersede' && rawAction !== 'freeze' && rawAction !== 'unfreeze') {
      return respondError(
        c,
        { code: 'ERR_INVALID_ARGUMENT', error: `不支持的待办动作 "${rawAction}"` },
        `不支持的待办动作 "${rawAction}"`,
        400,
      );
    }
    const action = rawAction as Extract<ProposeAction, 'supersede' | 'freeze' | 'unfreeze'>;
    const idempotencyKey =
      typeof body['idempotency_key'] === 'string' && body['idempotency_key'].trim()
        ? body['idempotency_key'].trim()
        : `admin-todo-tr-${generateUlid()}`;

    // §3.2.5: 直接从原始归档合并白名单字段，绝不把跨成员读取产生的不可信包装回写到正文或阻塞原因
    const rawFm = rowToFrontmatterFromIndex(existing);
    const oldExt = extractTodoExt(rawFm.ext);
    if (!oldExt) {
      return respondError(c, { code: 'ERR_INVALID_ARGUMENT', error: '待办扩展字段无效' }, '待办扩展字段无效', 400);
    }
    const rawBody = existing.body_plain ?? '';

    try {
      const nextStage: EntryFrontmatter['stage'] =
        action === 'freeze' ? 'frozen' : 'archived';

      let nextStubTitle = rawFm.stub_title;
      let nextBody = rawBody;
      let nextDomain = rawFm.domain;
      let nextTags = rawFm.tags ?? [];
      let nextRelations = rawFm.relations;
      let nextExt: Record<string, unknown> = {
        status: oldExt.status,
        quadrant: oldExt.quadrant,
        priority: oldExt.priority,
        ...(oldExt.project_id !== undefined ? { project_id: oldExt.project_id } : {}),
        ...(oldExt.assignee_id !== undefined ? { assignee_id: oldExt.assignee_id } : {}),
        ...(oldExt.due_at !== undefined ? { due_at: oldExt.due_at } : {}),
        ...(oldExt.scheduled_at !== undefined ? { scheduled_at: oldExt.scheduled_at } : {}),
        ...(oldExt.blocked_reason !== undefined ? { blocked_reason: oldExt.blocked_reason } : {}),
      };

      if (action === 'supersede') {
        if (hasField(body, 'stub_title')) {
          const t = String(body['stub_title'] ?? '').trim();
          if (!t) throw new FkbError('ERR_INVALID_ARGUMENT', '标题不能为空');
          nextStubTitle = t;
        }
        if (hasField(body, 'body')) {
          nextBody = typeof body['body'] === 'string' ? body['body'] : String(body['body'] ?? '');
        }
        if (hasField(body, 'domain')) {
          const d = String(body['domain'] ?? '').trim();
          if (!d) throw new FkbError('ERR_INVALID_ARGUMENT', '领域不能为空');
          nextDomain = d;
        }
        if (hasField(body, 'tags')) {
          nextTags = parseTagsValue(body['tags']);
        }
        if (hasField(body, 'relations') && Array.isArray(body['relations'])) {
          nextRelations = body['relations'] as EntryFrontmatter['relations'];
        }
        if (hasField(body, 'status')) {
          nextExt['status'] = parseTodoStatusParam(body['status'])!;
        }
        if (hasField(body, 'quadrant')) {
          nextExt['quadrant'] = parseTodoQuadrantParam(body['quadrant'])!;
        }
        if (hasField(body, 'priority')) {
          nextExt['priority'] = parseTodoPriorityParam(body['priority'])!;
        }
        if (hasField(body, 'project_id')) {
          const p = parseOptionalClearableString(body['project_id']);
          if (p === undefined) delete nextExt['project_id'];
          else nextExt['project_id'] = p;
        }
        if (hasField(body, 'assignee_id')) {
          const a = parseOptionalClearableString(body['assignee_id']);
          if (a === undefined) delete nextExt['assignee_id'];
          else nextExt['assignee_id'] = a;
        }
        if (hasField(body, 'due_at')) {
          const d = parseOptionalClearableString(body['due_at']);
          if (d === undefined) delete nextExt['due_at'];
          else nextExt['due_at'] = d;
        }
        if (hasField(body, 'scheduled_at')) {
          const s = parseOptionalClearableString(body['scheduled_at']);
          if (s === undefined) delete nextExt['scheduled_at'];
          else nextExt['scheduled_at'] = s;
        }
        if (hasField(body, 'blocked_reason')) {
          const b = parseOptionalClearableString(body['blocked_reason']);
          if (b === undefined) delete nextExt['blocked_reason'];
          else nextExt['blocked_reason'] = b;
        }
      }

      const nowIso = engine.currentTime().toISOString();
      const nextFm = pickWritableFrontmatter(rawFm, {
        version: baseVersionRaw + 1,
        stage: nextStage,
        domain: nextDomain,
        stub_title: nextStubTitle,
        tags: nextTags,
        relations: nextRelations,
        updated_by: sessionUser.user_id,
        recorded_at: nowIso,
        valid_from: nowIso,
        ext: nextExt,
      });

      const res = await engine.propose(actorCtx, {
        action,
        target_id: todoId,
        base_version: baseVersionRaw,
        change_summary:
          action === 'freeze'
            ? `冷冻待办：${nextStubTitle}`.slice(0, 80)
            : action === 'unfreeze'
              ? `解冻待办：${nextStubTitle}`.slice(0, 80)
              : `更新待办(${String(nextExt['status'])}/${String(nextExt['quadrant'])})：${nextStubTitle}`.slice(0, 80),
        source_capture_ids: rawFm.source.capture_ids,
        idempotency_key: idempotencyKey,
        frontmatter: nextFm,
        body: nextBody,
      });

      const msg =
        res.status === 'COMMITTED'
          ? `待办已更新至 v${res.version}`
          : `待办变更已按隐私保护策略进入审批队列（提案 ${res.proposal_id}）`;
      return respondOrRedirect(c, { ...res }, msg);
    } catch (err) {
      if (err instanceof FkbError) {
        const status = mapFkbErrorStatus(err);
        const msg =
          status === 409
            ? '目标待办版本已变化，请刷新看板后重试'
            : `${err.code}: ${err.message}`;
        return respondError(c, err.toPayload(), msg, status);
      }
      throw err;
    }
  });
}
