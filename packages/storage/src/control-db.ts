import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Audience } from '@fkb/schema';
import Database from 'better-sqlite3';

export interface UserRow {
  user_id: string;
  display_name: string;
  role: 'admin' | 'member';
  allowed_workspaces_json: string;
  l2_arbiter_user_id: string;
  status: 'ACTIVE' | 'DISABLED';
  created_at: string;
  admin_password_hash?: string | null;
  totp_secret?: string | null;
}

export interface ClientCredentialRow {
  client_id: string;
  user_id: string;
  label: string;
  auth_type: 'bearer';
  secret_hash: string;
  allowed_audiences_json: string;
  workspace_whitelist_json: string | null;
  can_curate: number;
  rate_limit_rpm: number;
  daily_write_quota: number;
  revoked_at: string | null;
  created_at: string;
}

export interface ProposalQueueRow {
  proposal_id: string;
  proposer_user_id: string;
  proposer_client_id: string;
  exception_type:
    | 'CONFLICT'
    | 'HIGH_IMPORTANCE'
    | 'SENSITIVITY_FUSE'
    | 'DESTRUCTIVE'
    | 'DECISION_CONFIRM'
    | 'QUOTA_CIRCUIT_BREAK'
    | 'DRY_RUN_AUTO';
  target_entry_id: string | null;
  target_audience: Audience | null;
  target_owner_id: string | null;
  target_domain: string | null;
  base_version: number | null;
  old_summary_line: string | null;
  new_summary_line: string;
  source_line: string;
  payload_ref: string;
  arbiter_user_id: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  created_at: string;
  resolved_at: string | null;
}

