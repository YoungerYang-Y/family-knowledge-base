import { detectL3InPayload, detectL3Violation, type VaultKeyring } from '@fkb/crypto';
import {
  FkbError,
  ProposeInputSchema,
  type Audience,
  type ProposeInput,
} from '@fkb/schema';
import {
  type ArchiveStores,
  type AuditStreamStore,
  type CaptureStreamStore,
  type ControlDatabase,
  type IndexDatabase,
  type ProposalQueueRow,
  type VaultL2Store,
} from '@fkb/storage';
import {
  assertNotManagementRestricted,
  canAccessSpace,
  canArbitrateProposalSpace,
  canResidentReadL2Space,
  type AuthContext,
} from './authz.js';
import { isProposalCaptureFuseMeta, resolveTrustedProposalSpace } from './governance-queue-reader.js';
import type { SessionEchoCache } from './session-echo.js';
import { parseSchemaOrThrow } from './validation.js';

export interface ProposePipelineHost extends ArchiveStores {
  readonly controlDb: ControlDatabase;
  readonly indexDb: IndexDatabase;
  readonly vaultStore: VaultL2Store;
  readonly captureStore: CaptureStreamStore;
  readonly auditStore: AuditStreamStore;
  readonly keyring: VaultKeyring;
  readonly sessionEcho: SessionEchoCache;
  readonly dryRun: boolean;
  currentTime(): Date;
}

const FORBIDDEN_CLIENT_GOVERNANCE_KEYS = new Set([
  'confirmed_by',
  'confirmed_at',
  'confirmed_revision',
  'execution_status',
  'implementation_evidence',
  'validation_evidence',
  'validation_scope',
  'derived_by',
  'derived_at',
  'proof_count',
  'origin_verified',
  'deprecated_at',
  'completed_at',
  'merged_into_id',
]);

const GOVERNANCE_ACTION_ONLY_KEYS = new Set([
  'proposal_ids',
  'approvals',
  'totp',
  'reason',
  'execution_status',
  'implementation_evidence',
  'validation_evidence',
  'validation_scope',
]);

export function buildAutoBatchId(clientId: string, now: Date): string {
  const iso = now.toISOString().slice(0, 13).replace(/[-:T]/g, '');
  return `batch-${iso}-${clientId}`;
}

export function assertNoClientSelfFilledGovernanceFields(rawInput: unknown): void {
  if (!rawInput || typeof rawInput !== 'object') return;
  const top = rawInput as Record<string, unknown>;
  for (const key of FORBIDDEN_CLIENT_GOVERNANCE_KEYS) {
    if (top[key] !== undefined) {
      throw new FkbError('ERR_INVALID_ARGUMENT', `禁止客户端自填服务端治理字段 "${key}"`);
    }
  }
  for (const key of GOVERNANCE_ACTION_ONLY_KEYS) {
    if (top[key] !== undefined) {
      throw new FkbError('ERR_INVALID_ARGUMENT', `内容提案禁止携带治理动作参数 "${key}"`);
    }
  }
  if (typeof top['batch_id'] === 'string' && top['batch_id'].startsWith('approve-batch-')) {
    throw new FkbError('ERR_INVALID_ARGUMENT', '禁止客户端自填服务端保留的 approve-batch- 批号前缀');
  }
  const fm = top['frontmatter'];
  if (fm && typeof fm === 'object') {
    const fmRec = fm as Record<string, unknown>;
    for (const key of FORBIDDEN_CLIENT_GOVERNANCE_KEYS) {
      if (fmRec[key] !== undefined) {
        throw new FkbError('ERR_INVALID_ARGUMENT', `禁止客户端自填服务端治理字段 "frontmatter.${key}"`);
      }
    }
    const ext = fmRec['ext'];
    if (ext && typeof ext === 'object') {
      const extRec = ext as Record<string, unknown>;
      for (const key of FORBIDDEN_CLIENT_GOVERNANCE_KEYS) {
        if (extRec[key] !== undefined) {
          throw new FkbError('ERR_INVALID_ARGUMENT', `禁止客户端自填服务端治理字段 "frontmatter.ext.${key}"`);
        }
      }
    }
    const evidence = fmRec['evidence'];
    if (Array.isArray(evidence)) {
      for (const item of evidence) {
        if (item && typeof item === 'object' && ('verified_sources' in item || 'ancestor_revisions' in item)) {
          throw new FkbError(
            'ERR_INVALID_ARGUMENT',
            '禁止客户端自填 evidence[].verified_sources 或 ancestor_revisions',
          );
        }
      }
    }
  }
}

export function assertProposeSpaceAccess(
  ctx: AuthContext,
  target: { audience: Audience; owner_id?: string; domain?: string },
): void {
  if (!canAccessSpace(ctx, target)) {
    throw new FkbError('ERR_SPACE_FORBIDDEN', 'Access denied for target space');
  }
}

