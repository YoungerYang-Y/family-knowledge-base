import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  TodoExtSchema,
  type Audience,
  type DecisionGovernanceRecord,
  type DomainPackRule,
  type EntryFrontmatter,
  type ObservationEvidenceItem,
} from '@fkb/schema';
import Database from 'better-sqlite3';
import { computeEntryContentHash, projectPublicFrontmatter } from './content-hash.js';
import { buildSafeFtsMatchQuery, tokenizeForFtsIndex } from './fts-segmenter.js';
import {
  collectEvidenceDependencyIds,
  hasInvalidObservationLineage,
  purgeInvalidatedObservationFtsFromDb,
} from './index-lineage.js';
import { INDEX_DDL, runIndexMigrations } from './index-schema.js';

/** 增量写入和 Git 回放共用。提前撤销的排期没有切断前版，重新启用时从新日期算起。 */
export function nextFirstValidFrom(
  previous: Pick<EntryMetaRow, 'first_valid_from' | 'stage' | 'deprecated_at' | 'recorded_at'> | undefined,
  current: Pick<EntryFrontmatter, 'valid_from' | 'stage'>,
): string {
  if (!previous?.first_valid_from) return current.valid_from;
  const first = Date.parse(previous.first_valid_from);
  if (current.stage === 'deprecated' || current.stage === 'deleted') return previous.first_valid_from;
  if (previous.stage === 'deprecated' && Date.parse(previous.deprecated_at ?? previous.recorded_at) < first) {
    return current.valid_from;
  }
  return Date.parse(current.valid_from) < first ? current.valid_from : previous.first_valid_from;
}

export interface EntryMetaRow {
  id: string;
  version: number;
  supersedes_id: string | null;
  stage: string;
  sensitivity: string;
  importance: string;
  audience: string;
  owner_id: string | null;
  created_by: string;
  updated_by: string;
  type: string;
  knowledge_kind: string | null;
  speaker_id: string | null;
  is_calibration: number;
  is_redline: number;
  redline_l1_summary: string | null;
  domain: string;
  scope: string;
  recorded_at: string;
  occurred_at: string | null;
  first_valid_from: string;
  valid_from: string;
  valid_until: string | null;
  deprecated_at: string | null;
  confidence: string;
  stub_title: string;
  aliases_json: string;
  tags_json: string;
  relations_json: string;
  evidence_json: string;
  derived_by: string | null;
  derived_at: string | null;
  origin_verified: number;
  source_json: string;
  attachments_json: string;
  ext_json: string | null;
  body_plain: string | null;
  content_hash: string;
  git_commit_sha: string;
}

export interface EntryTodoRow {
  entry_id: string;
  status: string;
  quadrant: string;
  priority: string;
  project_id: string | null;
  assignee_id: string | null;
  due_at: number | null;
  scheduled_at: number | null;
  completed_at: number | null;
  is_blocked: number;
}

export interface IndexedTodoQueryFilter {
  scopeSql?: string;
  scopeParams?: readonly unknown[];
  statuses?: readonly string[];
  quadrants?: readonly string[];
  assigneeId?: string;
  unassigned?: boolean;
  projectId?: string;
  dueAfterMs?: number;
  dueBeforeMs?: number;
  includeMultiVersionFallback?: boolean;
}

export interface EntryHistoryRow {
  entry_id: string;
  version: number;
  content_hash: string;
  seq: number;
  frontmatter_json: string;
  body_plain: string;
  valid_from: string;
  valid_until: string | null;
  occurred_at: string | null;
  recorded_at: string;
  deprecated_at: string | null;
  stage: string;
  supersedes_id: string | null;
  git_commit_sha: string;
}

export interface CaptureRecentRow {
  id: string;
  user_id: string;
  client_id: string;
  audience: Audience;
  owner_id: string | null;
  domain: string;
  kind: 'note' | 'event';
  content_l1: string;
  recorded_at: string;
  occurred_at: string | null;
  consolidated: number;
}

export interface FtsSearchHit {
  id: string;
  rank: number;
}

export interface HistoryFtsSearchHit {
  entry_id: string;
  version: number;
  content_hash: string;
  rank: number;
}

