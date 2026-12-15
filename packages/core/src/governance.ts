import { detectL3Violation, type VaultKeyring } from '@fkb/crypto';
import {
  DecisionGovernanceRecordSchema,
  DomainPackRuleSchema,
  ExecutionStatusEnum,
  FkbError,
  RevisionRefSchema,
  TodoExtSchema,
  ValidationScopeSchema,
  type Audience,
  type DecisionGovernanceRecord,
  type DomainPackRule,
  type EntryFrontmatter,
  type ExecutionStatus,
  type ProposeInput,
  type RevisionRef,
  type TodoExt,
  type ValidationScope,
} from '@fkb/schema';
import {
  computeEntryContentHash,
  publishArchive,
  type AuditStreamStore,
  type CaptureStreamStore,
  type ControlDatabase,
  type FkbDataPaths,
  type GitArchiveRepo,
  type IndexDatabase,
  type ProposalQueueRow,
  type RebuildIndexResult,
  type RevertBatchResult,
  type SealedArchivedL2Payload,
  type VaultL2Store,
} from '@fkb/storage';
import {
  applyArchive,
  buildNextFrontmatter,
  checkArchiveTarget,
  parseQueuedChange,
  rowToFrontmatter,
} from './archive.js';
import { buildAdminUserAuthContext, canUserArbitrateSpace } from './authz.js';
import { isSuspectedL2 } from './l2-detector.js';
import { verifyObservationProposal } from './observations.js';
import type { SessionEchoCache } from './session-echo.js';
import { isEvidenceRefVerifiableForCaller } from './temporal.js';
import { extractTodoExt, validateAndNormalizeTodoSnapshot } from './todo-governance.js';
import { parseSchemaOrThrow } from './validation.js';

export interface GovernanceActor {
  userId: string;
  verifiedSession: boolean;
}

export interface UpdateDecisionExecutionInput {
  entryId: string;
  executionStatus: ExecutionStatus;
  implementationEvidence?: RevisionRef[];
  validationEvidence?: RevisionRef[];
  validationScope?: ValidationScope;
}

export interface GovernanceHost {
  readonly paths: FkbDataPaths;
  readonly controlDb: ControlDatabase;
  indexDb: IndexDatabase;
  readonly gitRepo: GitArchiveRepo;
  readonly vaultStore: VaultL2Store;
  readonly captureStore: CaptureStreamStore;
  readonly auditStore: AuditStreamStore;
  readonly keyring: VaultKeyring;
  readonly sessionEcho: SessionEchoCache;
  currentTime(): Date;
  reconcileIndex(): RebuildIndexResult;
}

/** 构造待办提案的 L2 敏感检测文本面（覆盖标题、正文、摘要、标签、别名与阻塞原因） */
export function buildTodoL2ScanSurface(input: ProposeInput): string {
  const fm = input.frontmatter;
  const rawBlocked =
    fm.ext && typeof fm.ext === 'object' && typeof (fm.ext as Record<string, unknown>)['blocked_reason'] === 'string'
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

/**
 * Resolves a proposal's target space strictly from desensitized server-persisted metadata
 * (or unsealed JSON / existing target entry for legacy rows). Returns null if unverifiable
 * so callers fail closed without mutating sealed proposals (P0-02).
 */
export function resolveTrustedProposalSpace(
  indexDb: IndexDatabase,
  prop: ProposalQueueRow,
): { audience: Audience; owner_id?: string | null; domain: string } | null {
  if (prop.target_audience && prop.target_domain) {
    if (prop.target_audience === 'private' && !prop.target_owner_id) {
      return null;
    }
    return {
      audience: prop.target_audience,
      owner_id: prop.target_owner_id ?? null,
      domain: prop.target_domain,
    };
  }
  if (!prop.payload_ref.endsWith('.sealed')) {
    try {
      const parsed = JSON.parse(prop.payload_ref) as {
        frontmatter?: { audience?: Audience; owner_id?: string; domain?: string };
      };
      const fm = parsed.frontmatter;
      if (fm?.audience && fm.domain) {
        if (fm.audience === 'private' && !fm.owner_id) return null;
        return { audience: fm.audience, owner_id: fm.owner_id ?? null, domain: fm.domain };
      }
    } catch {
      return null;
    }
  }
  if (prop.target_entry_id) {
    const existing = indexDb.getEntryMeta(prop.target_entry_id);
    if (existing) {
      if (existing.audience === 'private' && !existing.owner_id) return null;
      return {
        audience: existing.audience as Audience,
        owner_id: existing.owner_id,
        domain: existing.domain,
      };
    }
  }
  return null;
}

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
    if (!canUserArbitrateSpace(actorUser, targetSpace)) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户无权裁决目标空间的提案');
    }
    actorUserId = actorUser.user_id;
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
    actor_client_id: 'admin-ui',
    action: 'PROPOSAL_REJECTED',
    target_ids: [prop.target_entry_id ?? proposalId],
    result: `REJECTED:${proposalId}`,
  });
  return { ...prop, status: 'REJECTED', resolved_at: now };
}

