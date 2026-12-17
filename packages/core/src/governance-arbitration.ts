import {
  FkbError,
  type Audience,
  type ProposeDecisionExecInput,
  type ProposeOutput,
  type ProposeRejectInput,
  type ProposeWithdrawInput,
} from '@fkb/schema';
import {
  isEffectiveAdminRow,
  type ProposalQueueRow,
} from '@fkb/storage';
import {
  assertNotManagementRestricted,
  canAccessSpace,
  canArbitrateProposalSpace,
  type AuthContext,
} from './authz.js';
import type { GovernanceHost } from './governance-ops.js';
import { updateAdoptedDecisionExecution } from './governance-ops.js';
import {
  isProposalCaptureFuseMeta,
  resolveTrustedProposalSpace,
} from './governance-queue-reader.js';

export * from './governance-request-access.js';

/** 撤回待审提案（`propose(action: 'withdraw')`，豁免日写配额）。 */
export function executeWithdrawProposals(
  host: GovernanceHost,
  ctx: AuthContext,
  input: ProposeWithdrawInput,
  save: (res: ProposeOutput) => void,
): ProposeOutput {
  const userRow = host.controlDb.getUser(ctx.user.user_id);
  const props: ProposalQueueRow[] = [];

  for (const pid of input.proposal_ids) {
    const prop = host.controlDb.getProposal(pid);
    if (!prop) {
      throw new FkbError('ERR_NOT_FOUND', `Proposal "${pid}" not found`);
    }
    const space = resolveTrustedProposalSpace(host.indexDb, prop);
    if (!space) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', `Cannot verify space for proposal "${pid}"`);
    }
    const isFuse = isProposalCaptureFuseMeta(prop);
    const isSelfSameClientNonFuse =
      prop.proposer_user_id === ctx.user.user_id &&
      prop.proposer_client_id === ctx.client.client_id &&
      !isFuse;

    if (isSelfSameClientNonFuse) {
      if (
        !canAccessSpace(ctx, {
          audience: space.audience,
          owner_id: space.owner_id ?? undefined,
          domain: space.domain,
        })
      ) {
        throw new FkbError('ERR_SPACE_FORBIDDEN', `No access to proposal "${pid}"`);
      }
    } else {
      assertNotManagementRestricted(host.controlDb, userRow);
      if (!canArbitrateProposalSpace(ctx, userRow, space)) {
        throw new FkbError(
          'ERR_SPACE_FORBIDDEN',
          `No arbitration permission to withdraw proposal "${pid}"`,
        );
      }
    }
    if (prop.status !== 'PENDING') {
      throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', `Proposal "${pid}" is no longer PENDING`);
    }
    props.push(prop);
  }

  const nowIso = host.currentTime().toISOString();
  const response: ProposeOutput = {
    status: 'GOVERNANCE_APPLIED',
    operation: 'withdraw',
    proposal_ids: input.proposal_ids,
    resolved_at: nowIso,
  };

  const tx = host.controlDb.db.transaction(() => {
    for (const prop of props) {
      const ok = host.controlDb.resolveProposalStatusIfPending(prop.proposal_id, 'REJECTED', nowIso);
      if (!ok) {
        throw new FkbError(
          'ERR_OPTIMISTIC_LOCK_CONFLICT',
          `Proposal "${prop.proposal_id}" is no longer PENDING`,
        );
      }
    }
    save(response);
    if (ctx.client.can_curate || ctx.client.can_arbitrate) {
      host.controlDb.setState('last_steward_sync_at', nowIso, nowIso);
    }
  });
  tx.immediate();

  for (const prop of props) {
    if (prop.payload_ref.endsWith('.sealed')) {
      host.vaultStore.deleteQuarantine(prop.proposal_id);
    }
    if (prop.target_entry_id) {
      host.sessionEcho.remove(prop.target_entry_id);
    }
    host.auditStore.append({
      timestamp: nowIso,
      actor_user_id: ctx.user.user_id,
      actor_client_id: ctx.client.client_id,
      action: 'PROPOSAL_WITHDRAWN',
      target_ids: [prop.target_entry_id ?? prop.proposal_id],
      result: `WITHDRAWN:${prop.proposal_id}`,
    });
  }

  return response;
}

