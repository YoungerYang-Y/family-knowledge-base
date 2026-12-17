import {
  FkbError,
  type Audience,
  type EntryFrontmatter,
  type ProposeContentOutput,
  type ProposeInput,
} from '@fkb/schema';
import {
  generateUlid,
  type ProposalQueueRow,
} from '@fkb/storage';
import {
  applyArchive,
  buildNextFrontmatter,
  checkArchiveTarget,
  rowToFrontmatter,
} from './archive.js';
import {
  assertNotManagementRestricted,
  canResidentReadL2Space,
  type AuthContext,
} from './authz.js';
import { validateEntityMergeTargets } from './entity-merge.js';
import { validateTicketForTargets } from './get-reader.js';
import { buildTodoL2ScanSurface } from './governance.js';
import { isSuspectedL2 } from './l2-detector.js';
import { verifyObservationProposal } from './observations.js';
import {
  assertProposeSpaceAccess,
  buildAutoBatchId,
  validateReplacesProposal,
  type ProposePipelineHost,
} from './propose-validation.js';
import { evaluateProposalRoute, type ExistingEntrySnapshot } from './rules-engine.js';
import {
  extractTodoExt,
  validateAndNormalizeTodoSnapshot,
  validateTodoMetadataAndStage,
} from './todo-governance.js';

export * from './propose-validation.js';

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
const assertSpaceAccess = assertProposeSpaceAccess;

