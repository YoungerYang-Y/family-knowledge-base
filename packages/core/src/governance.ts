import {
  DecisionGovernanceRecordSchema,
  FkbError,
  type DecisionGovernanceRecord,
} from '@fkb/schema';
import {
  computeEntryContentHash,
  type ProposalQueueRow,
} from '@fkb/storage';
import {
  applyArchive,
  buildNextFrontmatter,
  checkArchiveTarget,
  rowToFrontmatter,
} from './archive.js';
import {
  buildAdminUserAuthContext,
  canAccessSpace,
  canUserArbitrateSpace,
  type AuthContext,
} from './authz.js';
import { validateEntityMergeTargets } from './entity-merge.js';
import type { GovernanceActor, GovernanceHost } from './governance-ops.js';
import {
  prepareProposalForPublish,
  type PreparedProposalPublish,
  type PublishedProposalResult,
} from './governance-proposal-prepare.js';
import { resolveTrustedProposalSpace } from './governance-queue-reader.js';
import { verifyObservationProposal } from './observations.js';
import { extractTodoExt, validateAndNormalizeTodoSnapshot } from './todo-governance.js';

export * from './governance-ops.js';
export * from './governance-proposal-prepare.js';
export { resolveTrustedProposalSpace };

/**
 * Rejects a pending proposal with strict space arbitration and atomic single-resolution (P0-02).
 * Fails closed if target space cannot be verified; never mutates queue, quarantine file, or
 * session echo on denied/unauthorized calls.
 */
export function rejectQueuedProposal(
  host: GovernanceHost,
  proposalId: string,
  actor?: GovernanceActor,
): ProposalQueueRow {
  const prop = host.controlDb.getProposal(proposalId);
  if (!prop || prop.status !== 'PENDING') {
    throw new FkbError('ERR_NOT_FOUND', '提案不存在或已处理');
  }

  let actorUserId = prop.arbiter_user_id;
  let actorClientId = actor?.clientId ?? 'admin-ui';
  if (actor) {
    if (!actor.userId) {
      throw new FkbError('ERR_UNAUTHORIZED', '驳回提案需要已登录用户身份');
    }
    const actorUser = host.controlDb.getUser(actor.userId);
    if (!actorUser || actorUser.status !== 'ACTIVE') {
      throw new FkbError('ERR_UNAUTHORIZED', '当前会话用户不可用');
    }
    const targetSpace = resolveTrustedProposalSpace(host.indexDb, prop);
    if (!targetSpace) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', '无法核验提案所属空间，已默认拒绝驳回操作');
    }
    const effectiveCtx = actor.authCtx ?? buildAdminUserAuthContext(actorUser);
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
    actorUserId = actorUser.user_id;
    actorClientId = actor.clientId ?? 'admin-ui';
  }

  const now = host.currentTime().toISOString();
  const transitioned = host.controlDb.resolveProposalStatusIfPending(proposalId, 'REJECTED', now);
  if (!transitioned) {
    throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', '提案已处理');
  }

  if (prop.target_entry_id) {
    host.sessionEcho.remove(prop.target_entry_id);
  }
  if (prop.payload_ref.endsWith('.sealed')) {
    host.vaultStore.deleteQuarantine(proposalId);
  }
  host.auditStore.append({
    timestamp: now,
    actor_user_id: actorUserId,
    actor_client_id: actorClientId,
    action: 'PROPOSAL_REJECTED',
    target_ids: [prop.target_entry_id ?? proposalId],
    result: `REJECTED:${proposalId}`,
  });
  return { ...prop, status: 'REJECTED', resolved_at: now };
}

/**
 * 阶段 2（零 `await` 同步发布内核，v1.8 §3.3）：
 * 在所有异步拆封/加密完成后同步执行终审状态检查与 `applyArchive`，
 * 供单条 `:8788` 审批与批量 MCP `approve_proposals` 复用。
 */
