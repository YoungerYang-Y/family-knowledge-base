import {
  FkbError,
  TodoExtSchema,
  type Audience,
  type EntryFrontmatter,
  type ProposeInput,
  type TodoExt,
  type TodoPriority,
  type TodoQuadrant,
} from '@fkb/schema';
import type { ControlDatabase, EntryMetaRow, IndexDatabase, UserRow } from '@fkb/storage';
import { canAccessSpace, parseJsonStringArray, type AuthContext } from './authz.js';
import { getCachedEntryMeta, getEffectiveVersionAt, type TimelineCache } from './temporal.js';
import { wrapAuthoredData } from './untrusted.js';

export const TODO_FREEZE_MIN_AGE_MS = 90 * 24 * 60 * 60 * 1000;
export const TODO_DUE_SOON_WINDOW_MS = 72 * 60 * 60 * 1000;
export const TODO_DONE_RECENT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

export const TODO_QUADRANT_RANK: Record<TodoQuadrant, number> = {
  q1: 0,
  q2: 1,
  q3: 2,
  q4: 3,
};

export const TODO_PRIORITY_RANK: Record<TodoPriority, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

export interface TodoBoardSortKey {
  stageRank: number;
  quadrant: TodoQuadrant;
  priority: TodoPriority;
  dueAtMs: number;
  recordedAtMs: number;
  id: string;
  version: number;
}

/** MCP 空词待办检索与 8788 管理台共用的确定性看板排序比较器。 */
export function compareTodoBoardKeys(a: TodoBoardSortKey, b: TodoBoardSortKey): number {
  return (
    a.stageRank - b.stageRank ||
    TODO_QUADRANT_RANK[a.quadrant] - TODO_QUADRANT_RANK[b.quadrant] ||
    TODO_PRIORITY_RANK[a.priority] - TODO_PRIORITY_RANK[b.priority] ||
    a.dueAtMs - b.dueAtMs ||
    b.recordedAtMs - a.recordedAtMs ||
    a.id.localeCompare(b.id) ||
    b.version - a.version
  );
}

export function buildTodoBoardSortKey(
  fm: Pick<EntryFrontmatter, 'id' | 'version' | 'stage' | 'recorded_at'>,
  ext: Pick<TodoExt, 'quadrant' | 'priority' | 'due_at'>,
  stageRank: number,
): TodoBoardSortKey {
  const dueParsed = ext.due_at !== undefined ? Date.parse(ext.due_at) : Number.POSITIVE_INFINITY;
  const recParsed = Date.parse(fm.recorded_at);
  return {
    stageRank,
    quadrant: ext.quadrant,
    priority: ext.priority,
    dueAtMs: Number.isFinite(dueParsed) ? dueParsed : Number.POSITIVE_INFINITY,
    recordedAtMs: Number.isFinite(recParsed) ? recParsed : 0,
    id: fm.id,
    version: fm.version,
  };
}

export function parseUserWorkspaces(raw: string): string[] {
  return parseJsonStringArray(raw);
}

export function isEligibleTodoAssignee(
  controlDb: ControlDatabase,
  assigneeId: string,
  targetSpace: { audience: Audience; owner_id?: string | null; domain: string },
): boolean {
  const user = controlDb.getUser(assigneeId);
  return isEligibleTodoAssigneeRow(user, targetSpace);
}

export function isEligibleTodoAssigneeRow(
  user: UserRow | null | undefined,
  targetSpace: { audience: Audience; owner_id?: string | null; domain: string },
): boolean {
  if (!user || user.status !== 'ACTIVE') return false;
  switch (targetSpace.audience) {
    case 'private':
      return Boolean(targetSpace.owner_id && user.user_id === targetSpace.owner_id);
    case 'family':
      return true;
    case 'workspace':
      return parseUserWorkspaces(user.allowed_workspaces_json).includes(targetSpace.domain);
  }
}

export interface VisibleTodoProjectInfo {
  id: string;
  stub_title: string;
}

