import {
  EntryFrontmatterSchema,
  FkbError,
  type EntryFrontmatter,
  type ProposeInput,
} from '@fkb/schema';
import type { EntryMetaRow, IndexDatabase } from '@fkb/storage';
import { canAccessRowSpace, type AuthContext } from './authz.js';
import { rowToFrontmatter } from './frontmatter-mapper.js';
import {
  computeCrossIdCutInfo,
  getCachedEntryMeta,
  getEffectiveVersionAt,
  type TimelineCache,
} from './temporal.js';

export interface ValidatedEntityMergeTargets {
  targetRow: EntryMetaRow;
  sourceRow: EntryMetaRow;
}

export interface BuiltEntityMergeSnapshots {
  retainedFrontmatter: EntryFrontmatter;
  retainedBody: string;
  deprecatedSourceFrontmatter: EntryFrontmatter;
  deprecatedSourceBody: string;
}

function dedupeStringsStable(values: readonly string[], exclude?: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (exclude !== undefined && trimmed === exclude) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * 校验 `merge_entity` 双实体前置契约（v1.8 §3.3.1）：
 * - 存在性 -> 空间可见性（避免泄露无权对象状态）-> 双端有效 archived entity -> 同空间同领域同敏感级 (L1|L2)
 * - 禁自合并、禁待生效跨 ID 取代、禁已合并实体、禁已有其他合并来源的源实体（保证合并星型深度 <= 1）
 * - 双端乐观锁 `base_version` 与 `merge_source_version` 精确匹配。
 */
export function validateEntityMergeTargets(
  indexDb: IndexDatabase,
  ctx: AuthContext | null,
  input: ProposeInput,
  nowMs: number,
): ValidatedEntityMergeTargets {
  if (input.action !== 'merge_entity') {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'Expected action "merge_entity"');
  }
  const targetId = input.target_id;
  const sourceId = input.merge_source_id;
  if (!targetId || !sourceId || input.base_version === undefined || input.merge_source_version === undefined) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      'merge_entity requires target_id, base_version, merge_source_id, and merge_source_version',
    );
  }
  if (targetId === sourceId || input.frontmatter.id !== targetId) {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'merge_entity requires two distinct entity ids with frontmatter.id === target_id');
  }
  if (input.frontmatter.type !== 'entity' || input.frontmatter.stage !== 'archived') {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'merge_entity retained entry must be an archived entity');
  }
  if (input.frontmatter.sensitivity !== 'L1' && input.frontmatter.sensitivity !== 'L2') {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'merge_entity only supports L1 or L2 entities');
  }

  const targetRow = indexDb.getEntryMeta(targetId);
  const sourceRow = indexDb.getEntryMeta(sourceId);
  if (!targetRow || targetRow.stage === 'deleted') {
    throw new FkbError('ERR_NOT_FOUND', `Retained entity "${targetId}" not found`);
  }
  if (ctx && !canAccessRowSpace(ctx, targetRow)) {
    throw new FkbError('ERR_SPACE_FORBIDDEN', `No access to retained entity "${targetId}"`);
  }
  if (!sourceRow || sourceRow.stage === 'deleted') {
    throw new FkbError('ERR_NOT_FOUND', `Merge source entity "${sourceId}" not found`);
  }
  if (ctx && !canAccessRowSpace(ctx, sourceRow)) {
    throw new FkbError('ERR_SPACE_FORBIDDEN', `No access to merge source entity "${sourceId}"`);
  }

  if (targetRow.type !== 'entity' || sourceRow.type !== 'entity') {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'Both merge_entity targets must have type "entity"');
  }
  if (targetRow.stage !== 'archived' || sourceRow.stage !== 'archived') {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'Both merge_entity targets must be active archived entities');
  }
  if (targetRow.merged_into_id !== null || sourceRow.merged_into_id !== null) {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'Already merged entities cannot be merged again');
  }
  if (indexDb.listMergedSourceRows(sourceRow.id).length > 0) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      'Merge source entity already has other entities merged into it; merge into the source instead or flatten first',
    );
  }
  if (
    targetRow.sensitivity !== sourceRow.sensitivity ||
    (targetRow.sensitivity !== 'L1' && targetRow.sensitivity !== 'L2') ||
    input.frontmatter.sensitivity !== targetRow.sensitivity
  ) {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'merge_entity targets and proposal must share L1 or L2 sensitivity');
  }
  if (
    targetRow.audience !== sourceRow.audience ||
    (targetRow.owner_id ?? null) !== (sourceRow.owner_id ?? null) ||
    targetRow.domain !== sourceRow.domain ||
    input.frontmatter.audience !== targetRow.audience ||
    (input.frontmatter.owner_id ?? null) !== (targetRow.owner_id ?? null) ||
    input.frontmatter.domain !== targetRow.domain
  ) {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'merge_entity targets must belong to the same space, owner, and domain');
  }

  // Reject pending or effective cross-ID supersession on either side
  const targetCut = computeCrossIdCutInfo(indexDb, targetRow.id);
  const sourceCut = computeCrossIdCutInfo(indexDb, sourceRow.id);
  if (
    Number.isFinite(targetCut.cutMs) ||
    targetCut.activeSuccessorIds.length > 0 ||
    Number.isFinite(sourceCut.cutMs) ||
    sourceCut.activeSuccessorIds.length > 0
  ) {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'Entities with scheduled or active cross-ID supersession cannot be merged');
  }

  // Both sides must be currently effective
  if (!getEffectiveVersionAt(indexDb, targetRow, nowMs) || !getEffectiveVersionAt(indexDb, sourceRow, nowMs)) {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'Both merge_entity targets must be currently effective');
  }

  // Optimistic locks on both sides
  if (targetRow.version !== input.base_version || sourceRow.version !== input.merge_source_version) {
    throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', 'Entity merge target or source version is stale');
  }

  return { targetRow, sourceRow };
}