export async function approveQueuedProposal(
  host: GovernanceHost,
  proposalId: string,
  actor?: GovernanceActor,
): Promise<string> {
  const prop = host.controlDb.getProposal(proposalId);
  if (!prop || prop.status !== 'PENDING') throw new FkbError('ERR_NOT_FOUND', '提案不存在或已处理');
  const sealed = prop.payload_ref.endsWith('.sealed');

  // Pre-unseal authorization check using server-persisted desensitized space metadata (P0-02)
  if (actor?.userId) {
    const preActorUser = host.controlDb.getUser(actor.userId);
    if (!preActorUser || preActorUser.status !== 'ACTIVE') {
      throw new FkbError('ERR_UNAUTHORIZED', '当前会话用户不可用');
    }
    const preSpace = resolveTrustedProposalSpace(host.indexDb, prop);
    if (preSpace && !canUserArbitrateSpace(preActorUser, preSpace)) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户无权裁决目标空间的提案');
    }
  }

  if (sealed && !host.keyring.isUnlocked) throw new FkbError('ERR_VAULT_LOCKED', '批准前请先解锁');
  const payload = sealed
    ? await host.vaultStore.unsealQuarantine<Record<string, unknown>>(proposalId)
    : (JSON.parse(prop.payload_ref) as Record<string, unknown>);
  let input = parseQueuedChange(prop, payload);
  const fm = input.frontmatter;
  const nowDate = host.currentTime();
  const now = nowDate.toISOString();
  const nowMs = nowDate.getTime();
  const existingRow = input.target_id ? host.indexDb.getEntryMeta(input.target_id) : null;
  const isDecision = fm.type === 'decision' || existingRow?.type === 'decision';

  // Decision confirmation requires verified user_id-bound session + space arbitration right (M02)
  if (isDecision) {
    if (!actor || !actor.verifiedSession || !actor.userId) {
      throw new FkbError(
        'ERR_UNAUTHORIZED',
        '采纳或修改决定须由已登录绑定 user_id 的管理面会话本人确认',
      );
    }
    const actorUser = host.controlDb.getUser(actor.userId);
    if (
      !actorUser ||
      !canUserArbitrateSpace(actorUser, {
        audience: fm.audience,
        owner_id: fm.owner_id,
        domain: fm.domain,
      })
    ) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户无权裁决目标空间的决定');
    }
  } else if (actor?.userId) {
    const actorUser = host.controlDb.getUser(actor.userId);
    if (!actorUser || actorUser.status !== 'ACTIVE') {
      throw new FkbError('ERR_UNAUTHORIZED', '当前会话用户不可用');
    }
    if (
      !canUserArbitrateSpace(actorUser, {
        audience: fm.audience,
        owner_id: fm.owner_id,
        domain: fm.domain,
      })
    ) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户无权裁决目标空间的提案');
    }
  }

  // Re-verify observation evidence freshness before publishing (v1.3)
  if (fm.knowledge_kind === 'observation') {
    const obsCheck = verifyObservationProposal(
      host.indexDb,
      host.captureStore,
      null,
      fm,
      nowMs,
      'approve',
    );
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
  const originVerified =
    input.frontmatter.knowledge_kind !== 'observation' &&
    input.frontmatter.confidence === 'verified' &&
    input.frontmatter.knowledge_kind !== 'suggestion' &&
    input.frontmatter.knowledge_kind !== 'reference';

  const isTodoProposal = fm.type === 'todo' || existingRow?.type === 'todo';
  let precomputedTodoFm: EntryFrontmatter | undefined;
  if (isTodoProposal) {
    // 先检查归档目标与版本号，版本过期立返 409 并保留待审提案
    const preOld = checkArchiveTarget(host.indexDb, input, nowMs);
    // 防止任何待办在批准路径降敏为 L1
    if (preOld?.sensitivity === 'L2' || isSuspectedL2(buildTodoL2ScanSurface(input))) {
      input = {
        ...input,
        frontmatter: {
          ...input.frontmatter,
          sensitivity: 'L2',
        },
      };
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

    const actorUserRow = host.controlDb.getUser(actorUserId);
    const approveAuthCtx = actorUserRow ? buildAdminUserAuthContext(actorUserRow) : null;

    // §3.2.4 & §4.1.5: 在 prepareArchived 之前完成全部校验并生成唯一最终快照
    const { normalizedFrontmatter } = validateAndNormalizeTodoSnapshot({
      input,
      existingRow: preOld,
      oldFm,
      oldExt,
      oldBody,
      ctx: approveAuthCtx,
      indexDb: host.indexDb,
      controlDb: host.controlDb,
      nowIso: now,
      nowMs,
    });
    input = { ...input, frontmatter: normalizedFrontmatter };
    precomputedTodoFm = buildNextFrontmatter(input, preOld, { nowIso: now, originVerified }).next;
  }

  const effectiveFm = precomputedTodoFm ?? input.frontmatter;
  const writeSealed =
    effectiveFm.sensitivity === 'L2'
      ? await host.vaultStore.prepareArchived({
          id: effectiveFm.id,
          version: effectiveFm.version,
          ...(effectiveFm.type === 'todo'
            ? { stub_title: effectiveFm.stub_title, tags: effectiveFm.tags ?? [] }
            : {}),
          body: input.body,
          ext: effectiveFm.ext,
        })
      : undefined;

  // 解密或加密期间可能有其他裁决或目标版本变更；复查后直到状态更新都不让出执行权。
  if (host.controlDb.getProposal(proposalId)?.status !== 'PENDING') {
    throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', '提案已处理');
  }
  if (sealed && !host.keyring.isUnlocked) throw new FkbError('ERR_VAULT_LOCKED', '密钥环已锁定');
  if (isTodoProposal) {
    checkArchiveTarget(host.indexDb, input, nowMs);
  }

  const extraFiles: Array<{ relPath: string; content: string }> = [];
  let decisionGovRecord: DecisionGovernanceRecord | null = null;
  if (isDecision && input.action !== 'deprecate' && input.frontmatter.type === 'decision') {
    const preOld = checkArchiveTarget(host.indexDb, input, nowMs);
    const { next } = buildNextFrontmatter(input, preOld, { nowIso: now, originVerified });
    const contentHash = computeEntryContentHash(next, next.sensitivity === 'L2' ? '' : input.body);
    decisionGovRecord = DecisionGovernanceRecordSchema.parse({
      entry_id: next.id,
      revision: {
        entry_id: next.id,
        version: next.version,
        content_hash: contentHash,
      },
      confirmed_by: actorUserId,
      confirmed_at: now,
      execution_status: 'unknown',
      implementation_evidence: [],
      validation_evidence: [],
    });
    extraFiles.push({
      relPath: `governance/decisions/${next.id}.json`,
      content: `${JSON.stringify(decisionGovRecord, null, 2)}\n`,
    });
  }

  applyArchive(
    host,
    input,
    {
      actorUserId,
      actorClientId: 'admin-ui',
      message: `approve(${effectiveFm.domain}): ${prop.new_summary_line}`,
    },
    () => {
      if (!host.controlDb.resolveProposalStatusIfPending(proposalId, 'APPROVED', now)) {
        throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', '提案已处理');
      }
    },
    writeSealed,
    {
      nowIso: now,
      originVerified,
      ...(precomputedTodoFm ? { precomputedFrontmatter: precomputedTodoFm } : {}),
      extraFiles,
      afterIndexUpsert: () => {
        if (decisionGovRecord) {
          host.indexDb.upsertDecisionGovernance(decisionGovRecord);
        }
      },
    },
  );
  host.sessionEcho.remove(effectiveFm.id);
  if (sealed) host.vaultStore.deleteQuarantine(proposalId);
  host.auditStore.append({
    timestamp: now,
    actor_user_id: actorUserId,
    actor_client_id: 'admin-ui',
    action: 'PROPOSAL_APPROVED',
    target_ids: [effectiveFm.id],
    result: `OK:${proposalId}`,
  });
  return effectiveFm.id;
}

/**
 * Updates execution status and implementation/validation evidence for an adopted decision.
 * Writes ONLY `repo/governance/decisions/{entryId}.json` without modifying the decision's
 * Markdown file or version (M03, INV-10).
 */
export function updateAdoptedDecisionExecution(
  host: GovernanceHost,
  actor: GovernanceActor,
  opts: UpdateDecisionExecutionInput,
): DecisionGovernanceRecord {
  if (!actor.verifiedSession || !actor.userId) {
    throw new FkbError('ERR_UNAUTHORIZED', '更新决定执行状态须登录绑定 user_id 的管理面会话');
  }
  const status = parseSchemaOrThrow(ExecutionStatusEnum, opts.executionStatus);
  const implRefs = (opts.implementationEvidence ?? []).map((r) =>
    parseSchemaOrThrow(RevisionRefSchema, r),
  );
  const valRefs = (opts.validationEvidence ?? []).map((r) =>
    parseSchemaOrThrow(RevisionRefSchema, r),
  );
  const scope =
    opts.validationScope !== undefined
      ? parseSchemaOrThrow(ValidationScopeSchema, opts.validationScope)
      : undefined;

  // INV-01: L3 check on validationScope before any disk/SQLite/log write
  if (scope) {
    const l3 = detectL3Violation(`${scope.environment}\n${scope.coverage}`);
    if (l3) {
      throw new FkbError('ERR_L3_RAW_FORBIDDEN', `validation_scope 触发 L3 规则 (${l3})`);
    }
  }

  const actorUser = host.controlDb.getUser(actor.userId);
  if (!actorUser || actorUser.status !== 'ACTIVE') {
    throw new FkbError('ERR_UNAUTHORIZED', '当前会话用户不可用');
  }

  const entryRow = host.indexDb.getEntryMeta(opts.entryId);
  if (!entryRow || entryRow.stage === 'deleted') {
    throw new FkbError('ERR_NOT_FOUND', `决定条目 ${opts.entryId} 不存在`);
  }
  if (entryRow.type !== 'decision') {
    throw new FkbError('ERR_INVALID_ARGUMENT', '仅 decision 类型条目支持更新执行状态');
  }
  if (
    !canUserArbitrateSpace(actorUser, {
      audience: entryRow.audience as Audience,
      owner_id: entryRow.owner_id,
      domain: entryRow.domain,
    })
  ) {
    throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户无权更新该空间决定的执行进度');
  }

  const nowDate = host.currentTime();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();
  const fm = rowToFrontmatter(entryRow);
  const contentHash = entryRow.content_hash || computeEntryContentHash(fm, entryRow.body_plain ?? '');
  const existingGov = host.indexDb.getDecisionGovernance(entryRow.id);
  if (
    !existingGov ||
    existingGov.revision.version !== fm.version ||
    existingGov.revision.content_hash !== contentHash
  ) {
    throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', '该版本决定尚未经人工确认采纳，无法登记执行进度');
  }

  const actorAuthCtx = buildAdminUserAuthContext(actorUser);

  const verifyRefs = (refs: RevisionRef[], label: string): void => {
    for (const ref of refs) {
      if (ref.entry_id === entryRow.id) {
        throw new FkbError('ERR_INVALID_ARGUMENT', `${label}不能引用决定条目自身`);
      }
      if (!isEvidenceRefVerifiableForCaller(host.indexDb, actorAuthCtx, ref, nowMs)) {
        throw new FkbError(
          'ERR_INVALID_ARGUMENT',
          `${label} ${ref.entry_id} 不可见、已失效或版本摘要不匹配`,
        );
      }
    }
  };

  let nextImpl: RevisionRef[] = [];
  let nextVal: RevisionRef[] = [];
  let nextScope: ValidationScope | undefined;

  if (status === 'implemented') {
    if (implRefs.length === 0) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '升级为 implemented 必须引用至少一条可核实的执行记录');
    }
    verifyRefs(implRefs, '实施证据');
    nextImpl = implRefs;
  } else if (status === 'validated') {
    const effectiveImpl = implRefs.length > 0 ? implRefs : existingGov.implementation_evidence;
    if (effectiveImpl.length === 0) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '升级为 validated 必须同时具备可核实的实施证据');
    }
    if (valRefs.length === 0) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '升级为 validated 必须引用至少一条独立验证证据');
    }
    verifyRefs(effectiveImpl, '实施证据');
    verifyRefs(valRefs, '验证证据');
    const implIds = new Set(effectiveImpl.map((r) => r.entry_id));
    if (!valRefs.some((r) => !implIds.has(r.entry_id))) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '验证证据必须独立于实施证据');
    }
    nextImpl = effectiveImpl;
    nextVal = valRefs;
    nextScope = scope ?? existingGov.validation_scope;
  }

  const updated = DecisionGovernanceRecordSchema.parse({
    ...existingGov,
    execution_status: status,
    status_updated_by: actorUser.user_id,
    status_updated_at: nowIso,
    implementation_evidence: nextImpl,
    validation_evidence: nextVal,
    ...(nextScope ? { validation_scope: nextScope } : {}),
  });

  publishArchive(
    host,
    [],
    {
      message: `governance(decision): update ${entryRow.id} status=${status}`,
      actorUserId: actorUser.user_id,
      actorClientId: 'admin-ui',
    },
    () => {},
    undefined,
    [
      {
        relPath: `governance/decisions/${entryRow.id}.json`,
        content: `${JSON.stringify(updated, null, 2)}\n`,
      },
    ],
    () => {
      host.indexDb.upsertDecisionGovernance(updated);
    },
  );

  host.auditStore.append({
    timestamp: nowIso,
    actor_user_id: actorUser.user_id,
    actor_client_id: 'admin-ui',
    action: 'DECISION_EXECUTION_UPDATED',
    target_ids: [entryRow.id],
    result: `OK:${status}`,
  });

  return updated;
}

