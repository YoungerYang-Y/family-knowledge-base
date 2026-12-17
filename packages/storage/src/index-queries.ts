import type Database from 'better-sqlite3';
import type { EntryMetaRow, IndexedTodoQueryFilter } from './index-types.js';

export const SQL_UPSERT_HISTORY = `INSERT INTO entries_history (
  entry_id, version, content_hash, seq, frontmatter_json, body_plain,
  valid_from, valid_until, occurred_at, recorded_at, deprecated_at, stage, supersedes_id, git_commit_sha
) VALUES (
  @entry_id, @version, @content_hash, @seq, @frontmatter_json, @body_plain,
  @valid_from, @valid_until, @occurred_at, @recorded_at, @deprecated_at, @stage, @supersedes_id, @git_commit_sha
)
ON CONFLICT(entry_id, version) DO UPDATE SET
  content_hash = excluded.content_hash,
  seq = excluded.seq,
  frontmatter_json = excluded.frontmatter_json,
  body_plain = excluded.body_plain,
  valid_from = excluded.valid_from,
  valid_until = excluded.valid_until,
  occurred_at = excluded.occurred_at,
  recorded_at = excluded.recorded_at,
  deprecated_at = excluded.deprecated_at,
  stage = excluded.stage,
  supersedes_id = excluded.supersedes_id,
  git_commit_sha = excluded.git_commit_sha`;

export const SQL_UPSERT_ENTRY_META = `INSERT INTO entries_meta (
  id, version, supersedes_id, stage, sensitivity, importance, audience, owner_id,
  created_by, updated_by, type, knowledge_kind, speaker_id, is_calibration, is_redline, redline_l1_summary,
  domain, scope, recorded_at, occurred_at, first_valid_from, valid_from, valid_until, deprecated_at, confidence, stub_title,
  aliases_json, tags_json, relations_json, evidence_json, derived_by, derived_at, origin_verified,
  source_json, attachments_json, ext_json, body_plain, content_hash, git_commit_sha, merged_into_id
) VALUES (
  @id, @version, @supersedes_id, @stage, @sensitivity, @importance, @audience, @owner_id,
  @created_by, @updated_by, @type, @knowledge_kind, @speaker_id, @is_calibration, @is_redline, @redline_l1_summary,
  @domain, @scope, @recorded_at, @occurred_at, @first_valid_from, @valid_from, @valid_until, @deprecated_at, @confidence, @stub_title,
  @aliases_json, @tags_json, @relations_json, @evidence_json, @derived_by, @derived_at, @origin_verified,
  @source_json, @attachments_json, @ext_json, @body_plain, @content_hash, @git_commit_sha, @merged_into_id
)
ON CONFLICT(id) DO UPDATE SET
  version = excluded.version,
  supersedes_id = excluded.supersedes_id,
  stage = excluded.stage,
  sensitivity = excluded.sensitivity,
  importance = excluded.importance,
  audience = excluded.audience,
  owner_id = excluded.owner_id,
  updated_by = excluded.updated_by,
  type = excluded.type,
  knowledge_kind = excluded.knowledge_kind,
  speaker_id = excluded.speaker_id,
  is_calibration = excluded.is_calibration,
  is_redline = excluded.is_redline,
  redline_l1_summary = excluded.redline_l1_summary,
  domain = excluded.domain,
  scope = excluded.scope,
  recorded_at = excluded.recorded_at,
  occurred_at = excluded.occurred_at,
  first_valid_from = excluded.first_valid_from,
  valid_from = excluded.valid_from,
  valid_until = excluded.valid_until,
  deprecated_at = excluded.deprecated_at,
  confidence = excluded.confidence,
  stub_title = excluded.stub_title,
  aliases_json = excluded.aliases_json,
  tags_json = excluded.tags_json,
  relations_json = excluded.relations_json,
  evidence_json = excluded.evidence_json,
  derived_by = excluded.derived_by,
  derived_at = excluded.derived_at,
  origin_verified = excluded.origin_verified,
  source_json = excluded.source_json,
  attachments_json = excluded.attachments_json,
  ext_json = excluded.ext_json,
  body_plain = excluded.body_plain,
  content_hash = excluded.content_hash,
  git_commit_sha = excluded.git_commit_sha,
  merged_into_id = excluded.merged_into_id`;

export const SQL_UPSERT_ENTRY_TODO = `INSERT INTO entry_todos (
  entry_id, status, quadrant, priority, project_id, assignee_id,
  due_at, scheduled_at, completed_at, is_blocked
) VALUES (
  @entry_id, @status, @quadrant, @priority, @project_id, @assignee_id,
  @due_at, @scheduled_at, @completed_at, @is_blocked
)
ON CONFLICT(entry_id) DO UPDATE SET
  status = excluded.status,
  quadrant = excluded.quadrant,
  priority = excluded.priority,
  project_id = excluded.project_id,
  assignee_id = excluded.assignee_id,
  due_at = excluded.due_at,
  scheduled_at = excluded.scheduled_at,
  completed_at = excluded.completed_at,
  is_blocked = excluded.is_blocked`;

