import type { VaultKeyring } from '@fkb/crypto';
import {
  FkbError,
  type Audience,
  type EntryFrontmatter,
  type GetOutput,
  type RevisionRef,
} from '@fkb/schema';
import {
  computeEntryContentHash,
  type AuditStreamStore,
  type ControlDatabase,
  type IndexDatabase,
  type VaultL2Store,
} from '@fkb/storage';
import { canAccessSpace, type AuthContext } from './authz.js';
import { evaluateObservationAtRead } from './observations.js';
import {
  evaluateDecisionState,
  resolveEntryTimeline,
  type TimelineCache,
} from './temporal.js';
import { projectTodoFrontmatterForRead } from './todo-governance.js';
import { wrapAuthoredData } from './untrusted.js';

export interface GetReaderStores {
  controlDb: ControlDatabase;
  indexDb: IndexDatabase;
  vaultStore: VaultL2Store;
  auditStore: AuditStreamStore;
  keyring: VaultKeyring;
}

/** 校验 L2 票据的状态、归属、模式、有效期、目标白名单及剩余读取次数，越权时整单拒绝并记审计（INV-06）。 */
export function validateTicketForTargets(
  stores: Pick<GetReaderStores, 'controlDb' | 'auditStore' | 'keyring'>,
  ctx: AuthContext,
  ticketId: string,
  requiredL2Ids: string[],
  nowIso: string,
  requiredMode?: 'curate' | 'consume',
  reserveRead = false,
): void {
  const ticket = stores.controlDb.getAccessTicket(ticketId);

  const rejectAndAudit = (reason: string): never => {
    stores.auditStore.append({
      timestamp: nowIso,
      actor_user_id: ctx.user.user_id,
      actor_client_id: ctx.client.client_id,
      action: 'TICKET_SCOPE_VIOLATION',
      target_ids: requiredL2Ids,
      result: `DENIED:${reason}`,
    });
    throw new FkbError('ERR_TICKET_SCOPE_VIOLATION', reason);
  };

  if (!ticket) return rejectAndAudit('ticket_not_found');
  if (ticket.client_id !== ctx.client.client_id || ticket.user_id !== ctx.user.user_id) {
    rejectAndAudit('ticket_client_mismatch');
  }
  if (requiredMode && ticket.mode !== requiredMode) {
    rejectAndAudit('ticket_mode_mismatch');
  }
  if (ticket.status !== 'APPROVED') {
    rejectAndAudit(`ticket_status_${ticket.status}`);
  }
  if (!ticket.expires_at || !(Date.parse(ticket.expires_at) > Date.parse(nowIso))) {
    stores.controlDb.markAccessTicketExpired(ticketId);
    rejectAndAudit('ticket_expired');
  }
  if (ticket.used_reads >= ticket.max_reads) {
    rejectAndAudit('ticket_reads_exhausted');
  }

  const allowedIds = new Set(JSON.parse(ticket.target_ids_json) as string[]);
  for (const id of requiredL2Ids) {
    if (!allowedIds.has(id)) {
      rejectAndAudit(`unauthorized_target_id:${id}`);
    }
  }
  if (reserveRead) {
    if (!stores.keyring.isUnlocked) throw new FkbError('ERR_VAULT_LOCKED', 'Vault keyring is locked');
    if (!stores.controlDb.consumeAccessTicketRead(ticketId, nowIso)) {
      rejectAndAudit('ticket_reads_exhausted');
    }
  }
}

/** L1 精确历史版本读取分支（`get(revisions)`，M06）。 */
export function executeHistoricalRevisionsGet(
  stores: GetReaderStores,
  ctx: AuthContext,
  revisions: RevisionRef[],
  asOfMs: number,
  timelineCache: TimelineCache,
): GetOutput {
  const items: GetOutput['items'] = [];
  const missingIds: string[] = [];

  for (const rev of revisions) {
    const current = stores.indexDb.getEntryMeta(rev.entry_id);
    if (
      !current ||
      current.stage === 'deleted' ||
      current.sensitivity !== 'L1' ||
      !canAccessSpace(ctx, {
        audience: current.audience as Audience,
        owner_id: current.owner_id ?? undefined,
        domain: current.domain,
      })
    ) {
      missingIds.push(rev.entry_id);
      continue;
    }

    const hist = stores.indexDb.getHistoryRevision(rev.entry_id, rev.version);
    if (!hist || hist.content_hash !== rev.content_hash) {
      missingIds.push(rev.entry_id);
      continue;
    }

    const histFm = JSON.parse(hist.frontmatter_json) as EntryFrontmatter;
    if (
      histFm.sensitivity !== 'L1' ||
      histFm.stage === 'deleted' ||
      !canAccessSpace(ctx, {
        audience: histFm.audience,
        owner_id: histFm.owner_id,
        domain: histFm.domain,
      })
    ) {
      missingIds.push(rev.entry_id);
      continue;
    }

    // Recompute canonical SHA-256 to reject any tampering or mismatch
    const recomputedHash = computeEntryContentHash(histFm, hist.body_plain);
    if (recomputedHash !== rev.content_hash) {
      missingIds.push(rev.entry_id);
      continue;
    }

    let obsStatus: GetOutput['items'][number]['observation_status'];
    if (histFm.knowledge_kind === 'observation') {
      const obsEval = evaluateObservationAtRead(stores.indexDb, ctx, histFm, asOfMs, timelineCache);
      if (obsEval.blocked) {
        missingIds.push(rev.entry_id);
        continue;
      }
      obsStatus = obsEval.status;
    }

    const timeline = resolveEntryTimeline(stores.indexDb, current, asOfMs, timelineCache);
    const matchedRev = timeline.find(
      (r) => r.version === rev.version && r.contentHash === rev.content_hash,
    );
    const safeSupersededBy =
      matchedRev?.supersededById &&
      (() => {
        const s = stores.indexDb.getEntryMeta(matchedRev.supersededById!);
        return s &&
          s.stage !== 'deleted' &&
          canAccessSpace(ctx, {
            audience: s.audience as Audience,
            owner_id: s.owner_id ?? undefined,
            domain: s.domain,
          })
          ? matchedRev.supersededById
          : undefined;
      })();
    const decisionState = evaluateDecisionState(
      stores.indexDb,
      ctx,
      histFm,
      rev.content_hash,
      asOfMs,
      timelineCache,
    );

    items.push({
      id: rev.entry_id,
      revision: rev,
      ...(matchedRev ? { validity: matchedRev.validity } : {}),
      ...(safeSupersededBy ? { superseded_by_id: safeSupersededBy } : {}),
      frontmatter: projectTodoFrontmatterForRead(stores.indexDb, histFm, ctx, asOfMs, timelineCache),
      body: wrapAuthoredData(ctx.user.user_id, histFm, hist.body_plain),
      locked_l2: false,
      ...(decisionState ? { decision_state: decisionState } : {}),
      ...(obsStatus ? { observation_status: obsStatus } : {}),
    });
  }

  return {
    items,
    missing_ids: missingIds,
    missing_proposal_ids: [],
    missing_ticket_ids: [],
  };
}
