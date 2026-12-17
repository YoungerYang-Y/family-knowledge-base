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
  type EntryMetaRow,
  type SealedArchivedL2Payload,
} from '@fkb/storage';
import {
  assertNotManagementRestricted,
  canAccessRowSpace,
  canAccessSpace,
  canResidentReadL2Space,
  type AuthContext,
} from './authz.js';
import { buildCanonicalEntityAliasMap } from './entity-merge.js';
import { rowToFrontmatterFromIndex } from './frontmatter-mapper.js';
import {
  executeHistoricalRevisionsGet,
  validateTicketForTargets,
  type GetReaderStores,
} from './get-history-and-tickets.js';
import { readProposalsForGet } from './governance-proposal-preview.js';
import { readTicketsForGet } from './governance-queue-reader.js';
import { evaluateObservationAtRead } from './observations.js';
import { completeEntitySlice, describeSlicePage, planEntitySlice } from './slice.js';
import {
  createTimelineCache,
  evaluateDecisionState,
  getCachedEntryMeta,
  getEffectiveVersionAt,
  preloadTimelineForRows,
  resolveEntryTimeline,
} from './temporal.js';
import { projectTodoFrontmatterForRead } from './todo-governance.js';
import { wrapAuthoredData } from './untrusted.js';
import { parseSchemaOrThrow } from './validation.js';

export { projectTodoFrontmatterForRead, validateTicketForTargets, type GetReaderStores };

