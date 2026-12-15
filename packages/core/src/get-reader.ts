import type { VaultKeyring } from '@fkb/crypto';
import {
  FkbError,
  GetInputSchema,
  type Audience,
  type EntryFrontmatter,
  type GetInput,
  type GetOutput,
} from '@fkb/schema';
import {
  computeEntryContentHash,
  type AuditStreamStore,
  type ControlDatabase,
  type EntryMetaRow,
  type IndexDatabase,
  type SealedArchivedL2Payload,
  type VaultL2Store,
} from '@fkb/storage';
import { rowToFrontmatterFromIndex } from './archive.js';
import { canAccessSpace, type AuthContext } from './authz.js';
import { evaluateObservationAtRead } from './observations.js';
import { completeEntitySlice, describeSlicePage, planEntitySlice } from './slice.js';
import {
  createTimelineCache,
  evaluateDecisionState,
  getCachedEntryMeta,
  getEffectiveVersionAt,
  preloadTimelineForRows,
  resolveEntryTimeline,
  type TimelineCache,
} from './temporal.js';
import { resolveVisibleActiveTodoProject } from './todo-governance.js';
import { wrapAuthoredData } from './untrusted.js';
import { parseSchemaOrThrow } from './validation.js';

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

function projectTodoFrontmatterForRead(
  indexDb: IndexDatabase,
  fm: EntryFrontmatter,
  ctx: AuthContext,
  asOfMs: number,
  timelineCache: TimelineCache,
): EntryFrontmatter {
  if (fm.type !== 'todo' || !fm.ext) return fm;
  const ext: Record<string, unknown> = { ...fm.ext };
  if (fm.sensitivity === 'L1' && typeof ext['project_id'] === 'string') {
    const visibleProj = resolveVisibleActiveTodoProject(
      indexDb,
      ctx,
      ext['project_id'],
      { audience: fm.audience, owner_id: fm.owner_id ?? null, domain: fm.domain },
      asOfMs,
      timelineCache,
    );
    if (!visibleProj) {
      delete ext['project_id'];
    }
  }
  if (typeof ext['blocked_reason'] === 'string' && ext['blocked_reason'].length > 0) {
    ext['blocked_reason'] = wrapAuthoredData(ctx.user.user_id, fm, ext['blocked_reason'], 160);
  }
  return { ...fm, ext };
}

