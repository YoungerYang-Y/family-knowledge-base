import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Audience, EntryFrontmatter } from '@fkb/schema';
import Database from 'better-sqlite3';
import { buildSafeFtsMatchQuery, tokenizeForFtsIndex } from './fts-segmenter.js';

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
  is_calibration: number;
  is_redline: number;
  redline_l1_summary: string | null;
  domain: string;
  scope: string;
  recorded_at: string;
  valid_from: string;
  valid_until: string | null;
  confidence: string;
  stub_title: string;
  aliases_json: string;
  tags_json: string;
  relations_json: string;
  source_json: string;
  attachments_json: string;
  ext_json: string | null;
  body_plain: string | null;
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
  consolidated: number;
}

export interface FtsSearchHit {
  id: string;
  rank: number;
}

const INDEX_DDL = `
CREATE TABLE IF NOT EXISTS entries_meta (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  supersedes_id TEXT,
  stage TEXT NOT NULL,
  sensitivity TEXT NOT NULL,
  importance TEXT NOT NULL,
  audience TEXT NOT NULL,
  owner_id TEXT,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  type TEXT NOT NULL,
  is_calibration INTEGER NOT NULL DEFAULT 0,
  is_redline INTEGER NOT NULL DEFAULT 0,
  redline_l1_summary TEXT,
  domain TEXT NOT NULL,
  scope TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_until TEXT,
  confidence TEXT NOT NULL,
  stub_title TEXT NOT NULL,
  aliases_json TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  relations_json TEXT NOT NULL,
  source_json TEXT NOT NULL,
  attachments_json TEXT NOT NULL,
  ext_json TEXT,
  body_plain TEXT,
  git_commit_sha TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS entry_relations (
  entry_id TEXT NOT NULL REFERENCES entries_meta(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL,
  PRIMARY KEY (entry_id, target_id)
);
CREATE INDEX IF NOT EXISTS idx_relations_target ON entry_relations(target_id, entry_id);

CREATE TABLE IF NOT EXISTS entry_tags (
  entry_id TEXT NOT NULL REFERENCES entries_meta(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (entry_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_entry_tags_tag ON entry_tags(tag, entry_id);

CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
  id UNINDEXED,
  stub_title,
  aliases_text,
  domain,
  body_plain,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS captures_recent (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  audience TEXT NOT NULL,
  owner_id TEXT,
  domain TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('note', 'event')),
  content_l1 TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  consolidated INTEGER NOT NULL DEFAULT 0 CHECK (consolidated IN (0, 1))
);

CREATE INDEX IF NOT EXISTS idx_entries_lookup ON entries_meta(audience, domain, stage, type);
CREATE INDEX IF NOT EXISTS idx_captures_recent_lookup ON captures_recent(audience, domain, consolidated, recorded_at);
`;

