import type Database from 'better-sqlite3';

export const INDEX_DDL = `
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
  knowledge_kind TEXT,
  speaker_id TEXT,
  is_calibration INTEGER NOT NULL DEFAULT 0,
  is_redline INTEGER NOT NULL DEFAULT 0,
  redline_l1_summary TEXT,
  domain TEXT NOT NULL,
  scope TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  occurred_at TEXT,
  first_valid_from TEXT NOT NULL DEFAULT '',
  valid_from TEXT NOT NULL,
  valid_until TEXT,
  deprecated_at TEXT,
  confidence TEXT NOT NULL,
  stub_title TEXT NOT NULL,
  aliases_json TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  relations_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  derived_by TEXT,
  derived_at TEXT,
  origin_verified INTEGER NOT NULL DEFAULT 0,
  source_json TEXT NOT NULL,
  attachments_json TEXT NOT NULL,
  ext_json TEXT,
  body_plain TEXT,
  content_hash TEXT NOT NULL DEFAULT '',
  git_commit_sha TEXT NOT NULL,
  merged_into_id TEXT
);

CREATE TABLE IF NOT EXISTS entry_relations (
  entry_id TEXT NOT NULL REFERENCES entries_meta(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL,
  rel_type TEXT NOT NULL DEFAULT 'relates_to',
  edge_origin TEXT NOT NULL DEFAULT 'relation' CHECK (edge_origin IN ('relation', 'evidence')),
  PRIMARY KEY (entry_id, target_id, rel_type, edge_origin)
);

CREATE TABLE IF NOT EXISTS entry_tags (
  entry_id TEXT NOT NULL REFERENCES entries_meta(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (entry_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_entry_tags_tag ON entry_tags(tag, entry_id);

CREATE TABLE IF NOT EXISTS entry_todos (
  entry_id TEXT PRIMARY KEY REFERENCES entries_meta(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  quadrant TEXT NOT NULL,
  priority TEXT NOT NULL,
  project_id TEXT,
  assignee_id TEXT,
  due_at INTEGER,
  scheduled_at INTEGER,
  completed_at INTEGER,
  is_blocked INTEGER NOT NULL DEFAULT 0 CHECK (is_blocked IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_entry_todos_board ON entry_todos(status, quadrant, due_at, entry_id);
CREATE INDEX IF NOT EXISTS idx_entry_todos_assignee ON entry_todos(assignee_id, status, entry_id);
CREATE INDEX IF NOT EXISTS idx_entry_todos_project ON entry_todos(project_id, status, entry_id);

CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
  id UNINDEXED,
  stub_title,
  aliases_text,
  domain,
  body_plain,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS entries_history (
  entry_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  seq INTEGER NOT NULL,
  frontmatter_json TEXT NOT NULL,
  body_plain TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_until TEXT,
  occurred_at TEXT,
  recorded_at TEXT NOT NULL,
  deprecated_at TEXT,
  stage TEXT NOT NULL,
  supersedes_id TEXT,
  git_commit_sha TEXT NOT NULL,
  PRIMARY KEY (entry_id, version)
);
CREATE INDEX IF NOT EXISTS idx_entries_history_entry ON entries_history(entry_id, seq ASC);

CREATE VIRTUAL TABLE IF NOT EXISTS entries_history_fts USING fts5(
  entry_id UNINDEXED,
  version UNINDEXED,
  content_hash UNINDEXED,
  stub_title,
  aliases_text,
  domain,
  body_plain,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS decision_governance (
  entry_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  record_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS domain_packs (
  pack_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  rule_json TEXT NOT NULL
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
  occurred_at TEXT,
  consolidated INTEGER NOT NULL DEFAULT 0 CHECK (consolidated IN (0, 1))
);

CREATE INDEX IF NOT EXISTS idx_entries_lookup ON entries_meta(audience, domain, stage, type);
CREATE INDEX IF NOT EXISTS idx_entries_supersedes ON entries_meta(supersedes_id);
-- idx_entries_merged_into is created in runIndexMigrations after legacy merged_into_id column migration
CREATE INDEX IF NOT EXISTS idx_captures_recent_lookup ON captures_recent(audience, domain, consolidated, recorded_at);
`;

