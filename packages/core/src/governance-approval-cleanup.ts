import { FkbError } from '@fkb/schema';
import {
  clearCommittedArchiveJournal,
  type ApprovalCleanupRow,
} from '@fkb/storage';
import type { GovernanceHost } from './governance-ops.js';
import type { PreparedProposalPublish } from './governance.js';

export interface ApprovalProgressReceipt {
  status: 'APPROVAL_PROGRESS';
  batch_id: string;
  proposal_ids: string[];
  rollback_proposal_ids: string[];
  results: Array<{
    proposal_id: string;
    entry_id: string;
    version: number;
    git_commit_sha: string;
    merged_source?: { id: string; version: number };
  }>;
}

export function isApprovalProgressReceipt(raw: unknown): raw is ApprovalProgressReceipt {
  return (
    Boolean(raw) &&
    typeof raw === 'object' &&
    (raw as { status?: unknown }).status === 'APPROVAL_PROGRESS'
  );
}

/** 按序补做单条已提交审批的收尾任务（日志清理、索引擦除、隔离密文删除、回显移除、去重审计）。 */
export function runSingleApprovalCleanup(host: GovernanceHost, row: ApprovalCleanupRow): void {
  // 1. 发布日志清理（仅当控制库检查点已匹配才删除）
  clearCommittedArchiveJournal(host.paths, host.controlDb);

  // 2. 按需索引明文擦除
  if (row.needs_scrub === 1 && host.indexDb.db.open) {
    host.indexDb.scrubDeletedPlaintext();
  }

  // 3. 删除旧隔离区密文（不存在视为已完成）
  if (row.has_sealed_quarantine === 1) {
    host.vaultStore.deleteQuarantine(row.proposal_id);
  }

  // 4. 清理会话回显缓存（覆盖主条目及双实体合并源条目，防止源条目残留已归档回显）
  const targetIds = JSON.parse(row.target_ids_json) as string[];
  for (const id of new Set([row.entry_id, ...targetIds])) {
    host.sessionEcho.remove(id);
  }

  // 5. 按原始事件月份核对固定 event_id 防重补写 PROPOSAL_APPROVED 审计
  const expectedMarker = `evt=${row.event_id}`;
  const alreadyAudited = host.auditStore.hasAuditEventInMonth(
    row.event_ym,
    (rec) => rec.action === 'PROPOSAL_APPROVED' && rec.result.includes(expectedMarker),
  );
  if (!alreadyAudited) {
    host.auditStore.append({
      timestamp: row.created_at,
      actor_user_id: row.actor_user_id,
      actor_client_id: row.actor_client_id,
      action: 'PROPOSAL_APPROVED',
      target_ids: targetIds,
      result: `APPROVED:${row.proposal_id}:sha=${row.commit_sha}:${expectedMarker}`,
    });
  }

  host.controlDb.markApprovalCleanupCompleted(row.event_id, host.currentTime().toISOString());
}

/** 引擎启动时按序补做全部未完成审批收尾任务（幂等可重入，绝不重跑 Git 提交）。 */
export function drainApprovalCleanups(host: GovernanceHost): number {
  const pending = host.controlDb.listPendingApprovalCleanups();
  let completed = 0;
  for (const row of pending) {
    runSingleApprovalCleanup(host, row);
    completed++;
  }
  return completed;
}

