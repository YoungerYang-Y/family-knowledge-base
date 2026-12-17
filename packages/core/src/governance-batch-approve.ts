import {
  FkbError,
  type Audience,
  type ProposeApproveInput,
  type ProposeOutput,
} from '@fkb/schema';
import {
  ArchivePostCommitError,
  generateUlid,
  type ApprovalCleanupRow,
} from '@fkb/storage';
import {
  assertNotManagementRestricted,
  canArbitrateProposalSpace,
  canResidentReadL2Space,
  parseJsonStringArray,
  type AuthContext,
} from './authz.js';
import {
  buildStorageFailureFromProgress,
  runSingleApprovalCleanup,
  type ApprovalProgressReceipt,
} from './governance-approval-cleanup.js';
import { runBatchApprovalPreflight } from './governance-batch-preflight.js';
import type { GovernanceHost } from './governance-ops.js';
import { publishPreparedProposal } from './governance.js';

export * from './governance-approval-cleanup.js';

/**
 * 批量审批两阶段零 TOCTOU 发布内核（`propose(action: 'approve_proposals')`，v1.8 §3.3 / §3.3.2）。
 */
export async function executeApproveProposalsBatch(opts: {
  host: GovernanceHost;
  ctx: AuthContext;
  input: ProposeApproveInput;
  reqHash: string;
  enforceWriteQuota?: () => void;
}): Promise<ProposeOutput> {
  const { host, ctx, input, reqHash, enforceWriteQuota } = opts;
  const nowDate = host.currentTime();
  const nowIso = nowDate.toISOString();
  const allProposalIds = input.approvals.map((a) => a.proposal_id);

  // ==================== 阶段 1：前置门禁、零解密预检、拆封与内存预加密 ====================
  const { preparedList, batchInvolvesL2, verifiedModeB } = await runBatchApprovalPreflight({
    host,
    ctx,
    input,
    nowDate,
  });

  // 全部异步预检与模式 B 核验通过后，在首次业务写入前同步扣减一次日写配额
  enforceWriteQuota?.();

  // ==================== 阶段 2：零 await 同步复检、同事务消费 TOTP 与逐单发布 ====================
  const freshUser = host.controlDb.getUser(ctx.user.user_id);
  const freshCred = host.controlDb.getClientCredential(ctx.client.client_id);
  assertNotManagementRestricted(host.controlDb, freshUser);
  if (!freshCred || freshCred.revoked_at !== null || freshCred.user_id !== freshUser.user_id) {
    throw new FkbError('ERR_UNAUTHORIZED', 'Client credential revoked or invalid');
  }
  if (freshCred.can_arbitrate !== 1) {
    throw new FkbError('ERR_SPACE_FORBIDDEN', 'Client can_arbitrate permission was revoked');
  }
  if (batchInvolvesL2 && freshCred.can_read_l2 !== 1) {
    throw new FkbError('ERR_SPACE_FORBIDDEN', 'Client can_read_l2 permission was revoked');
  }
  if (verifiedModeB && freshUser.totp_binding_id !== verifiedModeB.bindingId) {
    throw new FkbError('ERR_MFA_INVALID', 'Personal TOTP binding changed', { reason: 'mfa_not_bound' });
  }
  if (batchInvolvesL2 && !host.keyring.isUnlocked) {
    throw new FkbError('ERR_VAULT_LOCKED', 'ERR_VAULT_LOCKED: Vault keyring is locked');
  }
  if (!host.indexDb.db.open) {
    throw new FkbError('ERR_STORAGE_FAILURE', 'ERR_ARCHIVE_RECOVERY_REQUIRED: index database closed');
  }

  // 基于最新 userRow 与 credRow 重构 freshCtx 消除异步窗口 TOCTOU
  const freshCtx: AuthContext = {
    user: {
      user_id: freshUser.user_id,
      display_name: freshUser.display_name,
      role: freshUser.role,
      allowed_workspaces: parseJsonStringArray(freshUser.allowed_workspaces_json),
      l2_arbiter_user_id: freshUser.l2_arbiter_user_id,
    },
    client: {
      client_id: freshCred.client_id,
      user_id: freshCred.user_id,
      label: freshCred.label,
      allowed_audiences: parseJsonStringArray(freshCred.allowed_audiences_json) as Audience[],
      workspace_whitelist: freshCred.workspace_whitelist_json
        ? parseJsonStringArray(freshCred.workspace_whitelist_json)
        : null,
      can_curate: freshCred.can_curate === 1,
      can_arbitrate: freshCred.can_arbitrate === 1,
      can_read_l2: freshCred.can_read_l2 === 1,
    },
  };

  for (const prepared of preparedList) {
    if (!canArbitrateProposalSpace(freshCtx, freshUser, prepared.targetSpace)) {
      throw new FkbError(
        'ERR_SPACE_FORBIDDEN',
        `Arbitration permission changed for proposal "${prepared.prop.proposal_id}"`,
      );
    }
    if (prepared.involvesL2 && !canResidentReadL2Space(freshCtx, freshUser, prepared.targetSpace)) {
      throw new FkbError(
        'ERR_SPACE_FORBIDDEN',
        `Resident L2 read permission changed for proposal "${prepared.prop.proposal_id}"`,
      );
    }
  }

  const batchId = `approve-batch-${generateUlid()}`;
  const results: ApprovalProgressReceipt['results'] = [];
  const rollbackProposalIds: string[] = [];
  let prevStoredReceiptJson: string | null = null;
  const totalCount = preparedList.length;

  const makeFinalReceipt = (
    curResults: ApprovalProgressReceipt['results'],
    curRollbacks: string[],
  ): ProposeOutput => ({
    status: 'GOVERNANCE_APPLIED',
    operation: 'approve_proposals',
    batch_id: batchId,
    rollback_proposal_ids: curRollbacks,
    results: curResults,
  });

  const makeProgressReceipt = (
    curResults: ApprovalProgressReceipt['results'],
    curRollbacks: string[],
  ): ApprovalProgressReceipt => ({
    status: 'APPROVAL_PROGRESS',
    batch_id: batchId,
    proposal_ids: allProposalIds,
    rollback_proposal_ids: curRollbacks,
    results: curResults,
  });

  for (let i = 0; i < totalCount; i++) {
    const prepared = preparedList[i]!;
    const isFirst = i === 0;
    const isLast = i === totalCount - 1;
    const eventId = generateUlid();
    const eventYm = nowIso.slice(0, 7);
    const isRollbackEligible =
      !prepared.isMergeEntity &&
      (prepared.prop.exception_type === 'QUOTA_CIRCUIT_BREAK' ||
        prepared.prop.exception_type === 'DRY_RUN_AUTO');
    const auditTargetIds = prepared.mergedSourceMeta
      ? [prepared.effectiveFm.id, prepared.mergedSourceMeta.id]
      : [prepared.effectiveFm.id];
    const needsScrub =
      prepared.effectiveFm.sensitivity === 'L2' || prepared.effectiveFm.stage === 'deleted' ? 1 : 0;

    let pendingNextReceiptJson = '';
    let pendingResultItem: ApprovalProgressReceipt['results'][number] | null = null;
    let pendingCleanupRow: Omit<ApprovalCleanupRow, 'completed_at'> | null = null;

    try {
      const published = publishPreparedProposal(host, prepared, {
        batchId: isRollbackEligible ? batchId : undefined,
        recheckCtx: freshCtx,
        finalizeExtra: (sha) => {
          if (isFirst && verifiedModeB) {
            const consumed = host.controlDb.auth.consumeTotpTimeStep(
              verifiedModeB.bindingId,
              verifiedModeB.timeStep,
              freshUser.user_id,
              'MCP_MFA',
              nowIso,
            );
            if (!consumed.ok) {
              throw new FkbError(
                'ERR_MFA_INVALID',
                'This TOTP time step has already been used; wait for the next 30s code',
                { reason: 'reused_step' },
              );
            }
          }

          if (isRollbackEligible) {
            host.controlDb.recordBatchCommit({
              commit_sha: sha,
              batch_id: batchId,
              entry_id: prepared.effectiveFm.id,
              previous_entry_id: prepared.input.target_id ?? null,
              client_id: freshCtx.client.client_id,
              committed_at: nowIso,
              commit_source: 'approve',
            });
          }

          const itemRes: ApprovalProgressReceipt['results'][number] = {
            proposal_id: prepared.prop.proposal_id,
            entry_id: prepared.effectiveFm.id,
            version: prepared.effectiveFm.version,
            git_commit_sha: sha,
            ...(prepared.mergedSourceMeta ? { merged_source: prepared.mergedSourceMeta } : {}),
          };
          pendingResultItem = itemRes;

          const nextResults = [...results, itemRes];
          const nextRollbacks = isRollbackEligible
            ? [...rollbackProposalIds, prepared.prop.proposal_id]
            : [...rollbackProposalIds];

          const cleanupRow: Omit<ApprovalCleanupRow, 'completed_at'> = {
            event_id: eventId,
            batch_id: batchId,
            proposal_id: prepared.prop.proposal_id,
            entry_id: prepared.effectiveFm.id,
            target_ids_json: JSON.stringify(auditTargetIds),
            actor_user_id: freshCtx.user.user_id,
            actor_client_id: freshCtx.client.client_id,
            commit_sha: sha,
            idem_key: input.idempotency_key,
            client_id: freshCtx.client.client_id,
            event_ym: eventYm,
            has_sealed_quarantine: prepared.sealed ? 1 : 0,
            needs_scrub: needsScrub,
            created_at: nowIso,
          };
          pendingCleanupRow = cleanupRow;
          host.controlDb.insertApprovalCleanup(cleanupRow);

          const nextReceiptObj = isLast
            ? makeFinalReceipt(nextResults, nextRollbacks)
            : makeProgressReceipt(nextResults, nextRollbacks);
          pendingNextReceiptJson = JSON.stringify(nextReceiptObj);

          if (isFirst) {
            host.controlDb.putIdempotency({
              idem_key: input.idempotency_key,
              client_id: freshCtx.client.client_id,
              tool_name: 'propose',
              req_hash: reqHash,
              response_json: pendingNextReceiptJson,
              created_at: nowIso,
            });
          } else {
            const updated = host.controlDb.updateIdempotencyIfMatch({
              idemKey: input.idempotency_key,
              clientId: freshCtx.client.client_id,
              reqHash,
              expectedPrevResponseJson: prevStoredReceiptJson!,
              nextResponseJson: pendingNextReceiptJson,
              createdAt: nowIso,
            });
            if (!updated) {
              throw new FkbError('ERR_STORAGE_FAILURE', 'Failed to advance idempotency batch progress');
            }
          }

          host.controlDb.setState('last_steward_sync_at', nowIso, nowIso);
        },
      });

      // 外层 controlDb 事务已确认提交成功
      results.push({
        proposal_id: prepared.prop.proposal_id,
        entry_id: published.entry_id,
        version: published.version,
        git_commit_sha: published.git_commit_sha,
        ...(published.merged_source ? { merged_source: published.merged_source } : {}),
      });
      if (isRollbackEligible) rollbackProposalIds.push(prepared.prop.proposal_id);
      prevStoredReceiptJson = pendingNextReceiptJson;

      if (isFirst && verifiedModeB) {
        host.controlDb.auth.clearAuthFailures({
          purpose: 'MCP_MFA',
          accountId: freshUser.user_id,
        });
      }

      // 提交后收尾：若失败，第 i 单已提交，必须计入 results 并抛 ERR_STORAGE_FAILURE
      try {
        runSingleApprovalCleanup(host, { ...pendingCleanupRow!, completed_at: null });
      } catch (cleanupErr) {
        const msg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        throw buildStorageFailureFromProgress({
          host,
          batchId,
          allProposalIds,
          results: [...results],
          rollbackProposalIds: [...rollbackProposalIds],
          commitState: results.length === totalCount ? 'complete' : 'partial',
          cleanupPending: true,
          causeMessage: `Post-commit cleanup failed after committing proposal "${prepared.prop.proposal_id}": ${msg}`,
        });
      }
    } catch (err) {
      if (err instanceof FkbError && err.code === 'ERR_STORAGE_FAILURE' && err.details?.['commit_state']) {
        throw err;
      }

      if (err instanceof ArchivePostCommitError) {
        // 控制库与 Git 已提交成功，仅提交后日志删除或索引擦除失败 -> 计入当前第 i 单
        const committedItem = pendingResultItem ?? {
          proposal_id: prepared.prop.proposal_id,
          entry_id: prepared.effectiveFm.id,
          version: prepared.effectiveFm.version,
          git_commit_sha: err.committedSha,
          ...(prepared.mergedSourceMeta ? { merged_source: prepared.mergedSourceMeta } : {}),
        };
        results.push(committedItem);
        if (isRollbackEligible) rollbackProposalIds.push(prepared.prop.proposal_id);
        if (isFirst && verifiedModeB) {
          host.controlDb.auth.clearAuthFailures({
            purpose: 'MCP_MFA',
            accountId: freshUser.user_id,
          });
        }
        throw buildStorageFailureFromProgress({
          host,
          batchId,
          allProposalIds,
          results: [...results],
          rollbackProposalIds: [...rollbackProposalIds],
          commitState: results.length === totalCount ? 'complete' : 'partial',
          cleanupPending: true,
          causeMessage: err.message,
        });
      }

      // 核对控制库是否实际已持久化当前单（处理提交结果不确定的边界）
      const storedAfterErr = host.controlDb.getIdempotency(
        input.idempotency_key,
        freshCtx.client.client_id,
      );
      if (storedAfterErr) {
        try {
          const parsedStored = JSON.parse(storedAfterErr.response_json) as
            | ApprovalProgressReceipt
            | Extract<ProposeOutput, { status: 'GOVERNANCE_APPLIED'; operation: 'approve_proposals' }>;
          if (
            parsedStored.status === 'APPROVAL_PROGRESS' ||
            (parsedStored.status === 'GOVERNANCE_APPLIED' &&
              parsedStored.operation === 'approve_proposals')
          ) {
            const confirmedResults = parsedStored.results;
            const confirmedRollbacks = parsedStored.rollback_proposal_ids;
            if (isFirst && verifiedModeB && confirmedResults.length > 0) {
              host.controlDb.auth.clearAuthFailures({
                purpose: 'MCP_MFA',
                accountId: freshUser.user_id,
              });
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            throw buildStorageFailureFromProgress({
              host,
              batchId: parsedStored.batch_id,
              allProposalIds,
              results: confirmedResults,
              rollbackProposalIds: confirmedRollbacks,
              commitState: confirmedResults.length === totalCount ? 'complete' : 'partial',
              cleanupPending: host.controlDb
                .listPendingApprovalCleanups()
                .some((c) => c.batch_id === parsedStored.batch_id),
              causeMessage: errMsg,
            });
          }
        } catch (parseOrThrowErr) {
          if (parseOrThrowErr instanceof FkbError) throw parseOrThrowErr;
        }
      }

      // 首单提交前若是纯业务 FkbError（例如 reused_step、409、423），直接透传业务错误码
      if (results.length === 0 && err instanceof FkbError && err.code !== 'ERR_STORAGE_FAILURE') {
        throw err;
      }

      const errMsg = err instanceof Error ? err.message : String(err);
      throw buildStorageFailureFromProgress({
        host,
        batchId: results.length > 0 ? batchId : undefined,
        allProposalIds,
        results: [...results],
        rollbackProposalIds: [...rollbackProposalIds],
        commitState: results.length === 0 ? 'none' : 'partial',
        cleanupPending:
          results.length > 0 &&
          host.controlDb.listPendingApprovalCleanups().some((c) => c.batch_id === batchId),
        causeMessage: errMsg,
      });
    }
  }

  return makeFinalReceipt(results, rollbackProposalIds);
}
