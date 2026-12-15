import { canAccessSpace, type FkbCoreEngine } from '@fkb/core';
import { FkbError, type Audience, type DomainPackRule } from '@fkb/schema';
import { generateUlid, type CaptureRecentRow, type ClientCredentialRow } from '@fkb/storage';
import type { Hono } from 'hono';
import {
  buildAdminAuthContext,
  buildUserAuthContext,
  parseAudience,
  parseCommaList,
  parseEntryType,
  parseImportance,
  parseTagsInput,
  pickWritableFrontmatter,
  respondError,
  respondOrRedirect,
} from '../helpers.js';
import {
  filterAndPaginateCaptures,
  filterAndPaginateEntries,
  loadAuthorizedCaptures,
  loadAuthorizedEntries,
  parseCaptureFilterQuery,
  parseEntryFilterQuery,
} from '../pagination.js';
import { renderCaptureItemsHtml } from '../ui/tabs/captures.js';
import { renderEntryItemsHtml } from '../ui/tabs/entries.js';
import type { AdminAuthTools } from './auth.js';

/** 挂载日常流水与知识条目管理路由（统一走引擎规则与安全校验） */
export function registerKnowledgeRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
): void {
  const resolveActorCtx = (c: Parameters<AdminAuthTools['getSessionUser']>[0]) => {
    const sessionUser = authTools.getSessionUser(c);
    return sessionUser ? buildUserAuthContext(sessionUser) : buildAdminAuthContext(engine);
  };
  const loadClientLabels = (): Map<string, string> => {
    const rows = engine.controlDb.db
      .prepare(`SELECT client_id, label FROM client_credentials`)
      .all() as Array<Pick<ClientCredentialRow, 'client_id' | 'label'>>;
    return new Map(rows.map((r) => [r.client_id, r.label]));
  };

  /** 服务端真分页局部刷新：知识条目列表（严格先执行空间与观察可见性投影） */
  app.get('/partials/entries', (c) => {
    c.header('Cache-Control', 'no-store');
    const viewerCtx = resolveActorCtx(c);
    const { entries: visibleEntries } = loadAuthorizedEntries(engine, viewerCtx);
    const filter = parseEntryFilterQuery(c.req.query());
    const { items, meta } = filterAndPaginateEntries(visibleEntries, filter);
    const clientLabels = loadClientLabels();
    return c.json({
      itemsHtml: renderEntryItemsHtml(items, engine.keyring.isUnlocked, clientLabels),
      ...meta,
    });
  });

  /** 服务端真分页局部刷新：日常流水列表（严格先执行空间可见性投影） */
  app.get('/partials/captures', (c) => {
    c.header('Cache-Control', 'no-store');
    const viewerCtx = resolveActorCtx(c);
    const visibleCaptures = loadAuthorizedCaptures(engine, viewerCtx);
    const filter = parseCaptureFilterQuery(c.req.query());
    const { items, meta } = filterAndPaginateCaptures(visibleCaptures, filter);
    const clientLabels = loadClientLabels();
    return c.json({
      itemsHtml: renderCaptureItemsHtml(items, clientLabels),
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
      if (err instanceof FkbError) {
        const status =
          err.code === 'ERR_L3_RAW_FORBIDDEN' || err.code === 'ERR_SPACE_FORBIDDEN' ? 403 : 400;
        return respondError(c, err.toPayload(), `${err.code}: ${err.message}`, status);
      }
      throw err;
    }
  });

  app.post('/captures/:id/promote', async (c) => {
    const captureId = c.req.param('id');
    const cap = engine.indexDb.db
      .prepare('SELECT * FROM captures_recent WHERE id = ?')
      .get(captureId) as CaptureRecentRow | undefined;
    if (!cap) {
      return respondError(c, { error: 'Capture not found' }, '未找到该流水记录', 404);
    }

    const body = await c.req.parseBody();
    const stubTitle = String(body['stub_title'] ?? '').trim() || cap.content_l1.slice(0, 32);
    const type = parseEntryType(body['type'], 'fact');
    const importance = parseImportance(body['importance']);
    const tags = parseTagsInput(body['tags']);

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
    const nowIso = engine.currentTime().toISOString();
    const newId = generateUlid();

    try {
      const res = await engine.propose(adminCtx, {
        action: 'create',
        change_summary: `从流水 ${captureId} 整理归档：${stubTitle}`.slice(0, 80),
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
        },
        body: cap.content_l1,
      });
      const msg =
        res.status === 'COMMITTED'
          ? `流水 ${captureId} 已直接归档为条目 ${res.entry_id}`
          : `流水 ${captureId} 已提交归档提案 ${res.proposal_id}（待审批）`;
      return respondOrRedirect(c, { ...res }, msg, 201);
    } catch (err) {
      if (err instanceof FkbError) {
        const status =
          err.code === 'ERR_L3_RAW_FORBIDDEN' || err.code === 'ERR_SPACE_FORBIDDEN' ? 403 : 400;
        return respondError(c, err.toPayload(), `${err.code}: ${err.message}`, status);
      }
      throw err;
    }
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
          : `条目提案 ${res.proposal_id} 已进入审批队列（${res.exception_type ?? '等待审批'}）`;
      return respondOrRedirect(c, { ...res }, msg, 201);
    } catch (err) {
      if (err instanceof FkbError) {
        const status =
          err.code === 'ERR_L3_RAW_FORBIDDEN' || err.code === 'ERR_SPACE_FORBIDDEN' ? 403 : 400;
        return respondError(c, err.toPayload(), `${err.code}: ${err.message}`, status);
      }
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
    const loaded = await engine.get(adminCtx, { ids: [entryId] });
    const item = loaded.items[0];
    if (!item) {
      return respondError(c, { error: 'Entry not accessible' }, '无法读取目标条目', 404);
    }

    const nextStage =
      actionRaw === 'freeze' ? 'frozen' : actionRaw === 'unfreeze' ? 'archived' : 'deprecated';

    try {
      const res = await engine.propose(adminCtx, {
        action: actionRaw,
        target_id: entryId,
        base_version: item.frontmatter.version,
        change_summary: `管理端执行 ${actionRaw}：${item.frontmatter.stub_title}`.slice(0, 80),
        source_capture_ids: item.frontmatter.source.capture_ids,
        idempotency_key: `admin-life-${generateUlid()}`,
        frontmatter: pickWritableFrontmatter(item.frontmatter, {
          version: item.frontmatter.version + 1,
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
          : `条目 ${entryId} 的${actionLabel}提案已提交审批（${res.proposal_id}）`;
      return respondOrRedirect(c, { ...res }, msg);
    } catch (err) {
      if (err instanceof FkbError) {
        const status =
          err.code === 'ERR_SPACE_FORBIDDEN' || err.code === 'ERR_L3_RAW_FORBIDDEN'
            ? 403
            : err.code === 'ERR_OPTIMISTIC_LOCK_CONFLICT'
              ? 409
              : 400;
        return respondError(c, err.toPayload(), `${err.code}: ${err.message}`, status);
      }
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
    const loaded = await engine.get(adminCtx, { ids: [entryId] });
    const item = loaded.items[0];
    if (!item) {
      return respondError(c, { error: 'Entry not accessible' }, '无法读取目标条目', 404);
    }

    try {
      const res = await engine.propose(adminCtx, {
        action: 'supersede',
        target_id: entryId,
        base_version: item.frontmatter.version,
        change_summary: `管理端更新条目：${stubTitle}`.slice(0, 80),
        source_capture_ids: item.frontmatter.source.capture_ids,
        idempotency_key: `admin-edit-${generateUlid()}`,
        frontmatter: pickWritableFrontmatter(item.frontmatter, {
          version: item.frontmatter.version + 1,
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
          : `条目「${stubTitle}」的修改提案已提交审批（${res.proposal_id}）`;
      return respondOrRedirect(c, { ...res }, msg);
    } catch (err) {
      if (err instanceof FkbError) {
        const status =
          err.code === 'ERR_L3_RAW_FORBIDDEN' || err.code === 'ERR_SPACE_FORBIDDEN'
            ? 403
            : err.code === 'ERR_OPTIMISTIC_LOCK_CONFLICT'
              ? 409
              : 400;
        return respondError(c, err.toPayload(), `${err.code}: ${err.message}`, status);
      }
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
      const status =
        err.code === 'ERR_SPACE_FORBIDDEN' || err.code === 'ERR_L3_RAW_FORBIDDEN' ? 403 : 400;
      return respondError(c, err.toPayload(), `${err.code}: ${err.message}`, status);
    }
  });
}