/** 校验批内写集与传递依赖零冲突（写集含 target_id / frontmatter.id / merge_source_id，与他单引用互斥）。 */
export function assertNoIntraBatchDependencyConflicts(items: PreparedProposalPublish[]): void {
  const writeSets: Array<Set<string>> = [];
  const readRefSets: Array<Set<string>> = [];
  const globalWrittenIds = new Set<string>();

  for (const item of items) {
    const ws = new Set<string>();
    if (item.input.target_id) ws.add(item.input.target_id);
    ws.add(item.input.frontmatter.id);
    if (item.input.merge_source_id) ws.add(item.input.merge_source_id);

    for (const id of ws) {
      if (globalWrittenIds.has(id)) {
        throw new FkbError(
          'ERR_OPTIMISTIC_LOCK_CONFLICT',
          `Batch contains overlapping write targets on entry "${id}"`,
        );
      }
      globalWrittenIds.add(id);
    }

    const rs = new Set<string>();
    const fm = item.input.frontmatter;
    if (fm.supersedes_id) rs.add(fm.supersedes_id);
    for (const rel of fm.relations) rs.add(rel.target_id);
    if (fm.ext && typeof fm.ext === 'object') {
      const proj = (fm.ext as Record<string, unknown>)['project_id'];
      if (typeof proj === 'string') rs.add(proj);
      const parentGoal = (fm.ext as Record<string, unknown>)['parent_goal_id'];
      if (typeof parentGoal === 'string') rs.add(parentGoal);
    }
    for (const ev of fm.evidence ?? []) {
      rs.add(ev.entry_id);
      for (const anc of ev.ancestor_revisions ?? []) {
        rs.add(anc.entry_id);
      }
    }
    for (const ancId of item.stampedObservationAncestorIds) {
      rs.add(ancId);
    }

    writeSets.push(ws);
    readRefSets.push(rs);
  }

  for (let i = 0; i < items.length; i++) {
    const wsI = writeSets[i]!;
    for (let j = 0; j < items.length; j++) {
      if (i === j) continue;
      const rsJ = readRefSets[j]!;
      for (const id of wsI) {
        if (rsJ.has(id)) {
          throw new FkbError(
            'ERR_OPTIMISTIC_LOCK_CONFLICT',
            `Batch contains cross-proposal dependency conflict on entry "${id}"`,
          );
        }
      }
    }
  }
}

export function buildStorageFailureFromProgress(opts: {
  host: GovernanceHost;
  batchId?: string;
  allProposalIds: string[];
  results: ApprovalProgressReceipt['results'];
  rollbackProposalIds: string[];
  commitState: 'none' | 'partial' | 'complete' | 'unknown';
  cleanupPending: boolean;
  causeMessage: string;
}): FkbError {
  const committedIds = opts.results.map((r) => r.proposal_id);
  const committedSet = new Set(committedIds);
  const remainingIds =
    opts.commitState === 'unknown'
      ? []
      : opts.allProposalIds.filter((id) => !committedSet.has(id));
  const indexRecoveryRequired =
    !opts.host.indexDb.db.open || opts.causeMessage.includes('ERR_ARCHIVE_RECOVERY_REQUIRED');
  const message =
    indexRecoveryRequired && !opts.causeMessage.includes('ERR_ARCHIVE_RECOVERY_REQUIRED')
      ? `ERR_ARCHIVE_RECOVERY_REQUIRED: ${opts.causeMessage}`
      : opts.causeMessage;

  return new FkbError('ERR_STORAGE_FAILURE', message, {
    ...(opts.batchId ? { batch_id: opts.batchId } : {}),
    committed_proposal_ids: committedIds,
    results: opts.results,
    rollback_proposal_ids: opts.rollbackProposalIds,
    remaining_proposal_ids: remainingIds,
    index_recovery_required: indexRecoveryRequired,
    cleanup_pending: opts.cleanupPending,
    commit_state: opts.commitState,
  });
}

/** 构造同键重放命中 `APPROVAL_PROGRESS` 时的恢复型 `ERR_STORAGE_FAILURE` 响应（v1.8 §3.3.2 第 5 条）。 */
export function throwProgressReplayError(
  host: GovernanceHost,
  progress: ApprovalProgressReceipt,
): never {
  const cleanupPending = host.controlDb
    .listPendingApprovalCleanups()
    .some((c) => c.batch_id === progress.batch_id);
  throw buildStorageFailureFromProgress({
    host,
    batchId: progress.batch_id,
    allProposalIds: progress.proposal_ids,
    results: progress.results,
    rollbackProposalIds: progress.rollback_proposal_ids,
    commitState: 'partial',
    cleanupPending,
    causeMessage: 'Previous batch approval partially committed; review remaining proposals and retry with a new idempotency_key',
  });
}