export function publishPreparedProposal(
  host: GovernanceHost,
  prepared: PreparedProposalPublish,
  opts?: {
    batchId?: string;
    finalizeExtra?: (sha: string) => void;
    recheckCtx?: AuthContext | null;
  },
): PublishedProposalResult {
  const {
    prop,
    sealed,
    input,
    effectiveFm,
    actorUserId,
    actorClientId,
    nowIso,
    nowMs,
    originVerified,
    isDecision,
    isTodoProposal,
    isMergeEntity,
    involvesL2,
    writeSealed,
    precomputedFrontmatter,
    mergedSourceEntry,
    mergedSourceMeta,
  } = prepared;

  if (!host.indexDb.db.open) {
    throw new FkbError('ERR_STORAGE_FAILURE', 'ERR_ARCHIVE_RECOVERY_REQUIRED: index database closed');
  }
  if (host.controlDb.getProposal(prop.proposal_id)?.status !== 'PENDING') {
    throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', '提案已处理');
  }
  if ((sealed || involvesL2) && !host.keyring.isUnlocked) {
    throw new FkbError('ERR_VAULT_LOCKED', '密钥环已锁定');
  }

  if (isMergeEntity) {
    validateEntityMergeTargets(host.indexDb, opts?.recheckCtx ?? null, input, nowMs);
  } else {
    const preOld = checkArchiveTarget(host.indexDb, input, nowMs);
    if (input.frontmatter.knowledge_kind === 'observation') {
      verifyObservationProposal(
        host.indexDb,
        host.captureStore,
        opts?.recheckCtx ?? null,
        input.frontmatter,
        nowMs,
        'approve',
      );
    }
    if (isTodoProposal && preOld && preOld.sensitivity === 'L1') {
      const oldFm = rowToFrontmatter(preOld);
      validateAndNormalizeTodoSnapshot({
        input,
        existingRow: preOld,
        oldFm,
        oldExt: extractTodoExt(oldFm.ext) ?? undefined,
        oldBody: preOld.body_plain ?? '',
        ctx: opts?.recheckCtx ?? null,
        indexDb: host.indexDb,
        controlDb: host.controlDb,
        nowIso,
        nowMs,
      });
    }
  }

  const extraFiles: Array<{ relPath: string; content: string }> = [];
  let decisionGovRecord: DecisionGovernanceRecord | null = null;
  if (isDecision && input.action !== 'deprecate' && input.frontmatter.type === 'decision') {
    const preOld = checkArchiveTarget(host.indexDb, input, nowMs);
    const { next } = buildNextFrontmatter(input, preOld, { nowIso, originVerified });
    const contentHash = computeEntryContentHash(next, next.sensitivity === 'L2' ? '' : input.body);
    decisionGovRecord = DecisionGovernanceRecordSchema.parse({
      entry_id: next.id,
      revision: {
        entry_id: next.id,
        version: next.version,
        content_hash: contentHash,
      },
      confirmed_by: actorUserId,
      confirmed_at: nowIso,
      execution_status: 'unknown',
      implementation_evidence: [],
      validation_evidence: [],
    });
    extraFiles.push({
      relPath: `governance/decisions/${next.id}.json`,
      content: `${JSON.stringify(decisionGovRecord, null, 2)}\n`,
    });
  }

  const sha = applyArchive(
    host,
    input,
    {
      actorUserId,
      actorClientId,
      ...(opts?.batchId ? { batchId: opts.batchId } : {}),
      message: `approve(${effectiveFm.domain}): ${prop.new_summary_line}`,
    },
    (committedSha) => {
      if (!host.controlDb.resolveProposalStatusIfPending(prop.proposal_id, 'APPROVED', nowIso)) {
        throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', '提案已处理');
      }
      opts?.finalizeExtra?.(committedSha);
    },
    writeSealed,
    {
      nowIso,
      originVerified,
      ...(precomputedFrontmatter ? { precomputedFrontmatter } : {}),
      ...(mergedSourceEntry ? { mergedSourceEntry } : {}),
      extraFiles,
      afterIndexUpsert: () => {
        if (decisionGovRecord) {
          host.indexDb.upsertDecisionGovernance(decisionGovRecord);
        }
      },
    },
  );

  return {
    entry_id: effectiveFm.id,
    version: effectiveFm.version,
    git_commit_sha: sha,
    ...(mergedSourceMeta ? { merged_source: mergedSourceMeta } : {}),
  };
}

export async function approveQueuedProposal(
  host: GovernanceHost,
  proposalId: string,
  actor?: GovernanceActor,
  opts?: {
    beforeSyncPublish?: (prepared: PreparedProposalPublish) => void;
    finalizeExtra?: (prepared: PreparedProposalPublish, sha: string) => void;
    afterCommit?: (prepared: PreparedProposalPublish, result: PublishedProposalResult) => void;
  },
): Promise<string> {
  const prop = host.controlDb.getProposal(proposalId);
  if (!prop || prop.status !== 'PENDING') throw new FkbError('ERR_NOT_FOUND', '提案不存在或已处理');

  const prepared = await prepareProposalForPublish({ host, prop, actor });
  opts?.beforeSyncPublish?.(prepared);

  const actorUser = actor?.userId ? host.controlDb.getUser(actor.userId) : null;
  const recheckCtx = actor?.authCtx
    ? actor.authCtx
    : actorUser
      ? buildAdminUserAuthContext(actorUser)
      : null;

  const published = publishPreparedProposal(host, prepared, {
    recheckCtx,
    finalizeExtra: (sha) => opts?.finalizeExtra?.(prepared, sha),
  });
  opts?.afterCommit?.(prepared, published);

  host.sessionEcho.remove(published.entry_id);
  if (published.merged_source) {
    host.sessionEcho.remove(published.merged_source.id);
  }
  if (prepared.sealed) host.vaultStore.deleteQuarantine(proposalId);
  host.auditStore.append({
    timestamp: prepared.nowIso,
    actor_user_id: prepared.actorUserId,
    actor_client_id: prepared.actorClientId,
    action: 'PROPOSAL_APPROVED',
    target_ids: published.merged_source
      ? [published.entry_id, published.merged_source.id]
      : [published.entry_id],
    result: `OK:${proposalId}`,
  });
  return published.entry_id;
}