export class IndexDatabase {
  public readonly db: Database.Database;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(INDEX_DDL);
    const cols = this.db.prepare('PRAGMA table_info(entries_meta)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'tags_json')) {
      this.db.exec(`ALTER TABLE entries_meta ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'`);
    }
  }

  /**
   * Atomically upserts into entries_meta and entries_fts.
   * Hard INV-03 enforcement: L2 entries NEVER store body_plain or ext_json in SQLite or FTS5.
   */
  upsertEntry(frontmatter: EntryFrontmatter, bodyPlain: string | null, gitCommitSha: string): void {
    const isL2 = frontmatter.sensitivity === 'L2';
    const safeBody = isL2 ? null : (bodyPlain ?? '');
    const safeExtJson = isL2 ? null : frontmatter.ext ? JSON.stringify(frontmatter.ext) : null;

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO entries_meta (
            id, version, supersedes_id, stage, sensitivity, importance, audience, owner_id,
            created_by, updated_by, type, is_calibration, is_redline, redline_l1_summary,
            domain, scope, recorded_at, valid_from, valid_until, confidence, stub_title,
            aliases_json, tags_json, relations_json, source_json, attachments_json, ext_json, body_plain, git_commit_sha
          ) VALUES (
            @id, @version, @supersedes_id, @stage, @sensitivity, @importance, @audience, @owner_id,
            @created_by, @updated_by, @type, @is_calibration, @is_redline, @redline_l1_summary,
            @domain, @scope, @recorded_at, @valid_from, @valid_until, @confidence, @stub_title,
            @aliases_json, @tags_json, @relations_json, @source_json, @attachments_json, @ext_json, @body_plain, @git_commit_sha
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
            is_calibration = excluded.is_calibration,
            is_redline = excluded.is_redline,
            redline_l1_summary = excluded.redline_l1_summary,
            domain = excluded.domain,
            scope = excluded.scope,
            recorded_at = excluded.recorded_at,
            valid_from = excluded.valid_from,
            valid_until = excluded.valid_until,
            confidence = excluded.confidence,
            stub_title = excluded.stub_title,
            aliases_json = excluded.aliases_json,
            tags_json = excluded.tags_json,
            relations_json = excluded.relations_json,
            source_json = excluded.source_json,
            attachments_json = excluded.attachments_json,
            ext_json = excluded.ext_json,
            body_plain = excluded.body_plain,
            git_commit_sha = excluded.git_commit_sha`,
        )
        .run({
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
          is_calibration: frontmatter.is_calibration ? 1 : 0,
          is_redline: frontmatter.is_redline ? 1 : 0,
          redline_l1_summary: frontmatter.redline_l1_summary ?? null,
          domain: frontmatter.domain,
          scope: frontmatter.scope,
          recorded_at: frontmatter.recorded_at,
          valid_from: frontmatter.valid_from,
          valid_until: frontmatter.valid_until ?? null,
          confidence: frontmatter.confidence,
          stub_title: frontmatter.stub_title,
          aliases_json: JSON.stringify(frontmatter.aliases),
          tags_json: JSON.stringify(frontmatter.tags ?? []),
          relations_json: JSON.stringify(frontmatter.relations),
          source_json: JSON.stringify(frontmatter.source),
          attachments_json: JSON.stringify(frontmatter.attachments),
          ext_json: safeExtJson,
          body_plain: safeBody,
          git_commit_sha: gitCommitSha,
        });

      this.db.prepare('DELETE FROM entries_fts WHERE id = ?').run(frontmatter.id);

      this.db.prepare('DELETE FROM entry_relations WHERE entry_id = ?').run(frontmatter.id);
      if (frontmatter.relations.length) {
        const insert = this.db.prepare('INSERT OR IGNORE INTO entry_relations (entry_id, target_id) VALUES (?, ?)');
        for (const rel of frontmatter.relations) insert.run(frontmatter.id, rel.target_id);
      }

      this.db.prepare('DELETE FROM entry_tags WHERE entry_id = ?').run(frontmatter.id);
      const tags = frontmatter.tags ?? [];
      if (tags.length) {
        const insertTag = this.db.prepare('INSERT OR IGNORE INTO entry_tags (entry_id, tag) VALUES (?, ?)');
        for (const tag of tags) insertTag.run(frontmatter.id, tag);
      }

      // Deleted/deprecated entries are purged from FTS5 (INV-08)
      if (frontmatter.stage !== 'deleted' && frontmatter.stage !== 'deprecated') {
        this.db
          .prepare(
            `INSERT INTO entries_fts (id, stub_title, aliases_text, domain, body_plain)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(
            frontmatter.id,
            tokenizeForFtsIndex(frontmatter.stub_title),
            tokenizeForFtsIndex([...frontmatter.aliases, ...tags].join(' ')),
            tokenizeForFtsIndex(frontmatter.domain),
            isL2 ? '' : tokenizeForFtsIndex(safeBody ?? ''),
          );
      }
    });

    tx();
  }

  deleteEntry(id: string): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM entries_meta WHERE id = ?').run(id);
      this.db.prepare('DELETE FROM entries_fts WHERE id = ?').run(id);
    });
    tx();
  }

  listRelatedEntries(ids: string[]): EntryMetaRow[] {
    if (!ids.length) return [];
    return this.db.prepare(
      `SELECT * FROM entries_meta
       WHERE id IN (SELECT entry_id FROM entry_relations WHERE target_id IN (SELECT value FROM json_each(?)))
       AND stage IN ('archived','frozen') ORDER BY id`,
    ).all(JSON.stringify(ids)) as EntryMetaRow[];
  }

  getEntryMeta(id: string): EntryMetaRow | null {
    const row = this.db
      .prepare('SELECT * FROM entries_meta WHERE id = ?')
      .get(id) as EntryMetaRow | undefined;
    return row ?? null;
  }

  searchFts(query: string, limit = 20): FtsSearchHit[] {
    const matchExpr = buildSafeFtsMatchQuery(query);
    if (!matchExpr) return [];
    return this.db
      .prepare(
        `SELECT id, bm25(entries_fts) AS rank
         FROM entries_fts
         WHERE entries_fts MATCH ?
         ORDER BY rank
         LIMIT ?`,
      )
      .all(matchExpr, Math.min(Math.max(1, limit), 100)) as FtsSearchHit[];
  }

  upsertCaptureRecent(row: Omit<CaptureRecentRow, 'consolidated'> & { consolidated?: number }): void {
    this.db
      .prepare(
        `INSERT INTO captures_recent (
          id, user_id, client_id, audience, owner_id, domain, kind, content_l1, recorded_at, consolidated
        ) VALUES (
          @id, @user_id, @client_id, @audience, @owner_id, @domain, @kind, @content_l1, @recorded_at, @consolidated
        )
        ON CONFLICT(id) DO UPDATE SET
          consolidated = excluded.consolidated`,
      )
      .run({ ...row, consolidated: row.consolidated ?? 0 });
  }

  markCapturesConsolidated(ids: string[]): void {
    if (ids.length === 0) return;
    const stmt = this.db.prepare('UPDATE captures_recent SET consolidated = 1 WHERE id = ?');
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
    return this.db.prepare(sql).all() as CaptureRecentRow[];
  }

  close(): void {
    this.db.close();
  }
}
