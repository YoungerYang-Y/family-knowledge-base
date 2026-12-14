import { createHmac } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

export interface AutoCommitBatchRow {
  commit_sha: string;
  batch_id: string;
  entry_id: string;
  previous_entry_id: string | null;
  client_id: string;
  committed_at: string;
  reverted_at: string | null;
}

export interface IdempotencyRecord {
  idem_key: string;
  client_id: string;
  tool_name: string;
  req_hash: string;
  response_json: string;
  created_at: string;
}

const CONTROL_DDL = `
CREATE TABLE IF NOT EXISTS users (
  user_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  allowed_workspaces_json TEXT NOT NULL DEFAULT '[]',
  l2_arbiter_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
  created_at TEXT NOT NULL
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
`;

export function computeIdempotencyHmac(hmacKey: string, payload: unknown): string {
  return createHmac('sha256', hmacKey).update(JSON.stringify(payload)).digest('hex');
}

export class ControlDatabase {
  public readonly db: Database.Database;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(CONTROL_DDL);
  }

  getState(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM system_state WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setState(key: string, value: string, updatedAt = new Date().toISOString()): void {
    this.db
      .prepare(
        `INSERT INTO system_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, updatedAt);
  }

  getIdempotency(idemKey: string, clientId: string): IdempotencyRecord | null {
    const row = this.db
      .prepare(
        `SELECT idem_key, client_id, tool_name, req_hash, response_json, created_at
         FROM idempotency_store WHERE idem_key = ? AND client_id = ?`,
      )
      .get(idemKey, clientId) as IdempotencyRecord | undefined;
    return row ?? null;
  }

  /**
   * Stores idempotency record for write tools only.
   * Caller must NEVER store L2 plaintext responses (INV-03).
   */
  putIdempotency(record: IdempotencyRecord): void {
    this.db
      .prepare(
        `INSERT INTO idempotency_store (idem_key, client_id, tool_name, req_hash, response_json, created_at)
         VALUES (@idem_key, @client_id, @tool_name, @req_hash, @response_json, @created_at)`,
      )
      .run(record);
  }

  recordBatchCommit(row: Omit<AutoCommitBatchRow, 'reverted_at'>): void {
    this.db
      .prepare(
        `INSERT INTO auto_commit_batches (commit_sha, batch_id, entry_id, previous_entry_id, client_id, committed_at)
         VALUES (@commit_sha, @batch_id, @entry_id, @previous_entry_id, @client_id, @committed_at)`,
      )
      .run(row);
  }

  listBatchCommits(batchId: string): AutoCommitBatchRow[] {
    return this.db
      .prepare(
        `SELECT commit_sha, batch_id, entry_id, previous_entry_id, client_id, committed_at, reverted_at
         FROM auto_commit_batches
         WHERE batch_id = ?
         ORDER BY committed_at DESC`,
      )
      .all(batchId) as AutoCommitBatchRow[];
  }

  countAutoCommitsSince(clientId: string, sinceIso: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM auto_commit_batches
         WHERE client_id = ? AND committed_at >= ? AND reverted_at IS NULL`,
      )
      .get(clientId, sinceIso) as { cnt: number };
    return row.cnt;
  }

  markBatchCommitReverted(commitSha: string, revertedAt = new Date().toISOString()): void {
    this.db
      .prepare('UPDATE auto_commit_batches SET reverted_at = ? WHERE commit_sha = ?')
      .run(revertedAt, commitSha);
  }

  close(): void {
    this.db.close();
  }
}
