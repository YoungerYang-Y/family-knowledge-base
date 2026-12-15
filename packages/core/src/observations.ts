import {
  FkbError,
  type Audience,
  type EntryFrontmatter,
  type ObservationEvidenceItem,
  type ObservationStatusView,
  type RevisionRef,
} from '@fkb/schema';
import type { CaptureStreamStore, IndexDatabase } from '@fkb/storage';
import { rowToFrontmatterFromIndex } from './archive.js';
import { canAccessSpace, type AuthContext } from './authz.js';
import {
  getCachedEntryMeta,
  getCachedUnconsolidatedCaptures,
  getEffectiveVersionAt,
  resolveEntryTimeline,
  type TimelineCache,
} from './temporal.js';

export interface ObservationReadEvaluation {
  blocked: boolean;
  blockReason?: 'source_deleted' | 'source_unauthorized';
  exitsDefaultAnswer: boolean;
  status: ObservationStatusView;
}

function isSameL1Space(
  a: { audience: string; owner_id?: string | null; domain: string },
  b: { audience: string; owner_id?: string | null; domain: string },
): boolean {
  if (a.audience !== b.audience) return false;
  if (a.audience === 'private') return Boolean(a.owner_id && a.owner_id === b.owner_id);
  if (a.audience === 'workspace') return a.domain === b.domain;
  return true;
}

function isActiveCaptureVerifiable(
  indexDb: IndexDatabase,
  captureStore: CaptureStreamStore | null,
  captureId: string,
  expectedSpace: { audience: string; owner_id?: string | null; domain: string },
): boolean {
  const recent = indexDb.db
    .prepare('SELECT id, audience, owner_id, domain FROM captures_recent WHERE id = ?')
    .get(captureId) as { id: string; audience: string; owner_id: string | null; domain: string } | undefined;
  if (recent) {
    return isSameL1Space(recent, expectedSpace);
  }
  if (!captureStore) return false;
  // Only active uncompacted monthly JSONL shards can verify new evidence (never .tombstone.jsonl).
  const active = captureStore.readAllActiveCaptures();
  const found = active.find((c) => c.id === captureId);
  if (!found) return false;
  return isSameL1Space(
    { audience: found.audience, owner_id: found.owner_id ?? null, domain: found.domain },
    expectedSpace,
  );
}

function collectDirectAncestorEntryIds(fm: EntryFrontmatter): string[] {
  const ids: string[] = [];
  for (const rel of fm.relations) {
    if (rel.rel === 'derived_from' && rel.target_id.trim()) {
      ids.push(rel.target_id);
    }
  }
  if (fm.supersedes_id) {
    ids.push(fm.supersedes_id);
  }
  for (const cid of fm.source.capture_ids) {
    if (cid.startsWith('entry:')) {
      const ref = cid.slice('entry:'.length).trim();
      if (ref) ids.push(ref);
    }
  }
  for (const ev of fm.evidence ?? []) {
    if (ev.entry_id.trim()) ids.push(ev.entry_id);
  }
  return ids;
}

/**
 * Walks the transitive ancestor lineage of `rootEntryId` (`derived_from`, `supersedes_id`,
 * `entry:*`, `evidence`) and returns a block reason if any ancestor is deleted, non-L1,
 * or outside caller's accessible space (P1-05).
 */
function inspectTransitiveAncestorAccess(
  indexDb: IndexDatabase,
  evidence: ObservationEvidenceItem,
  opts: {
    ctx?: AuthContext | null;
    expectedSpace?: { audience: string; owner_id?: string | null; domain: string };
    cache?: TimelineCache;
  },
): { ok: true; ancestors: RevisionRef[] } | { ok: false; reason: 'source_deleted' | 'source_unauthorized' | 'space_mismatch'; ancestorId: string } {
  const visited = new Set<string>();
  const queue = indexDb.evidenceDependencyIds([evidence]);
  const ancestors: RevisionRef[] = [];

  while (queue.length > 0) {
    const curId = queue.shift()!;
    if (visited.has(curId)) continue;
    visited.add(curId);

    const meta = getCachedEntryMeta(indexDb, curId, opts.cache);
    if (!meta || meta.stage === 'deleted') {
      return { ok: false, reason: 'source_deleted', ancestorId: curId };
    }
    if (meta.sensitivity !== 'L1') {
      return { ok: false, reason: 'source_unauthorized', ancestorId: curId };
    }
    if (
      opts.ctx &&
      !canAccessSpace(opts.ctx, {
        audience: meta.audience as Audience,
        owner_id: meta.owner_id ?? undefined,
        domain: meta.domain,
      })
    ) {
      return { ok: false, reason: 'source_unauthorized', ancestorId: curId };
    }
    if (opts.expectedSpace && !isSameL1Space(meta, opts.expectedSpace)) {
      return { ok: false, reason: 'space_mismatch', ancestorId: curId };
    }

    if (meta.id !== evidence.entry_id) {
      ancestors.push({ entry_id: meta.id, version: meta.version, content_hash: meta.content_hash });
    }
    const fm = rowToFrontmatterFromIndex(meta);
    for (const parentId of collectDirectAncestorEntryIds(fm)) {
      if (!visited.has(parentId)) {
        queue.push(parentId);
      }
    }
  }

  return { ok: true, ancestors };
}

