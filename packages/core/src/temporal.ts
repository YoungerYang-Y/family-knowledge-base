import type {
  Audience,
  DecisionGovernanceRecord,
  DecisionStateView,
  EntryFrontmatter,
  RevisionRef,
  ValidityStatus,
} from '@fkb/schema';
import {
  computeEntryContentHash,
  type CaptureRecentRow,
  type EntryHistoryRow,
  type EntryMetaRow,
  type IndexDatabase,
} from '@fkb/storage';
import { rowToFrontmatterFromIndex } from './frontmatter-mapper.js';
import { canAccessSpace, type AuthContext } from './authz.js';

export interface CrossIdCutInfo {
  cutMs: number;
  successors: EntryMetaRow[];
  activeSuccessorIds: string[];
}

export interface TimelineCache {
  metaById: Map<string, EntryMetaRow | null>;
  historyByEntryId: Map<string, EntryHistoryRow[]>;
  successorsByEntryId: Map<string, EntryMetaRow[]>;
  crossCutByEntryId: Map<string, CrossIdCutInfo>;
  resolvedByKey: Map<string, ResolvedRevision[]>;
  decisionGovById: Map<string, DecisionGovernanceRecord | null>;
  unconsolidatedCaptures?: CaptureRecentRow[];
  preloadedHistory: boolean;
  preloadedSuccessors: boolean;
  preloadedHistoryIds: Set<string>;
  preloadedSuccessorIds: Set<string>;
}

export function getCachedEntryMeta(
  indexDb: IndexDatabase,
  id: string,
  cache?: TimelineCache,
): EntryMetaRow | null {
  if (cache && cache.metaById.has(id)) {
    return cache.metaById.get(id) ?? null;
  }
  const row = indexDb.getEntryMeta(id);
  cache?.metaById.set(id, row);
  return row;
}

export function getCachedUnconsolidatedCaptures(
  indexDb: IndexDatabase,
  cache?: TimelineCache,
): CaptureRecentRow[] {
  if (cache) {
    if (cache.unconsolidatedCaptures === undefined) {
      cache.unconsolidatedCaptures = indexDb.listRecentCaptures(true);
    }
    return cache.unconsolidatedCaptures;
  }
  return indexDb.listRecentCaptures(true);
}

export function createTimelineCache(
  indexDb: IndexDatabase,
  preloadAll = false,
  initialRows?: readonly EntryMetaRow[],
): TimelineCache {
  const metaById = new Map<string, EntryMetaRow | null>();
  if (initialRows) {
    for (const r of initialRows) {
      metaById.set(r.id, r);
    }
  }
  const historyByEntryId = new Map<string, EntryHistoryRow[]>();
  const successorsByEntryId = new Map<string, EntryMetaRow[]>();
  if (preloadAll) {
    // Only materialize multi-version or diverged history rows; single-version rows equal entries_meta.
    const multiHistory = indexDb.db
      .prepare(
        `SELECT h.*
         FROM entries_history h
         WHERE h.entry_id IN (
           SELECT eh.entry_id
           FROM entries_history eh
           LEFT JOIN entries_meta em ON em.id = eh.entry_id
           GROUP BY eh.entry_id
           HAVING COUNT(*) > 1
               OR MAX(eh.content_hash) != COALESCE(em.content_hash, '')
               OR MAX(eh.version) != COALESCE(em.version, -1)
         )
         ORDER BY h.entry_id ASC, h.seq ASC, h.version ASC`,
      )
      .all() as EntryHistoryRow[];
    for (const h of multiHistory) {
      let list = historyByEntryId.get(h.entry_id);
      if (!list) {
        list = [];
        historyByEntryId.set(h.entry_id, list);
      }
      list.push(h);
    }
    const allSuccessors = indexDb.db
      .prepare('SELECT * FROM entries_meta WHERE supersedes_id IS NOT NULL ORDER BY id ASC')
      .all() as EntryMetaRow[];
    for (const s of allSuccessors) {
      metaById.set(s.id, s);
      if (!s.supersedes_id) continue;
      let list = successorsByEntryId.get(s.supersedes_id);
      if (!list) {
        list = [];
        successorsByEntryId.set(s.supersedes_id, list);
      }
      list.push(s);
    }
  }
  return {
    metaById,
    historyByEntryId,
    successorsByEntryId,
    crossCutByEntryId: new Map(),
    resolvedByKey: new Map(),
    decisionGovById: new Map(),
    preloadedHistory: preloadAll,
    preloadedSuccessors: preloadAll,
    preloadedHistoryIds: new Set(),
    preloadedSuccessorIds: new Set(),
  };
}

