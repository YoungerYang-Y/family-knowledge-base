import {
  FkbError,
  TodoExtSchema,
  type Audience,
  type EntryFrontmatter,
  type ProposeInput,
  type TodoExt,
} from '@fkb/schema';
import {
  type ProposalQueueRow,
  type SealedArchivedL2Payload,
} from '@fkb/storage';
import {
  buildNextFrontmatter,
  checkArchiveTarget,
  parseQueuedChange,
  rowToFrontmatter,
} from './archive.js';
import {
  buildAdminUserAuthContext,
  canAccessSpace,
  canUserArbitrateSpace,
  type AuthContext,
} from './authz.js';
import { buildMergedEntitySnapshots, validateEntityMergeTargets } from './entity-merge.js';
import type { GovernanceActor, GovernanceHost } from './governance-ops.js';
import { resolveTrustedProposalSpace } from './governance-queue-reader.js';
import { isSuspectedL2 } from './l2-detector.js';
import { verifyObservationProposal } from './observations.js';
import { extractTodoExt, validateAndNormalizeTodoSnapshot } from './todo-governance.js';

/** 构造待办提案的 L2 敏感检测文本面（覆盖标题、正文、摘要、标签、别名与阻塞原因） */
export function buildTodoL2ScanSurface(input: ProposeInput): string {
  const fm = input.frontmatter;
  const rawBlocked =
    fm.ext &&
    typeof fm.ext === 'object' &&
    typeof (fm.ext as Record<string, unknown>)['blocked_reason'] === 'string'
      ? String((fm.ext as Record<string, unknown>)['blocked_reason'])
      : '';
  return [
    fm.stub_title,
    input.body,
    input.change_summary,
    (fm.tags ?? []).join(' '),
    fm.aliases.join(' '),
    rawBlocked,
  ].join('\n');
}

/** 判断提案是否命中模式 B（作废或合并既有 L2 隐私档案）。 */
export function isModeBProposalAction(
  existingSensitivity: string | null | undefined,
  action: ProposeInput['action'],
  effectiveStage: EntryFrontmatter['stage'],
): boolean {
  return (
    existingSensitivity === 'L2' &&
    (action === 'deprecate' ||
      action === 'merge_entity' ||
      effectiveStage === 'deprecated' ||
      effectiveStage === 'deleted')
  );
}

export interface PreparedProposalPublish {
  prop: ProposalQueueRow;
  sealed: boolean;
  input: ProposeInput;
  effectiveFm: EntryFrontmatter;
  effectiveBody: string;
  actorUserId: string;
  actorClientId: string;
  nowIso: string;
  nowMs: number;
  originVerified: boolean;
  isDecision: boolean;
  isTodoProposal: boolean;
  isMergeEntity: boolean;
  involvesL2: boolean;
  requiresModeB: boolean;
  targetSpace: { audience: Audience; owner_id?: string | null; domain: string };
  writeSealed?: () => string;
  precomputedFrontmatter?: EntryFrontmatter;
  mergedSourceEntry?: { frontmatter: EntryFrontmatter; body: string };
  mergedSourceMeta?: { id: string; version: number };
  stampedObservationAncestorIds: string[];
}

export interface PublishedProposalResult {
  entry_id: string;
  version: number;
  git_commit_sha: string;
  merged_source?: { id: string; version: number };
}

/**
 * 阶段 1（异步）：拆封提案与旧 L2 密文、全类型防降敏、双实体合并校验、观察证据与待办归一化、内存预加密。
 * 全程零业务落盘，供单条 `:8788` 审批与批量 MCP `approve_proposals` 共用。
 */