/**
 * Resolves verifiable root source tokens (`cap:<id>` or `entry:<origin_id>`) for an evidence entry.
 * Returns `null` if lineage is cyclic, mixed with unverifiable/compacted captures, non-verified,
 * suggestion/reference/observation, or an unverified auto-commit without sources ("来源不明不加票").
 */
export function resolveEntryVerifiedRoots(
  indexDb: IndexDatabase,
  captureStore: CaptureStreamStore | null,
  entryId: string,
  expectedSpace: { audience: string; owner_id?: string | null; domain: string },
  visited: Set<string> = new Set(),
  allowedCompactedCaptureIds?: ReadonlySet<string>,
  at?: { asOfMs: number; cache?: TimelineCache; predecessor?: boolean },
): string[] | null {
  if (visited.has(entryId)) return null;
  const nextVisited = new Set(visited);
  nextVisited.add(entryId);

  const meta = getCachedEntryMeta(indexDb, entryId, at?.cache);
  if (!meta || meta.stage === 'deleted' || meta.sensitivity !== 'L1') return null;
  if (!isSameL1Space(meta, expectedSpace)) return null;

  // 计票使用所问时点的性质与来源。取代链中的前版仅标识原始来源，无须仍在生效。
  const revision = at && getEffectiveVersionAt(indexDb, meta, at.asOfMs, at.cache);
  if (at && !revision && !at.predecessor) return null;
  const fm = revision?.frontmatter ?? rowToFrontmatterFromIndex(meta);
  const asOf = at && { asOfMs: at.asOfMs, cache: at.cache };
  if (
    fm.confidence !== 'verified' ||
    fm.knowledge_kind === 'suggestion' ||
    fm.knowledge_kind === 'reference' ||
    fm.knowledge_kind === 'observation'
  ) {
    return null;
  }

  const verifyCaptureToken = (cid: string): string[] | null => {
    if (cid.startsWith('entry:')) {
      const refId = cid.slice('entry:'.length).trim();
      if (!refId) return null;
      return resolveEntryVerifiedRoots(
        indexDb,
        captureStore,
        refId,
        expectedSpace,
        nextVisited,
        allowedCompactedCaptureIds,
        asOf,
      );
    }
    if (isActiveCaptureVerifiable(indexDb, captureStore, cid, expectedSpace)) {
      return [`cap:${cid}`];
    }
    // 读取时只保留归档时已核实的流水。审批时还必须核实压实墓碑。
    if (allowedCompactedCaptureIds?.has(cid) && (!captureStore || captureStore.hasCompactedTombstone(cid))) {
      return [`cap:${cid}`];
    }
    return null;
  };

  const derivedFromIds = fm.relations
    .filter((r) => r.rel === 'derived_from')
    .map((r) => r.target_id);
  const captureIds = fm.source.capture_ids;

  const roots = new Set<string>();

  if (derivedFromIds.length > 0) {
    for (const targetId of derivedFromIds) {
      const inherited = resolveEntryVerifiedRoots(
        indexDb,
        captureStore,
        targetId,
        expectedSpace,
        nextVisited,
        allowedCompactedCaptureIds,
        asOf,
      );
      if (!inherited || inherited.length === 0) return null;
      for (const tok of inherited) roots.add(tok);
    }
    for (const cid of captureIds) {
      const resolved = verifyCaptureToken(cid);
      if (!resolved || resolved.length === 0) return null;
      for (const tok of resolved) roots.add(tok);
    }
    return [...roots].sort();
  }

  if (captureIds.length > 0) {
    for (const cid of captureIds) {
      const resolved = verifyCaptureToken(cid);
      if (!resolved || resolved.length === 0) return null;
      for (const tok of resolved) roots.add(tok);
    }
    return [...roots].sort();
  }

  // No derived_from and no capture_ids: walk supersedes_id chain to first original archive
  if (fm.supersedes_id) {
    return resolveEntryVerifiedRoots(
      indexDb,
      captureStore,
      fm.supersedes_id,
      expectedSpace,
      nextVisited,
      allowedCompactedCaptureIds,
      asOf && { ...asOf, predecessor: true },
    );
  }

  // Direct original archive: requires human verification (approveProposal / Admin UI / bootstrap / confirmed decision)
  const hasDecisionGov =
    fm.type === 'decision' &&
    Boolean(
      indexDb.getDecisionGovernance(fm.id) &&
        indexDb.getDecisionGovernance(fm.id)?.revision.version === fm.version,
    );
  if (fm.origin_verified === true || hasDecisionGov) {
    return [`entry:${fm.id}`];
  }

  return null;
}

