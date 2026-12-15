import { detectL3Violation, type VaultKeyring } from '@fkb/crypto';
import {
  FkbError,
  ProposeInputSchema,
  type Audience,
  type EntryFrontmatter,
  type ProposeInput,
  type ProposeOutput,
} from '@fkb/schema';
import {
  generateUlid,
  type ArchiveStores,
  type AuditStreamStore,
  type CaptureStreamStore,
  type ControlDatabase,
  type IndexDatabase,
  type VaultL2Store,
} from '@fkb/storage';
import {
  applyArchive,
  buildNextFrontmatter,
  checkArchiveTarget,
  rowToFrontmatter,
} from './archive.js';
import { canAccessSpace, type AuthContext } from './authz.js';
import { validateTicketForTargets } from './get-reader.js';
import { buildTodoL2ScanSurface } from './governance.js';
import { isSuspectedL2 } from './l2-detector.js';
import { verifyObservationProposal } from './observations.js';
import { evaluateProposalRoute, type ExistingEntrySnapshot } from './rules-engine.js';
import {
  extractTodoExt,
  validateAndNormalizeTodoSnapshot,
  validateTodoMetadataAndStage,
} from './todo-governance.js';
import { parseSchemaOrThrow } from './validation.js';

export interface ProposePipelineHost extends ArchiveStores {
  readonly controlDb: ControlDatabase;
  readonly indexDb: IndexDatabase;
  readonly vaultStore: VaultL2Store;
  readonly captureStore: CaptureStreamStore;
  readonly auditStore: AuditStreamStore;
  readonly keyring: VaultKeyring;
  readonly dryRun: boolean;
  currentTime(): Date;
}

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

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
]);

function collectStringsDeep(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringsDeep(item, out);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'idempotency_key' || key === 'ticket_id' || key === 'batch_id') continue;
      collectStringsDeep(v, out);
    }
  }
}

function collectRawProposalL3Surface(rawInput: unknown): string {
  const parts: string[] = [];
  collectStringsDeep(rawInput, parts);
  return parts.join('\n');
}

function buildAutoBatchId(clientId: string, now: Date): string {
  const iso = now.toISOString().slice(0, 13).replace(/[-:T]/g, '');
  return `batch-${iso}-${clientId}`;
}