/** 已通过前置校验与幂等归并的 `propose` 内容流转管线。 */
export async function executeValidatedPropose(
  host: ProposePipelineHost,
  ctx: AuthContext,
  input: ProposeInput,
  save: (result: ProposeContentOutput) => void,
  opts?: { enforceWriteQuota?: () => void },
): Promise<ProposeContentOutput> {
  assertSpaceAccess(ctx, {
    audience: input.frontmatter.audience,
    owner_id: input.frontmatter.owner_id,
    domain: input.frontmatter.domain,
  });

  const sourceIds = [...new Set([...input.frontmatter.source.capture_ids, ...input.source_capture_ids])];
  if (sourceIds.length) {
    for (const source of host.indexDb.listCaptureSpacesByIds(sourceIds)) {
      assertSpaceAccess(ctx, { ...source, owner_id: source.owner_id ?? undefined });
    }
  }

  const nowDate = host.currentTime();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();

  let replacedOldProp: ProposalQueueRow | null = null;
  let forceSensitivityFuse = false;
  if (input.replaces_proposal_id) {
    const rep = validateReplacesProposal(host, ctx, input);
    replacedOldProp = rep.oldProp;
    forceSensitivityFuse = rep.forceSensitivityFuse;
  }

  let existingRow = null as ReturnType<typeof checkArchiveTarget>;
  let mergeSourceRow = null as ReturnType<typeof checkArchiveTarget>;
  if (input.action === 'merge_entity') {
    const merged = validateEntityMergeTargets(host.indexDb, ctx, input, nowMs);
    existingRow = merged.targetRow;
    mergeSourceRow = merged.sourceRow;
  } else {
    existingRow = checkArchiveTarget(host.indexDb, input, nowMs);
  }

  let existingSnapshot: ExistingEntrySnapshot | null = null;
  let usedResidentL2Stage = false;
  const residentL2StageTargets: string[] = [];

  if (existingRow) {
    assertSpaceAccess(ctx, {
      audience: existingRow.audience as Audience,
      owner_id: existingRow.owner_id ?? undefined,
      domain: existingRow.domain,
    });
    existingSnapshot = {
      id: existingRow.id,
      version: existingRow.version,
      stage: existingRow.stage as ExistingEntrySnapshot['stage'],
      sensitivity: existingRow.sensitivity as ExistingEntrySnapshot['sensitivity'],
      importance: existingRow.importance as ExistingEntrySnapshot['importance'],
      type: existingRow.type as ExistingEntrySnapshot['type'],
      ...(existingRow.knowledge_kind
        ? { knowledge_kind: existingRow.knowledge_kind as ExistingEntrySnapshot['knowledge_kind'] }
        : {}),
      created_by: existingRow.created_by,
      updated_by: existingRow.updated_by,
      is_redline: existingRow.is_redline === 1,
      is_calibration: existingRow.is_calibration === 1,
    };

    // 全类型既有 L2 禁降敏（早于待办自动升敏，v1.8 §3.3）
    if (
      (existingRow.sensitivity === 'L2' || mergeSourceRow?.sensitivity === 'L2') &&
      input.frontmatter.sensitivity !== 'L2'
    ) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '禁止将既有 L2 条目降敏为 L1 或 L3_POINTER');
    }

    if (existingRow.sensitivity === 'L2' || mergeSourceRow?.sensitivity === 'L2') {
      const requiredL2Ids = mergeSourceRow ? [existingRow.id, mergeSourceRow.id] : [existingRow.id];
      if (!input.ticket_id && ctx.client.can_read_l2 === true) {
        const userRow = host.controlDb.getUser(ctx.user.user_id);
        assertNotManagementRestricted(host.controlDb, userRow);
        const rowsToCheck = mergeSourceRow ? [existingRow, mergeSourceRow] : [existingRow];
        const allAllowed = rowsToCheck.every((r) =>
          canResidentReadL2Space(ctx, userRow, {
            audience: r.audience as Audience,
            owner_id: r.owner_id,
            domain: r.domain,
          }),
        );
        if (!allAllowed) {
          throw new FkbError(
            'ERR_L2_TICKET_REQUIRED',
            'Curating existing L2 entry outside resident read scope requires a curate ticket',
            { target_ids: requiredL2Ids },
          );
        }
        if (!host.keyring.isUnlocked) {
          throw new FkbError('ERR_VAULT_LOCKED', 'ERR_VAULT_LOCKED: Vault keyring is locked');
        }
        usedResidentL2Stage = true;
        residentL2StageTargets.push(...requiredL2Ids);
      } else {
        if (!ctx.client.can_curate || !input.ticket_id) {
          throw new FkbError(
            'ERR_L2_TICKET_REQUIRED',
            'Curating existing L2 entry requires a curate ticket',
            { target_ids: requiredL2Ids },
          );
        }
        validateTicketForTargets(host, ctx, input.ticket_id, requiredL2Ids, nowIso, 'curate');
      }
    }
  }

  let workingInput = input;
  let hasObservationConflict = false;
  const isTodoProposal = input.frontmatter.type === 'todo' || existingRow?.type === 'todo';

  if (isTodoProposal) {
    validateTodoMetadataAndStage({
      input: workingInput,
      existingRow,
      indexDb: host.indexDb,
      nowMs,
    });
    const todoL2Triggered =
      workingInput.frontmatter.sensitivity === 'L2' ||
      existingRow?.sensitivity === 'L2' ||
      isSuspectedL2(buildTodoL2ScanSurface(workingInput));
    if (todoL2Triggered && workingInput.frontmatter.sensitivity !== 'L2') {
      workingInput = {
        ...workingInput,
        frontmatter: {
          ...workingInput.frontmatter,
          sensitivity: 'L2',
        },
      };
    }
  }

  if (workingInput.frontmatter.knowledge_kind === 'observation') {
    if (!ctx.client.can_curate) {
      throw new FkbError(
        'ERR_SPACE_FORBIDDEN',
        'Only steward credentials (can_curate=true) may submit observations',
      );
    }
    const obsCheck = verifyObservationProposal(
      host.indexDb,
      host.captureStore,
      ctx,
      workingInput.frontmatter,
      nowMs,
      'propose',
    );
    hasObservationConflict = obsCheck.hasConflict;
    workingInput = {
      ...workingInput,
      frontmatter: {
        ...workingInput.frontmatter,
        confidence: 'inferred',
        derived_by: ctx.user.user_id,
        derived_at: nowIso,
        evidence: obsCheck.stampedEvidence,
      },
    };
  }

  let normalizedTodoForAutoCommit: EntryFrontmatter | undefined;
  if (isTodoProposal && (!existingRow || existingRow.sensitivity === 'L1')) {
    const oldFm = existingRow ? rowToFrontmatter(existingRow) : undefined;
    const oldExt = oldFm?.ext ? (extractTodoExt(oldFm.ext) ?? undefined) : undefined;
    const oldBody = existingRow ? (existingRow.body_plain ?? '') : undefined;
    const { normalizedFrontmatter } = validateAndNormalizeTodoSnapshot({
      input: workingInput,
      existingRow,
      oldFm,
      oldExt,
      oldBody,
      ctx,
      indexDb: host.indexDb,
      controlDb: host.controlDb,
      nowIso,
      nowMs,
    });
    normalizedTodoForAutoCommit = normalizedFrontmatter;
  }

  const batchId = workingInput.batch_id ?? buildAutoBatchId(ctx.client.client_id, nowDate);
  const since24hIso = new Date(nowMs - TWENTY_FOUR_HOURS_MS).toISOString();

  const stewardBatchCount = ctx.client.can_curate
    ? host.controlDb.listBatchCommits(batchId).filter((r) => r.reverted_at === null).length
    : 0;
  const steward24hCount = ctx.client.can_curate
    ? host.controlDb.countAutoCommitsSince(ctx.client.client_id, since24hIso)
    : 0;

  const decision = evaluateProposalRoute({
    ctx,
    action: workingInput.action,
    frontmatter: workingInput.frontmatter,
    existing: existingSnapshot,
    dryRun: host.dryRun,
    stewardBatchCount,
    steward24hCount,
    hasObservationConflict,
    forceSensitivityFuse,
  });

  // 全部业务预检通过后、首次磁盘或库写入前扣减一次日写配额（v1.8 §3.5）
  opts?.enforceWriteQuota?.();

  const refreshStewardHeartbeat = (): void => {
    if (ctx.client.can_curate || ctx.client.can_arbitrate) {
      host.controlDb.setState('last_steward_sync_at', nowIso, nowIso);
    }
  };

  if (decision.kind === 'QUEUE') {
    const proposalId = generateUlid();
    const involvesL2 =
      workingInput.frontmatter.sensitivity === 'L2' ||
      existingSnapshot?.sensitivity === 'L2' ||
      forceSensitivityFuse;

    const payloadObj = {
      action: workingInput.action,
      target_id: workingInput.target_id,
      base_version: workingInput.base_version,
      ...(workingInput.merge_source_id !== undefined
        ? { merge_source_id: workingInput.merge_source_id }
        : {}),
      ...(workingInput.merge_source_version !== undefined
        ? { merge_source_version: workingInput.merge_source_version }
        : {}),
      frontmatter: workingInput.frontmatter,
      body: workingInput.body,
      change_summary: workingInput.change_summary,
      source_capture_ids: workingInput.source_capture_ids,
    };

    let payloadRef: string;
    let wroteNewSealed = false;
    if (involvesL2) {
      payloadRef = await host.vaultStore.sealQuarantine(proposalId, payloadObj);
      wroteNewSealed = true;
    } else {
      payloadRef = JSON.stringify(payloadObj);
    }

    const arbiterUserId =
      workingInput.frontmatter.audience === 'private' && workingInput.frontmatter.owner_id
        ? workingInput.frontmatter.owner_id
        : ctx.user.l2_arbiter_user_id;

    const safeSummaryLine =
      involvesL2 && workingInput.frontmatter.type === 'todo'
        ? `[L2 敏感待办] ${workingInput.action} (${workingInput.frontmatter.domain})`
        : workingInput.change_summary;

    const queuedResp: ProposeContentOutput = {
      status: 'QUEUED',
      proposal_id: proposalId,
      exception_type: decision.exceptionType,
      message: decision.reason,
      ...(replacedOldProp ? { replaced_proposal_id: replacedOldProp.proposal_id } : {}),
    };

    try {
      const tx = host.controlDb.db.transaction(() => {
        host.controlDb.insertProposal({
          proposal_id: proposalId,
          proposer_user_id: ctx.user.user_id,
          proposer_client_id: ctx.client.client_id,
          exception_type: decision.exceptionType,
          target_entry_id: workingInput.target_id ?? workingInput.frontmatter.id,
          target_audience: workingInput.frontmatter.audience,
          target_owner_id: workingInput.frontmatter.owner_id ?? null,
          target_domain: workingInput.frontmatter.domain,
          base_version: workingInput.base_version ?? null,
          old_summary_line: existingSnapshot
            ? `${existingSnapshot.id} (v${existingSnapshot.version})`
            : null,
          new_summary_line: safeSummaryLine,
          source_line: `${ctx.user.user_id}/${ctx.client.client_id} (${workingInput.source_capture_ids.length} captures)`,
          payload_ref: payloadRef,
          arbiter_user_id: arbiterUserId,
          created_at: nowIso,
          proposed_action: workingInput.action,
        });

        if (replacedOldProp) {
          const ok = host.controlDb.resolveProposalStatusIfPending(
            replacedOldProp.proposal_id,
            'REJECTED',
            nowIso,
          );
          if (!ok) {
            throw new FkbError(
              'ERR_OPTIMISTIC_LOCK_CONFLICT',
              `Replaced proposal "${replacedOldProp.proposal_id}" is no longer PENDING`,
            );
          }
        }
        save(queuedResp);
        refreshStewardHeartbeat();
      });
      tx.immediate();
    } catch (err) {
      if (wroteNewSealed) {
        host.vaultStore.deleteQuarantine(proposalId);
      }
      throw err;
    }

    if (usedResidentL2Stage) {
      host.auditStore.append({
        timestamp: nowIso,
        actor_user_id: ctx.user.user_id,
        actor_client_id: ctx.client.client_id,
        action: 'STEWARD_L2_PROPOSE_STAGE',
        target_ids: residentL2StageTargets,
        result: `QUEUED:${proposalId}`,
      });
    }

    if (replacedOldProp) {
      if (replacedOldProp.payload_ref.endsWith('.sealed')) {
        host.vaultStore.deleteQuarantine(replacedOldProp.proposal_id);
      }
      if (replacedOldProp.target_entry_id) {
        host.sessionEcho.remove(replacedOldProp.target_entry_id);
      }
      host.auditStore.append({
        timestamp: nowIso,
        actor_user_id: ctx.user.user_id,
        actor_client_id: ctx.client.client_id,
        action: 'PROPOSAL_REPLACED',
        target_ids: [replacedOldProp.proposal_id, proposalId],
        result: `REPLACED:${replacedOldProp.proposal_id}->${proposalId}`,
      });
    }

    return queuedResp;
  }

  const publishInput =
    normalizedTodoForAutoCommit !== undefined
      ? { ...workingInput, frontmatter: normalizedTodoForAutoCommit }
      : workingInput;
  const fm = publishInput.frontmatter;
  const response = (sha: string): ProposeContentOutput => ({
    status: 'COMMITTED',
    entry_id: fm.id,
    version: fm.version,
    git_commit_sha: sha,
    batch_id: batchId,
    ...(replacedOldProp ? { replaced_proposal_id: replacedOldProp.proposal_id } : {}),
  });
  const precomputedFrontmatter =
    normalizedTodoForAutoCommit !== undefined
      ? buildNextFrontmatter(publishInput, existingRow, { nowIso }).next
      : undefined;
  const commitSha = applyArchive(
    host,
    publishInput,
    {
      message: `${publishInput.action}(${fm.domain}): ${publishInput.change_summary}`,
      actorUserId: ctx.user.user_id,
      actorClientId: ctx.client.client_id,
      batchId,
    },
    (sha) => {
      if (replacedOldProp) {
        const ok = host.controlDb.resolveProposalStatusIfPending(
          replacedOldProp.proposal_id,
          'REJECTED',
          nowIso,
        );
        if (!ok) {
          throw new FkbError(
            'ERR_OPTIMISTIC_LOCK_CONFLICT',
            `Replaced proposal "${replacedOldProp.proposal_id}" is no longer PENDING`,
          );
        }
      }
      if (ctx.client.can_curate) {
        host.controlDb.recordBatchCommit({
          commit_sha: sha,
          batch_id: batchId,
          entry_id: fm.id,
          previous_entry_id: publishInput.target_id ?? null,
          client_id: ctx.client.client_id,
          committed_at: nowIso,
          commit_source: 'auto',
        });
      }
      save(response(sha));
      refreshStewardHeartbeat();
    },
    undefined,
    { nowIso, ...(precomputedFrontmatter ? { precomputedFrontmatter } : {}) },
  );

  if (replacedOldProp) {
    if (replacedOldProp.payload_ref.endsWith('.sealed')) {
      host.vaultStore.deleteQuarantine(replacedOldProp.proposal_id);
    }
    if (replacedOldProp.target_entry_id) {
      host.sessionEcho.remove(replacedOldProp.target_entry_id);
    }
    host.auditStore.append({
      timestamp: nowIso,
      actor_user_id: ctx.user.user_id,
      actor_client_id: ctx.client.client_id,
      action: 'PROPOSAL_REPLACED',
      target_ids: [replacedOldProp.proposal_id, fm.id],
      result: `REPLACED:${replacedOldProp.proposal_id}->COMMITTED:${fm.id}`,
    });
  }

  return response(commitSha);
}