export function runIndexMigrations(db: Database.Database): void {
  const metaCols = new Set(
    (db.prepare('PRAGMA table_info(entries_meta)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    ),
  );
  const addMetaCol = (name: string, ddl: string): void => {
    if (!metaCols.has(name)) {
      db.exec(`ALTER TABLE entries_meta ADD COLUMN ${ddl}`);
    }
  };
  addMetaCol('tags_json', `tags_json TEXT NOT NULL DEFAULT '[]'`);
  addMetaCol('knowledge_kind', 'knowledge_kind TEXT');
  addMetaCol('speaker_id', 'speaker_id TEXT');
  addMetaCol('occurred_at', 'occurred_at TEXT');
  addMetaCol('first_valid_from', `first_valid_from TEXT NOT NULL DEFAULT ''`);
  addMetaCol('deprecated_at', 'deprecated_at TEXT');
  addMetaCol('evidence_json', `evidence_json TEXT NOT NULL DEFAULT '[]'`);
  addMetaCol('derived_by', 'derived_by TEXT');
  addMetaCol('derived_at', 'derived_at TEXT');
  addMetaCol('origin_verified', 'origin_verified INTEGER NOT NULL DEFAULT 0');
  addMetaCol('content_hash', `content_hash TEXT NOT NULL DEFAULT ''`);
  addMetaCol('merged_into_id', 'merged_into_id TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_entries_merged_into ON entries_meta(merged_into_id)');

  const capCols = new Set(
    (db.prepare('PRAGMA table_info(captures_recent)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    ),
  );
  if (!capCols.has('occurred_at')) {
    db.exec('ALTER TABLE captures_recent ADD COLUMN occurred_at TEXT');
  }

  const relCols = new Set(
    (db.prepare('PRAGMA table_info(entry_relations)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    ),
  );
  if (!relCols.has('rel_type') || !relCols.has('edge_origin')) {
    const migrateRel = db.transaction(() => {
      db.exec('DROP TABLE entry_relations');
      db.exec(`
        CREATE TABLE entry_relations (
          entry_id TEXT NOT NULL REFERENCES entries_meta(id) ON DELETE CASCADE,
          target_id TEXT NOT NULL,
          rel_type TEXT NOT NULL DEFAULT 'relates_to',
          edge_origin TEXT NOT NULL DEFAULT 'relation' CHECK (edge_origin IN ('relation', 'evidence')),
          PRIMARY KEY (entry_id, target_id, rel_type, edge_origin)
        );
        CREATE INDEX IF NOT EXISTS idx_relations_target_type ON entry_relations(target_id, edge_origin, rel_type, entry_id);
        CREATE INDEX IF NOT EXISTS idx_relations_source_type ON entry_relations(entry_id, edge_origin, rel_type, target_id);
      `);
      const rows = db
        .prepare('SELECT id, stage, relations_json, evidence_json FROM entries_meta')
        .all() as Array<{ id: string; stage: string; relations_json: string; evidence_json: string }>;
      const ins = db.prepare(
        'INSERT OR IGNORE INTO entry_relations (entry_id, target_id, rel_type, edge_origin) VALUES (?, ?, ?, ?)',
      );
      for (const r of rows) {
        if (r.stage === 'deleted') continue;
        const rels = JSON.parse(r.relations_json || '[]') as Array<{ target_id: string; rel: string }>;
        for (const rel of rels) ins.run(r.id, rel.target_id, rel.rel, 'relation');
        if (r.stage !== 'deprecated') {
          const evs = JSON.parse(r.evidence_json || '[]') as Array<{ entry_id: string; role: string }>;
          for (const ev of evs) ins.run(r.id, ev.entry_id, ev.role, 'evidence');
        }
      }
    });
    migrateRel();
  }

  // Create relation indexes after legacy entry_relations migration completes (P1-11).
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_relations_target_type ON entry_relations(target_id, edge_origin, rel_type, entry_id);
    CREATE INDEX IF NOT EXISTS idx_relations_source_type ON entry_relations(entry_id, edge_origin, rel_type, target_id);
  `);

  // Backfill first_valid_from for legacy rows (P1-01).
  db.exec(`
    UPDATE entries_meta
    SET first_valid_from = COALESCE(
      (SELECT valid_from FROM entries_history WHERE entry_id = entries_meta.id ORDER BY seq ASC, version ASC LIMIT 1),
      valid_from
    )
    WHERE first_valid_from = '' OR first_valid_from IS NULL
  `);

  // Purge any legacy non-L1 historical rows (P1-03).
  db.exec(`
    DELETE FROM entries_history_fts
    WHERE entry_id IN (
      SELECT entry_id FROM entries_history
      WHERE json_extract(frontmatter_json, '$.sensitivity') != 'L1'
    );
    DELETE FROM entries_history
    WHERE json_extract(frontmatter_json, '$.sensitivity') != 'L1';
  `);
}