/**
 * Batch-preloads cross-ID successors and multi-version/diverged history rows for a bounded
 * set of rows (e.g. `engine.get` entity slice projection), eliminating per-row N+1 queries.
 */
export function preloadTimelineForRows(
  indexDb: IndexDatabase,
  cache: TimelineCache,
  rows: readonly EntryMetaRow[],
): void {
  if (rows.length === 0) return;
  const needSucc: string[] = [];
  const needHist: string[] = [];
  for (const r of rows) {
    cache.metaById.set(r.id, r);
    if (!cache.preloadedSuccessors && !cache.preloadedSuccessorIds.has(r.id) && !cache.successorsByEntryId.has(r.id)) {
      needSucc.push(r.id);
    }
    if (
      r.sensitivity === 'L1' &&
      !cache.preloadedHistory &&
      !cache.preloadedHistoryIds.has(r.id) &&
      !cache.historyByEntryId.has(r.id)
    ) {
      needHist.push(r.id);
    }
  }

  if (needSucc.length > 0) {
    const jsonIds = JSON.stringify(needSucc);
    const succRows = indexDb.db
      .prepare(
        `SELECT * FROM entries_meta
         WHERE supersedes_id IN (SELECT value FROM json_each(?))
         ORDER BY id ASC`,
      )
      .all(jsonIds) as EntryMetaRow[];
    for (const s of succRows) {
      cache.metaById.set(s.id, s);
      if (!s.supersedes_id) continue;
      let list = cache.successorsByEntryId.get(s.supersedes_id);
      if (!list) {
        list = [];
        cache.successorsByEntryId.set(s.supersedes_id, list);
      }
      list.push(s);
    }
    for (const id of needSucc) {
      cache.preloadedSuccessorIds.add(id);
    }
  }

  if (needHist.length > 0) {
    const jsonIds = JSON.stringify(needHist);
    const histRows = indexDb.db
      .prepare(
        `SELECT h.*
         FROM entries_history h
         WHERE h.entry_id IN (
           SELECT eh.entry_id
           FROM entries_history eh
           LEFT JOIN entries_meta em ON em.id = eh.entry_id
           WHERE eh.entry_id IN (SELECT value FROM json_each(?))
           GROUP BY eh.entry_id
           HAVING COUNT(*) > 1
               OR MAX(eh.content_hash) != COALESCE(em.content_hash, '')
               OR MAX(eh.version) != COALESCE(em.version, -1)
         )
         ORDER BY h.entry_id ASC, h.seq ASC, h.version ASC`,
      )
      .all(jsonIds) as EntryHistoryRow[];
    for (const h of histRows) {
      let list = cache.historyByEntryId.get(h.entry_id);
      if (!list) {
        list = [];
        cache.historyByEntryId.set(h.entry_id, list);
      }
      list.push(h);
    }
    for (const id of needHist) {
      cache.preloadedHistoryIds.add(id);
    }
  }
}

export interface ResolvedRevision {
  entryId: string;
  version: number;
  contentHash: string;
  frontmatter: EntryFrontmatter;
  bodyPlain: string | null;
  validity: ValidityStatus;
  effectiveEndMs: number;
  supersededById?: string;
  isCurrentVersion: boolean;
}

/**
 * Computes the earliest cross-ID supersession cut boundary for `entryId`.
 * A successor deprecated/deleted BEFORE its `valid_from` (`deprecated_at < valid_from`)
 * is treated as canceled prior to activation and releases the predecessor's original lifespan.
 * A successor deprecated/deleted AT OR AFTER its `valid_from` retains its cut boundary so
 * the predecessor never resurrects.
 */