/** 同步前置防线：原始载荷全字段 L3 检测（INV-01）→ 禁止客户端自填治理字段 → Zod 契约校验 → 纵深 L3 复检。 */
export function validateProposeInput(rawInput: unknown): ProposeInput {
  const rawL3Violation = detectL3InPayload(rawInput);
  if (rawL3Violation) {
    throw new FkbError(
      'ERR_L3_RAW_FORBIDDEN',
      `Detected forbidden L3 sensitive pattern (${rawL3Violation}) in propose payload.`,
      { rule: rawL3Violation },
    );
  }

  assertNoClientSelfFilledGovernanceFields(rawInput);
  const input = parseSchemaOrThrow(ProposeInputSchema, rawInput);

  const l3ScanSurface = [
    input.body,
    input.change_summary,
    input.frontmatter.stub_title,
    input.frontmatter.speaker_id ?? '',
    input.frontmatter.source.session_ref ?? '',
    input.frontmatter.redline_l1_summary ?? '',
    input.frontmatter.aliases.join(' '),
    (input.frontmatter.tags ?? []).join(' '),
    input.frontmatter.ext ? JSON.stringify(input.frontmatter.ext) : '',
  ].join('\n');
  const l3Violation = detectL3Violation(l3ScanSurface);
  if (l3Violation) {
    throw new FkbError(
      'ERR_L3_RAW_FORBIDDEN',
      `Detected forbidden L3 sensitive pattern (${l3Violation}) in propose payload.`,
      { rule: l3Violation },
    );
  }

  return input;
}

/** 校验 `replaces_proposal_id` 的存在性、归属/空间权限与 PENDING 状态（v1.8 §3.3）。 */
export function validateReplacesProposal(
  host: ProposePipelineHost,
  ctx: AuthContext,
  input: ProposeInput,
): { oldProp: ProposalQueueRow; forceSensitivityFuse: boolean } {
  const oldId = input.replaces_proposal_id!;
  const oldProp = host.controlDb.getProposal(oldId);
  if (!oldProp) {
    throw new FkbError('ERR_NOT_FOUND', `Replaced proposal "${oldId}" not found`);
  }

  const oldSpace = resolveTrustedProposalSpace(host.indexDb, oldProp);
  if (!oldSpace) {
    throw new FkbError('ERR_SPACE_FORBIDDEN', 'Cannot verify space of replaced proposal');
  }

  const isFuse = isProposalCaptureFuseMeta(oldProp);
  const isSelfNonFuse =
    oldProp.proposer_user_id === ctx.user.user_id &&
    oldProp.proposer_client_id === ctx.client.client_id &&
    !isFuse;
  const oldIsSealed = oldProp.payload_ref.endsWith('.sealed');

  if (isSelfNonFuse) {
    assertProposeSpaceAccess(ctx, {
      audience: oldSpace.audience,
      owner_id: oldSpace.owner_id ?? undefined,
      domain: oldSpace.domain,
    });
  } else {
    const userRow = host.controlDb.getUser(ctx.user.user_id);
    assertNotManagementRestricted(host.controlDb, userRow);
    if (!canArbitrateProposalSpace(ctx, userRow, oldSpace)) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', 'No arbitration permission to replace target proposal');
    }
    if (oldIsSealed) {
      if (!canResidentReadL2Space(ctx, userRow, oldSpace)) {
        throw new FkbError(
          'ERR_SPACE_FORBIDDEN',
          'Replacing a sealed L2 proposal requires resident L2 read permission in target space',
        );
      }
      if (!host.keyring.isUnlocked) {
        throw new FkbError('ERR_VAULT_LOCKED', 'ERR_VAULT_LOCKED: Vault keyring is locked');
      }
    }
  }

  // 禁止将旧单跨用户 private 空间替换
  if (
    oldSpace.audience === 'private' &&
    (input.frontmatter.audience !== 'private' ||
      (input.frontmatter.owner_id ?? null) !== (oldSpace.owner_id ?? null))
  ) {
    throw new FkbError('ERR_SPACE_FORBIDDEN', 'Cannot replace a private proposal across private boundaries');
  }
  if (
    input.frontmatter.audience === 'private' &&
    oldSpace.audience === 'private' &&
    (input.frontmatter.owner_id ?? null) !== (oldSpace.owner_id ?? null)
  ) {
    throw new FkbError('ERR_SPACE_FORBIDDEN', 'Cannot replace a proposal across different private owners');
  }

  if (oldProp.status !== 'PENDING') {
    throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', `Replaced proposal "${oldId}" is no longer PENDING`);
  }

  const forceSensitivityFuse = oldIsSealed && input.frontmatter.sensitivity !== 'L2';
  return { oldProp, forceSensitivityFuse };
}