/** Saves a declarative v1.4 question-organized domain pack rule to Git (`repo/governance/domain-packs/`). */
export function saveDeclarativeDomainPackRule(
  host: GovernanceHost,
  actor: GovernanceActor | undefined,
  rawRule: DomainPackRule,
): DomainPackRule {
  const rule = parseSchemaOrThrow(DomainPackRuleSchema, rawRule);
  const l3 = detectL3Violation(`${rule.question}\n${rule.purpose}`);
  if (l3) {
    throw new FkbError('ERR_L3_RAW_FORBIDDEN', `Domain pack rule triggered L3 pattern (${l3})`);
  }
  let actorUserId = 'admin';
  if (actor) {
    const user = host.controlDb.getUser(actor.userId);
    if (!user || user.status !== 'ACTIVE' || user.role !== 'admin') {
      throw new FkbError('ERR_SPACE_FORBIDDEN', '仅管理员可维护场景域包规则');
    }
    actorUserId = user.user_id;
  }

  publishArchive(
    host,
    [],
    {
      message: `governance(domain-pack): save ${rule.pack_id}`,
      actorUserId,
      actorClientId: 'admin-ui',
    },
    () => {},
    undefined,
    [
      {
        relPath: `governance/domain-packs/${rule.pack_id}.json`,
        content: `${JSON.stringify(rule, null, 2)}\n`,
      },
    ],
    () => {
      host.indexDb.upsertDomainPack(rule);
    },
  );

  return rule;
}

