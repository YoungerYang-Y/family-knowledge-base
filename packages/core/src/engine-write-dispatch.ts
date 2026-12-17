import {
  FkbError,
  ProposeApproveInputSchema,
  ProposeDecisionExecInputSchema,
  ProposeRejectInputSchema,
  ProposeWithdrawInputSchema,
  type Audience,
  type CaptureInput,
  type CaptureOutput,
  type ProposeContentOutput,
  type ProposeOutput,
  type ProposeToolInput,
} from '@fkb/schema';
import { generateUlid } from '@fkb/storage';
import { canAccessSpace, type AuthContext } from './authz.js';
import {
  executeRejectProposals,
  executeUpdateDecisionExecution,
  executeWithdrawProposals,
} from './governance-arbitration.js';
import { executeApproveProposalsBatch } from './governance-batch-approve.js';
import type { GovernanceHost } from './governance-ops.js';
import { isSuspectedL2 } from './l2-detector.js';
import {
  executeValidatedPropose,
  validateProposeInput,
  type ProposePipelineHost,
} from './propose-pipeline.js';
import { parseSchemaOrThrow } from './validation.js';

export interface EngineWriteDispatchOps {
  assertIndexAvailable(): void;
  runIdempotent<T>(
    clientId: string,
    toolName: string,
    idemKey: string,
    payload: unknown,
    fn: (save: (result: T) => void, reqHash: string) => Promise<T>,
  ): Promise<T>;
}

export type EngineWriteDispatchHost = GovernanceHost & ProposePipelineHost;

export function stripTotpField<T extends Record<string, unknown>>(obj: T): Omit<T, 'totp'> {
  const { totp: _totp, ...rest } = obj;
  return rest;
}

/** 已通过 Step 1 L3 校验与 Schema 解析的 `capture` 执行内核（含 L2 熔断隔离与 L1 流水入库）。 */
export async function executeCaptureAction(
  host: EngineWriteDispatchHost,
  ctx: AuthContext,
  input: CaptureInput,
  opts?: { enforceWriteQuota?: () => void },
): Promise<CaptureOutput> {
  const audience: Audience =
    input.audience ??
    (ctx.client.allowed_audiences.length === 1 && ctx.client.allowed_audiences[0] === 'workspace'
      ? 'workspace'
      : 'private');
  const ownerId = audience === 'private' ? ctx.user.user_id : undefined;

  if (!canAccessSpace(ctx, { audience, owner_id: ownerId, domain: input.domain })) {
    throw new FkbError('ERR_SPACE_FORBIDDEN', 'Access denied for target space');
  }

  // 业务预检完成后、首次写入前扣减一次日写配额（v1.8 §3.5）
  opts?.enforceWriteQuota?.();

  const nowIso = host.currentTime().toISOString();
  const captureId = generateUlid();

  if (isSuspectedL2(input.content, input.sensitivity_hint)) {
    const proposalId = generateUlid();
    const sealedPath = await host.vaultStore.sealQuarantine(proposalId, {
      capture_id: captureId,
      user_id: ctx.user.user_id,
      client_id: ctx.client.client_id,
      audience,
      owner_id: ownerId,
      domain: input.domain,
      kind: input.kind,
      content: input.content,
      recorded_at: nowIso,
      ...(input.occurred_at ? { occurred_at: input.occurred_at } : {}),
    });

    host.controlDb.insertProposal({
      proposal_id: proposalId,
      proposer_user_id: ctx.user.user_id,
      proposer_client_id: ctx.client.client_id,
      exception_type: 'SENSITIVITY_FUSE',
      target_entry_id: captureId,
      target_audience: audience,
      target_owner_id: ownerId ?? null,
      target_domain: input.domain,
      base_version: null,
      old_summary_line: null,
      new_summary_line: `[L2 熔断捕获] ${input.domain} (${input.kind})`,
      source_line: `${ctx.user.user_id}/${ctx.client.client_id} @ ${nowIso}`,
      payload_ref: sealedPath,
      arbiter_user_id: ctx.user.l2_arbiter_user_id,
      created_at: nowIso,
      proposed_action: 'capture_fuse',
    });

    host.sessionEcho.put(
      {
        capture_id: captureId,
        user_id: ctx.user.user_id,
        client_id: ctx.client.client_id,
        audience,
        domain: input.domain,
        content: input.content,
        recorded_at: nowIso,
      },
      host.currentTime().getTime(),
    );

    return {
      status: 'SEALED_PENDING_ARCHIVE',
      capture_id: captureId,
      message: '已按隐私保护级别加密暂存，归档入库后即可跨会话长期检索。',
    };
  }

  host.captureStore.appendCapture({
    id: captureId,
    recorded_at: nowIso,
    ...(input.occurred_at ? { occurred_at: input.occurred_at } : {}),
    user_id: ctx.user.user_id,
    client_id: ctx.client.client_id,
    audience,
    ...(ownerId ? { owner_id: ownerId } : {}),
    domain: input.domain,
    kind: input.kind,
    content: input.content,
  });

  host.indexDb.upsertCaptureRecent({
    id: captureId,
    user_id: ctx.user.user_id,
    client_id: ctx.client.client_id,
    audience,
    owner_id: ownerId ?? null,
    domain: input.domain,
    kind: input.kind,
    content_l1: input.content,
    recorded_at: nowIso,
    occurred_at: input.occurred_at ?? null,
    consolidated: 0,
  });

  if (ctx.client.can_curate || ctx.client.can_arbitrate) {
    host.controlDb.setState('last_steward_sync_at', nowIso, nowIso);
  }

  return {
    status: 'CAPTURED',
    capture_id: captureId,
    audience,
    recorded_at: nowIso,
  };
}