/**
 * Union-Find connected-component count over supporting evidence items sharing any root source token.
 * Overlapping root sets merge transitively; items without verifiable roots contribute 0 votes.
 */
export function computeProofCount(items: ReadonlyArray<{ verified_sources?: string[] }>): number {
  const valid = items
    .map((item) => Array.from(new Set(item.verified_sources ?? [])))
    .filter((roots) => roots.length > 0);
  if (valid.length === 0) return 0;

  const parent = valid.map((_, i) => i);
  const find = (x: number): number => {
    let cur = x;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]!]!;
      cur = parent[cur]!;
    }
    return cur;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  const tokenOwner = new Map<string, number>();
  for (let i = 0; i < valid.length; i++) {
    for (const token of valid[i]!) {
      const prev = tokenOwner.get(token);
      if (prev !== undefined) {
        union(prev, i);
      } else {
        tokenOwner.set(token, i);
      }
    }
  }

  const components = new Set<number>();
  for (let i = 0; i < valid.length; i++) {
    components.add(find(i));
  }
  return components.size;
}

/**
 * Validates an observation proposal (on `propose` and again right before `approveProposal` publishes),
 * stamps verified root sources onto each evidence item, and detects conflicts with confirmed records.
 */
export function verifyObservationProposal(
  indexDb: IndexDatabase,
  captureStore: CaptureStreamStore | null,
  ctx: AuthContext | null,
  fm: EntryFrontmatter,
  nowMs: number,
  mode: 'propose' | 'approve',
): { stampedEvidence: ObservationEvidenceItem[]; hasConflict: boolean } {
  const evidence = fm.evidence ?? [];
  if (fm.sensitivity !== 'L1') {
    throw new FkbError('ERR_INVALID_ARGUMENT', '观察仅允许 L1 敏感度');
  }
  if (evidence.length === 0 || !evidence.some((e) => e.role === 'supports')) {
    throw new FkbError('ERR_INVALID_ARGUMENT', '观察至少需要一条 supports 证据');
  }

  const seenIds = new Set<string>();
  const stampedEvidence: ObservationEvidenceItem[] = [];
  let hasConflict = false;

  for (const ev of evidence) {
    if (seenIds.has(ev.entry_id)) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '同一条证据不得重复引用或兼报正反角色');
    }
    seenIds.add(ev.entry_id);

    const srcMeta = indexDb.getEntryMeta(ev.entry_id);
    if (!srcMeta || srcMeta.stage === 'deleted') {
      throw new FkbError(
        mode === 'approve' ? 'ERR_OPTIMISTIC_LOCK_CONFLICT' : 'ERR_INVALID_ARGUMENT',
        `证据条目 ${ev.entry_id} 不存在或已删除`,
      );
    }
    if (ctx) {
      if (
        !canAccessSpace(ctx, {
          audience: srcMeta.audience as Audience,
          owner_id: srcMeta.owner_id ?? undefined,
          domain: srcMeta.domain,
        })
      ) {
        throw new FkbError('ERR_SPACE_FORBIDDEN', `无权引用空间外证据条目 ${ev.entry_id}`);
      }
    }
    if (srcMeta.sensitivity !== 'L1') {
      throw new FkbError('ERR_INVALID_ARGUMENT', '首版观察仅允许引用同空间 L1 证据');
    }
    if (
      !isSameL1Space(
        { audience: srcMeta.audience, owner_id: srcMeta.owner_id, domain: srcMeta.domain },
        { audience: fm.audience, owner_id: fm.owner_id ?? null, domain: fm.domain },
      )
    ) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '观察与全部原始证据必须同属一个 L1 空间');
    }
    if (srcMeta.knowledge_kind === 'observation') {
      throw new FkbError('ERR_INVALID_ARGUMENT', '禁止观察互相作证');
    }

    // P1-05: Walk transitive ancestor lineage (derived_from / supersedes_id / entry:*) so deleted,
    // L2-upgraded, or out-of-space ancestors can never be laundered through an intermediate L1 entry.
    const ancestorCheck = inspectTransitiveAncestorAccess(indexDb, ev, {
      ctx,
      expectedSpace: {
        audience: fm.audience,
        owner_id: fm.owner_id ?? null,
        domain: fm.domain,
      },
    });
    if (!ancestorCheck.ok) {
      if (ancestorCheck.reason === 'source_deleted') {
        throw new FkbError(
          mode === 'approve' ? 'ERR_OPTIMISTIC_LOCK_CONFLICT' : 'ERR_INVALID_ARGUMENT',
          `证据祖先条目 ${ancestorCheck.ancestorId} 不存在或已删除`,
        );
      }
      if (ancestorCheck.reason === 'source_unauthorized') {
        throw new FkbError(
          ctx ? 'ERR_SPACE_FORBIDDEN' : 'ERR_INVALID_ARGUMENT',
          `证据祖先条目 ${ancestorCheck.ancestorId} 不可访问或非 L1 敏感度`,
        );
      }
      throw new FkbError(
        'ERR_INVALID_ARGUMENT',
        `证据祖先条目 ${ancestorCheck.ancestorId} 与观察不在同一 L1 空间`,
      );
    }

    if (ev.ancestor_revisions?.some(ref => !ancestorCheck.ancestors.some(current =>
      current.entry_id === ref.entry_id && current.version === ref.version && current.content_hash === ref.content_hash
    ))) {
      throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', '观察的间接来源已变更，请重新取证');
    }
    const eff = getEffectiveVersionAt(indexDb, srcMeta, nowMs);
    if (!eff || eff.version !== ev.version || eff.contentHash !== ev.content_hash) {
      throw new FkbError(
        mode === 'approve' ? 'ERR_OPTIMISTIC_LOCK_CONFLICT' : 'ERR_INVALID_ARGUMENT',
        `证据条目 ${ev.entry_id} 未与当前有效版本及内容摘要匹配，请重新取证`,
      );
    }

    if (ev.role === 'contradicts') {
      hasConflict = true;
    }

    // Check if observation explicitly declares a contradicts relation to a confirmed record
    if (
      srcMeta.type === 'decision' &&
      ev.role === 'contradicts' &&
      indexDb.getDecisionGovernance(srcMeta.id)?.revision.content_hash === eff.contentHash
    ) {
      hasConflict = true;
    }

    // Resolve fresh from active captures & verified archives. On `approve`, ONLY allow
    // already-stamped `cap:<id>` tokens whose monthly shard was legitimately compacted into
    // `.tombstone.jsonl` after queuing, still re-verifying the entire ancestor lineage (P1-05).
    const expectedSpace = {
      audience: fm.audience,
      owner_id: fm.owner_id ?? null,
      domain: fm.domain,
    };
    let roots = resolveEntryVerifiedRoots(indexDb, captureStore, ev.entry_id, expectedSpace);
    if (roots === null && mode === 'approve' && ev.verified_sources && ev.verified_sources.length > 0) {
      const compactedCapIds = new Set(
        ev.verified_sources
          .filter((tok) => tok.startsWith('cap:'))
          .map((tok) => tok.slice('cap:'.length))
          .filter((cid) => cid.length > 0 && Boolean(captureStore?.hasCompactedTombstone(cid))),
      );
      if (compactedCapIds.size > 0) {
        roots = resolveEntryVerifiedRoots(
          indexDb,
          captureStore,
          ev.entry_id,
          expectedSpace,
          new Set(),
          compactedCapIds,
        );
      }
    }

    stampedEvidence.push({
      entry_id: ev.entry_id,
      version: ev.version,
      content_hash: ev.content_hash,
      role: ev.role,
      ancestor_revisions: ancestorCheck.ancestors,
      ...(roots && roots.length > 0 ? { verified_sources: roots } : {}),
    });
  }

  // Also check if observation has a `contradicts` relation targeting a confirmed record
  for (const rel of fm.relations) {
    if (rel.rel === 'contradicts') {
      hasConflict = true;
    }
  }

  return { stampedEvidence, hasConflict };
}