/** 执行 `get` 工具读取（支持 L1 精确历史修订校验、L2 票据整单解密与实体切片分页投影）。 */
export async function executeGetEntries(
  stores: GetReaderStores,
  ctx: AuthContext,
  rawInput: GetInput,
  nowDate: Date,
): Promise<GetOutput> {
  const input = parseSchemaOrThrow(GetInputSchema, rawInput);
  const nowIso = nowDate.toISOString();
  const asOfMs = nowDate.getTime();
  const timelineCache = createTimelineCache(stores.indexDb, false);

  // Exact Historical L1 Read branch (`revisions` provided — M06)
  if (input.revisions !== undefined) {
    const items: GetOutput['items'] = [];
    const missingIds: string[] = [];

    for (const rev of input.revisions) {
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

    return { items, missing_ids: missingIds };
  }

  // Current Snapshot Read branch
  const visibleRows: EntryMetaRow[] = [];
  const missingIds: string[] = [];
  const obsStatusById = new Map<string, NonNullable<GetOutput['items'][number]['observation_status']>>();

  for (const id of input.ids) {
    const row = getCachedEntryMeta(stores.indexDb, id, timelineCache);
    if (
      !row ||
      row.stage === 'deleted' ||
      !canAccessSpace(ctx, {
        audience: row.audience as Audience,
        owner_id: row.owner_id ?? undefined,
        domain: row.domain,
      })
    ) {
      missingIds.push(id);
      continue;
    }
    if (row.knowledge_kind === 'observation') {
      const obsEval = evaluateObservationAtRead(
        stores.indexDb,
        ctx,
        rowToFrontmatterFromIndex(row),
        asOfMs,
        timelineCache,
      );
      if (obsEval.blocked) {
        missingIds.push(id);
        continue;
      }
      obsStatusById.set(id, obsEval.status);
    }
    visibleRows.push(row);
  }

  preloadTimelineForRows(stores.indexDb, timelineCache, visibleRows);

  const entityIds = visibleRows
    .filter(
      (r) =>
        r.type === 'entity' &&
        r.sensitivity !== 'L2' &&
        getEffectiveVersionAt(stores.indexDb, r, asOfMs, timelineCache) !== null,
    )
    .map((r) => r.id);
  const related = new Map(entityIds.map((id) => [id, [] as EntryMetaRow[]]));
  const ticket = input.ticket_id ? stores.controlDb.getAccessTicket(input.ticket_id) : null;
  const allowed = new Set<string>(ticket ? JSON.parse(ticket.target_ids_json) : []);
  const targets = new Set(visibleRows.filter((r) => r.sensitivity === 'L2').map((r) => r.id));
  const relatedL2Targets = new Set<string>();

  const relatedRows = stores.indexDb.listRelatedEntries(entityIds, { edgeOrigin: 'relation' });
  preloadTimelineForRows(stores.indexDb, timelineCache, relatedRows);

  for (const row of relatedRows) {
    if (
      !canAccessSpace(ctx, {
        audience: row.audience as Audience,
        owner_id: row.owner_id ?? undefined,
        domain: row.domain,
      })
    ) {
      continue;
    }
    // Both ends of entity slice edge must pass temporal effectiveness at now (v1.2 & v1.4)
    if (!getEffectiveVersionAt(stores.indexDb, row, asOfMs, timelineCache)) continue;
    if (row.knowledge_kind === 'observation') {
      const obsEval = evaluateObservationAtRead(
        stores.indexDb,
        ctx,
        rowToFrontmatterFromIndex(row),
        asOfMs,
        timelineCache,
      );
      if (obsEval.blocked || obsEval.exitsDefaultAnswer) continue;
    }
    if (row.sensitivity === 'L2' && (!stores.keyring.isUnlocked || !allowed.has(row.id))) continue;
    const relations = JSON.parse(row.relations_json) as EntryFrontmatter['relations'];
    for (const id of new Set(relations.filter((r) => r.rel !== 'contradicts').map((r) => r.target_id))) {
      if (id === row.id || !related.has(id)) continue;
      related.get(id)!.push(row);
      if (row.sensitivity === 'L2') relatedL2Targets.add(row.id);
    }
  }

  const sliceOffset = input.slice_offset ?? 0;
  const slicePlans = new Map(
    [...related].map(([id, rows]) => [id, planEntitySlice(rows, sliceOffset, ctx.user.user_id)]),
  );
  for (const plan of slicePlans.values()) {
    for (const row of plan.rows) if (row.sensitivity === 'L2') targets.add(row.id);
  }

  // 一整单只占用一次额度，直接读取和切片共用同一批解密结果。
  const decrypted = new Map<string, SealedArchivedL2Payload>();
  if (targets.size) {
    const ids = [...targets];
    if (!input.ticket_id) {
      throw new FkbError(
        'ERR_L2_TICKET_REQUIRED',
        'Accessing L2 entries requires an approved access ticket',
        { target_ids: ids },
      );
    }
    validateTicketForTargets(stores, ctx, input.ticket_id, ids, nowIso, undefined, true);
    const readIndex = stores.indexDb;
    let result = 'DECRYPT_FAILED';
    try {
      for (const id of ids) {
        decrypted.set(id, await stores.vaultStore.unsealArchived(id));
        // 解密让出执行权期间可能发生回滚，旧索引的预载行和时间轴不能跨重建返回。
        if (!readIndex.db.open) {
          result = 'INDEX_INVALIDATED';
          throw new FkbError(
            'ERR_OPTIMISTIC_LOCK_CONFLICT',
            stores.indexDb.db.open ? '读取期间索引已重建，请重新读取' : '读取期间索引已停用，请等待管理员重建',
          );
        }
      }
      if (!stores.keyring.isUnlocked) throw new FkbError('ERR_VAULT_LOCKED', 'Vault keyring is locked');
      result = 'OK';
    } finally {
      stores.auditStore.append({
        timestamp: nowIso,
        actor_user_id: ctx.user.user_id,
        actor_client_id: ctx.client.client_id,
        action: 'TICKET_CONSUME',
        target_ids: ids,
        result: `${result}:${input.ticket_id}`,
      });
    }
  } else if (input.ticket_id && relatedL2Targets.size) {
    // 页外 L2 也影响可见计数；先验票而不解密、不扣次，防止失效票据泄露计数。
    validateTicketForTargets(stores, ctx, input.ticket_id, [...relatedL2Targets], nowIso);
  }

  const bodyFor = (row: EntryMetaRow) =>
    wrapAuthoredData(ctx.user.user_id, row, decrypted.get(row.id)?.body ?? row.body_plain ?? '');

  const items = visibleRows.map((row): GetOutput['items'][number] => {
    const fm = rowToFrontmatterFromIndex(row);
    const dec = decrypted.get(row.id);
    const restoredFm: EntryFrontmatter = dec
      ? {
          ...fm,
          ...(dec.stub_title !== undefined ? { stub_title: dec.stub_title } : {}),
          ...(dec.tags !== undefined ? { tags: dec.tags } : {}),
          ...(dec.ext !== undefined ? { ext: dec.ext } : {}),
        }
      : fm;
    const contentHash = row.content_hash || computeEntryContentHash(fm, row.body_plain ?? '');
    const timeline = resolveEntryTimeline(stores.indexDb, row, asOfMs, timelineCache);
    const currentRev = timeline[timeline.length - 1];
    const safeSupersededBy =
      currentRev?.supersededById &&
      (() => {
        const s = getCachedEntryMeta(stores.indexDb, currentRev.supersededById!, timelineCache);
        return s &&
          s.stage !== 'deleted' &&
          canAccessSpace(ctx, {
            audience: s.audience as Audience,
            owner_id: s.owner_id ?? undefined,
            domain: s.domain,
          })
          ? currentRev.supersededById
          : undefined;
      })();
    const decisionState = evaluateDecisionState(
      stores.indexDb,
      ctx,
      fm,
      contentHash,
      asOfMs,
      timelineCache,
    );
    const obsStatus = obsStatusById.get(row.id);

    const slicePlan = slicePlans.get(row.id);
    const slice = slicePlan
      ? completeEntitySlice(
          slicePlan,
          bodyFor,
          (sRow) => decrypted.get(sRow.id)?.stub_title ?? sRow.stub_title,
        )
      : undefined;
    return {
      id: row.id,
      ...(row.sensitivity === 'L1'
        ? { revision: { entry_id: row.id, version: fm.version, content_hash: contentHash } }
        : {}),
      ...(currentRev ? { validity: currentRev.validity } : {}),
      ...(safeSupersededBy ? { superseded_by_id: safeSupersededBy } : {}),
      frontmatter: projectTodoFrontmatterForRead(stores.indexDb, restoredFm, ctx, asOfMs, timelineCache),
      body: bodyFor(row),
      locked_l2: false,
      ...(decisionState ? { decision_state: decisionState } : {}),
      ...(obsStatus ? { observation_status: obsStatus } : {}),
      ...(slice
        ? {
            slice_entries: slice,
            slice_page: describeSlicePage(slice, related.get(row.id)!.length, sliceOffset),
          }
        : {}),
    };
  });
  return { items, missing_ids: missingIds };
}