export function computeCrossIdCutInfo(
  indexDb: IndexDatabase,
  entryId: string,
  cache?: TimelineCache,
): CrossIdCutInfo {
  const cached = cache?.crossCutByEntryId.get(entryId);
  if (cached) return cached;

  let allSuccessors: EntryMetaRow[];
  if (cache) {
    if (cache.preloadedSuccessors || cache.preloadedSuccessorIds.has(entryId)) {
      allSuccessors = cache.successorsByEntryId.get(entryId) ?? [];
    } else {
      const existing = cache.successorsByEntryId.get(entryId);
      if (existing) {
        allSuccessors = existing;
      } else {
        allSuccessors = indexDb.listSuccessors(entryId);
        cache.successorsByEntryId.set(entryId, allSuccessors);
        cache.preloadedSuccessorIds.add(entryId);
      }
    }
  } else {
    allSuccessors = indexDb.listSuccessors(entryId);
  }

  let cutMs = Number.POSITIVE_INFINITY;
  const activeSuccessorIds: string[] = [];

  for (const s of allSuccessors) {
    // P1-01: Cut predecessor at successor's earliest effective valid_from (`first_valid_from`)
    const sFirstValidFrom =
      s.first_valid_from && s.first_valid_from.trim().length > 0 ? s.first_valid_from : s.valid_from;
    const sValidFromMs = Date.parse(sFirstValidFrom);
    if (s.stage === 'deprecated' || s.stage === 'deleted') {
      const depMs = Date.parse(s.deprecated_at ?? s.recorded_at);
      if (depMs < sValidFromMs) {
        // Canceled before taking effect -> releases predecessor
        continue;
      }
      // Deprecated/deleted after taking effect -> retains cut boundary, not an active guidance target
      if (sValidFromMs < cutMs) cutMs = sValidFromMs;
      continue;
    }
    if (sValidFromMs < cutMs) cutMs = sValidFromMs;
    activeSuccessorIds.push(s.id);
  }

  const result: CrossIdCutInfo = { cutMs, successors: allSuccessors, activeSuccessorIds };
  cache?.crossCutByEntryId.set(entryId, result);
  return result;
}

function historyRowToResolvedInput(row: EntryHistoryRow): {
  fm: EntryFrontmatter;
  bodyPlain: string;
  contentHash: string;
} {
  const fm = JSON.parse(row.frontmatter_json) as EntryFrontmatter;
  const contentHash = row.content_hash || computeEntryContentHash(fm, row.body_plain);
  return { fm, bodyPlain: row.body_plain, contentHash };
}

/**
 * Resolves all surviving revisions of an entry and classifies each revision's validity at `asOfMs`.
 * Always compares timestamps via epoch milliseconds (`Date.parse`) so cross-timezone equal instants
 * produce identical results.
 */