/**
 * 通过 `entry_todos JOIN entries_meta` 定向查询待办条目；支持将状态、四象限、负责人、主项目与截止区间下推至 SQLite 索引。
 * 当 `includeMultiVersionFallback` 为 true 且存在 `t.*` 条件时，自动 UNION `m.version > 1` 以保证含未来排期修订的多版本待办不漏检。
 */
export function queryIndexedTodoEntries(
  db: Database.Database,
  stmt: (sql: string) => Database.Statement,
  filter?: IndexedTodoQueryFilter,
): EntryMetaRow[] {
  if (!filter) {
    return stmt(
      `SELECT m.*
       FROM entry_todos t
       JOIN entries_meta m ON m.id = t.entry_id
       ORDER BY m.id ASC`,
    ).all() as EntryMetaRow[];
  }

  const baseClauses: string[] = [];
  const baseParams: unknown[] = [];
  if (filter.scopeSql) {
    baseClauses.push(filter.scopeSql);
    if (filter.scopeParams?.length) baseParams.push(...filter.scopeParams);
  }

  const todoClauses: string[] = [];
  const todoParams: unknown[] = [];
  if (filter.statuses && filter.statuses.length > 0) {
    todoClauses.push('t.status IN (SELECT value FROM json_each(?))');
    todoParams.push(JSON.stringify(filter.statuses));
  }
  if (filter.quadrants && filter.quadrants.length > 0) {
    todoClauses.push('t.quadrant IN (SELECT value FROM json_each(?))');
    todoParams.push(JSON.stringify(filter.quadrants));
  }
  if (filter.assigneeId !== undefined) {
    todoClauses.push('t.assignee_id = ?');
    todoParams.push(filter.assigneeId);
  } else if (filter.unassigned === true) {
    todoClauses.push('t.assignee_id IS NULL');
  }
  if (filter.projectId !== undefined) {
    todoClauses.push('t.project_id = ?');
    todoParams.push(filter.projectId);
  }
  if (filter.dueAfterMs !== undefined || filter.dueBeforeMs !== undefined) {
    todoClauses.push('t.due_at IS NOT NULL');
    if (filter.dueAfterMs !== undefined) {
      todoClauses.push('t.due_at >= ?');
      todoParams.push(filter.dueAfterMs);
    }
    if (filter.dueBeforeMs !== undefined) {
      todoClauses.push('t.due_at < ?');
      todoParams.push(filter.dueBeforeMs);
    }
  }

  const allClauses = [...baseClauses, ...todoClauses];
  const whereClause = allClauses.length > 0 ? `WHERE ${allClauses.join(' AND ')}` : '';
  const primarySql = `SELECT m.*
    FROM entry_todos t
    JOIN entries_meta m ON m.id = t.entry_id
    ${whereClause}`;

  if (filter.includeMultiVersionFallback && todoClauses.length > 0) {
    const fallbackClauses = [...baseClauses, 'm.version > 1'];
    const fallbackSql = `SELECT m.*
      FROM entry_todos t
      JOIN entries_meta m ON m.id = t.entry_id
      WHERE ${fallbackClauses.join(' AND ')}`;
    return db
      .prepare(`${primarySql} UNION ${fallbackSql} ORDER BY id ASC`)
      .all(...baseParams, ...todoParams, ...baseParams) as EntryMetaRow[];
  }

  return db
    .prepare(`${primarySql} ORDER BY m.id ASC`)
    .all(...baseParams, ...todoParams) as EntryMetaRow[];
}

export function queryRelatedEntries(
  stmt: (sql: string) => Database.Statement,
  ids: string[],
  opts?: { edgeOrigin?: 'relation' | 'evidence'; relTypes?: string[] },
): EntryMetaRow[] {
  if (!ids.length) return [];
  const origin = opts?.edgeOrigin ?? 'relation';
  if (opts?.relTypes && opts.relTypes.length > 0) {
    return stmt(
      `SELECT * FROM entries_meta
       WHERE id IN (
         SELECT entry_id FROM entry_relations
         WHERE target_id IN (SELECT value FROM json_each(?))
           AND edge_origin = ?
           AND rel_type IN (SELECT value FROM json_each(?))
       )
       AND stage IN ('archived','frozen','superseded') ORDER BY id`,
    ).all(JSON.stringify(ids), origin, JSON.stringify(opts.relTypes)) as EntryMetaRow[];
  }
  const excludeContradicts = origin === 'relation' ? "AND rel_type != 'contradicts'" : '';
  return stmt(
    `SELECT * FROM entries_meta
     WHERE id IN (
       SELECT entry_id FROM entry_relations
       WHERE target_id IN (SELECT value FROM json_each(?))
         AND edge_origin = ?
         ${excludeContradicts}
     )
     AND stage IN ('archived','frozen','superseded') ORDER BY id`,
  ).all(JSON.stringify(ids), origin) as EntryMetaRow[];
}