/** 已通过 Step 1 L3 校验的 `propose` 10 动作路由分发（4 类治理动作 + 6 类内容动作）。 */
export async function dispatchValidatedProposeAction(
  host: EngineWriteDispatchHost,
  ops: EngineWriteDispatchOps,
  ctx: AuthContext,
  rawInput: ProposeToolInput | Record<string, unknown>,
  opts?: { enforceWriteQuota?: () => void },
): Promise<ProposeOutput> {
  const rawAction =
    rawInput && typeof rawInput === 'object'
      ? (rawInput as { action?: unknown }).action
      : undefined;

  if (rawAction === 'withdraw') {
    const input = parseSchemaOrThrow(ProposeWithdrawInputSchema, rawInput);
    ops.assertIndexAvailable();
    return ops.runIdempotent<ProposeOutput>(
      ctx.client.client_id,
      'propose',
      input.idempotency_key,
      input,
      async (save) => executeWithdrawProposals(host, ctx, input, save),
    );
  }

  if (rawAction === 'reject_proposals') {
    const input = parseSchemaOrThrow(ProposeRejectInputSchema, rawInput);
    ops.assertIndexAvailable();
    return ops.runIdempotent<ProposeOutput>(
      ctx.client.client_id,
      'propose',
      input.idempotency_key,
      input,
      (save) => executeRejectProposals(host, ctx, input, save),
    );
  }

  if (rawAction === 'update_decision_execution') {
    const input = parseSchemaOrThrow(ProposeDecisionExecInputSchema, rawInput);
    ops.assertIndexAvailable();
    return ops.runIdempotent<ProposeOutput>(
      ctx.client.client_id,
      'propose',
      input.idempotency_key,
      input,
      async (save) => executeUpdateDecisionExecution(host, ctx, input, save, opts),
    );
  }

  if (rawAction === 'approve_proposals') {
    const input = parseSchemaOrThrow(ProposeApproveInputSchema, rawInput);
    ops.assertIndexAvailable();
    const canonicalPayload = stripTotpField(input as unknown as Record<string, unknown>);
    return ops.runIdempotent<ProposeOutput>(
      ctx.client.client_id,
      'propose',
      input.idempotency_key,
      canonicalPayload,
      (_save, reqHash) =>
        executeApproveProposalsBatch({
          host,
          ctx,
          input,
          reqHash,
          enforceWriteQuota: opts?.enforceWriteQuota,
        }),
    );
  }

  // 6 类内容动作
  const input = validateProposeInput(rawInput);
  ops.assertIndexAvailable();
  return ops.runIdempotent<ProposeContentOutput>(
    ctx.client.client_id,
    'propose',
    input.idempotency_key,
    input,
    (save) => executeValidatedPropose(host, ctx, input, save, opts),
  );
}