/**
 * Reverts an auto-committed steward batch in reverse chronological order and rebuilds index (INV-08, P5).
 */
export function rollbackAutoCommitBatch(host: GovernanceHost, batchId: string): RevertBatchResult {
  const rows = host.controlDb
    .listBatchCommits(batchId)
    .filter((r) => r.reverted_at === null);
  const shas = rows.map((r) => r.commit_sha);
  const result = host.gitRepo.revertCommits(shas);
  const nowIso = host.currentTime().toISOString();

  for (const sha of result.revertedShas) {
    host.controlDb.markBatchCommitReverted(sha, nowIso);
  }

  // Reconcile index.sqlite so deleted/reverted entries disappear from FTS, history, heat map, and slices (INV-08)
  host.reconcileIndex();

  host.auditStore.append({
    timestamp: nowIso,
    actor_user_id: 'admin',
    actor_client_id: 'admin-ui',
    action: 'BATCH_ROLLBACK',
    target_ids: rows.map((r) => r.entry_id),
    result: result.conflictSha ? `PARTIAL_CONFLICT:${result.conflictSha}` : `OK:${batchId}`,
  });

  return result;
}

/**
 * Directly deletes an entry (admin action) and propagates cleanup to index, history, FTS & dependent observations (INV-08).
 */
export function deleteArchivedEntryAsAdmin(
  host: GovernanceHost,
  entryId: string,
  actorUserId: string,
): void {
  const row = host.indexDb.getEntryMeta(entryId);
  if (!row) return;
  const nowIso = host.currentTime().toISOString();
  const fm = {
    ...rowToFrontmatter(row),
    stage: 'deleted' as const,
    deprecated_at: nowIso,
  };
  publishArchive(
    host,
    [{ frontmatter: fm, body: '' }],
    {
      message: `delete(${fm.domain}): admin delete ${entryId}`,
      actorUserId,
      actorClientId: 'admin-ui',
    },
    () => {},
  );
}
