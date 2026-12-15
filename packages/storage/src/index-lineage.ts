import type { EntryFrontmatter, ObservationEvidenceItem } from '@fkb/schema';
import type Database from 'better-sqlite3';

export interface LineageMetaSnapshot {
  id: string;
  stage: string;
  sensitivity: string;
  supersedes_id: string | null;
  relations_json: string;
  source_json: string;
  evidence_json: string;
}

export interface LineageHistoryLookup {
  content_hash: string;
  frontmatter_json: string;
}

export type StatementProvider = (sql: string) => Database.Statement;

/** 当前可见性和历史索引清理必须以同一组来源为准。旧观察从其指定的直接修订恢复关系。 */
export function collectEvidenceDependencyIds(
  stmt: StatementProvider,
  getHistoryRevision: (entryId: string, version: number) => LineageHistoryLookup | null,
  evidence: readonly ObservationEvidenceItem[],
): string[] {
  const ids = new Set<string>();
  const legacy = new Set<string>();
  const addParents = (fm: EntryFrontmatter) => {
    if (fm.supersedes_id) legacy.add(fm.supersedes_id);
    for (const rel of fm.relations) {
      if (rel.rel === 'derived_from') legacy.add(rel.target_id);
    }
  };
  for (const ev of evidence) {
    ids.add(ev.entry_id);
    for (const ref of ev.ancestor_revisions ?? []) ids.add(ref.entry_id);
    for (const token of ev.verified_sources ?? []) {
      if (token.startsWith('entry:')) ids.add(token.slice(6));
    }
    if (ev.ancestor_revisions !== undefined) continue;
    const pinned = getHistoryRevision(ev.entry_id, ev.version);
    if (!pinned || pinned.content_hash !== ev.content_hash) continue;
    addParents(JSON.parse(pinned.frontmatter_json) as EntryFrontmatter);
  }
  // 旧记录未绑定更上游的版本，保守合并可能的历史依赖，仅用于阻断，不用于增加支持票。
  const historyByEntryStmt = stmt('SELECT frontmatter_json FROM entries_history WHERE entry_id = ?');
  for (const ancestor of legacy) {
    ids.add(ancestor);
    const versions = historyByEntryStmt.all(ancestor) as Array<{ frontmatter_json: string }>;
    for (const version of versions) addParents(JSON.parse(version.frontmatter_json) as EntryFrontmatter);
  }
  return [...ids];
}

function extractAncestorEntryIdsFromRow(row: {
  supersedes_id: string | null;
  relations_json: string;
  source_json: string;
  evidence_json: string;
}): string[] {
  const ids: string[] = [];
  if (row.supersedes_id) ids.push(row.supersedes_id);
  try {
    const rels = JSON.parse(row.relations_json || '[]') as Array<{
      target_id?: string;
      rel?: string;
    }>;
    for (const rel of rels) {
      if (rel && rel.rel === 'derived_from' && typeof rel.target_id === 'string' && rel.target_id.trim()) {
        ids.push(rel.target_id);
      }
    }
  } catch {
    // ignore malformed relations_json
  }
  try {
    const src = JSON.parse(row.source_json || '{}') as {
      derived_from?: string[];
      capture_ids?: string[];
    };
    if (Array.isArray(src.derived_from)) {
      for (const id of src.derived_from) {
        if (typeof id === 'string' && id.trim()) ids.push(id);
      }
    }
    if (Array.isArray(src.capture_ids)) {
      for (const cid of src.capture_ids) {
        if (typeof cid === 'string' && cid.startsWith('entry:')) {
          const ref = cid.slice('entry:'.length).trim();
          if (ref) ids.push(ref);
        }
      }
    }
  } catch {
    // ignore malformed source_json
  }
  try {
    const evs = JSON.parse(row.evidence_json || '[]') as Array<{ entry_id?: string }>;
    for (const ev of evs) {
      if (ev && typeof ev.entry_id === 'string' && ev.entry_id.trim()) {
        ids.push(ev.entry_id);
      }
    }
  } catch {
    // ignore malformed evidence_json
  }
  return ids;
}

