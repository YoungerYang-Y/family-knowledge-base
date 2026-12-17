import {
  canAccessSpace,
  rowToFrontmatterFromIndex,
  type AuthContext,
  type FkbCoreEngine,
} from '@fkb/core';
import {
  FkbError,
  type Audience,
  type DomainPackRule,
} from '@fkb/schema';
import { generateUlid } from '@fkb/storage';
import type { Context, Hono } from 'hono';
import {
  parseAudience,
  parseCommaList,
  parseEntryType,
  parseImportance,
  parseTagsInput,
  pickWritableFrontmatter,
  respondError,
  respondFkbError,
  respondOrRedirect,
} from '../helpers.js';
import {
  collectVisibleActiveProjects,
  filterAndPaginateEntries,
  loadAuthorizedEntries,
  parseEntryFilterQuery,
} from '../pagination.js';
import { renderEntryItemsHtml } from '../ui/tabs/entries.js';
import type { AdminAuthTools } from './auth.js';

/** 挂载知识条目查询、新建、编辑、生命周期变更、L2 临时解密与域包路由 */
export function registerKnowledgeEntryRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
  resolveActorCtx: (c: Context) => AuthContext,
  loadClientLabels: () => Map<string, string>,
): void {
  /** 服务端真分页局部刷新：知识条目列表（严格先执行空间与观察可见性投影） */
  app.get('/partials/entries', (c) => {
    c.header('Cache-Control', 'no-store');
    const viewerCtx = resolveActorCtx(c);
    const { entries: visibleEntries, timelineCache } = loadAuthorizedEntries(engine, viewerCtx);
    const { titleById: visibleProjectTitles } = collectVisibleActiveProjects(
      engine,
      viewerCtx,
      visibleEntries,
      timelineCache,
    );
    const filter = parseEntryFilterQuery(c.req.query());
    const { items, meta } = filterAndPaginateEntries(visibleEntries, filter);
    const clientLabels = loadClientLabels();
    return c.json({
      itemsHtml: renderEntryItemsHtml(items, engine.keyring.isUnlocked, clientLabels, visibleProjectTitles),
      ...meta,
    });
  });

  app.post('/entries', async (c) => {
    const body = await c.req.parseBody();
    const stubTitle = String(body['stub_title'] ?? '').trim();
    const contentBody = String(body['body'] ?? '').trim();
    const domain = String(body['domain'] ?? 'home').trim() || 'home';
    const scope = String(body['scope'] ?? 'global').trim() || 'global';
    const audience = parseAudience(body['audience'], 'family');
    const type = parseEntryType(body['type'], 'fact');
    const importance = parseImportance(body['importance']);
    const isRedline = body['is_redline'] === 'true' || body['is_redline'] === 'on';
    const isCalibration = body['is_calibration'] === 'true' || body['is_calibration'] === 'on';
    const aliases = parseCommaList(body['aliases']);
    const tags = parseTagsInput(body['tags']);

    if (type === 'todo' && !authTools.getSessionUser(c)) {
      return respondError(c, { code: 'ERR_UNAUTHORIZED', error: '请先登录管理面用户会话' }, '请先登录管理面用户会话', 401);
    }

    if (!stubTitle || !contentBody) {
      return respondError(c, { error: 'Missing stub_title or body' }, '标题和正文不能为空', 400);
    }

    const adminCtx = resolveActorCtx(c);
    const nowIso = engine.currentTime().toISOString();
    const newId = generateUlid();

    try {
      const res = await engine.propose(adminCtx, {
        action: 'create',
        change_summary: `管理端新建条目：${stubTitle}`.slice(0, 80),
        source_capture_ids: [],
        idempotency_key: `admin-entry-${generateUlid()}`,
        frontmatter: {
          id: newId,
          version: 1,
          stage: 'archived',
          sensitivity: 'L1',
          importance,
          audience,
          ...(audience === 'private' ? { owner_id: adminCtx.user.user_id } : {}),
          created_by: adminCtx.user.user_id,
          updated_by: adminCtx.user.user_id,
          type,
          is_calibration: isCalibration,
          is_redline: isRedline,
          ...(isRedline ? { redline_l1_summary: stubTitle } : {}),
          domain,
          scope,
          recorded_at: nowIso,
          valid_from: nowIso,
          source: {
            user_id: adminCtx.user.user_id,
            client_id: 'admin-ui',
            capture_ids: [],
          },
          confidence: 'verified',
          aliases,
          tags,
          relations: [],
          attachments: [],
          stub_title: stubTitle,
        },
        body: contentBody,
      });
      const msg =
        res.status === 'COMMITTED'
          ? `条目 ${res.entry_id}（${stubTitle}）已直接归档`
          : res.status === 'QUEUED'
            ? `条目提案 ${res.proposal_id} 已进入审批队列（${res.exception_type ?? '等待审批'}）`
            : `条目「${stubTitle}」已处理`;
      return respondOrRedirect(c, { ...res }, msg, 201);
    } catch (err) {
      if (err instanceof FkbError) return respondFkbError(c, err);
      throw err;
    }
  });

  app.post('/entries/:id/lifecycle', async (c) => {
    const entryId = c.req.param('id');
    const existing = engine.indexDb.getEntryMeta(entryId);
    if (!existing) {
      return respondError(c, { error: 'Entry not found' }, '未找到目标条目', 404);
    }

    const body = await c.req.parseBody();
    const actionRaw = String(body['action'] ?? '').trim();
    if (actionRaw !== 'freeze' && actionRaw !== 'unfreeze' && actionRaw !== 'deprecate') {
      return respondError(c, { error: 'Invalid lifecycle action' }, '无效的生命周期操作', 400);
    }
    if (existing.sensitivity === 'L2') {
      return respondError(
        c,
        { error: 'L2 lifecycle transitions require controlled access flow' },
        'L2 加密条目不支持直接在此快捷变更阶段',
        400,
      );
    }

    if (existing.type === 'todo' && !authTools.getSessionUser(c)) {
      return respondError(c, { code: 'ERR_UNAUTHORIZED', error: '请先登录管理面用户会话' }, '请先登录管理面用户会话', 401);
    }

    const adminCtx = resolveActorCtx(c);
    if (
      !canAccessSpace(adminCtx, {
        audience: existing.audience as Audience,
        owner_id: existing.owner_id ?? undefined,
        domain: existing.domain,
      })
    ) {
      return respondError(c, { error: 'Forbidden space entry' }, '无权操作该空间条目', 403);
    }
    const rawFm = rowToFrontmatterFromIndex(existing);

    const nextStage =
      actionRaw === 'freeze' ? 'frozen' : actionRaw === 'unfreeze' ? 'archived' : 'deprecated';

    try {
      const res = await engine.propose(adminCtx, {
        action: actionRaw,
        target_id: entryId,
        base_version: rawFm.version,
        change_summary: `管理端执行 ${actionRaw}：${rawFm.stub_title}`.slice(0, 80),
        source_capture_ids: rawFm.source.capture_ids,
        idempotency_key: `admin-life-${generateUlid()}`,
        frontmatter: pickWritableFrontmatter(rawFm, {
          version: rawFm.version + 1,
          stage: nextStage,
          updated_by: adminCtx.user.user_id,
        }),
        body: existing.body_plain ?? '',
      });
      const actionLabel =
        actionRaw === 'freeze' ? '冷冻' : actionRaw === 'unfreeze' ? '解冻' : '作废';
      const msg =
        res.status === 'COMMITTED'
          ? `条目 ${entryId} 已${actionLabel}`
          : res.status === 'QUEUED'
            ? `条目 ${entryId} 的${actionLabel}提案已提交审批（${res.proposal_id}）`
            : `条目 ${entryId} 已处理`;
      return respondOrRedirect(c, { ...res }, msg);
    } catch (err) {
      if (err instanceof FkbError) return respondFkbError(c, err);
      throw err;
    }
  });

  app.post('/entries/:id/edit', async (c) => {
    const entryId = c.req.param('id');
    const existing = engine.indexDb.getEntryMeta(entryId);
    if (!existing) {
      return respondError(c, { error: 'Entry not found' }, '未找到目标条目', 404);
    }
    if (existing.sensitivity === 'L2') {
      return respondError(
        c,
        { error: 'L2 entries cannot be edited directly here' },
        'L2 加密条目不支持在此直接编辑',
        400,
      );
    }

    const body = await c.req.parseBody();
    const stubTitle = String(body['stub_title'] ?? '').trim() || existing.stub_title;
    const nextBody = String(body['body'] ?? '').trim();
    const aliases = parseCommaList(body['aliases']);
    const tags = parseTagsInput(body['tags']);

    if (existing.type === 'todo' && !authTools.getSessionUser(c)) {
      return respondError(c, { code: 'ERR_UNAUTHORIZED', error: '请先登录管理面用户会话' }, '请先登录管理面用户会话', 401);
    }

    const adminCtx = resolveActorCtx(c);
    if (
      !canAccessSpace(adminCtx, {
        audience: existing.audience as Audience,
        owner_id: existing.owner_id ?? undefined,
        domain: existing.domain,
      })
    ) {
      return respondError(c, { error: 'Forbidden space entry' }, '无权操作该空间条目', 403);
    }
    const rawFm = rowToFrontmatterFromIndex(existing);

    try {
      const res = await engine.propose(adminCtx, {
        action: 'supersede',
        target_id: entryId,
        base_version: rawFm.version,
        change_summary: `管理端更新条目：${stubTitle}`.slice(0, 80),
        source_capture_ids: rawFm.source.capture_ids,
        idempotency_key: `admin-edit-${generateUlid()}`,
        frontmatter: pickWritableFrontmatter(rawFm, {
          version: rawFm.version + 1,
          stub_title: stubTitle,
          aliases,
          tags,
          updated_by: adminCtx.user.user_id,
        }),
        body: nextBody || (existing.body_plain ?? ''),
      });
      const msg =
        res.status === 'COMMITTED'
          ? `条目「${stubTitle}」已更新至 v${res.version}`
          : res.status === 'QUEUED'
            ? `条目「${stubTitle}」的修改提案已提交审批（${res.proposal_id}）`
            : `条目「${stubTitle}」已处理`;
      return respondOrRedirect(c, { ...res }, msg);
    } catch (err) {
      if (err instanceof FkbError) return respondFkbError(c, err);
      throw err;
    }
  });

  app.post('/entries/:id/decrypt', async (c) => {
    c.header('Cache-Control', 'no-store');
    const entryId = c.req.param('id');
    const existing = engine.indexDb.getEntryMeta(entryId);
    if (!existing) {
      return c.json({ error: 'Entry not found' }, 404);
    }
    if (existing.sensitivity !== 'L2') {
      return c.json({ error: 'Entry is not L2 encrypted' }, 400);
    }
    if (!engine.keyring.isUnlocked) {
      return c.json({ error: '密钥环已锁定，请先在「安全与运维」解锁后再查看。' }, 423);
    }
    if (!engine.vaultStore.hasArchived(entryId)) {
      return c.json({ error: '未找到对应的 L2 归档密文文件' }, 404);
    }

    const adminCtx = resolveActorCtx(c);
    if (
      !canAccessSpace(adminCtx, {
        audience: existing.audience as Audience,
        owner_id: existing.owner_id ?? undefined,
        domain: existing.domain,
      })
    ) {
      return c.json({ error: 'Forbidden space entry' }, 403);
    }
    const sessionUser = authTools.getSessionUser(c);
    if (sessionUser && sessionUser.role !== 'admin') {
      return c.json({ error: 'Admin role required for L2 decryption' }, 403);
    }
    try {
      const decrypted = await engine.vaultStore.unsealArchived(entryId);
      engine.auditStore.append({
        timestamp: new Date().toISOString(),
        actor_user_id: adminCtx.user.user_id,
        actor_client_id: 'admin-ui',
        action: 'ADMIN_L2_DECRYPT',
        target_ids: [entryId],
        result: 'OK',
      });
      return c.json({
        id: decrypted.id,
        version: decrypted.version,
        ...(decrypted.stub_title !== undefined ? { stub_title: decrypted.stub_title } : {}),
        ...(decrypted.tags !== undefined ? { tags: decrypted.tags } : {}),
        body: decrypted.body,
        ...(decrypted.ext ? { ext: decrypted.ext } : {}),
      });
    } catch {
      return c.json({ error: '解密失败，请检查密钥环状态或密文完整性' }, 500);
    }
  });

  app.post('/domain-packs', async (c) => {
    const sessionUser = authTools.getSessionUser(c);
    if (sessionUser && sessionUser.role !== 'admin') {
      return respondError(c, { error: 'Admin role required' }, '仅管理员可维护域包规则', 403);
    }
    const rawRule = (await c.req.json()) as DomainPackRule;
    try {
      const saved = engine.saveDomainPackRule(
        sessionUser ? { userId: sessionUser.user_id, verifiedSession: true } : undefined,
        rawRule,
      );
      return respondOrRedirect(
        c,
        { status: 'SAVED', domain_pack: saved },
        `场景域包 ${saved.pack_id} 已保存`,
        201,
      );
    } catch (err) {
      if (!(err instanceof FkbError)) throw err;
      return respondFkbError(c, err);
    }
  });
}