export async function prepareProposalForPublish(opts: {
  host: GovernanceHost;
  prop: ProposalQueueRow;
  actor?: GovernanceActor;
  rawPayloadUtf8?: string;
  nowDate?: Date;
}): Promise<PreparedProposalPublish> {
  const { host, prop, actor } = opts;
  const sealed = prop.payload_ref.endsWith('.sealed');

  const actorUser = actor?.userId ? host.controlDb.getUser(actor.userId) : null;
  if (actor?.userId && (!actorUser || actorUser.status !== 'ACTIVE')) {
    throw new FkbError('ERR_UNAUTHORIZED', '当前会话用户不可用');
  }
  const effectiveCtx: AuthContext | null = actor?.authCtx
    ? actor.authCtx
    : actorUser
      ? buildAdminUserAuthContext(actorUser)
      : null;

  // 拆封前先校验脱敏空间元数据，preSpace === null 立即 fail-closed 拒止（P0-02 & v1.8 §1.2.4）
  if (actor?.userId && actorUser && effectiveCtx) {
    const preSpace = resolveTrustedProposalSpace(host.indexDb, prop);
    if (
      !preSpace ||
      !canAccessSpace(effectiveCtx, {
        audience: preSpace.audience,
        owner_id: preSpace.owner_id ?? undefined,
        domain: preSpace.domain,
      }) ||
      !canUserArbitrateSpace(actorUser, preSpace)
    ) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户无权裁决目标空间的提案');
    }
  }

  if (sealed && !host.keyring.isUnlocked) {
    throw new FkbError('ERR_VAULT_LOCKED', '批准前请先解锁');
  }

  const rawUtf8 =
    opts.rawPayloadUtf8 !== undefined
      ? opts.rawPayloadUtf8
      : sealed
        ? await host.vaultStore.unsealQuarantineRaw(prop.proposal_id)
        : prop.payload_ref;
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawUtf8) as Record<string, unknown>;
  } catch {
    throw new FkbError('ERR_INVALID_ARGUMENT', '提案载荷无效');
  }

  let input = parseQueuedChange(prop, payload);
  const fm = input.frontmatter;
  const nowDate = opts.nowDate ?? host.currentTime();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();
  const existingRow = input.target_id ? host.indexDb.getEntryMeta(input.target_id) : null;
  const isDecision = fm.type === 'decision' || existingRow?.type === 'decision';
  const targetSpace = {
    audience: fm.audience,
    owner_id: fm.owner_id ?? null,
    domain: fm.domain,
  };

  if (isDecision) {
    if (!actor || !actor.verifiedSession || !actor.userId || !actorUser || !effectiveCtx) {
      throw new FkbError(
        'ERR_UNAUTHORIZED',
        '采纳或修改决定须由已登录绑定 user_id 的管理面会话本人确认',
      );
    }
    if (
      !canAccessSpace(effectiveCtx, {
        audience: targetSpace.audience,
        owner_id: targetSpace.owner_id ?? undefined,
        domain: targetSpace.domain,
      }) ||
      !canUserArbitrateSpace(actorUser, targetSpace)
    ) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户无权裁决目标空间的决定');
    }
  } else if (actor?.userId && actorUser && effectiveCtx) {
    if (
      !canAccessSpace(effectiveCtx, {
        audience: targetSpace.audience,
        owner_id: targetSpace.owner_id ?? undefined,
        domain: targetSpace.domain,
      }) ||
      !canUserArbitrateSpace(actorUser, targetSpace)
    ) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户无权裁决目标空间的提案');
    }
  }

  // 全类型防既有 L2 降敏（早于待办自动升敏，v1.8 §3.3）
  if (existingRow?.sensitivity === 'L2' && fm.sensitivity !== 'L2') {
    throw new FkbError('ERR_INVALID_ARGUMENT', '禁止将既有 L2 条目降敏为 L1 或 L3_POINTER');
  }

  const stampedObservationAncestorIds: string[] = [];
  if (fm.knowledge_kind === 'observation') {
    const obsCheck = verifyObservationProposal(
      host.indexDb,
      host.captureStore,
      effectiveCtx,
      fm,
      nowMs,
      'approve',
    );
    for (const ev of obsCheck.stampedEvidence) {
      stampedObservationAncestorIds.push(ev.entry_id);
      for (const anc of ev.ancestor_revisions ?? []) {
        stampedObservationAncestorIds.push(anc.entry_id);
      }
    }
    input = {
      ...input,
      frontmatter: {
        ...fm,
        confidence: 'inferred',
        evidence: obsCheck.stampedEvidence,
      },
    };
  }

  const actorUserId = actor?.userId ?? prop.arbiter_user_id;
  const actorClientId = actor?.clientId ?? 'admin-ui';
  const originVerified =
    input.frontmatter.knowledge_kind !== 'observation' &&
    input.frontmatter.confidence === 'verified' &&
    input.frontmatter.knowledge_kind !== 'suggestion' &&
    input.frontmatter.knowledge_kind !== 'reference';

  const isMergeEntity = input.action === 'merge_entity';
  const isTodoProposal = fm.type === 'todo' || existingRow?.type === 'todo';
  let precomputedFrontmatter: EntryFrontmatter | undefined;
  let mergedSourceEntry: { frontmatter: EntryFrontmatter; body: string } | undefined;
  let mergedSourceMeta: { id: string; version: number } | undefined;
  let effectiveBody = input.body;
  let writeSealed: (() => string) | undefined;
  let involvesL2 = sealed || input.frontmatter.sensitivity === 'L2' || existingRow?.sensitivity === 'L2';

  if (isMergeEntity) {
    const { targetRow, sourceRow } = validateEntityMergeTargets(
      host.indexDb,
      effectiveCtx,
      input,
      nowMs,
    );
    if (actorUser) {
      const srcSpace = {
        audience: sourceRow.audience as Audience,
        owner_id: sourceRow.owner_id,
        domain: sourceRow.domain,
      };
      if (!canUserArbitrateSpace(actorUser, srcSpace)) {
        throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户无权裁决被合并源实体所在空间');
      }
    }
    if (sourceRow.sensitivity === 'L2') involvesL2 = true;
    let sourceBody = sourceRow.body_plain ?? '';
    let sourceUnsealedMeta: { stub_title?: string; tags?: string[]; ext?: Record<string, unknown> } | undefined;
    if (sourceRow.sensitivity === 'L2') {
      if (!host.keyring.isUnlocked) {
        throw new FkbError('ERR_VAULT_LOCKED', '批准 L2 实体合并前请先解锁密钥环');
      }
      const unsealedSource = await host.vaultStore.unsealArchived(sourceRow.id);
      sourceBody = unsealedSource.body;
      sourceUnsealedMeta = {
        stub_title: unsealedSource.stub_title,
        tags: unsealedSource.tags,
        ext: unsealedSource.ext,
      };
    }

    const built = buildMergedEntitySnapshots({
      input,
      targetRow,
      sourceRow,
      sourceBody,
      sourceUnsealedMeta,
      actorUserId,
      nowIso,
    });
    precomputedFrontmatter = built.retainedFrontmatter;
    effectiveBody = built.retainedBody;
    mergedSourceEntry = {
      frontmatter: built.deprecatedSourceFrontmatter,
      body: built.deprecatedSourceBody,
    };
    mergedSourceMeta = {
      id: built.deprecatedSourceFrontmatter.id,
      version: built.deprecatedSourceFrontmatter.version,
    };
    input = { ...input, frontmatter: built.retainedFrontmatter, body: built.retainedBody };

    if (built.retainedFrontmatter.sensitivity === 'L2') {
      const writeTargetSealed = await host.vaultStore.prepareArchived({
        id: built.retainedFrontmatter.id,
        version: built.retainedFrontmatter.version,
        body: built.retainedBody,
        ext: built.retainedFrontmatter.ext,
      });
      const writeSourceSealed = await host.vaultStore.prepareArchived({
        id: built.deprecatedSourceFrontmatter.id,
        version: built.deprecatedSourceFrontmatter.version,
        body: built.deprecatedSourceBody,
        ext: built.deprecatedSourceFrontmatter.ext,
      });
      writeSealed = () => {
        const p = writeTargetSealed();
        writeSourceSealed();
        return p;
      };
    }
  } else if (isTodoProposal) {
    const preOld = checkArchiveTarget(host.indexDb, input, nowMs);
    if (preOld?.sensitivity === 'L2' || isSuspectedL2(buildTodoL2ScanSurface(input))) {
      input = {
        ...input,
        frontmatter: {
          ...input.frontmatter,
          sensitivity: 'L2',
        },
      };
      involvesL2 = true;
    }
    let oldFm: EntryFrontmatter | undefined;
    let oldExt: TodoExt | undefined;
    let oldBody: string | undefined;
    if (preOld) {
      if (preOld.sensitivity === 'L2') {
        if (!host.keyring.isUnlocked) {
          throw new FkbError('ERR_VAULT_LOCKED', '批准 L2 待办变更前请先解锁密钥环');
        }
        if (!host.vaultStore.hasArchived(preOld.id)) {
          throw new FkbError('ERR_INVALID_ARGUMENT', '旧版 L2 密文缺失，终止发布并保留待审提案');
        }
        let oldSealed: SealedArchivedL2Payload;
        try {
          oldSealed = await host.vaultStore.unsealArchived(preOld.id);
        } catch {
          throw new FkbError('ERR_INVALID_ARGUMENT', '无法解密旧版 L2 密文，终止发布并保留待审提案');
        }
        if (oldSealed.id !== preOld.id || oldSealed.version !== preOld.version) {
          throw new FkbError('ERR_INVALID_ARGUMENT', '旧版 L2 密文 ID 或版本不匹配，终止发布并保留待审提案');
        }
        const parsedOldExt = TodoExtSchema.safeParse(oldSealed.ext);
        if (!parsedOldExt.success) {
          throw new FkbError('ERR_INVALID_ARGUMENT', '旧版 L2 待办扩展字段损坏，终止发布并保留待审提案');
        }
        const stubFm = rowToFrontmatter(preOld);
        oldFm = {
          ...stubFm,
          ...(oldSealed.stub_title !== undefined ? { stub_title: oldSealed.stub_title } : {}),
          ...(oldSealed.tags !== undefined ? { tags: oldSealed.tags } : {}),
          ext: parsedOldExt.data,
        };
        oldExt = parsedOldExt.data;
        oldBody = oldSealed.body;
      } else {
        oldFm = rowToFrontmatter(preOld);
        oldExt = extractTodoExt(oldFm.ext) ?? undefined;
        oldBody = preOld.body_plain ?? '';
      }
    }

    const { normalizedFrontmatter } = validateAndNormalizeTodoSnapshot({
      input,
      existingRow: preOld,
      oldFm,
      oldExt,
      oldBody,
      ctx: effectiveCtx,
      indexDb: host.indexDb,
      controlDb: host.controlDb,
      nowIso,
      nowMs,
    });
    input = { ...input, frontmatter: normalizedFrontmatter };
    precomputedFrontmatter = buildNextFrontmatter(input, preOld, { nowIso, originVerified }).next;
  } else {
    checkArchiveTarget(host.indexDb, input, nowMs);
  }

  const effectiveFm = precomputedFrontmatter ?? input.frontmatter;
  if (!isMergeEntity && effectiveFm.sensitivity === 'L2') {
    involvesL2 = true;
    writeSealed = await host.vaultStore.prepareArchived({
      id: effectiveFm.id,
      version: effectiveFm.version,
      ...(effectiveFm.type === 'todo'
        ? { stub_title: effectiveFm.stub_title, tags: effectiveFm.tags ?? [] }
        : {}),
      body: effectiveBody,
      ext: effectiveFm.ext,
    });
  }

  const resolvedStage: EntryFrontmatter['stage'] =
    input.action === 'deprecate'
      ? 'deprecated'
      : input.action === 'freeze'
        ? 'frozen'
        : input.action === 'unfreeze'
          ? 'archived'
          : effectiveFm.stage;
  const requiresModeB = isModeBProposalAction(existingRow?.sensitivity, input.action, resolvedStage);

  return {
    prop,
    sealed,
    input,
    effectiveFm,
    effectiveBody,
    actorUserId,
    actorClientId,
    nowIso,
    nowMs,
    originVerified,
    isDecision,
    isTodoProposal,
    isMergeEntity,
    involvesL2,
    requiresModeB,
    targetSpace,
    writeSealed,
    precomputedFrontmatter,
    mergedSourceEntry,
    mergedSourceMeta,
    stampedObservationAncestorIds,
  };
}