export function hasInvalidObservationLineage(
  stmt: StatementProvider,
  evidenceIds: string[],
  opts: {
    treatMissingAsInvalid: boolean;
    invalidIds?: ReadonlySet<string>;
    metaById?: ReadonlyMap<string, LineageMetaSnapshot>;
  },
): boolean {
  if (!evidenceIds.length) return false;
  const queue = [...evidenceIds];
  const visited = new Set<string>();
  const lookupStmt = opts.metaById
    ? null
    : stmt(
        'SELECT id, stage, sensitivity, supersedes_id, relations_json, source_json, evidence_json FROM entries_meta WHERE id = ?',
      );

  while (queue.length > 0) {
    const curId = queue.shift()!;
    if (visited.has(curId)) continue;
    visited.add(curId);
    if (opts.invalidIds?.has(curId)) return true;

    const row = opts.metaById
      ? opts.metaById.get(curId)
      : (lookupStmt!.get(curId) as LineageMetaSnapshot | undefined);

    if (!row) {
      if (opts.treatMissingAsInvalid) return true;
      continue;
    }
    if (row.stage === 'deleted' || row.sensitivity !== 'L1') {
      return true;
    }
    for (const parentId of extractAncestorEntryIdsFromRow(row)) {
      if (!visited.has(parentId)) {
        queue.push(parentId);
      }
    }
  }
  return false;
}

/**
 * Per-version + transitive-lineage FTS invalidation for observations (P1-05, P1-08).
 * Evaluates current `entries_meta` observations and each historical `entries_history`
 * observation version independently so invalidated versions (e.g. v1 citing deleted S1)
 * are purged while unaffected versions (e.g. v2 citing intact S2) remain intact.
 */
export function purgeInvalidatedObservationFtsFromDb(
  stmt: StatementProvider,
  getHistoryRevision: (entryId: string, version: number) => LineageHistoryLookup | null,
  opts?: {
    treatMissingAsInvalid?: boolean;
    invalidIds?: ReadonlySet<string>;
  },
): void {
  const treatMissingAsInvalid = opts?.treatMissingAsInvalid ?? false;
  const allMeta = stmt(
    'SELECT id, stage, sensitivity, knowledge_kind, supersedes_id, relations_json, source_json, evidence_json FROM entries_meta',
  ).all() as Array<LineageMetaSnapshot & { knowledge_kind: string | null }>;
  const metaById = new Map(allMeta.map((row) => [row.id, row]));

  const deleteCurrentFts = stmt('DELETE FROM entries_fts WHERE id = ?');
  for (const row of allMeta) {
    if (row.knowledge_kind !== 'observation') continue;
    const evIds = collectEvidenceDependencyIds(
      stmt,
      getHistoryRevision,
      JSON.parse(row.evidence_json || '[]') as ObservationEvidenceItem[],
    );
    if (
      hasInvalidObservationLineage(stmt, evIds, {
        treatMissingAsInvalid,
        invalidIds: opts?.invalidIds,
        metaById,
      })
    ) {
      deleteCurrentFts.run(row.id);
    }
  }

  const histRows = stmt(
    `SELECT entry_id, version, frontmatter_json FROM entries_history
     WHERE json_extract(frontmatter_json, '$.knowledge_kind') = 'observation'`,
  ).all() as Array<{ entry_id: string; version: number; frontmatter_json: string }>;
  const deleteHistFts = stmt(
    'DELETE FROM entries_history_fts WHERE entry_id = ? AND CAST(version AS INTEGER) = ?',
  );
  for (const hrow of histRows) {
    const fm = JSON.parse(hrow.frontmatter_json) as EntryFrontmatter;
    const evIds = collectEvidenceDependencyIds(stmt, getHistoryRevision, fm.evidence ?? []);
    if (
      hasInvalidObservationLineage(stmt, evIds, {
        treatMissingAsInvalid,
        invalidIds: opts?.invalidIds,
        metaById,
      })
    ) {
      deleteHistFts.run(hrow.entry_id, hrow.version);
    }
  }
}