/**
 * 解析待办主项目：仅当项目当前有效、已归档、L1、同空间同领域且对调用方可见时返回，
 * 否则返回 null（调用方按未归项目隐藏项目 ID、名称与计数）。
 */
export function resolveVisibleActiveTodoProject(
  indexDb: IndexDatabase,
  ctx: AuthContext | null,
  projectId: string | undefined,
  todoSpace: { audience: Audience; owner_id?: string | null; domain: string },
  nowMs: number,
  timelineCache?: TimelineCache,
): VisibleTodoProjectInfo | null {
  if (!projectId) return null;
  const projRow = getCachedEntryMeta(indexDb, projectId, timelineCache);
  if (!projRow) return null;
  if (projRow.type !== 'project' || projRow.sensitivity !== 'L1' || projRow.stage !== 'archived') {
    return null;
  }
  if (projRow.domain !== todoSpace.domain || projRow.audience !== todoSpace.audience) {
    return null;
  }
  if (todoSpace.audience === 'private' && projRow.owner_id !== (todoSpace.owner_id ?? null)) {
    return null;
  }
  if (
    ctx &&
    !canAccessSpace(ctx, {
      audience: projRow.audience as Audience,
      owner_id: projRow.owner_id ?? undefined,
      domain: projRow.domain,
    })
  ) {
    return null;
  }
  const eff = getEffectiveVersionAt(indexDb, projRow, nowMs, timelineCache);
  if (!eff || eff.frontmatter.type !== 'project' || eff.frontmatter.sensitivity !== 'L1') {
    return null;
  }
  return { id: projRow.id, stub_title: eff.frontmatter.stub_title };
}

export function extractTodoExt(ext: unknown): TodoExt | null {
  if (!ext || typeof ext !== 'object') return null;
  const parsed = TodoExtSchema.safeParse(ext);
  return parsed.success ? parsed.data : null;
}

function expectedTodoStageForAction(action: ProposeInput['action']): EntryFrontmatter['stage'] {
  switch (action) {
    case 'create':
    case 'supersede':
    case 'unfreeze':
      return 'archived';
    case 'freeze':
      return 'frozen';
    case 'deprecate':
      return 'deprecated';
    default:
      throw new FkbError('ERR_INVALID_ARGUMENT', `待办不支持动作 "${action}"`);
  }
}

function canonicalStringList(arr: readonly string[] | undefined, sort = false): string {
  const list = [...(arr ?? [])];
  if (sort) list.sort();
  return JSON.stringify(list);
}

function canonicalRelations(rels: EntryFrontmatter['relations']): string {
  return JSON.stringify(
    [...rels]
      .map((r) => ({ target_id: r.target_id, rel: r.rel }))
      .sort((a, b) => a.target_id.localeCompare(b.target_id) || a.rel.localeCompare(b.rel)),
  );
}

export function assertNoTodoFreezeUnfreezePiggyback(opts: {
  oldFm: EntryFrontmatter;
  oldExt: TodoExt;
  oldBody: string;
  newFm: EntryFrontmatter;
  newExt: TodoExt;
  newBody: string;
}): void {
  const { oldFm, oldExt, oldBody, newFm, newExt, newBody } = opts;
  const sameMeta =
    oldFm.stub_title === newFm.stub_title &&
    oldFm.domain === newFm.domain &&
    oldFm.scope === newFm.scope &&
    oldFm.importance === newFm.importance &&
    oldFm.sensitivity === newFm.sensitivity &&
    oldFm.is_redline === newFm.is_redline &&
    oldFm.is_calibration === newFm.is_calibration &&
    (oldFm.knowledge_kind ?? undefined) === (newFm.knowledge_kind ?? undefined) &&
    canonicalStringList(oldFm.tags, true) === canonicalStringList(newFm.tags, true) &&
    canonicalStringList(oldFm.aliases, false) === canonicalStringList(newFm.aliases, false) &&
    canonicalStringList(oldFm.attachments, true) === canonicalStringList(newFm.attachments, true) &&
    canonicalRelations(oldFm.relations) === canonicalRelations(newFm.relations);

  const sameExt =
    oldExt.status === newExt.status &&
    oldExt.quadrant === newExt.quadrant &&
    oldExt.priority === newExt.priority &&
    (oldExt.project_id ?? undefined) === (newExt.project_id ?? undefined) &&
    (oldExt.assignee_id ?? undefined) === (newExt.assignee_id ?? undefined) &&
    (oldExt.due_at ?? undefined) === (newExt.due_at ?? undefined) &&
    (oldExt.scheduled_at ?? undefined) === (newExt.scheduled_at ?? undefined) &&
    (oldExt.blocked_reason ?? undefined) === (newExt.blocked_reason ?? undefined);

  if (!sameMeta || !sameExt || oldBody !== newBody) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      '待办冻结与解冻仅允许变更阶段与版本，禁止捎带正文、状态、负责人或分类修改',
    );
  }
}