export function resolveEntryTimeline(
  indexDb: IndexDatabase,
  currentMeta: EntryMetaRow,
  asOfMs: number,
  cache?: TimelineCache,
): ResolvedRevision[] {
  if (currentMeta.stage === 'deleted') return [];
  const cacheKey = `${currentMeta.id}@${asOfMs}`;
  const cached = cache?.resolvedByKey.get(cacheKey);
  if (cached) return cached;

  const crossCut = computeCrossIdCutInfo(indexDb, currentMeta.id, cache);
  const crossCutPrimarySuccessor = crossCut.activeSuccessorIds[0];

  // P1-03: Non-L1 entries (L2 and L3_POINTER) never expand historical revisions.
  if (currentMeta.sensitivity !== 'L1') {
    const fm = rowToFrontmatterFromIndex(currentMeta);
    const isL2 = currentMeta.sensitivity === 'L2';
    const bodyPlain = isL2 ? null : (currentMeta.body_plain ?? '');
    const contentHash = currentMeta.content_hash || computeEntryContentHash(fm, bodyPlain ?? '');
    const validFromMs = Date.parse(fm.valid_from);
    const ownUntilMs = fm.valid_until ? Date.parse(fm.valid_until) : Number.POSITIVE_INFINITY;
    const endMs = Math.min(ownUntilMs, crossCut.cutMs);

    let validity: ValidityStatus;
    let supersededById: string | undefined;
    if (fm.stage === 'deprecated') {
      const depMs = Date.parse(fm.deprecated_at ?? fm.recorded_at);
      validity = depMs < validFromMs ? 'canceled' : 'deprecated';
    } else if (fm.stage === 'superseded' && !Number.isFinite(crossCut.cutMs)) {
      validity = 'superseded';
    } else if (asOfMs < validFromMs) {
      validity = 'not_yet_valid';
    } else if (asOfMs < endMs) {
      validity = 'effective';
    } else if (crossCut.cutMs < ownUntilMs && asOfMs >= crossCut.cutMs) {
      validity = 'superseded';
      supersededById = crossCutPrimarySuccessor;
    } else {
      validity = 'expired';
    }

    const single: ResolvedRevision[] = [
      {
        entryId: currentMeta.id,
        version: fm.version,
        contentHash,
        frontmatter: fm,
        bodyPlain,
        validity,
        effectiveEndMs: endMs,
        supersededById,
        isCurrentVersion: true,
      },
    ];
    cache?.resolvedByKey.set(cacheKey, single);
    return single;
  }

  let historyRows: EntryHistoryRow[];
  if (cache) {
    if (cache.preloadedHistory || cache.preloadedHistoryIds.has(currentMeta.id)) {
      historyRows = cache.historyByEntryId.get(currentMeta.id) ?? [];
    } else {
      const existing = cache.historyByEntryId.get(currentMeta.id);
      if (existing) {
        historyRows = existing;
      } else {
        historyRows = indexDb.listHistoryVersions(currentMeta.id);
        cache.historyByEntryId.set(currentMeta.id, historyRows);
        cache.preloadedHistoryIds.add(currentMeta.id);
      }
    }
  } else {
    historyRows = indexDb.listHistoryVersions(currentMeta.id);
  }
  const versions =
    historyRows.length > 0
      ? historyRows.map(historyRowToResolvedInput)
      : (() => {
          const fm = rowToFrontmatterFromIndex(currentMeta);
          const bodyPlain = currentMeta.body_plain ?? '';
          return [
            {
              fm,
              bodyPlain,
              contentHash: currentMeta.content_hash || computeEntryContentHash(fm, bodyPlain),
            },
          ];
        })();

  const resolved: ResolvedRevision[] = [];
  for (let i = 0; i < versions.length; i++) {
    const cur = versions[i]!;
    const fm = cur.fm;
    const validFromMs = Date.parse(fm.valid_from);
    const ownUntilMs = fm.valid_until ? Date.parse(fm.valid_until) : Number.POSITIVE_INFINITY;
    const isLatest = i === versions.length - 1;

    if (fm.stage === 'deprecated') {
      const depMs = Date.parse(fm.deprecated_at ?? fm.recorded_at);
      resolved.push({
        entryId: currentMeta.id,
        version: fm.version,
        contentHash: cur.contentHash,
        frontmatter: fm,
        bodyPlain: cur.bodyPlain,
        validity: depMs < validFromMs ? 'canceled' : 'deprecated',
        effectiveEndMs: depMs,
        isCurrentVersion: isLatest,
      });
      continue;
    }

    let laterSameIdCutMs = Number.POSITIVE_INFINITY;
    let cutByDeprecate = false;
    for (let j = i + 1; j < versions.length; j++) {
      const later = versions[j]!.fm;
      const cut =
        later.stage === 'deprecated'
          ? Date.parse(later.deprecated_at ?? later.recorded_at)
          : Date.parse(later.valid_from);
      if (cut < laterSameIdCutMs) {
        laterSameIdCutMs = cut;
        cutByDeprecate = later.stage === 'deprecated';
      }
    }

    const endMs = Math.min(ownUntilMs, laterSameIdCutMs, crossCut.cutMs);
    let validity: ValidityStatus;
    let supersededById: string | undefined;

    if (
      isLatest &&
      currentMeta.stage === 'superseded' &&
      !Number.isFinite(crossCut.cutMs) &&
      !Number.isFinite(laterSameIdCutMs)
    ) {
      // Legacy standalone superseded stub without explicit successor row
      validity = 'superseded';
    } else if (asOfMs < validFromMs) {
      validity = 'not_yet_valid';
    } else if (asOfMs < endMs) {
      validity = 'effective';
    } else if (laterSameIdCutMs <= crossCut.cutMs && laterSameIdCutMs < ownUntilMs) {
      validity = cutByDeprecate ? 'deprecated' : 'superseded';
      if (!cutByDeprecate) supersededById = currentMeta.id;
    } else if (crossCut.cutMs < ownUntilMs && asOfMs >= crossCut.cutMs) {
      validity = 'superseded';
      supersededById = crossCutPrimarySuccessor;
    } else {
      validity = 'expired';
    }

    resolved.push({
      entryId: currentMeta.id,
      version: fm.version,
      contentHash: cur.contentHash,
      frontmatter: fm,
      bodyPlain: cur.bodyPlain,
      validity,
      effectiveEndMs: endMs,
      supersededById,
      isCurrentVersion: isLatest,
    });
  }

  cache?.resolvedByKey.set(cacheKey, resolved);
  return resolved;
}

