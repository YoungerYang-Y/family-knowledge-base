import {
  FkbError,
  type Audience,
  type ProposeApproveInput,
} from '@fkb/schema';
import {
  hasConfirmedPersonalTotp,
  isEffectiveAdminRow,
  type ProposalQueueRow,
} from '@fkb/storage';
import {
  assertNotManagementRestricted,
  canAccessSpace,
  canResidentReadL2Space,
  canUserArbitrateSpace,
  type AuthContext,
} from './authz.js';
import { assertNoIntraBatchDependencyConflicts } from './governance-approval-cleanup.js';
import {
  verifyMcpModeBTotpNonConsuming,
  type VerifiedModeBTotp,
} from './governance-arbitration.js';
import type { GovernanceHost } from './governance-ops.js';
import { computeProposalReviewDigest } from './governance-proposal-preview.js';
import {
  isProposalCaptureFuseMeta,
  isProposalL2Meta,
  resolveTrustedProposalSpace,
} from './governance-queue-reader.js';
import {
  prepareProposalForPublish,
  type PreparedProposalPublish,
} from './governance.js';

export interface BatchApprovalPreflightResult {
  preparedList: PreparedProposalPublish[];
  batchInvolvesL2: boolean;
  verifiedModeB: VerifiedModeBTotp | null;
}

/**
 * 批量审批阶段 1（异步）：前置门禁、零解密预检、拆封与 digest 校验、批内依赖冲突检测、模式 B TOTP 非消费核验。
 * 任一失败整批原子拒止，无业务落盘、不消耗 TOTP 时间步。
 */