/**
 * Evaluates an archived observation at read time against caller permissions and `asOfMs`.
 * - If ANY evidence source is deleted -> `blocked: true` (blocks all read paths including history).
 * - If ANY evidence source is unauthorized or non-L1 -> `blocked: true` (hides observation & count).
 * - Computes `proof_count` over currently effective & hash-matching supporting evidence via Union-Find.
 * - `stale` and `contested` are independent and may coexist.
 */
export function evaluateObservationAtRead(
  indexDb: IndexDatabase,
  ctx: AuthContext,
  obsFm: EntryFrontmatter,
  asOfMs: number,
  timelineCache?: TimelineCache,
): ObservationReadEvaluation {
  const evidence = obsFm.evidence ?? [];
  const matchingSupports: ObservationEvidenceItem[] = [];
  const activeSupportIds: string[] = [];
  const activeContradictIds: string[] = [];
  let anyMismatch = false;

  for (const ev of evidence) {
    const lineage = inspectTransitiveAncestorAccess(indexDb, ev, {
      ctx,
      expectedSpace: obsFm,
      cache: timelineCache,
    });
    if (!lineage.ok) {
      return {
        blocked: true,
        blockReason: lineage.reason === 'source_deleted' ? 'source_deleted' : 'source_unauthorized',
        exitsDefaultAnswer: true,
        status: {
          stale: lineage.reason === 'source_deleted',
          contested: false,
          proof_count: 0,
          recheck_pending_captures: false,
          active_support_ids: [],
          active_contradict_ids: [],
        },
      };
    }

    const srcMeta = getCachedEntryMeta(indexDb, ev.entry_id, timelineCache)!;
    const eff = getEffectiveVersionAt(indexDb, srcMeta, asOfMs, timelineCache);
    const matches = Boolean(eff && eff.version === ev.version && eff.contentHash === ev.content_hash);
    const ancestorsMatch = (ev.ancestor_revisions ?? []).every(ref => {
      const ancestor = getCachedEntryMeta(indexDb, ref.entry_id, timelineCache);
      if (!ancestor) return false;
      return resolveEntryTimeline(indexDb, ancestor, asOfMs, timelineCache).some(rev =>
        rev.version === ref.version && rev.contentHash === ref.content_hash &&
        (rev.validity === 'effective' || (rev.validity === 'superseded' && rev.isCurrentVersion)),
      );
    });
    if (!matches || !ancestorsMatch) {
      anyMismatch = true;
      continue;
    }

    if (ev.role === 'supports') {
      // 印记只限定原有票的上限，不能在祖先降级、来源成环或根集合变化后继续计票。
      const stamped = ev.verified_sources ?? [];
      if (stamped.length > 0) {
        const captures = new Set(stamped.filter(t => t.startsWith('cap:')).map(t => t.slice(4)));
        const roots = resolveEntryVerifiedRoots(indexDb, null, ev.entry_id, obsFm, new Set(), captures,
          { asOfMs, cache: timelineCache });
        if (!roots || roots.length !== stamped.length || !roots.every(t => stamped.includes(t))) {
          anyMismatch = true;
          continue;
        }
      }
      matchingSupports.push(ev);
      activeSupportIds.push(ev.entry_id);
    } else {
      activeContradictIds.push(ev.entry_id);
    }
  }

  // P1-06: Check outgoing `contradicts` relations declared by this observation against targets effective at asOfMs
  for (const rel of obsFm.relations) {
    if (rel.rel !== 'contradicts') continue;
    const targetMeta = getCachedEntryMeta(indexDb, rel.target_id, timelineCache);
    if (!targetMeta || targetMeta.stage === 'deleted' || targetMeta.sensitivity !== 'L1') continue;
    if (
      !canAccessSpace(ctx, {
        audience: targetMeta.audience as Audience,
        owner_id: targetMeta.owner_id ?? undefined,
        domain: targetMeta.domain,
      })
    ) {
      continue;
    }
    const targetEff = getEffectiveVersionAt(indexDb, targetMeta, asOfMs, timelineCache);
    if (targetEff && !activeContradictIds.includes(targetMeta.id)) {
      activeContradictIds.push(targetMeta.id);
    }
  }

  // P1-07: Check incoming `contradicts` relations from BOTH current entry_relations and historical
  // revisions, verifying the relation actually exists on the candidate's revision effective at `asOfMs`.
  const incomingCandidateIds = new Set<string>();
  for (const row of indexDb.listIncomingRelations(obsFm.id, 'relation', 'contradicts')) {
    incomingCandidateIds.add(row.id);
  }
  const histMentionRows = indexDb.db
    .prepare(
      `SELECT DISTINCT entry_id FROM entries_history
       WHERE instr(frontmatter_json, ?) > 0 AND instr(frontmatter_json, 'contradicts') > 0`,
    )
    .all(obsFm.id) as Array<{ entry_id: string }>;
  for (const h of histMentionRows) {
    incomingCandidateIds.add(h.entry_id);
  }

  for (const candId of incomingCandidateIds) {
    if (candId === obsFm.id) continue;
    const candMeta = getCachedEntryMeta(indexDb, candId, timelineCache);
    if (!candMeta || candMeta.stage === 'deleted' || candMeta.sensitivity !== 'L1') continue;
    if (
      !canAccessSpace(ctx, {
        audience: candMeta.audience as Audience,
        owner_id: candMeta.owner_id ?? undefined,
        domain: candMeta.domain,
      })
    ) {
      continue;
    }
    const candEff = getEffectiveVersionAt(indexDb, candMeta, asOfMs, timelineCache);
    if (
      candEff &&
      candEff.frontmatter.relations.some((r) => r.rel === 'contradicts' && r.target_id === obsFm.id) &&
      !activeContradictIds.includes(candMeta.id)
    ) {
      activeContradictIds.push(candMeta.id);
    }
  }

  const proofCount = computeProofCount(matchingSupports);
  const stale = anyMismatch || proofCount === 0;
  const contested = activeContradictIds.length > 0;

  // Check whether newer unconsolidated visible captures explicitly mention related entities/aliases/tags
  let recheckPendingCaptures = false;
  const obsRecordedMs = Date.parse(obsFm.recorded_at);
  const keywords = new Set<string>();
  for (const a of obsFm.aliases) {
    if (a.trim().length >= 2) keywords.add(a.trim().toLowerCase());
  }
  for (const t of obsFm.tags ?? []) {
    if (t.trim().length >= 2) keywords.add(t.trim().toLowerCase());
  }
  for (const rel of obsFm.relations) {
    const target = getCachedEntryMeta(indexDb, rel.target_id, timelineCache);
    if (
      target &&
      target.stage !== 'deleted' &&
      canAccessSpace(ctx, {
        audience: target.audience as Audience,
        owner_id: target.owner_id ?? undefined,
        domain: target.domain,
      })
    ) {
      if (target.stub_title.trim().length >= 2) keywords.add(target.stub_title.trim().toLowerCase());
      for (const alias of JSON.parse(target.aliases_json || '[]') as string[]) {
        if (alias.trim().length >= 2) keywords.add(alias.trim().toLowerCase());
      }
    }
  }
  if (keywords.size > 0) {
    const unconsolidated = getCachedUnconsolidatedCaptures(indexDb, timelineCache);
    for (const cap of unconsolidated) {
      if (cap.domain !== obsFm.domain) continue;
      if (Date.parse(cap.recorded_at) <= obsRecordedMs) continue;
      if (
        !canAccessSpace(ctx, {
          audience: cap.audience,
          owner_id: cap.owner_id ?? undefined,
          domain: cap.domain,
        })
      ) {
        continue;
      }
      const lower = cap.content_l1.toLowerCase();
      for (const kw of keywords) {
        if (lower.includes(kw)) {
          recheckPendingCaptures = true;
          break;
        }
      }
      if (recheckPendingCaptures) break;
    }
  }

  return {
    blocked: false,
    exitsDefaultAnswer: stale || contested || proofCount === 0,
    status: {
      stale,
      contested,
      proof_count: proofCount,
      recheck_pending_captures: recheckPendingCaptures,
      active_support_ids: activeSupportIds,
      active_contradict_ids: activeContradictIds,
    },
  };
}