/** Returns the single revision effective at `asOfMs`, or null if none is effective. */
export function getEffectiveVersionAt(
  indexDb: IndexDatabase,
  currentMeta: EntryMetaRow,
  asOfMs: number,
  cache?: TimelineCache,
): ResolvedRevision | null {
  const timeline = resolveEntryTimeline(indexDb, currentMeta, asOfMs, cache);
  for (let i = timeline.length - 1; i >= 0; i--) {
    const rev = timeline[i]!;
    if (rev.validity === 'effective') return rev;
  }
  return null;
}

/**
 * Follows visible supersession chain from `entryId` to find a currently effective visible
 * successor at `asOfMs` (used for old-term guidance in M07 without ever leaking unauthorized entries).
 */
export function resolveVisibleEffectiveSuccessor(
  indexDb: IndexDatabase,
  ctx: AuthContext,
  entryId: string,
  asOfMs: number,
  cache?: TimelineCache,
): { meta: EntryMetaRow; revision: ResolvedRevision } | null {
  const visited = new Set<string>([entryId]);
  const queue: string[] = [entryId];

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const currentMeta = getCachedEntryMeta(indexDb, currentId, cache);
    if (currentMeta && currentMeta.stage !== 'deleted') {
      if (
        !canAccessSpace(ctx, {
          audience: currentMeta.audience as Audience,
          owner_id: currentMeta.owner_id ?? undefined,
          domain: currentMeta.domain,
        })
      ) {
        continue;
      }
      const eff = getEffectiveVersionAt(indexDb, currentMeta, asOfMs, cache);
      if (eff && currentId !== entryId) {
        return { meta: currentMeta, revision: eff };
      }
    }

    const cutInfo = computeCrossIdCutInfo(indexDb, currentId, cache);
    for (const succId of cutInfo.activeSuccessorIds) {
      if (visited.has(succId)) continue;
      visited.add(succId);
      const succMeta = getCachedEntryMeta(indexDb, succId, cache);
      if (!succMeta || succMeta.stage === 'deleted') continue;
      if (
        !canAccessSpace(ctx, {
          audience: succMeta.audience as Audience,
          owner_id: succMeta.owner_id ?? undefined,
          domain: succMeta.domain,
        })
      ) {
        continue;
      }
      const eff = getEffectiveVersionAt(indexDb, succMeta, asOfMs, cache);
      if (eff) {
        return { meta: succMeta, revision: eff };
      }
      queue.push(succId);
    }
  }

  return null;
}

/**
 * Verifies a single RevisionRef for decision execution/validation evidence against caller space
 * permissions and temporal effectiveness at `asOfMs`.
 */