/**
 * 校验不依赖旧密文的待办规则（适用于 L1/L2 入队前与发布前，保持 INV-02 锁态可写）。
 */
export function validateTodoMetadataAndStage(opts: {
  input: ProposeInput;
  existingRow: EntryMetaRow | null;
  indexDb: IndexDatabase;
  nowMs: number;
}): TodoExt {
  const { input, existingRow, indexDb, nowMs } = opts;
  const fm = input.frontmatter;

  if (existingRow) {
    if ((existingRow.type === 'todo') !== (fm.type === 'todo')) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '禁止跨类型转换为待办或将待办转为其他类型');
    }
    if (existingRow.type === 'todo' && fm.id !== existingRow.id) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '待办仅支持同 ID 原位更新，禁止跨 ID 取代');
    }
    if (
      existingRow.knowledge_kind &&
      existingRow.knowledge_kind !== 'assertion'
    ) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '待办仅接受直接陈述或未标注性质');
    }
  }

  if (fm.knowledge_kind !== undefined && fm.knowledge_kind !== 'assertion') {
    throw new FkbError('ERR_INVALID_ARGUMENT', '待办仅接受直接陈述或未标注性质');
  }
  if (fm.sensitivity === 'L3_POINTER') {
    throw new FkbError('ERR_INVALID_ARGUMENT', '待办仅接受 L1 或 L2 敏感度');
  }
  if (fm.valid_until !== undefined) {
    throw new FkbError('ERR_INVALID_ARGUMENT', '待办不使用 valid_until 表达截止或自动退场');
  }
  if (Date.parse(fm.valid_from) > nowMs) {
    throw new FkbError('ERR_INVALID_ARGUMENT', '待办不借 valid_from 排期，请使用 ext.scheduled_at');
  }

  const expectedStage = expectedTodoStageForAction(input.action);
  if (fm.stage !== expectedStage) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      `待办动作 "${input.action}" 要求 stage="${expectedStage}"，收到 "${fm.stage}"`,
    );
  }

  switch (input.action) {
    case 'create':
      if (existingRow) {
        throw new FkbError('ERR_INVALID_ARGUMENT', '创建不能指定已有待办');
      }
      break;
    case 'supersede':
      if (!existingRow || existingRow.stage !== 'archived') {
        throw new FkbError(
          'ERR_INVALID_ARGUMENT',
          existingRow?.stage === 'frozen'
            ? '已冷冻待办须先解冻（unfreeze）后才允许编辑或重开'
            : '仅已归档（archived）待办允许原位更新',
        );
      }
      break;
    case 'freeze': {
      if (!existingRow || existingRow.stage !== 'archived') {
        throw new FkbError('ERR_INVALID_ARGUMENT', '仅已归档（archived）待办允许冻结');
      }
      if (fm.is_redline || existingRow.is_redline === 1) {
        throw new FkbError('ERR_INVALID_ARGUMENT', 'Redline entries cannot be frozen');
      }
      const lastCommitMs = Date.parse(existingRow.recorded_at);
      if (!Number.isFinite(lastCommitMs) || nowMs - lastCommitMs < TODO_FREEZE_MIN_AGE_MS) {
        throw new FkbError('ERR_INVALID_ARGUMENT', '待办完结后须距最近一次提交满 90 天方可冻结');
      }
      break;
    }
    case 'unfreeze':
      if (!existingRow || existingRow.stage !== 'frozen') {
        throw new FkbError('ERR_INVALID_ARGUMENT', '仅已冷冻（frozen）待办允许解冻');
      }
      break;
    case 'deprecate':
      if (!existingRow || (existingRow.stage !== 'archived' && existingRow.stage !== 'frozen')) {
        throw new FkbError('ERR_INVALID_ARGUMENT', '仅 archived 或 frozen 待办允许作废');
      }
      break;
    default:
      throw new FkbError('ERR_INVALID_ARGUMENT', `待办不支持动作 "${input.action}"`);
  }

  // 禁止在 relations 中用 belongs_to 指向任何 project 条目（主项目唯一写 ext.project_id）
  for (const rel of fm.relations) {
    if (rel.rel === 'belongs_to') {
      const target = indexDb.getEntryMeta(rel.target_id);
      if (target && target.stage !== 'deleted' && target.type === 'project') {
        throw new FkbError(
          'ERR_INVALID_ARGUMENT',
          '主项目归属请写入 ext.project_id，禁止在 relations 中使用 belongs_to 指向项目',
        );
      }
    }
  }

  const parsedExt = TodoExtSchema.safeParse(fm.ext);
  if (!parsedExt.success) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      parsedExt.error.issues[0]?.message ?? '待办 ext 契约校验失败',
    );
  }
  return parsedExt.data;
}