export async function runBatchApprovalPreflight(opts: {
  host: GovernanceHost;
  ctx: AuthContext;
  input: ProposeApproveInput;
  nowDate: Date;
}): Promise<BatchApprovalPreflightResult> {
  const { host, ctx, input, nowDate } = opts;
  const nowMs = nowDate.getTime();

  const userRow = host.controlDb.getUser(ctx.user.user_id);
  assertNotManagementRestricted(host.controlDb, userRow);
  if (
    ctx.client.can_arbitrate !== true ||
    userRow.role !== 'admin' ||
    userRow.status !== 'ACTIVE' ||
    userRow.web_state !== 'ACTIVE'
  ) {
    throw new FkbError(
      'ERR_SPACE_FORBIDDEN',
      'approve_proposals requires an active admin credential with can_arbitrate=true',
    );
  }

  const preChecked: Array<{
    prop: ProposalQueueRow;
    expectedDigest: string;
    space: { audience: Audience; owner_id?: string | null; domain: string };
    isL2Meta: boolean;
    metaModeB: boolean;
  }> = [];

  for (const item of input.approvals) {
    const prop = host.controlDb.getProposal(item.proposal_id);
    if (!prop) {
      throw new FkbError('ERR_NOT_FOUND', `Proposal "${item.proposal_id}" not found`);
    }
    const space = resolveTrustedProposalSpace(host.indexDb, prop);
    if (
      !space ||
      !canAccessSpace(ctx, {
        audience: space.audience,
        owner_id: space.owner_id ?? undefined,
        domain: space.domain,
      }) ||
      !canUserArbitrateSpace(userRow, space)
    ) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', `No arbitration permission for proposal "${prop.proposal_id}"`);
    }
    if (prop.status !== 'PENDING') {
      throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', `Proposal "${prop.proposal_id}" is no longer PENDING`);
    }
    if (isProposalCaptureFuseMeta(prop)) {
      throw new FkbError(
        'ERR_INVALID_ARGUMENT',
        `Capture-fuse proposal "${prop.proposal_id}" must be replaced via replaces_proposal_id before approval`,
      );
    }

    const existingTarget = prop.target_entry_id ? host.indexDb.getEntryMeta(prop.target_entry_id) : null;
    const isL2Meta = isProposalL2Meta(host.indexDb, prop);
    const metaModeB =
      existingTarget?.sensitivity === 'L2' &&
      (prop.proposed_action === 'deprecate' || prop.proposed_action === 'merge_entity');

    preChecked.push({
      prop,
      expectedDigest: item.review_digest,
      space,
      isL2Meta,
      metaModeB,
    });
  }

  // 在任何 L2 拆封前：若元数据可判模式 B，校验 can_read_l2 后紧接着验 hasConfirmedPersonalTotp（零解密立返 mfa_not_bound）
  const hasMetaModeB = preChecked.some((p) => p.metaModeB);
  const hasAnyL2Meta = preChecked.some((p) => p.isL2Meta);
  if (hasAnyL2Meta) {
    if (ctx.client.can_read_l2 !== true) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', 'Approving L2 proposals requires can_read_l2=true');
    }
    if (hasMetaModeB && !hasConfirmedPersonalTotp(userRow)) {
      throw new FkbError('ERR_MFA_INVALID', 'Personal TOTP MFA is not bound for this admin account', {
        reason: 'mfa_not_bound',
      });
    }
    for (const p of preChecked) {
      if (p.isL2Meta && !canResidentReadL2Space(ctx, userRow, p.space)) {
        throw new FkbError('ERR_SPACE_FORBIDDEN', `No resident L2 read right for proposal "${p.prop.proposal_id}"`);
      }
    }
    if (!host.keyring.isUnlocked) {
      throw new FkbError('ERR_VAULT_LOCKED', 'ERR_VAULT_LOCKED: Vault keyring must be unlocked to approve L2 proposals');
    }
  } else if (!isEffectiveAdminRow(userRow)) {
    throw new FkbError('ERR_SPACE_FORBIDDEN', 'approve_proposals requires an effective admin');
  }

  // 逐条拆封、重算 review_digest 并完成 prepareProposalForPublish
  const preparedList: PreparedProposalPublish[] = [];
  for (const entry of preChecked) {
    const { prop, expectedDigest } = entry;
    const sealed = prop.payload_ref.endsWith('.sealed');
    if (sealed && !host.keyring.isUnlocked) {
      throw new FkbError('ERR_VAULT_LOCKED', 'ERR_VAULT_LOCKED: Vault keyring is locked');
    }
    const rawUtf8 = sealed
      ? await host.vaultStore.unsealQuarantineRaw(prop.proposal_id)
      : prop.payload_ref;

    let parsedObj: Record<string, unknown>;
    try {
      parsedObj = JSON.parse(rawUtf8) as Record<string, unknown>;
    } catch {
      throw new FkbError('ERR_INVALID_ARGUMENT', `Proposal "${prop.proposal_id}" payload is invalid JSON`);
    }
    if (!parsedObj['frontmatter'] && typeof parsedObj['capture_id'] === 'string') {
      throw new FkbError(
        'ERR_INVALID_ARGUMENT',
        `Capture-fuse proposal "${prop.proposal_id}" cannot be approved directly`,
      );
    }

    const actualDigest = computeProposalReviewDigest(
      prop.proposal_id,
      prop.status,
      prop.base_version,
      rawUtf8,
    );
    if (actualDigest !== expectedDigest) {
      throw new FkbError(
        'ERR_INVALID_ARGUMENT',
        `review_digest mismatch for proposal "${prop.proposal_id}"; preview again before approving`,
        { proposal_id: prop.proposal_id },
      );
    }

    const prepared = await prepareProposalForPublish({
      host,
      prop,
      actor: {
        userId: ctx.user.user_id,
        verifiedSession: true,
        clientId: ctx.client.client_id,
        authCtx: ctx,
      },
      rawPayloadUtf8: rawUtf8,
      nowDate,
    });

    // 若拆封后发现该单涉及 L2（含历史 NULL 或 merge_entity L2 源），再次严格校验常驻读权与解锁态
    if (prepared.involvesL2) {
      if (!canResidentReadL2Space(ctx, userRow, prepared.targetSpace)) {
        throw new FkbError('ERR_SPACE_FORBIDDEN', `No resident L2 read right for proposal "${prop.proposal_id}"`);
      }
      if (!host.keyring.isUnlocked) {
        throw new FkbError('ERR_VAULT_LOCKED', 'ERR_VAULT_LOCKED: Vault keyring is locked');
      }
    }
    preparedList.push(prepared);
  }

  // 批内直接与传递依赖冲突检测
  assertNoIntraBatchDependencyConflicts(preparedList);

  const batchRequiresModeB = preparedList.some((p) => p.requiresModeB);
  const batchInvolvesL2 = preparedList.some((p) => p.involvesL2);

  let verifiedModeB: VerifiedModeBTotp | null = null;
  if (batchRequiresModeB) {
    verifiedModeB = verifyMcpModeBTotpNonConsuming(host, userRow, input.totp, nowMs);
  }

  return { preparedList, batchInvolvesL2, verifiedModeB };
}