export function queryIncomingRelations(
  stmt: (sql: string) => Database.Statement,
  targetId: string,
  edgeOrigin: 'relation' | 'evidence',
  relType?: string,
): EntryMetaRow[] {
  if (relType) {
    return stmt(
      `SELECT m.* FROM entries_meta m
       JOIN entry_relations r ON r.entry_id = m.id
       WHERE r.target_id = ? AND r.edge_origin = ? AND r.rel_type = ?
         AND m.stage != 'deleted'
       ORDER BY m.id ASC`,
    ).all(targetId, edgeOrigin, relType) as EntryMetaRow[];
  }
  return stmt(
    `SELECT DISTINCT m.* FROM entries_meta m
     JOIN entry_relations r ON r.entry_id = m.id
     WHERE r.target_id = ? AND r.edge_origin = ?
       AND m.stage != 'deleted'
     ORDER BY m.id ASC`,
  ).all(targetId, edgeOrigin) as EntryMetaRow[];
}

/**
 * 1-hop bidirectional entity relation neighbors (`edge_origin = 'relation'`, excluding `'contradicts'`).
 * Strictly separated from evidence edges (v1.4).
 */
export function queryBidirectionalEntityNeighbors(
  stmt: (sql: string) => Database.Statement,
  entityIds: string[],
): Array<{ entity_id: string; neighbor: EntryMetaRow; rel_type: string }> {
  if (!entityIds.length) return [];
  const jsonIds = JSON.stringify(entityIds);
  const incoming = stmt(
    `SELECT r.target_id AS entity_id, r.rel_type AS rel_type, m.*
     FROM entry_relations r
     JOIN entries_meta m ON m.id = r.entry_id
     WHERE r.target_id IN (SELECT value FROM json_each(?))
       AND r.edge_origin = 'relation'
       AND r.rel_type != 'contradicts'
       AND m.id != r.target_id
       AND m.stage != 'deleted'
     ORDER BY m.id ASC`,
  ).all(jsonIds) as Array<EntryMetaRow & { entity_id: string; rel_type: string }>;

  const outgoing = stmt(
    `SELECT r.entry_id AS entity_id, r.rel_type AS rel_type, m.*
     FROM entry_relations r
     JOIN entries_meta m ON m.id = r.target_id
     WHERE r.entry_id IN (SELECT value FROM json_each(?))
       AND r.edge_origin = 'relation'
       AND r.rel_type != 'contradicts'
       AND m.id != r.entry_id
       AND m.stage != 'deleted'
     ORDER BY m.id ASC`,
  ).all(jsonIds) as Array<EntryMetaRow & { entity_id: string; rel_type: string }>;

  const out: Array<{ entity_id: string; neighbor: EntryMetaRow; rel_type: string }> = [];
  const seen = new Set<string>();
  for (const row of [...incoming, ...outgoing]) {
    const key = `${row.entity_id}:${row.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const { entity_id, rel_type, ...meta } = row;
    out.push({ entity_id, rel_type, neighbor: meta as EntryMetaRow });
  }
  return out;
}

/** 批量查询指向给定保留实体 IDs 的已合并源实体（非 deleted），返回 source_id -> merged_into_id 映射。 */
export function queryMergedSourceEntityMap(
  stmt: (sql: string) => Database.Statement,
  retainedIds: string[],
): Map<string, string> {
  const result = new Map<string, string>();
  if (!retainedIds.length) return result;
  const rows = stmt(
    `SELECT id, merged_into_id FROM entries_meta
     WHERE merged_into_id IN (SELECT value FROM json_each(?))
       AND stage != 'deleted'
     ORDER BY id ASC`,
  ).all(JSON.stringify(retainedIds)) as Array<{ id: string; merged_into_id: string }>;
  for (const row of rows) {
    result.set(row.id, row.merged_into_id);
  }
  return result;
}

/** 查询所有已合并指向指定目标实体的非删除源实体列表。 */
export function queryMergedSourceRows(
  stmt: (sql: string) => Database.Statement,
  retainedId: string,
): EntryMetaRow[] {
  return stmt(
    `SELECT * FROM entries_meta
     WHERE merged_into_id = ? AND stage != 'deleted'
     ORDER BY id ASC`,
  ).all(retainedId) as EntryMetaRow[];
}