/**
 * 构建 `merge_entity` 双实体快照（v1.8 §3.3.1）：
 * - 保留实体以确认的 frontmatter + body 为准，version + 1，稳定去重合并双端 aliases/源标题/attachments/capture_ids/去自环 relations；
 * - 源实体保留原文与历史，version + 1，写入 stage='deprecated'、deprecated_at 与 merged_into_id=targetRow.id；
 * - 任意字段超 Schema 上限或受管标记冲突一律抛 ERR_INVALID_ARGUMENT，绝不静默截断。
 */
export function buildMergedEntitySnapshots(opts: {
  input: ProposeInput;
  targetRow: EntryMetaRow;
  sourceRow: EntryMetaRow;
  sourceBody: string;
  sourceUnsealedMeta?: { stub_title?: string; tags?: string[]; ext?: Record<string, unknown> };
  actorUserId: string;
  nowIso: string;
}): BuiltEntityMergeSnapshots {
  const { input, targetRow, sourceRow, sourceBody, sourceUnsealedMeta, actorUserId, nowIso } = opts;
  const targetPrior = rowToFrontmatter(targetRow);
  const sourcePrior = rowToFrontmatter(sourceRow);
  const fm = input.frontmatter;

  // 保留受管标记冲突检查：源实体若带有红线/校准而保留提案未承接，要求先单独处理冲突
  if (sourcePrior.is_redline && !fm.is_redline) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      'Merge source is marked is_redline; explicitly preserve is_redline on retained entity or resolve redline first',
    );
  }
  if (sourcePrior.is_calibration && !fm.is_calibration) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      'Merge source is marked is_calibration; explicitly preserve is_calibration on retained entity or resolve calibration first',
    );
  }

  const sourceTitle = sourceUnsealedMeta?.stub_title ?? sourcePrior.stub_title;
  const mergedAliases = dedupeStringsStable(
    [...fm.aliases, ...targetPrior.aliases, ...sourcePrior.aliases, sourceTitle],
    fm.stub_title.trim(),
  );
  const mergedAttachments = dedupeStringsStable([
    ...fm.attachments,
    ...targetPrior.attachments,
    ...sourcePrior.attachments,
  ]);
  const mergedCaptureIds = dedupeStringsStable([
    ...targetPrior.source.capture_ids,
    ...sourcePrior.source.capture_ids,
    ...fm.source.capture_ids,
    ...input.source_capture_ids,
  ]);

  const seenRel = new Set<string>();
  const mergedRelations: EntryFrontmatter['relations'] = [];
  for (const rel of [...fm.relations, ...targetPrior.relations, ...sourcePrior.relations]) {
    if (rel.target_id === targetPrior.id || rel.target_id === sourcePrior.id) continue;
    const key = `${rel.rel}:${rel.target_id}`;
    if (seenRel.has(key)) continue;
    seenRel.add(key);
    mergedRelations.push(rel);
  }

  const retainedParsed = EntryFrontmatterSchema.safeParse({
    ...fm,
    id: targetPrior.id,
    version: targetRow.version + 1,
    stage: 'archived',
    supersedes_id: targetPrior.supersedes_id,
    merged_into_id: undefined,
    created_by: targetPrior.created_by,
    aliases: mergedAliases,
    attachments: mergedAttachments,
    relations: mergedRelations,
    source: {
      ...fm.source,
      capture_ids: mergedCaptureIds,
    },
  });
  if (!retainedParsed.success) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      retainedParsed.error.issues[0]?.message ?? 'Merged retained entity exceeds schema constraints',
    );
  }

  const deprecatedSourceParsed = EntryFrontmatterSchema.safeParse({
    ...sourcePrior,
    version: sourceRow.version + 1,
    stage: 'deprecated',
    deprecated_at: nowIso,
    merged_into_id: targetPrior.id,
    updated_by: actorUserId,
    ...(sourceUnsealedMeta?.stub_title ? { stub_title: sourceUnsealedMeta.stub_title } : {}),
    ...(sourceUnsealedMeta?.tags ? { tags: sourceUnsealedMeta.tags } : {}),
    ...(sourceUnsealedMeta?.ext !== undefined ? { ext: sourceUnsealedMeta.ext } : {}),
  });
  if (!deprecatedSourceParsed.success) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      deprecatedSourceParsed.error.issues[0]?.message ?? 'Merged source entity snapshot invalid',
    );
  }

  return {
    retainedFrontmatter: retainedParsed.data,
    retainedBody: input.body,
    deprecatedSourceFrontmatter: deprecatedSourceParsed.data,
    deprecatedSourceBody: sourceBody,
  };
}