/**
 * 校验并归一化待办最终快照（含项目/负责人资格、旧→新状态机跳转、冻结禁改、
 * completed_at / blocked_reason 自动托管与服务端发布时间戳）。
 * 在 L2 加密 prepareArchived 之前执行，确保密文、Git 存根、摘要与索引同源。
 */
export function validateAndNormalizeTodoSnapshot(opts: {
  input: ProposeInput;
  existingRow: EntryMetaRow | null;
  oldFm?: EntryFrontmatter;
  oldExt?: TodoExt;
  oldBody?: string;
  ctx: AuthContext | null;
  indexDb: IndexDatabase;
  controlDb: ControlDatabase;
  nowIso: string;
  nowMs: number;
  timelineCache?: TimelineCache;
}): { normalizedExt: TodoExt; normalizedFrontmatter: EntryFrontmatter } {
  const {
    input,
    existingRow,
    oldFm,
    oldExt,
    oldBody,
    ctx,
    indexDb,
    controlDb,
    nowIso,
    nowMs,
    timelineCache,
  } = opts;
  const fm = input.frontmatter;
  const newExt = validateTodoMetadataAndStage({ input, existingRow, indexDb, nowMs });

  const todoSpace = {
    audience: fm.audience,
    owner_id: fm.owner_id ?? null,
    domain: fm.domain,
  };

  // 项目资格：新建、改选项目或修改领域时校验目标项目当前有效、已归档、L1、同空间同领域且可见
  const projectChangedOrNew =
    !oldExt || newExt.project_id !== oldExt.project_id || (oldFm !== undefined && fm.domain !== oldFm.domain);
  if (newExt.project_id !== undefined && projectChangedOrNew) {
    const visibleProj = resolveVisibleActiveTodoProject(
      indexDb,
      ctx,
      newExt.project_id,
      todoSpace,
      nowMs,
      timelineCache,
    );
    if (!visibleProj) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '无效或不可关联的主项目 ID');
    }
  }

  // 负责人资格：新指派或改派时校验账户存在、ACTIVE 且具备目标空间资格
  const assigneeChangedOrNew = !oldExt || newExt.assignee_id !== oldExt.assignee_id;
  if (newExt.assignee_id !== undefined && assigneeChangedOrNew) {
    if (!isEligibleTodoAssignee(controlDb, newExt.assignee_id, todoSpace)) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '负责人账户无效、已停用或无目标空间权限');
    }
  }

  // 依赖旧 ext 与旧正文的状态机/冻结禁改校验
  if (existingRow && oldFm && oldExt && oldBody !== undefined) {
    if (input.action === 'supersede') {
      if (oldExt.status === 'canceled' && newExt.status === 'done') {
        throw new FkbError('ERR_INVALID_ARGUMENT', '已取消待办须先显式重开至非终态后才能完成');
      }
    } else if (input.action === 'freeze') {
      if (oldExt.status !== 'done' && oldExt.status !== 'canceled') {
        throw new FkbError('ERR_INVALID_ARGUMENT', '仅已完成（done）或已取消（canceled）待办允许冻结');
      }
      assertNoTodoFreezeUnfreezePiggyback({
        oldFm,
        oldExt,
        oldBody,
        newFm: fm,
        newExt,
        newBody: input.body,
      });
    } else if (input.action === 'unfreeze') {
      assertNoTodoFreezeUnfreezePiggyback({
        oldFm,
        oldExt,
        oldBody,
        newFm: fm,
        newExt,
        newBody: input.body,
      });
    }
  }

  // 服务端统一托管 completed_at 与终态 blocked_reason
  let completedAt: string | undefined;
  let blockedReason: string | undefined = newExt.blocked_reason;

  if (input.action === 'freeze' || input.action === 'unfreeze' || input.action === 'deprecate') {
    completedAt = oldExt?.completed_at;
    if (newExt.status === 'done' || newExt.status === 'canceled') {
      blockedReason = undefined;
    }
  } else if (newExt.status === 'done') {
    completedAt =
      oldExt?.status === 'done' && oldExt.completed_at ? oldExt.completed_at : nowIso;
    blockedReason = undefined;
  } else if (newExt.status === 'canceled') {
    completedAt = undefined;
    blockedReason = undefined;
  } else {
    completedAt = undefined;
  }

  const normalizedExt: TodoExt = TodoExtSchema.parse({
    status: newExt.status,
    quadrant: newExt.quadrant,
    priority: newExt.priority,
    ...(newExt.project_id !== undefined ? { project_id: newExt.project_id } : {}),
    ...(newExt.assignee_id !== undefined ? { assignee_id: newExt.assignee_id } : {}),
    ...(newExt.due_at !== undefined ? { due_at: newExt.due_at } : {}),
    ...(newExt.scheduled_at !== undefined ? { scheduled_at: newExt.scheduled_at } : {}),
    ...(completedAt !== undefined ? { completed_at: completedAt } : {}),
    ...(blockedReason !== undefined ? { blocked_reason: blockedReason } : {}),
  });

  const normalizedFrontmatter: EntryFrontmatter = {
    ...fm,
    recorded_at: nowIso,
    valid_from: nowIso,
    ext: normalizedExt,
  };

  return { normalizedExt, normalizedFrontmatter };
}

/** 读路径待办 frontmatter 投影：过滤不可见主项目并包裹跨成员 blocked_reason。 */
export function projectTodoFrontmatterForRead(
  indexDb: IndexDatabase,
  fm: EntryFrontmatter,
  ctx: AuthContext,
  asOfMs: number,
  timelineCache: TimelineCache,
): EntryFrontmatter {
  if (fm.type !== 'todo' || !fm.ext) return fm;
  const ext: Record<string, unknown> = { ...fm.ext };
  if (fm.sensitivity === 'L1' && typeof ext['project_id'] === 'string') {
    const visibleProj = resolveVisibleActiveTodoProject(
      indexDb,
      ctx,
      ext['project_id'],
      { audience: fm.audience, owner_id: fm.owner_id ?? null, domain: fm.domain },
      asOfMs,
      timelineCache,
    );
    if (!visibleProj) {
      delete ext['project_id'];
    }
  }
  if (typeof ext['blocked_reason'] === 'string' && ext['blocked_reason'].length > 0) {
    ext['blocked_reason'] = wrapAuthoredData(ctx.user.user_id, fm, ext['blocked_reason'], 160);
  }
  return { ...fm, ext };
}