export interface AccessTicketRow {
  ticket_id: string;
  user_id: string;
  client_id: string;
  mode: 'curate' | 'consume';
  target_ids_json: string;
  intent: string;
  arbiter_user_id: string;
  status: 'PENDING' | 'APPROVED' | 'DENIED' | 'EXPIRED' | 'CONSUMED';
  max_reads: number;
  used_reads: number;
  created_at: string;
  expires_at: string | null;
}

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
    this.runMigrations();
  }

  private runMigrations(): void {
    const userCols = this.db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>;
    if (!userCols.some((c) => c.name === 'admin_password_hash')) {
      this.db.exec('ALTER TABLE users ADD COLUMN admin_password_hash TEXT');
    }
    if (!userCols.some((c) => c.name === 'totp_secret')) {
      this.db.exec('ALTER TABLE users ADD COLUMN totp_secret TEXT');
    }

    const pq = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'proposals_queue'")
      .get() as { sql: string } | undefined;
    if (pq && !pq.sql.includes("'DECISION_CONFIRM'")) {
      const migrate = this.db.transaction(() => {
        this.db.exec(`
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
      (this.db.prepare('PRAGMA table_info(proposals_queue)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!pqCols.has('target_audience')) {
      this.db.exec('ALTER TABLE proposals_queue ADD COLUMN target_audience TEXT');
    }
    if (!pqCols.has('target_owner_id')) {
      this.db.exec('ALTER TABLE proposals_queue ADD COLUMN target_owner_id TEXT');
    }
    if (!pqCols.has('target_domain')) {
      this.db.exec('ALTER TABLE proposals_queue ADD COLUMN target_domain TEXT');
    }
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

  resolveIdempotencyKey(configDir: string, configured?: string): string {
    const path = join(configDir, 'idempotency.key');
    const hasHistory = Boolean(this.db.prepare('SELECT 1 FROM idempotency_store LIMIT 1').get());
    let key = configured;
    if (key === undefined) {
      if (!existsSync(path)) {
        if (hasHistory) {
          throw new Error('ERR_IDEMPOTENCY_KEY_MISSING: restore config/idempotency.key or FKB_IDEMPOTENCY_HMAC_KEY');
        }
        writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
      }
      key = readFileSync(path, 'utf8').trim();
      if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('ERR_IDEMPOTENCY_KEY_INVALID');
    }
    if (!key.trim()) throw new Error('ERR_IDEMPOTENCY_KEY_INVALID');

    const check = computeIdempotencyHmac(key, 'fkb-idempotency-v1');
    const saved = this.getState('idempotency_key_check');
    if (hasHistory && saved && saved !== check) throw new Error('ERR_IDEMPOTENCY_KEY_MISMATCH');
    if (saved !== check) this.setState('idempotency_key_check', check);
    return key;
  }

  /**
   * 持久化管理面会话 HMAC 密钥于 `config/admin-session.key`（权限 0600），
   * 使服务重启后既有 8 小时浏览器会话保持有效；删除或轮换该文件即可主动吊销全量会话。
   */
  resolveAdminSessionSecret(configDir: string): Buffer {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const keyPath = join(configDir, 'admin-session.key');
    if (existsSync(keyPath)) {
      const raw = readFileSync(keyPath, 'utf8').trim();
      if (/^[a-f0-9]{64}$/.test(raw)) {
        return Buffer.from(raw, 'hex');
      }
    }
    return this.rotateAdminSessionSecret(configDir);
  }

  /** 轮换并原子覆盖 `config/admin-session.key`（权限 0600）。 */
  rotateAdminSessionSecret(configDir: string): Buffer {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const keyPath = join(configDir, 'admin-session.key');
    const hex = randomBytes(32).toString('hex');
    const tmpPath = `${keyPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    writeFileSync(tmpPath, hex, { mode: 0o600, flag: 'wx' });
    renameSync(tmpPath, keyPath);
    return Buffer.from(hex, 'hex');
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
         ORDER BY committed_at DESC, rowid DESC`,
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

  listActiveBatchSummaries(
    limit = 200,
  ): Array<{ batch_id: string; client_id: string; cnt: number; last_at: string }> {
    return this.db
      .prepare(
        `SELECT batch_id, client_id, COUNT(*) AS cnt, MAX(committed_at) AS last_at
         FROM auto_commit_batches WHERE reverted_at IS NULL
         GROUP BY batch_id, client_id ORDER BY last_at DESC LIMIT ?`,
      )
      .all(limit) as Array<{ batch_id: string; client_id: string; cnt: number; last_at: string }>;
  }

  upsertUser(row: UserRow): void {
    this.db
      .prepare(
        `INSERT INTO users (
          user_id, display_name, role, allowed_workspaces_json, l2_arbiter_user_id,
          status, created_at, admin_password_hash, totp_secret
        ) VALUES (
          @user_id, @display_name, @role, @allowed_workspaces_json, @l2_arbiter_user_id,
          @status, @created_at, @admin_password_hash, @totp_secret
        )
        ON CONFLICT(user_id) DO UPDATE SET
          display_name = excluded.display_name,
          role = excluded.role,
          allowed_workspaces_json = excluded.allowed_workspaces_json,
          l2_arbiter_user_id = excluded.l2_arbiter_user_id,
          status = excluded.status,
          admin_password_hash = COALESCE(excluded.admin_password_hash, users.admin_password_hash),
          totp_secret = COALESCE(excluded.totp_secret, users.totp_secret)`,
      )
      .run({
        ...row,
        admin_password_hash: row.admin_password_hash ?? null,
        totp_secret: row.totp_secret ?? null,
      });
    if (row.admin_password_hash || row.totp_secret) {
      this.markAdminSessionAuthEnabled();
    }
  }

  getUser(userId: string): UserRow | null {
    const row = this.db
      .prepare('SELECT * FROM users WHERE user_id = ?')
      .get(userId) as UserRow | undefined;
    return row ?? null;
  }

  getActiveUser(userId: string): UserRow | null {
    const row = this.db
      .prepare(`SELECT * FROM users WHERE user_id = ? AND status = 'ACTIVE'`)
      .get(userId) as UserRow | undefined;
    return row ?? null;
  }

  getFirstActiveAdmin(): UserRow | null {
    const row = this.db
      .prepare(`SELECT * FROM users WHERE role = 'admin' AND status = 'ACTIVE' ORDER BY created_at ASC LIMIT 1`)
      .get() as UserRow | undefined;
    return row ?? null;
  }

  listUsers(): UserRow[] {
    return this.db
      .prepare('SELECT * FROM users ORDER BY created_at ASC')
      .all() as UserRow[];
  }

  setUserStatus(userId: string, status: 'ACTIVE' | 'DISABLED'): boolean {
    const info = this.db
      .prepare('UPDATE users SET status = ? WHERE user_id = ?')
      .run(status, userId);
    return info.changes > 0;
  }

  setUserAdminAuth(
    userId: string,
    opts: { adminPasswordHash?: string | null; totpSecret?: string | null },
  ): void {
    if (opts.adminPasswordHash !== undefined) {
      this.db
        .prepare('UPDATE users SET admin_password_hash = ? WHERE user_id = ?')
        .run(opts.adminPasswordHash, userId);
      if (opts.adminPasswordHash) {
        this.markAdminSessionAuthEnabled();
      }
    }
    if (opts.totpSecret !== undefined) {
      this.db
        .prepare('UPDATE users SET totp_secret = ? WHERE user_id = ?')
        .run(opts.totpSecret, userId);
      if (opts.totpSecret) {
        this.markAdminSessionAuthEnabled();
      }
    }
  }

  markAdminSessionAuthEnabled(): void {
    if (this.getState('admin_session_auth_enabled') !== 'true') {
      this.setState('admin_session_auth_enabled', 'true');
    }
  }

  isAdminSessionAuthPersisted(): boolean {
    if (this.getState('admin_session_auth_enabled') === 'true') {
      return true;
    }
    const row = this.db
      .prepare(
        "SELECT 1 AS ok FROM users WHERE (admin_password_hash IS NOT NULL AND TRIM(admin_password_hash) != '') OR (totp_secret IS NOT NULL AND TRIM(totp_secret) != '') LIMIT 1",
      )
      .get() as { ok: number } | undefined;
    return Boolean(row);
  }

  hasAnyUserAdminPassword(): boolean {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM users WHERE status = 'ACTIVE' AND admin_password_hash IS NOT NULL LIMIT 1")
      .get() as { ok: number } | undefined;
    return Boolean(row);
  }

  hasAnyUserTotpSecret(): boolean {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM users WHERE status = 'ACTIVE' AND totp_secret IS NOT NULL AND TRIM(totp_secret) != '' LIMIT 1")
      .get() as { ok: number } | undefined;
    return Boolean(row);
  }

  upsertClientCredential(row: ClientCredentialRow): void {
    this.db
      .prepare(
        `INSERT INTO client_credentials (
          client_id, user_id, label, auth_type, secret_hash, allowed_audiences_json,
          workspace_whitelist_json, can_curate, rate_limit_rpm, daily_write_quota, revoked_at, created_at
        ) VALUES (
          @client_id, @user_id, @label, @auth_type, @secret_hash, @allowed_audiences_json,
          @workspace_whitelist_json, @can_curate, @rate_limit_rpm, @daily_write_quota, @revoked_at, @created_at
        )
        ON CONFLICT(client_id) DO UPDATE SET
          label = excluded.label,
          secret_hash = excluded.secret_hash,
          allowed_audiences_json = excluded.allowed_audiences_json,
          workspace_whitelist_json = excluded.workspace_whitelist_json,
          can_curate = excluded.can_curate,
          revoked_at = excluded.revoked_at`,
      )
      .run(row);
  }

  insertProposal(
    row: Omit<
      ProposalQueueRow,
      'status' | 'resolved_at' | 'target_audience' | 'target_owner_id' | 'target_domain'
    > & {
      target_audience?: Audience | null;
      target_owner_id?: string | null;
      target_domain?: string | null;
    },
  ): void {
    this.db
      .prepare(
        `INSERT INTO proposals_queue (
          proposal_id, proposer_user_id, proposer_client_id, exception_type,
          target_entry_id, target_audience, target_owner_id, target_domain,
          base_version, old_summary_line, new_summary_line,
          source_line, payload_ref, arbiter_user_id, status, created_at
        ) VALUES (
          @proposal_id, @proposer_user_id, @proposer_client_id, @exception_type,
          @target_entry_id, @target_audience, @target_owner_id, @target_domain,
          @base_version, @old_summary_line, @new_summary_line,
          @source_line, @payload_ref, @arbiter_user_id, 'PENDING', @created_at
        )`,
      )
      .run({
        ...row,
        target_audience: row.target_audience ?? null,
        target_owner_id: row.target_owner_id ?? null,
        target_domain: row.target_domain ?? null,
      });
  }

  getProposal(proposalId: string): ProposalQueueRow | null {
    const row = this.db
      .prepare('SELECT * FROM proposals_queue WHERE proposal_id = ?')
      .get(proposalId) as ProposalQueueRow | undefined;
    return row ?? null;
  }

  listPendingProposals(arbiterUserId?: string): ProposalQueueRow[] {
    if (arbiterUserId) {
      return this.db
        .prepare(
          `SELECT * FROM proposals_queue
           WHERE status = 'PENDING' AND arbiter_user_id = ?
           ORDER BY created_at ASC`,
        )
        .all(arbiterUserId) as ProposalQueueRow[];
    }
    return this.db
      .prepare(`SELECT * FROM proposals_queue WHERE status = 'PENDING' ORDER BY created_at ASC`)
      .all() as ProposalQueueRow[];
  }

  listResolvedProposals(): ProposalQueueRow[] {
    return this.db
      .prepare(
        `SELECT * FROM proposals_queue WHERE status != 'PENDING' ORDER BY COALESCE(resolved_at, created_at) DESC`,
      )
      .all() as ProposalQueueRow[];
  }

  listClientCredentials(opts?: { activeBearerOnly?: boolean }): ClientCredentialRow[] {
    if (opts?.activeBearerOnly) {
      return this.db
        .prepare(`SELECT * FROM client_credentials WHERE revoked_at IS NULL AND auth_type = 'bearer'`)
        .all() as ClientCredentialRow[];
    }
    return this.db
      .prepare('SELECT * FROM client_credentials ORDER BY created_at DESC')
      .all() as ClientCredentialRow[];
  }

  getClientCredential(clientId: string): ClientCredentialRow | null {
    const row = this.db
      .prepare('SELECT * FROM client_credentials WHERE client_id = ?')
      .get(clientId) as ClientCredentialRow | undefined;
    return row ?? null;
  }

  rotateClientCredentialSecret(clientId: string, secretHash: string): boolean {
    const info = this.db
      .prepare('UPDATE client_credentials SET secret_hash = ?, revoked_at = NULL WHERE client_id = ?')
      .run(secretHash, clientId);
    return info.changes > 0;
  }

  revokeClientCredential(clientId: string, revokedAtIso = new Date().toISOString()): boolean {
    const info = this.db
      .prepare('UPDATE client_credentials SET revoked_at = ? WHERE client_id = ?')
      .run(revokedAtIso, clientId);
    return info.changes > 0;
  }

  resolveProposalStatus(
    proposalId: string,
    status: 'APPROVED' | 'REJECTED',
    resolvedAt = new Date().toISOString(),
  ): void {
    this.db
      .prepare('UPDATE proposals_queue SET status = ?, resolved_at = ? WHERE proposal_id = ?')
      .run(status, resolvedAt, proposalId);
  }

  resolveProposalStatusIfPending(
    proposalId: string,
    status: 'APPROVED' | 'REJECTED',
    resolvedAt = new Date().toISOString(),
  ): boolean {
    const info = this.db
      .prepare(
        "UPDATE proposals_queue SET status = ?, resolved_at = ? WHERE proposal_id = ? AND status = 'PENDING'",
      )
      .run(status, resolvedAt, proposalId);
    return info.changes > 0;
  }

  insertAccessTicket(
    row: Omit<AccessTicketRow, 'status' | 'used_reads' | 'expires_at' | 'max_reads'> & {
      max_reads?: number;
    },
  ): void {
    this.db
      .prepare(
        `INSERT INTO access_tickets (
          ticket_id, user_id, client_id, mode, target_ids_json, intent,
          arbiter_user_id, status, max_reads, used_reads, created_at, expires_at
        ) VALUES (
          @ticket_id, @user_id, @client_id, @mode, @target_ids_json, @intent,
          @arbiter_user_id, 'PENDING', @max_reads, 0, @created_at, NULL
        )`,
      )
      .run({ ...row, max_reads: row.max_reads ?? 3 });
  }

  getAccessTicket(ticketId: string): AccessTicketRow | null {
    const row = this.db
      .prepare('SELECT * FROM access_tickets WHERE ticket_id = ?')
      .get(ticketId) as AccessTicketRow | undefined;
    return row ?? null;
  }

  listAccessTickets(opts: { pending: boolean; limit?: number }): AccessTicketRow[] {
    if (opts.pending) {
      return this.db
        .prepare(`SELECT * FROM access_tickets WHERE status = 'PENDING' ORDER BY created_at ASC`)
        .all() as AccessTicketRow[];
    }
    return this.db
      .prepare(`SELECT * FROM access_tickets WHERE status != 'PENDING' ORDER BY created_at DESC LIMIT ?`)
      .all(opts.limit ?? 200) as AccessTicketRow[];
  }

  approveAccessTicket(ticketId: string, expiresAt: string, maxReads?: number): void {
    if (maxReads !== undefined) {
      this.db
        .prepare(
          `UPDATE access_tickets SET status = 'APPROVED', expires_at = ?, max_reads = ? WHERE ticket_id = ?`,
        )
        .run(expiresAt, maxReads, ticketId);
    } else {
      this.db
        .prepare(`UPDATE access_tickets SET status = 'APPROVED', expires_at = ? WHERE ticket_id = ?`)
        .run(expiresAt, ticketId);
    }
  }

  denyAccessTicket(ticketId: string): void {
    this.db.prepare(`UPDATE access_tickets SET status = 'DENIED' WHERE ticket_id = ?`).run(ticketId);
  }

  markAccessTicketExpired(ticketId: string): void {
    this.db
      .prepare(`UPDATE access_tickets SET status = 'EXPIRED' WHERE ticket_id = ?`)
      .run(ticketId);
  }

  consumeAccessTicketRead(ticketId: string, now = new Date().toISOString()): AccessTicketRow | null {
    const row = this.db.prepare(
      `UPDATE access_tickets
       SET used_reads = used_reads + 1,
           status = CASE WHEN used_reads + 1 >= max_reads THEN 'CONSUMED' ELSE 'APPROVED' END
       WHERE ticket_id = ? AND status = 'APPROVED' AND used_reads < max_reads
       AND julianday(expires_at) > julianday(?)
       RETURNING *`,
    ).get(ticketId, now) as AccessTicketRow | undefined;
    return row ?? null;
  }

  close(): void {
    this.db.close();
  }
}
