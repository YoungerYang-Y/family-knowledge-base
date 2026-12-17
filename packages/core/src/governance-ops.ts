import { detectL3Violation, type VaultKeyring } from '@fkb/crypto';
import {
  DecisionGovernanceRecordSchema,
  DomainPackRuleSchema,
  ExecutionStatusEnum,
  FkbError,
  RevisionRefSchema,
  ValidationScopeSchema,
  type Audience,
  type DecisionGovernanceRecord,
  type DomainPackRule,
  type ExecutionStatus,
  type RevisionRef,
  type ValidationScope,
} from '@fkb/schema';
import {
  computeEntryContentHash,
  publishArchive,
  type AuditStreamStore,
  type AuthKeyResolver,
  type CaptureStreamStore,
  type ControlDatabase,
  type FkbDataPaths,
  type GitArchiveRepo,
  type IndexDatabase,
  type RebuildIndexResult,
  type RevertBatchResult,
  type VaultL2Store,
} from '@fkb/storage';
import { rowToFrontmatter } from './archive.js';
import {
  buildAdminUserAuthContext,
  canAccessSpace,
  canUserArbitrateSpace,
  type AuthContext,
} from './authz.js';
import type { SessionEchoCache } from './session-echo.js';
import { isEvidenceRefVerifiableForCaller } from './temporal.js';
import { parseSchemaOrThrow } from './validation.js';

export interface GovernanceActor {
  userId: string;
  verifiedSession: boolean;
  clientId?: string;
  authCtx?: AuthContext;
}

export interface UpdateDecisionExecutionInput {
  entryId: string;
  executionStatus: ExecutionStatus;
  implementationEvidence?: RevisionRef[];
  validationEvidence?: RevisionRef[];
  validationScope?: ValidationScope;
  finalize?: (sha: string) => void;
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
  readonly authKeyResolver: AuthKeyResolver;
  currentTime(): Date;
  reconcileIndex(): RebuildIndexResult;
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
  const actorAuthCtx = actor.authCtx ?? buildAdminUserAuthContext(actorUser);
  const actorClientId = actor.clientId ?? 'admin-ui';
  const entrySpace = {
    audience: entryRow.audience as Audience,
    owner_id: entryRow.owner_id,
    domain: entryRow.domain,
  };
  // 空间裁决权前置到 entryRow.type !== 'decision' 之前，防收窄凭证探测跨空间条目类型（v1.8 §1.2.4）
  if (
    !canAccessSpace(actorAuthCtx, {
      audience: entrySpace.audience,
      owner_id: entrySpace.owner_id ?? undefined,
      domain: entrySpace.domain,
    }) ||
    !canUserArbitrateSpace(actorUser, entrySpace)
  ) {
    throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户或凭证无权更新该空间决定的执行进度');
  }
  if (entryRow.type !== 'decision') {
    throw new FkbError('ERR_INVALID_ARGUMENT', '仅 decision 类型条目支持更新执行状态');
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
      actorClientId,
    },
    (sha) => {
      opts.finalize?.(sha);
    },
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
    actor_client_id: actorClientId,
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
  if (!host.indexDb.db.open) throw new Error('ERR_INDEX_RECOVERY_REQUIRED');
  const rows = host.controlDb
    .listBatchCommits(batchId)
    .filter((r) => r.reverted_at === null);
  const shas = rows.map((r) => r.commit_sha);
  const result = host.gitRepo.revertCommits(shas);
  // Git 已变更，此后即使批次标记或重建失败也不能继续使用旧索引。
  if (result.revertedShas.length > 0) host.indexDb.close();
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
