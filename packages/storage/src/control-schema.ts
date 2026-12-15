import type Database from 'better-sqlite3';

export const CONTROL_DDL = `
CREATE TABLE IF NOT EXISTS users (
  user_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  allowed_workspaces_json TEXT NOT NULL DEFAULT '[]',
  l2_arbiter_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
  created_at TEXT NOT NULL,
  admin_password_hash TEXT,
  totp_secret TEXT
);

CREATE TABLE IF NOT EXISTS client_credentials (
  client_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  label TEXT NOT NULL,
  auth_type TEXT NOT NULL DEFAULT 'bearer' CHECK (auth_type IN ('bearer')),
  secret_hash TEXT NOT NULL,
  allowed_audiences_json TEXT NOT NULL,
  workspace_whitelist_json TEXT,
  can_curate INTEGER NOT NULL DEFAULT 0 CHECK (can_curate IN (0, 1)),
  rate_limit_rpm INTEGER NOT NULL DEFAULT 60,
  daily_write_quota INTEGER NOT NULL DEFAULT 300,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proposals_queue (
  proposal_id TEXT PRIMARY KEY,
  proposer_user_id TEXT NOT NULL,
  proposer_client_id TEXT NOT NULL,
  exception_type TEXT NOT NULL CHECK (
    exception_type IN (
      'CONFLICT',
      'HIGH_IMPORTANCE',
      'SENSITIVITY_FUSE',
      'DESTRUCTIVE',
      'DECISION_CONFIRM',
      'QUOTA_CIRCUIT_BREAK',
      'DRY_RUN_AUTO'
    )
  ),
  target_entry_id TEXT,
  target_audience TEXT,
  target_owner_id TEXT,
  target_domain TEXT,
  base_version INTEGER,
  old_summary_line TEXT,
  new_summary_line TEXT NOT NULL,
  source_line TEXT NOT NULL,
  payload_ref TEXT NOT NULL,
  arbiter_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS access_tickets (
  ticket_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('curate', 'consume')),
  target_ids_json TEXT NOT NULL,
  intent TEXT NOT NULL,
  arbiter_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
    status IN ('PENDING', 'APPROVED', 'DENIED', 'EXPIRED', 'CONSUMED')
  ),
  max_reads INTEGER NOT NULL DEFAULT 3,
  used_reads INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT
);

CREATE TABLE IF NOT EXISTS idempotency_store (
  idem_key TEXT NOT NULL,
  client_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  req_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (idem_key, client_id)
);

CREATE TABLE IF NOT EXISTS system_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auto_commit_batches (
  commit_sha TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  previous_entry_id TEXT,
  client_id TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  reverted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_batches_lookup ON auto_commit_batches(batch_id, committed_at);
CREATE INDEX IF NOT EXISTS idx_batches_quota ON auto_commit_batches(client_id, committed_at);
CREATE INDEX IF NOT EXISTS idx_proposals_pending ON proposals_queue(status, created_at);
CREATE INDEX IF NOT EXISTS idx_tickets_lookup ON access_tickets(client_id, status);
CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency_store(created_at);
`;

export function runControlMigrations(db: Database.Database): void {
  const userCols = db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>;
  if (!userCols.some((c) => c.name === 'admin_password_hash')) {
    db.exec('ALTER TABLE users ADD COLUMN admin_password_hash TEXT');
  }
  if (!userCols.some((c) => c.name === 'totp_secret')) {
    db.exec('ALTER TABLE users ADD COLUMN totp_secret TEXT');
  }

  const pq = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'proposals_queue'")
    .get() as { sql: string } | undefined;
  if (pq && !pq.sql.includes("'DECISION_CONFIRM'")) {
    const migrate = db.transaction(() => {
      db.exec(`
        CREATE TABLE proposals_queue_v12 (
          proposal_id TEXT PRIMARY KEY,
          proposer_user_id TEXT NOT NULL,
          proposer_client_id TEXT NOT NULL,
          exception_type TEXT NOT NULL CHECK (
            exception_type IN (
              'CONFLICT',
              'HIGH_IMPORTANCE',
              'SENSITIVITY_FUSE',
              'DESTRUCTIVE',
              'DECISION_CONFIRM',
              'QUOTA_CIRCUIT_BREAK',
              'DRY_RUN_AUTO'
            )
          ),
          target_entry_id TEXT,
          base_version INTEGER,
          old_summary_line TEXT,
          new_summary_line TEXT NOT NULL,
          source_line TEXT NOT NULL,
          payload_ref TEXT NOT NULL,
          arbiter_user_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
          created_at TEXT NOT NULL,
          resolved_at TEXT
        );
        INSERT INTO proposals_queue_v12 SELECT * FROM proposals_queue;
        DROP TABLE proposals_queue;
        ALTER TABLE proposals_queue_v12 RENAME TO proposals_queue;
        CREATE INDEX IF NOT EXISTS idx_proposals_pending ON proposals_queue(status, created_at);
      `);
    });
    migrate();
  }

  const pqCols = new Set(
    (db.prepare('PRAGMA table_info(proposals_queue)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    ),
  );
  if (!pqCols.has('target_audience')) {
    db.exec('ALTER TABLE proposals_queue ADD COLUMN target_audience TEXT');
  }
  if (!pqCols.has('target_owner_id')) {
    db.exec('ALTER TABLE proposals_queue ADD COLUMN target_owner_id TEXT');
  }
  if (!pqCols.has('target_domain')) {
    db.exec('ALTER TABLE proposals_queue ADD COLUMN target_domain TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency_store(created_at)');
}