/**
 * 读取侧合并指针解析：沿 `merged_into_id` 解析最终保留实体（防环），
 * 仅当目标存在、非 deleted 且对 `ctx` 空间可见（可选要求当前有效）时返回目标行。
 */
export function resolveVisibleMergedEntityTarget(
  indexDb: IndexDatabase,
  ctx: AuthContext,
  entryId: string,
  opts?: { requireEffectiveAtMs?: number; timelineCache?: TimelineCache },
): EntryMetaRow | null {
  const visited = new Set<string>();
  let curId = entryId;
  let curRow = getCachedEntryMeta(indexDb, curId, opts?.timelineCache);
  while (curRow && curRow.merged_into_id && !visited.has(curRow.id)) {
    visited.add(curRow.id);
    curId = curRow.merged_into_id;
    curRow = getCachedEntryMeta(indexDb, curId, opts?.timelineCache);
  }
  if (!curRow || curRow.stage === 'deleted') return null;
  if (!canAccessRowSpace(ctx, curRow)) return null;
  if (
    opts?.requireEffectiveAtMs !== undefined &&
    !getEffectiveVersionAt(indexDb, curRow, opts.requireEffectiveAtMs, opts.timelineCache)
  ) {
    return null;
  }
  return curRow;
}

/**
 * 为一组保留实体 ID 构建 `sourceOrRetainedId -> retainedId` 映射，
 * 供实体切片把仍指向已合并源实体的外部入向关系归并去重至保留实体。
 */
export function buildCanonicalEntityAliasMap(
  indexDb: IndexDatabase,
  ctx: AuthContext,
  retainedIds: string[],
  timelineCache?: TimelineCache,
): Map<string, string> {
  const canonical = new Map<string, string>();
  for (const id of retainedIds) {
    canonical.set(id, id);
  }
  if (retainedIds.length === 0) return canonical;
  const sourceMap = indexDb.listMergedSourceMap(retainedIds);
  for (const [sourceId, targetId] of sourceMap.entries()) {
    const srcRow = getCachedEntryMeta(indexDb, sourceId, timelineCache);
    if (!srcRow || srcRow.stage === 'deleted') continue;
    if (!canAccessRowSpace(ctx, srcRow)) continue;
    canonical.set(sourceId, targetId);
  }
  return canonical;
}