const SQL_UPSERT_HISTORY = `INSERT INTO entries_history (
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

const SQL_UPSERT_ENTRY_META = `INSERT INTO entries_meta (
  id, version, supersedes_id, stage, sensitivity, importance, audience, owner_id,
  created_by, updated_by, type, knowledge_kind, speaker_id, is_calibration, is_redline, redline_l1_summary,
  domain, scope, recorded_at, occurred_at, first_valid_from, valid_from, valid_until, deprecated_at, confidence, stub_title,
  aliases_json, tags_json, relations_json, evidence_json, derived_by, derived_at, origin_verified,
  source_json, attachments_json, ext_json, body_plain, content_hash, git_commit_sha
) VALUES (
  @id, @version, @supersedes_id, @stage, @sensitivity, @importance, @audience, @owner_id,
  @created_by, @updated_by, @type, @knowledge_kind, @speaker_id, @is_calibration, @is_redline, @redline_l1_summary,
  @domain, @scope, @recorded_at, @occurred_at, @first_valid_from, @valid_from, @valid_until, @deprecated_at, @confidence, @stub_title,
  @aliases_json, @tags_json, @relations_json, @evidence_json, @derived_by, @derived_at, @origin_verified,
  @source_json, @attachments_json, @ext_json, @body_plain, @content_hash, @git_commit_sha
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
  git_commit_sha = excluded.git_commit_sha`;

const SQL_UPSERT_ENTRY_TODO = `INSERT INTO entry_todos (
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

export class IndexDatabase {
  public readonly db: Database.Database;
  private readonly stmtCache = new Map<string, Database.Statement>();

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('secure_delete = ON');
    this.db.exec(INDEX_DDL);
    runIndexMigrations(this.db);
  }

  /** 懒加载并复用高频 SQL 预编译语句，避免热点与批量重建路径反复编译。 */
  public stmt(sql: string): Database.Statement {
    let cached = this.stmtCache.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.stmtCache.set(sql, cached);
    }
    return cached;
  }

  /**
   * Upserts a single L1 historical revision into `entries_history` and `entries_history_fts`.
   * Hard INV-03 / P1-03 enforcement: ONLY L1 non-deleted entries are indexed into historical tables.
   */
  upsertHistoryRevision(
    frontmatter: EntryFrontmatter,
    bodyPlain: string,
    gitCommitSha: string,
    explicitSeq?: number,
  ): void {
    if (frontmatter.sensitivity !== 'L1' || frontmatter.stage === 'deleted') return;
    const contentHash = computeEntryContentHash(frontmatter, bodyPlain);
    const existing = this.stmt(
      'SELECT seq FROM entries_history WHERE entry_id = ? AND version = ?',
    ).get(frontmatter.id, frontmatter.version) as { seq: number } | undefined;
    let seq = explicitSeq ?? existing?.seq;
    if (seq === undefined) {
      const maxRow = this.stmt(
        'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM entries_history WHERE entry_id = ?',
      ).get(frontmatter.id) as { max_seq: number };
      seq = maxRow.max_seq + 1;
    }

    const tags = frontmatter.tags ?? [];
    this.stmt(SQL_UPSERT_HISTORY).run({
      entry_id: frontmatter.id,
      version: frontmatter.version,
      content_hash: contentHash,
      seq,
      frontmatter_json: JSON.stringify(frontmatter),
      body_plain: bodyPlain,
      valid_from: frontmatter.valid_from,
      valid_until: frontmatter.valid_until ?? null,
      occurred_at: frontmatter.occurred_at ?? null,
      recorded_at: frontmatter.recorded_at,
      deprecated_at: frontmatter.deprecated_at ?? null,
      stage: frontmatter.stage,
      supersedes_id: frontmatter.supersedes_id ?? null,
      git_commit_sha: gitCommitSha,
    });

    this.stmt('DELETE FROM entries_history_fts WHERE entry_id = ? AND CAST(version AS INTEGER) = ?').run(
      frontmatter.id,
      frontmatter.version,
    );
    if (frontmatter.stage !== 'deprecated') {
      this.stmt(
        `INSERT INTO entries_history_fts (entry_id, version, content_hash, stub_title, aliases_text, domain, body_plain)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        frontmatter.id,
        frontmatter.version,
        contentHash,
        tokenizeForFtsIndex(frontmatter.stub_title),
        tokenizeForFtsIndex([...frontmatter.aliases, ...tags].join(' ')),
        tokenizeForFtsIndex(frontmatter.domain),
        tokenizeForFtsIndex(bodyPlain),
      );
    }
  }

  /**
   * Atomically upserts into entries_meta, entries_fts, entry_relations, entry_tags, and history tables.
   * Hard INV-03/INV-08 enforcement:
   * - L2 entries NEVER store body_plain, ext_json, or historical plaintext in SQLite or FTS5.
   * - Transitioning an entry to L2 or deleted physically purges all historical plaintext rows/FTS.
   * - Deleting a source entry purges dependent observations from FTS5.
   */
  upsertEntry(
    frontmatter: EntryFrontmatter,
    bodyPlain: string | null,
    gitCommitSha: string,
    opts?: { firstValidFrom?: string; bulkRebuild?: boolean; skipHistoryUpsert?: boolean },
  ): void {
    const pub = projectPublicFrontmatter(frontmatter);
    const isL2 = pub.sensitivity === 'L2';
    const isL1 = pub.sensitivity === 'L1';
    const safeBody = isL2 ? null : (bodyPlain ?? '');
    const safeExtJson = isL2 ? null : pub.ext ? JSON.stringify(pub.ext) : null;
    const contentHash = computeEntryContentHash(pub, safeBody ?? '');
    const bulkRebuild = Boolean(opts?.bulkRebuild);

    const runBody = (): void => {
      const firstValidFrom =
        opts?.firstValidFrom ?? nextFirstValidFrom(this.getEntryMeta(pub.id) ?? undefined, pub);

      this.stmt(SQL_UPSERT_ENTRY_META).run({
        id: frontmatter.id,
        version: frontmatter.version,
        supersedes_id: frontmatter.supersedes_id ?? null,
        stage: frontmatter.stage,
        sensitivity: frontmatter.sensitivity,
        importance: frontmatter.importance,
        audience: frontmatter.audience,
        owner_id: frontmatter.owner_id ?? null,
        created_by: frontmatter.created_by,
        updated_by: frontmatter.updated_by,
        type: frontmatter.type,
        knowledge_kind: frontmatter.knowledge_kind ?? null,
        speaker_id: frontmatter.speaker_id ?? null,
        is_calibration: frontmatter.is_calibration ? 1 : 0,
        is_redline: frontmatter.is_redline ? 1 : 0,
        redline_l1_summary: frontmatter.redline_l1_summary ?? null,
        domain: frontmatter.domain,
        scope: frontmatter.scope,
        recorded_at: frontmatter.recorded_at,
        occurred_at: frontmatter.occurred_at ?? null,
        first_valid_from: firstValidFrom,
        valid_from: frontmatter.valid_from,
        valid_until: frontmatter.valid_until ?? null,
        deprecated_at: frontmatter.deprecated_at ?? null,
        confidence: pub.confidence,
        stub_title: pub.stub_title,
        aliases_json: JSON.stringify(pub.aliases),
        tags_json: JSON.stringify(pub.tags ?? []),
        relations_json: JSON.stringify(pub.relations),
        evidence_json: JSON.stringify(pub.evidence ?? []),
        derived_by: pub.derived_by ?? null,
        derived_at: pub.derived_at ?? null,
        origin_verified: pub.origin_verified ? 1 : 0,
        source_json: JSON.stringify(pub.source),
        attachments_json: JSON.stringify(pub.attachments),
        ext_json: safeExtJson,
        body_plain: safeBody,
        content_hash: contentHash,
        git_commit_sha: gitCommitSha,
      });

      this.stmt('DELETE FROM entries_fts WHERE id = ?').run(pub.id);

      this.stmt('DELETE FROM entry_relations WHERE entry_id = ?').run(pub.id);
      if (pub.stage !== 'deleted') {
        const insertRel = this.stmt(
          'INSERT OR IGNORE INTO entry_relations (entry_id, target_id, rel_type, edge_origin) VALUES (?, ?, ?, ?)',
        );
        for (const rel of pub.relations) {
          insertRel.run(pub.id, rel.target_id, rel.rel, 'relation');
        }
        if (pub.stage !== 'deprecated' && pub.evidence?.length) {
          for (const ev of pub.evidence) {
            insertRel.run(pub.id, ev.entry_id, ev.role, 'evidence');
          }
        }
      }

      this.stmt('DELETE FROM entry_tags WHERE entry_id = ?').run(pub.id);
      const tags = pub.tags ?? [];
      if (tags.length) {
        const insertTag = this.stmt('INSERT OR IGNORE INTO entry_tags (entry_id, tag) VALUES (?, ?)');
        for (const tag of tags) insertTag.run(pub.id, tag);
      }

      this.syncEntryTodoProjection(pub);

      // In bulkRebuild mode, rebuildIndex runs a single full-graph purgeInvalidatedObservationFts at the end
      const hasInvalidEvidenceSource =
        !bulkRebuild &&
        pub.knowledge_kind === 'observation' &&
        Boolean(pub.evidence?.length) &&
        hasInvalidObservationLineage(
          (sql) => this.stmt(sql),
          this.evidenceDependencyIds(pub.evidence!),
          { treatMissingAsInvalid: false },
        );

      // Deleted/deprecated entries are purged from FTS5 (INV-08)
      if (pub.stage !== 'deleted' && pub.stage !== 'deprecated' && !hasInvalidEvidenceSource) {
        this.stmt(
          `INSERT INTO entries_fts (id, stub_title, aliases_text, domain, body_plain)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(
          pub.id,
          tokenizeForFtsIndex(pub.stub_title),
          tokenizeForFtsIndex([...pub.aliases, ...tags].join(' ')),
          tokenizeForFtsIndex(pub.domain),
          isL2 ? '' : tokenizeForFtsIndex(safeBody ?? ''),
        );
      }

      // Historical index & INV-03 / INV-08 / P1-03 enforcement
      if (!isL1 || pub.stage === 'deleted') {
        const hadHist = Boolean(
          this.stmt('SELECT 1 FROM entries_history WHERE entry_id = ? LIMIT 1').get(pub.id),
        );
        this.stmt('DELETE FROM entries_history WHERE entry_id = ?').run(pub.id);
        this.stmt('DELETE FROM entries_history_fts WHERE entry_id = ?').run(pub.id);
        if (hadHist) {
          this.db.exec("INSERT INTO entries_fts(entries_fts) VALUES('optimize')");
          this.db.exec("INSERT INTO entries_history_fts(entries_history_fts) VALUES('optimize')");
        }
      } else if (!hasInvalidEvidenceSource && !opts?.skipHistoryUpsert) {
        this.upsertHistoryRevision(pub, safeBody ?? '', gitCommitSha);
      }

      if (!bulkRebuild && (pub.stage === 'deleted' || !isL1)) {
        this.purgeInvalidatedObservationFts({ treatMissingAsInvalid: false });
      }
    };

    if (bulkRebuild && this.db.inTransaction) {
      runBody();
    } else {
      const tx = this.db.transaction(runBody);
      tx();
    }

    if ((isL2 || pub.stage === 'deleted') && !this.db.inTransaction) {
      this.scrubDeletedPlaintext();
    }
  }

  /** 在线发布与索引重建共用：仅 L1 且处于 archived/frozen 的 todo 写入子表，其余一律显式清理。 */
  private syncEntryTodoProjection(pub: EntryFrontmatter): void {
    if (
      pub.type === 'todo' &&
      pub.sensitivity === 'L1' &&
      (pub.stage === 'archived' || pub.stage === 'frozen') &&
      pub.ext
    ) {
      const parsed = TodoExtSchema.safeParse(pub.ext);
      if (parsed.success) {
        const ext = parsed.data;
        this.stmt(SQL_UPSERT_ENTRY_TODO).run({
          entry_id: pub.id,
          status: ext.status,
          quadrant: ext.quadrant,
          priority: ext.priority,
          project_id: ext.project_id ?? null,
          assignee_id: ext.assignee_id ?? null,
          due_at: ext.due_at !== undefined ? Date.parse(ext.due_at) : null,
          scheduled_at: ext.scheduled_at !== undefined ? Date.parse(ext.scheduled_at) : null,
          completed_at: ext.completed_at !== undefined ? Date.parse(ext.completed_at) : null,
          is_blocked: ext.blocked_reason ? 1 : 0,
        });
        return;
      }
    }
    this.stmt('DELETE FROM entry_todos WHERE entry_id = ?').run(pub.id);
  }

  getEntryTodo(entryId: string): EntryTodoRow | null {
    const row = this.stmt('SELECT * FROM entry_todos WHERE entry_id = ?').get(entryId) as
      | EntryTodoRow
      | undefined;
    return row ?? null;
  }

  listEntryTodos(): EntryTodoRow[] {
    return this.stmt('SELECT * FROM entry_todos ORDER BY entry_id ASC').all() as EntryTodoRow[];
  }

  /** 定向查询当前可能有效的 L1 归档项目，供待办看板与流水分页下拉框复用，避免全表扫描 entries_meta。 */
  listCandidateActiveProjects(): EntryMetaRow[] {
    return this.stmt(
      `SELECT * FROM entries_meta
       WHERE type = 'project' AND sensitivity = 'L1' AND stage = 'archived'
       ORDER BY id ASC`,
    ).all() as EntryMetaRow[];
  }

  /**
   * 通过 `entry_todos JOIN entries_meta` 定向查询待办条目；支持将状态、四象限、负责人、主项目与截止区间下推至 SQLite 索引。
   * 当 `includeMultiVersionFallback` 为 true 且存在 `t.*` 条件时，自动 UNION `m.version > 1` 以保证含未来排期修订的多版本待办不漏检。
   */
  listIndexedTodoEntries(filter?: IndexedTodoQueryFilter): EntryMetaRow[] {
    if (!filter) {
      return this.stmt(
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
      return this.db
        .prepare(`${primarySql} UNION ${fallbackSql} ORDER BY id ASC`)
        .all(...baseParams, ...todoParams, ...baseParams) as EntryMetaRow[];
    }

    return this.db
      .prepare(`${primarySql} ORDER BY m.id ASC`)
      .all(...baseParams, ...todoParams) as EntryMetaRow[];
  }

  /** Physically scrubs deleted L1/FTS5 freelist pages from index.sqlite (INV-03/INV-08). */
  scrubDeletedPlaintext(): void {
    if (this.db.inTransaction) return;
    this.stmtCache.clear();
    this.db.exec("INSERT INTO entries_fts(entries_fts) VALUES('optimize')");
    this.db.exec("INSERT INTO entries_history_fts(entries_history_fts) VALUES('optimize')");
    this.db.exec('VACUUM');
    this.db.pragma('wal_checkpoint(TRUNCATE)');
  }

  /** 当前可见性和历史索引清理必须以同一组来源为准。旧观察从其指定的直接修订恢复关系。 */
  evidenceDependencyIds(evidence: readonly ObservationEvidenceItem[]): string[] {
    return collectEvidenceDependencyIds(
      (sql) => this.stmt(sql),
      (entryId, version) => this.getHistoryRevision(entryId, version),
      evidence,
    );
  }

  /**
   * Per-version + transitive-lineage FTS invalidation for observations (P1-05, P1-08).
   */
  purgeInvalidatedObservationFts(opts?: {
    treatMissingAsInvalid?: boolean;
    invalidIds?: ReadonlySet<string>;
  }): void {
    purgeInvalidatedObservationFtsFromDb(
      (sql) => this.stmt(sql),
      (entryId, version) => this.getHistoryRevision(entryId, version),
      opts,
    );
  }

  purgeDependentObservationsFromFts(deletedSourceId: string): void {
    this.purgeInvalidatedObservationFts({
      treatMissingAsInvalid: false,
      invalidIds: new Set([deletedSourceId]),
    });
  }

  deleteEntry(id: string): void {
    const tx = this.db.transaction(() => {
      this.stmt('DELETE FROM entries_meta WHERE id = ?').run(id);
      this.stmt('DELETE FROM entries_fts WHERE id = ?').run(id);
      this.stmt('DELETE FROM entries_history WHERE entry_id = ?').run(id);
      this.stmt('DELETE FROM entries_history_fts WHERE entry_id = ?').run(id);
      this.stmt('DELETE FROM decision_governance WHERE entry_id = ?').run(id);
      this.purgeInvalidatedObservationFts({
        treatMissingAsInvalid: false,
        invalidIds: new Set([id]),
      });
    });
    tx();
  }

  listHistoryVersions(entryId: string): EntryHistoryRow[] {
    return this.stmt(
      'SELECT * FROM entries_history WHERE entry_id = ? ORDER BY seq ASC, version ASC',
    ).all(entryId) as EntryHistoryRow[];
  }

  getHistoryRevision(entryId: string, version: number): EntryHistoryRow | null {
    const row = this.stmt('SELECT * FROM entries_history WHERE entry_id = ? AND version = ?').get(
      entryId,
      version,
    ) as EntryHistoryRow | undefined;
    return row ?? null;
  }

  searchHistoryFts(query: string): HistoryFtsSearchHit[] {
    const matchExpr = buildSafeFtsMatchQuery(query);
    if (!matchExpr) return [];
    return this.stmt(
      `SELECT entry_id, CAST(version AS INTEGER) AS version, content_hash, bm25(entries_history_fts) AS rank
       FROM entries_history_fts
       WHERE entries_history_fts MATCH ?
       ORDER BY rank, entry_id, version`,
    ).all(matchExpr) as HistoryFtsSearchHit[];
  }

  listSuccessors(entryId: string): EntryMetaRow[] {
    return this.stmt('SELECT * FROM entries_meta WHERE supersedes_id = ? ORDER BY id ASC').all(
      entryId,
    ) as EntryMetaRow[];
  }

  listRelatedEntries(
    ids: string[],
    opts?: { edgeOrigin?: 'relation' | 'evidence'; relTypes?: string[] },
  ): EntryMetaRow[] {
    if (!ids.length) return [];
    const origin = opts?.edgeOrigin ?? 'relation';
    if (opts?.relTypes && opts.relTypes.length > 0) {
      return this.stmt(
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
    return this.stmt(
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

  listIncomingRelations(
    targetId: string,
    edgeOrigin: 'relation' | 'evidence',
    relType?: string,
  ): EntryMetaRow[] {
    if (relType) {
      return this.stmt(
        `SELECT m.* FROM entries_meta m
         JOIN entry_relations r ON r.entry_id = m.id
         WHERE r.target_id = ? AND r.edge_origin = ? AND r.rel_type = ?
           AND m.stage != 'deleted'
         ORDER BY m.id ASC`,
      ).all(targetId, edgeOrigin, relType) as EntryMetaRow[];
    }
    return this.stmt(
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
  listBidirectionalEntityNeighbors(
    entityIds: string[],
  ): Array<{ entity_id: string; neighbor: EntryMetaRow; rel_type: string }> {
    if (!entityIds.length) return [];
    const jsonIds = JSON.stringify(entityIds);
    const incoming = this.stmt(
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

    const outgoing = this.stmt(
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

  upsertDecisionGovernance(record: DecisionGovernanceRecord): void {
    this.stmt(
      `INSERT INTO decision_governance (entry_id, version, content_hash, record_json)
       VALUES (@entry_id, @version, @content_hash, @record_json)
       ON CONFLICT(entry_id) DO UPDATE SET
         version = excluded.version,
         content_hash = excluded.content_hash,
         record_json = excluded.record_json`,
    ).run({
      entry_id: record.entry_id,
      version: record.revision.version,
      content_hash: record.revision.content_hash,
      record_json: JSON.stringify(record),
    });
  }

  getDecisionGovernance(entryId: string): DecisionGovernanceRecord | null {
    const row = this.stmt('SELECT record_json FROM decision_governance WHERE entry_id = ?').get(
      entryId,
    ) as { record_json: string } | undefined;
    return row ? (JSON.parse(row.record_json) as DecisionGovernanceRecord) : null;
  }

  upsertDomainPack(rule: DomainPackRule): void {
    this.stmt(
      `INSERT INTO domain_packs (pack_id, domain, rule_json)
       VALUES (@pack_id, @domain, @rule_json)
       ON CONFLICT(pack_id) DO UPDATE SET
         domain = excluded.domain,
         rule_json = excluded.rule_json`,
    ).run({
      pack_id: rule.pack_id,
      domain: rule.domain,
      rule_json: JSON.stringify(rule),
    });
  }

  getDomainPack(packId: string): DomainPackRule | null {
    const row = this.stmt('SELECT rule_json FROM domain_packs WHERE pack_id = ?').get(packId) as
      | { rule_json: string }
      | undefined;
    return row ? (JSON.parse(row.rule_json) as DomainPackRule) : null;
  }

  listDomainPacks(domain?: string): DomainPackRule[] {
    const rows = domain
      ? (this.stmt('SELECT rule_json FROM domain_packs WHERE domain = ? ORDER BY pack_id ASC').all(
          domain,
        ) as Array<{ rule_json: string }>)
      : (this.stmt('SELECT rule_json FROM domain_packs ORDER BY pack_id ASC').all() as Array<{
          rule_json: string;
        }>);
    return rows.map((r) => JSON.parse(r.rule_json) as DomainPackRule);
  }

  getEntryMeta(id: string): EntryMetaRow | null {
    const row = this.stmt('SELECT * FROM entries_meta WHERE id = ?').get(id) as
      | EntryMetaRow
      | undefined;
    return row ?? null;
  }

  listNonDeletedEntries(orderBy: 'id_asc' | 'recorded_desc' = 'id_asc'): EntryMetaRow[] {
    const sql =
      orderBy === 'recorded_desc'
        ? "SELECT * FROM entries_meta WHERE stage != 'deleted' ORDER BY recorded_at DESC"
        : "SELECT * FROM entries_meta WHERE stage != 'deleted' ORDER BY id ASC";
    return this.stmt(sql).all() as EntryMetaRow[];
  }

  listActiveL3Pointers(): EntryMetaRow[] {
    return this.stmt(
      `SELECT * FROM entries_meta WHERE sensitivity = 'L3_POINTER' AND stage = 'archived' AND ext_json IS NOT NULL`,
    ).all() as EntryMetaRow[];
  }

  searchFts(query: string, limit = 20): FtsSearchHit[] {
    const matchExpr = buildSafeFtsMatchQuery(query);
    if (!matchExpr) return [];
    return this.stmt(
      `SELECT id, bm25(entries_fts) AS rank
       FROM entries_fts
       WHERE entries_fts MATCH ?
       ORDER BY rank
       LIMIT ?`,
    ).all(matchExpr, Math.min(Math.max(1, limit), 100)) as FtsSearchHit[];
  }

  upsertCaptureRecent(
    row: Omit<CaptureRecentRow, 'consolidated' | 'occurred_at'> & {
      occurred_at?: string | null;
      consolidated?: number;
    },
  ): void {
    this.stmt(
      `INSERT INTO captures_recent (
        id, user_id, client_id, audience, owner_id, domain, kind, content_l1, recorded_at, occurred_at, consolidated
      ) VALUES (
        @id, @user_id, @client_id, @audience, @owner_id, @domain, @kind, @content_l1, @recorded_at, @occurred_at, @consolidated
      )
      ON CONFLICT(id) DO UPDATE SET
        occurred_at = COALESCE(excluded.occurred_at, captures_recent.occurred_at),
        consolidated = excluded.consolidated`,
    ).run({
      ...row,
      occurred_at: row.occurred_at ?? null,
      consolidated: row.consolidated ?? 0,
    });
  }

  markCapturesConsolidated(ids: string[]): void {
    if (ids.length === 0) return;
    const stmt = this.stmt('UPDATE captures_recent SET consolidated = 1 WHERE id = ?');
    const tx = this.db.transaction((captureIds: string[]) => {
      for (const id of captureIds) {
        stmt.run(id);
      }
    });
    tx(ids);
  }

  listRecentCaptures(unconsolidatedOnly = false): CaptureRecentRow[] {
    const sql = unconsolidatedOnly
      ? 'SELECT * FROM captures_recent WHERE consolidated = 0 ORDER BY recorded_at DESC'
      : 'SELECT * FROM captures_recent ORDER BY recorded_at DESC';
    return this.stmt(sql).all() as CaptureRecentRow[];
  }

  getCaptureRecent(id: string): CaptureRecentRow | null {
    const row = this.stmt('SELECT * FROM captures_recent WHERE id = ?').get(id) as
      | CaptureRecentRow
      | undefined;
    return row ?? null;
  }

  listCaptureSpacesByIds(
    ids: readonly string[],
  ): Array<{ audience: Audience; owner_id: string | null; domain: string }> {
    if (ids.length === 0) return [];
    return this.stmt(
      'SELECT audience, owner_id, domain FROM captures_recent WHERE id IN (SELECT value FROM json_each(?))',
    ).all(JSON.stringify(ids)) as Array<{
      audience: Audience;
      owner_id: string | null;
      domain: string;
    }>;
  }

  listHistoryContradictingEntryIds(targetId: string): string[] {
    const rows = this.stmt(
      `SELECT DISTINCT entry_id FROM entries_history
       WHERE instr(frontmatter_json, ?) > 0 AND instr(frontmatter_json, 'contradicts') > 0`,
    ).all(targetId) as Array<{ entry_id: string }>;
    return rows.map((r) => r.entry_id);
  }

  deleteConsolidatedCaptures(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const stmt = this.stmt('DELETE FROM captures_recent WHERE id = ? AND consolidated = 1');
    const tx = this.db.transaction((captureIds: readonly string[]) => {
      for (const id of captureIds) {
        stmt.run(id);
      }
    });
    tx(ids);
  }

  close(): void {
    this.stmtCache.clear();
    this.db.close();
  }
}