/** 执行 `get` 工具读取（支持 L1 精确历史修订、常驻/票据 L2 解密、实体合并切片、提案 Diff 与票据详情）。 */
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
  const userRow = stores.controlDb.getUser(ctx.user.user_id);

  // Exact Historical L1 Read branch (`revisions` provided — M06)
  if (input.revisions !== undefined) {
    return executeHistoricalRevisionsGet(stores, ctx, input.revisions, asOfMs, timelineCache);
  }

  // 按序去重三类 ID（v1.8 §3.2）
  const uniqueIds = input.ids ? Array.from(new Set(input.ids)) : [];
  const uniqueProposalIds = input.proposal_ids ? Array.from(new Set(input.proposal_ids)) : [];
  const uniqueTicketIds = input.ticket_ids ? Array.from(new Set(input.ticket_ids)) : [];

  const isRestricted =
    !userRow ||
    userRow.status !== 'ACTIVE' ||
    userRow.web_state === 'DR_UNVERIFIED' ||
    stores.controlDb.auth.isManagementRestricted();

  // Current Snapshot Read branch (`ids`)
  const visibleRows: EntryMetaRow[] = [];
  const missingIds: string[] = [];
  const obsStatusById = new Map<string, NonNullable<GetOutput['items'][number]['observation_status']>>();

  for (const id of uniqueIds) {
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

  // 常驻 L2 读前置门禁（v1.8 §3.2）：仅当未传 ticket_id、凭证开 can_read_l2 且直读批次含 L2 条目时触发
  const directL2Rows = visibleRows.filter((r) => r.sensitivity === 'L2');
  const usingResidentL2 = !input.ticket_id && ctx.client.can_read_l2 === true;
  if (usingResidentL2 && directL2Rows.length > 0) {
    assertNotManagementRestricted(stores.controlDb, userRow);
    const forbiddenL2Ids = directL2Rows
      .filter(
        (r) =>
          !canResidentReadL2Space(ctx, userRow, {
            audience: r.audience as Audience,
            owner_id: r.owner_id,
            domain: r.domain,
          }),
      )
      .map((r) => r.id);
    if (forbiddenL2Ids.length > 0) {
      throw new FkbError(
        'ERR_L2_TICKET_REQUIRED',
        'Accessing L2 entries outside resident read scope requires an approved access ticket',
        { target_ids: forbiddenL2Ids },
      );
    }
  }

  const entityIds = visibleRows
    .filter(
      (r) =>
        r.type === 'entity' &&
        r.sensitivity !== 'L2' &&
        getEffectiveVersionAt(stores.indexDb, r, asOfMs, timelineCache) !== null,
    )
    .map((r) => r.id);
  const canonicalEntityMap = buildCanonicalEntityAliasMap(
    stores.indexDb,
    ctx,
    entityIds,
    timelineCache,
  );
  const queryEntityTargetIds = [...canonicalEntityMap.keys()];
  const related = new Map(entityIds.map((id) => [id, [] as EntryMetaRow[]]));
  const relatedSeenPerEntity = new Map(entityIds.map((id) => [id, new Set<string>()]));
  const ticket = input.ticket_id ? stores.controlDb.getAccessTicket(input.ticket_id) : null;
  const allowed = new Set<string>(ticket ? JSON.parse(ticket.target_ids_json) : []);
  const targets = new Set<string>();
  if (!usingResidentL2 || stores.keyring.isUnlocked) {
    for (const r of directL2Rows) targets.add(r.id);
  }
  const relatedL2Targets = new Set<string>();

  const relatedRows = stores.indexDb.listRelatedEntries(queryEntityTargetIds, {
    edgeOrigin: 'relation',
  });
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
    if (row.sensitivity === 'L2') {
      if (!stores.keyring.isUnlocked) continue;
      if (input.ticket_id) {
        if (!allowed.has(row.id)) continue;
      } else {
        const residentAllowed =
          !isRestricted &&
          canResidentReadL2Space(ctx, userRow, {
            audience: row.audience as Audience,
            owner_id: row.owner_id,
            domain: row.domain,
          });
        if (!residentAllowed) continue;
      }
    }
    const relations = JSON.parse(row.relations_json) as EntryFrontmatter['relations'];
    for (const rawTargetId of new Set(
      relations.filter((r) => r.rel !== 'contradicts').map((r) => r.target_id),
    )) {
      const retainedId = canonicalEntityMap.get(rawTargetId);
      if (!retainedId || retainedId === row.id || !related.has(retainedId)) continue;
      const bucketSeen = relatedSeenPerEntity.get(retainedId)!;
      if (bucketSeen.has(row.id)) continue;
      bucketSeen.add(row.id);
      related.get(retainedId)!.push(row);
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
    if (input.ticket_id) {
      validateTicketForTargets(stores, ctx, input.ticket_id, ids, nowIso, undefined, true);
      const readIndex = stores.indexDb;
      let result = 'DECRYPT_FAILED';
      try {
        for (const id of ids) {
          decrypted.set(id, await stores.vaultStore.unsealArchived(id));
          if (!readIndex.db.open) {
            result = 'INDEX_INVALIDATED';
            throw new FkbError(
              'ERR_OPTIMISTIC_LOCK_CONFLICT',
              stores.indexDb.db.open ? '读取期间索引已重建，请重新读取' : '读取期间索引已停用，请等待管理员重建',
            );
          }
        }
        if (!stores.keyring.isUnlocked) throw new FkbError('ERR_VAULT_LOCKED', 'ERR_VAULT_LOCKED: Vault keyring is locked');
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
    } else if (usingResidentL2 && stores.keyring.isUnlocked) {
      assertNotManagementRestricted(stores.controlDb, userRow);
      const readIndex = stores.indexDb;
      let result = 'DECRYPT_FAILED';
      try {
        for (const id of ids) {
          decrypted.set(id, await stores.vaultStore.unsealArchived(id));
          if (!readIndex.db.open) {
            result = 'INDEX_INVALIDATED';
            throw new FkbError(
              'ERR_OPTIMISTIC_LOCK_CONFLICT',
              stores.indexDb.db.open ? '读取期间索引已重建，请重新读取' : '读取期间索引已停用，请等待管理员重建',
            );
          }
        }
        if (!stores.keyring.isUnlocked) {
          result = 'VAULT_LOCKED';
          throw new FkbError('ERR_VAULT_LOCKED', 'ERR_VAULT_LOCKED: Vault keyring is locked');
        }
        result = 'OK';
      } finally {
        stores.auditStore.append({
          timestamp: nowIso,
          actor_user_id: ctx.user.user_id,
          actor_client_id: ctx.client.client_id,
          action: 'STEWARD_L2_READ',
          target_ids: ids,
          result,
        });
      }
    } else {
      throw new FkbError(
        'ERR_L2_TICKET_REQUIRED',
        'Accessing L2 entries requires an approved access ticket',
        { target_ids: ids },
      );
    }
  } else if (input.ticket_id && relatedL2Targets.size) {
    validateTicketForTargets(stores, ctx, input.ticket_id, [...relatedL2Targets], nowIso);
  }

  const bodyFor = (row: EntryMetaRow) =>
    wrapAuthoredData(ctx.user.user_id, row, decrypted.get(row.id)?.body ?? row.body_plain ?? '');

  const items = visibleRows.map((row): GetOutput['items'][number] => {
    const rawFm = rowToFrontmatterFromIndex(row);
    // 合并指针脱敏：仅当保留目标存在、非 deleted 且对调用方空间可见时暴露 merged_into_id
    let fm = rawFm;
    if (rawFm.merged_into_id) {
      const mergedTarget = getCachedEntryMeta(stores.indexDb, rawFm.merged_into_id, timelineCache);
      if (!mergedTarget || mergedTarget.stage === 'deleted' || !canAccessRowSpace(ctx, mergedTarget)) {
        const { merged_into_id: _omitted, ...stripped } = rawFm;
        fm = stripped;
      }
    }

    const isLockedDirectL2 = row.sensitivity === 'L2' && !decrypted.has(row.id);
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
      body: isLockedDirectL2 ? null : bodyFor(row),
      locked_l2: isLockedDirectL2,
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

  let proposalsResult: { proposals: NonNullable<GetOutput['proposals']>; missingProposalIds: string[] } | undefined;
  if (uniqueProposalIds.length > 0) {
    proposalsResult = await readProposalsForGet({
      stores,
      ctx,
      userRow,
      proposalIds: uniqueProposalIds,
      proposalView: input.proposal_view ?? 'summary',
      nowDate,
      timelineCache,
    });
  }

  let ticketsResult: { tickets: NonNullable<GetOutput['tickets']>; missingTicketIds: string[] } | undefined;
  if (uniqueTicketIds.length > 0) {
    ticketsResult = readTicketsForGet({
      indexDb: stores.indexDb,
      controlDb: stores.controlDb,
      ctx,
      userRow,
      ticketIds: uniqueTicketIds,
      timelineCache,
    });
  }

  return {
    items,
    missing_ids: missingIds,
    ...(proposalsResult !== undefined ? { proposals: proposalsResult.proposals } : {}),
    missing_proposal_ids: proposalsResult?.missingProposalIds ?? [],
    ...(ticketsResult !== undefined ? { tickets: ticketsResult.tickets } : {}),
    missing_ticket_ids: ticketsResult?.missingTicketIds ?? [],
  };
}