export function isEvidenceRefVerifiableForCaller(
  indexDb: IndexDatabase,
  ctx: AuthContext,
  ref: RevisionRef,
  asOfMs: number,
  cache?: TimelineCache,
): boolean {
  const meta = getCachedEntryMeta(indexDb, ref.entry_id, cache);
  if (!meta || meta.stage === 'deleted' || meta.stage === 'deprecated') return false;
  if (meta.sensitivity !== 'L1') return false;
  if (
    !canAccessSpace(ctx, {
      audience: meta.audience as Audience,
      owner_id: meta.owner_id ?? undefined,
      domain: meta.domain,
    })
  ) {
    return false;
  }
  const eff = getEffectiveVersionAt(indexDb, meta, asOfMs, cache);
  if (!eff) return false;
  return eff.version === ref.version && eff.contentHash === ref.content_hash;
}

/**
 * Evaluates a `decision` entry's confirmation & execution state dynamically at read time.
 * - Binds strictly to `(entry_id, version, content_hash)`: if decision is revised or rolled back,
 *   confirmation & progress do not carry over.
 * - Re-checks implementation & validation evidence against caller permissions & validity at `asOfMs`,
 *   downgrading `validated -> implemented -> unknown` if evidence is no longer provable.
 */
export function evaluateDecisionState(
  indexDb: IndexDatabase,
  ctx: AuthContext,
  fm: EntryFrontmatter,
  contentHash: string,
  asOfMs: number,
  cache?: TimelineCache,
): DecisionStateView | undefined {
  if (fm.type !== 'decision') return undefined;
  let gov: DecisionGovernanceRecord | null;
  if (cache && cache.decisionGovById.has(fm.id)) {
    gov = cache.decisionGovById.get(fm.id) ?? null;
  } else {
    gov = indexDb.getDecisionGovernance(fm.id);
    cache?.decisionGovById.set(fm.id, gov);
  }
  if (
    !gov ||
    gov.revision.entry_id !== fm.id ||
    gov.revision.version !== fm.version ||
    gov.revision.content_hash !== contentHash
  ) {
    return {
      confirmed: false,
      execution_status: 'unknown',
    };
  }

  const base: DecisionStateView = {
    confirmed: true,
    confirmed_by: gov.confirmed_by,
    confirmed_at: gov.confirmed_at,
    confirmed_revision: gov.revision,
    execution_status: 'unknown',
  };

  if (gov.execution_status === 'unknown' || gov.execution_status === 'not_started') {
    return { ...base, execution_status: gov.execution_status };
  }

  const validImpl = gov.implementation_evidence.filter(
    (ref) => ref.entry_id !== fm.id && isEvidenceRefVerifiableForCaller(indexDb, ctx, ref, asOfMs, cache),
  );
  const hasAllImpl =
    gov.implementation_evidence.length > 0 && validImpl.length === gov.implementation_evidence.length;

  const implIds = new Set(validImpl.map((r) => r.entry_id));
  const validVal = gov.validation_evidence.filter(
    (ref) => ref.entry_id !== fm.id && isEvidenceRefVerifiableForCaller(indexDb, ctx, ref, asOfMs, cache),
  );
  const hasIndependentVal =
    gov.validation_evidence.length > 0 &&
    validVal.length === gov.validation_evidence.length &&
    validVal.some((r) => !implIds.has(r.entry_id));

  if (gov.execution_status === 'validated') {
    if (hasAllImpl && hasIndependentVal) {
      return {
        ...base,
        execution_status: 'validated',
        implementation_evidence: validImpl,
        validation_evidence: validVal,
        ...(gov.validation_scope ? { validation_scope: gov.validation_scope } : {}),
      };
    }
    if (hasAllImpl) {
      return {
        ...base,
        execution_status: 'implemented',
        implementation_evidence: validImpl,
      };
    }
    return { ...base, execution_status: 'unknown' };
  }

  // gov.execution_status === 'implemented'
  if (hasAllImpl) {
    return {
      ...base,
      execution_status: 'implemented',
      implementation_evidence: validImpl,
    };
  }
  return { ...base, execution_status: 'unknown' };
}