function assertNoClientSelfFilledGovernanceFields(rawInput: unknown): void {
  if (!rawInput || typeof rawInput !== 'object') return;
  const top = rawInput as Record<string, unknown>;
  for (const key of FORBIDDEN_CLIENT_GOVERNANCE_KEYS) {
    if (top[key] !== undefined) {
      throw new FkbError('ERR_INVALID_ARGUMENT', `禁止客户端自填服务端治理字段 "${key}"`);
    }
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

function assertSpaceAccess(
  ctx: AuthContext,
  target: { audience: Audience; owner_id?: string; domain?: string },
): void {
  if (!canAccessSpace(ctx, target)) {
    throw new FkbError('ERR_SPACE_FORBIDDEN', 'Access denied for target space');
  }
}

/** 同步前置防线：原始载荷 L3 检测（INV-01）→ 禁止客户端自填治理字段 → Zod 契约校验 → 纵深 L3 复检。 */
export function validateProposeInput(rawInput: ProposeInput): ProposeInput {
  // INV-01 (§4.1.1): Sync L3 check on raw payload BEFORE field stripping, Zod parse, or any write/log
  const rawL3Violation = detectL3Violation(collectRawProposalL3Surface(rawInput));
  if (rawL3Violation) {
    throw new FkbError(
      'ERR_L3_RAW_FORBIDDEN',
      `Detected forbidden L3 sensitive pattern (${rawL3Violation}) in propose payload.`,
      { rule: rawL3Violation },
    );
  }

  // Reject client self-filling of server-governed fields BEFORE Zod strips unknown keys (M02 / v1.5)
  assertNoClientSelfFilledGovernanceFields(rawInput);
  const input = parseSchemaOrThrow(ProposeInputSchema, rawInput);

  // INV-01: Sync L3 check across parsed fields as defense-in-depth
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

/** 已通过前置校验与幂等归并的 `propose` 核心流转管线。 */
export async function executeValidatedPropose(
  host: ProposePipelineHost,
  ctx: AuthContext,
  input: ProposeInput,
  save: (result: ProposeOutput) => void,
): Promise<ProposeOutput> {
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
  const existingRow = checkArchiveTarget(host.indexDb, input, nowMs);
  let existingSnapshot: ExistingEntrySnapshot | null = null;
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

    if (existingRow.sensitivity === 'L2') {
      if (!ctx.client.can_curate || !input.ticket_id) {
        throw new FkbError(
          'ERR_L2_TICKET_REQUIRED',
          'Curating existing L2 entry requires a curate ticket',
        );
      }
      validateTicketForTargets(host, ctx, input.ticket_id, [existingRow.id], nowIso, 'curate');
    }
  }

  // v1.3 Observation validation & server-managed stamping
  let workingInput = input;
  let hasObservationConflict = false;
  const isTodoProposal =
    input.frontmatter.type === 'todo' || existingRow?.type === 'todo';

  if (isTodoProposal) {
    // §4.1.2: 校验不依赖旧密文的待办规则（保持 INV-02 锁态可写）
    validateTodoMetadataAndStage({
      input: workingInput,
      existingRow,
      indexDb: host.indexDb,
      nowMs,
    });
    // §4.1.3: 待办统一接入 isSuspectedL2；新旧任一触及 L2 时在生成摘要/选存储前统一升敏为 L2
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

  // 非旧 L2 待办（新建或旧 L1 待办）在入队/直通前执行完整依赖旧 ext 的校验，并生成单一发布快照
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
  });

  if (decision.kind === 'QUEUE') {
    const proposalId = generateUlid();
    const involvesL2 =
      workingInput.frontmatter.sensitivity === 'L2' || existingSnapshot?.sensitivity === 'L2';

    let payloadRef: string;
    if (involvesL2) {
      // INV-02 & INV-03: Encrypt L2 proposal payload to quarantine (works when LOCKED)
      payloadRef = await host.vaultStore.sealQuarantine(proposalId, {
        action: workingInput.action,
        target_id: workingInput.target_id,
        base_version: workingInput.base_version,
        frontmatter: workingInput.frontmatter,
        body: workingInput.body,
        change_summary: workingInput.change_summary,
        source_capture_ids: workingInput.source_capture_ids,
      });
    } else {
      payloadRef = JSON.stringify({
        action: workingInput.action,
        target_id: workingInput.target_id,
        base_version: workingInput.base_version,
        frontmatter: workingInput.frontmatter,
        body: workingInput.body,
        source_capture_ids: workingInput.source_capture_ids,
      });
    }

    const arbiterUserId =
      workingInput.frontmatter.audience === 'private' && workingInput.frontmatter.owner_id
        ? workingInput.frontmatter.owner_id
        : ctx.user.l2_arbiter_user_id;

    // §4.1.4: L2 待办审批摘要严禁复制原始 change_summary、标题、标签或业务扩展信息
    const safeSummaryLine =
      involvesL2 && workingInput.frontmatter.type === 'todo'
        ? `[L2 敏感待办] ${workingInput.action} (${workingInput.frontmatter.domain})`
        : workingInput.change_summary;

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
    });

    return {
      status: 'QUEUED',
      proposal_id: proposalId,
      exception_type: decision.exceptionType,
      message: decision.reason,
    };
  }

  const publishInput =
    normalizedTodoForAutoCommit !== undefined
      ? { ...workingInput, frontmatter: normalizedTodoForAutoCommit }
      : workingInput;
  const fm = publishInput.frontmatter;
  const response = (sha: string): ProposeOutput => ({
    status: 'COMMITTED',
    entry_id: fm.id,
    version: fm.version,
    git_commit_sha: sha,
    batch_id: batchId,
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
      if (ctx.client.can_curate) {
        host.controlDb.recordBatchCommit({
          commit_sha: sha,
          batch_id: batchId,
          entry_id: fm.id,
          previous_entry_id: publishInput.target_id ?? null,
          client_id: ctx.client.client_id,
          committed_at: nowIso,
        });
      }
      save(response(sha));
    },
    undefined,
    { nowIso, ...(precomputedFrontmatter ? { precomputedFrontmatter } : {}) },
  );
  return response(commitSha);
}
