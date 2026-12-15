import {
  DecisionGovernanceRecordSchema,
  FkbError,
  TodoExtSchema,
  type Audience,
  type DecisionGovernanceRecord,
  type EntryFrontmatter,
  type ProposeInput,
  type TodoExt,
} from '@fkb/schema';
import {
  computeEntryContentHash,
  type IndexDatabase,
  type ProposalQueueRow,
  type SealedArchivedL2Payload,
} from '@fkb/storage';
import {
  applyArchive,
  buildNextFrontmatter,
  checkArchiveTarget,
  parseQueuedChange,
  rowToFrontmatter,
} from './archive.js';
import { buildAdminUserAuthContext, canUserArbitrateSpace } from './authz.js';
import type { GovernanceActor, GovernanceHost } from './governance-ops.js';
import { isSuspectedL2 } from './l2-detector.js';
import { verifyObservationProposal } from './observations.js';
import { extractTodoExt, validateAndNormalizeTodoSnapshot } from './todo-governance.js';

export * from './governance-ops.js';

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