/** 批量驳回待审提案（`propose(action: 'reject_proposals')`，免 TOTP，豁免日写配额，reason 公钥密封入审计）。 */
export async function executeRejectProposals(
  host: GovernanceHost,
  ctx: AuthContext,
  input: ProposeRejectInput,
  save: (res: ProposeOutput) => void,
): Promise<ProposeOutput> {
  const userRow = host.controlDb.getUser(ctx.user.user_id);
  assertNotManagementRestricted(host.controlDb, userRow);
  if (ctx.client.can_arbitrate !== true || !isEffectiveAdminRow(userRow)) {
    throw new FkbError('ERR_SPACE_FORBIDDEN', 'reject_proposals requires an effective admin with can_arbitrate=true');
  }

  const trimmedReason = input.reason?.trim();
  const sealedDetail =
    trimmedReason && trimmedReason.length > 0
      ? await host.keyring.sealToArmored(JSON.stringify({ reason: trimmedReason }))
      : undefined;

  const nowIso = host.currentTime().toISOString();
  const response: ProposeOutput = {
    status: 'GOVERNANCE_APPLIED',
    operation: 'reject_proposals',
    proposal_ids: input.proposal_ids,
    resolved_at: nowIso,
  };

  let resolvedProps: ProposalQueueRow[] = [];
  const tx = host.controlDb.db.transaction(() => {
    const freshUser = host.controlDb.getUser(ctx.user.user_id);
    assertNotManagementRestricted(host.controlDb, freshUser);
    if (ctx.client.can_arbitrate !== true || !isEffectiveAdminRow(freshUser)) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', 'reject_proposals permission revoked');
    }

    const batch: ProposalQueueRow[] = [];
    for (const pid of input.proposal_ids) {
      const prop = host.controlDb.getProposal(pid);
      if (!prop) {
        throw new FkbError('ERR_NOT_FOUND', `Proposal "${pid}" not found`);
      }
      const space = resolveTrustedProposalSpace(host.indexDb, prop);
      if (!space || !canArbitrateProposalSpace(ctx, freshUser, space)) {
        throw new FkbError('ERR_SPACE_FORBIDDEN', `No arbitration permission for proposal "${pid}"`);
      }
      if (prop.status !== 'PENDING') {
        throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', `Proposal "${pid}" is no longer PENDING`);
      }
      batch.push(prop);
    }

    for (const prop of batch) {
      const ok = host.controlDb.resolveProposalStatusIfPending(prop.proposal_id, 'REJECTED', nowIso);
      if (!ok) {
        throw new FkbError(
          'ERR_OPTIMISTIC_LOCK_CONFLICT',
          `Proposal "${prop.proposal_id}" is no longer PENDING`,
        );
      }
    }
    save(response);
    host.controlDb.setState('last_steward_sync_at', nowIso, nowIso);
    resolvedProps = batch;
  });
  tx.immediate();

  for (const prop of resolvedProps) {
    if (prop.payload_ref.endsWith('.sealed')) {
      host.vaultStore.deleteQuarantine(prop.proposal_id);
    }
    if (prop.target_entry_id) {
      host.sessionEcho.remove(prop.target_entry_id);
    }
    host.auditStore.append({
      timestamp: nowIso,
      actor_user_id: ctx.user.user_id,
      actor_client_id: ctx.client.client_id,
      action: 'PROPOSAL_REJECTED',
      target_ids: [prop.target_entry_id ?? prop.proposal_id],
      result: `REJECTED:${prop.proposal_id}`,
      ...(sealedDetail !== undefined ? { sealed_detail: sealedDetail } : {}),
    });
  }

  return response;
}

/** 登记已采纳决定的执行状态（`propose(action: 'update_decision_execution')`）。 */
export function executeUpdateDecisionExecution(
  host: GovernanceHost,
  ctx: AuthContext,
  input: ProposeDecisionExecInput,
  save: (res: ProposeOutput) => void,
  opts?: { enforceWriteQuota?: () => void },
): ProposeOutput {
  const userRow = host.controlDb.getUser(ctx.user.user_id);
  assertNotManagementRestricted(host.controlDb, userRow);
  if (ctx.client.can_arbitrate !== true || !isEffectiveAdminRow(userRow)) {
    throw new FkbError(
      'ERR_SPACE_FORBIDDEN',
      'update_decision_execution requires an effective admin with can_arbitrate=true',
    );
  }

  // 预检目标存在性与空间权限，确保配额仅在预检通过后扣减
  const entryRow = host.indexDb.getEntryMeta(input.target_id);
  if (!entryRow || entryRow.stage === 'deleted') {
    throw new FkbError('ERR_NOT_FOUND', `决定条目 ${input.target_id} 不存在`);
  }
  const space = {
    audience: entryRow.audience as Audience,
    owner_id: entryRow.owner_id,
    domain: entryRow.domain,
  };
  if (!canArbitrateProposalSpace(ctx, userRow, space)) {
    throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户或凭证无权更新该空间决定的执行进度');
  }
  if (entryRow.type !== 'decision') {
    throw new FkbError('ERR_INVALID_ARGUMENT', '仅 decision 类型条目支持更新执行状态');
  }

  opts?.enforceWriteQuota?.();

  const nowIso = host.currentTime().toISOString();
  let response: ProposeOutput | null = null;
  const updated = updateAdoptedDecisionExecution(
    host,
    {
      userId: ctx.user.user_id,
      verifiedSession: true,
      clientId: ctx.client.client_id,
      authCtx: ctx,
    },
    {
      entryId: input.target_id,
      executionStatus: input.execution_status,
      implementationEvidence: input.implementation_evidence,
      validationEvidence: input.validation_evidence,
      validationScope: input.validation_scope,
      finalize: () => {
        response = {
          status: 'GOVERNANCE_APPLIED',
          operation: 'update_decision_execution',
          entry_id: input.target_id,
          execution_status: input.execution_status,
          status_updated_at: nowIso,
        };
        save(response);
        host.controlDb.setState('last_steward_sync_at', nowIso, nowIso);
      },
    },
  );

  return (
    response ?? {
      status: 'GOVERNANCE_APPLIED',
      operation: 'update_decision_execution',
      entry_id: updated.entry_id,
      execution_status: updated.execution_status,
      status_updated_at: updated.status_updated_at ?? nowIso,
    }
  );
}
