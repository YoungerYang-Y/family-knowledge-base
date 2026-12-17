import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Audience } from '@fkb/schema';
import Database from 'better-sqlite3';
import { ControlAuthStore, type WebState } from './control-auth.js';
import {
  approveAccessTicketIfPendingCas,
  denyAccessTicketIfPendingCas,
  insertApprovalCleanupRow,
  listAccessTicketsFiltered,
  listPendingApprovalCleanupRows,
  markApprovalCleanupCompletedRow,
  updateClientCredentialPermissionsChecked,
  updateIdempotencyProgressCas,
  upsertClientCredentialChecked,
} from './control-governance.js';
import { CONTROL_DDL, runControlMigrations } from './control-schema.js';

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
  web_state?: WebState;
  totp_secret_enc?: string | null;
  totp_binding_id?: string | null;
  totp_confirmed_at?: string | null;
  mfa_ever_bound?: number;
  recovery_codes_pending_claim?: number;
  dr_reconfirm_allowed?: number;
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
  can_arbitrate: number;
  can_read_l2: number;
}

export type ClientCredentialUpsertInput = Omit<
  ClientCredentialRow,
  'can_arbitrate' | 'can_read_l2'
> & {
  can_arbitrate?: number;
  can_read_l2?: number;
};

export type ProposalProposedAction =
  | 'create'
  | 'supersede'
  | 'freeze'
  | 'unfreeze'
  | 'deprecate'
  | 'merge_entity'
  | 'capture_fuse';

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
  proposed_action: ProposalProposedAction | null;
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
  commit_source: 'auto' | 'approve';
}

export interface ApprovalCleanupRow {
  event_id: string;
  batch_id: string;
  proposal_id: string;
  entry_id: string;
  target_ids_json: string;
  actor_user_id: string;
  actor_client_id: string;
  commit_sha: string;
  idem_key: string;
  client_id: string;
  event_ym: string;
  has_sealed_quarantine: number;
  needs_scrub: number;
  created_at: string;
  completed_at: string | null;
}

export interface IdempotencyRecord {
  idem_key: string;
  client_id: string;
  tool_name: string;
  req_hash: string;
  response_json: string;
  created_at: string;
}

export function computeIdempotencyHmac(hmacKey: string, payload: unknown): string {
  return createHmac('sha256', hmacKey).update(JSON.stringify(payload)).digest('hex');
}

export class ControlDatabase {
  public readonly db: Database.Database;
  public readonly auth: ControlAuthStore;
  private readonly stmtCache = new Map<string, Database.Statement>();

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(CONTROL_DDL);
    runControlMigrations(this.db);
    this.auth = new ControlAuthStore(this);
  }

  /** 懒加载并复用控制库高频 SQL 预编译语句（鉴权、幂等、提案、票据）。 */
  public stmt(sql: string): Database.Statement {
    let cached = this.stmtCache.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.stmtCache.set(sql, cached);
    }
    return cached;
  }

  getState(key: string): string | null {
    const row = this.stmt('SELECT value FROM system_state WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setState(key: string, value: string, updatedAt = new Date().toISOString()): void {
    this.stmt(
      `INSERT INTO system_state (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(key, value, updatedAt);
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
    const row = this.stmt(
      `SELECT idem_key, client_id, tool_name, req_hash, response_json, created_at
       FROM idempotency_store WHERE idem_key = ? AND client_id = ?`,
    ).get(idemKey, clientId) as IdempotencyRecord | undefined;
    return row ?? null;
  }

  /**
   * Stores idempotency record for write tools only.
   * Caller must NEVER store L2 plaintext responses (INV-03).
   */
  putIdempotency(record: IdempotencyRecord): void {
    this.stmt(
      `INSERT INTO idempotency_store (idem_key, client_id, tool_name, req_hash, response_json, created_at)
       VALUES (@idem_key, @client_id, @tool_name, @req_hash, @response_json, @created_at)`,
    ).run(record);
  }

  /** 清理早于阈值的历史幂等响应记录（保留仍有关联未完成收尾任务的回执），防止 control.sqlite 无限膨胀。 */
  pruneExpiredIdempotency(olderThanIso: string): number {
    const info = this.stmt(
      `DELETE FROM idempotency_store
       WHERE created_at < ?
         AND NOT EXISTS (
           SELECT 1 FROM approval_cleanup c
           WHERE c.idem_key = idempotency_store.idem_key
             AND c.client_id = idempotency_store.client_id
             AND c.completed_at IS NULL
         )`,
    ).run(olderThanIso);
    return info.changes;
  }

  updateIdempotencyIfMatch(opts: {
    idemKey: string;
    clientId: string;
    reqHash: string;
    expectedPrevResponseJson: string;
    nextResponseJson: string;
    createdAt: string;
  }): boolean {
    return updateIdempotencyProgressCas(this, opts);
  }

  insertApprovalCleanup(row: Omit<ApprovalCleanupRow, 'completed_at'>): void {
    insertApprovalCleanupRow(this, row);
  }

  listPendingApprovalCleanups(): ApprovalCleanupRow[] {
    return listPendingApprovalCleanupRows(this);
  }

  markApprovalCleanupCompleted(eventId: string, completedAt = new Date().toISOString()): boolean {
    return markApprovalCleanupCompletedRow(this, eventId, completedAt);
  }

  recordBatchCommit(
    row: Omit<AutoCommitBatchRow, 'reverted_at' | 'commit_source'> & {
      commit_source?: 'auto' | 'approve';
    },
  ): void {
    this.stmt(
      `INSERT INTO auto_commit_batches (commit_sha, batch_id, entry_id, previous_entry_id, client_id, committed_at, commit_source)
       VALUES (@commit_sha, @batch_id, @entry_id, @previous_entry_id, @client_id, @committed_at, @commit_source)`,
    ).run({ ...row, commit_source: row.commit_source ?? 'auto' });
  }

  listBatchCommits(batchId: string): AutoCommitBatchRow[] {
    return this.stmt(
      `SELECT commit_sha, batch_id, entry_id, previous_entry_id, client_id, committed_at, reverted_at, commit_source
       FROM auto_commit_batches
       WHERE batch_id = ?
       ORDER BY committed_at DESC, rowid DESC`,
    ).all(batchId) as AutoCommitBatchRow[];
  }

  countAutoCommitsSince(clientId: string, sinceIso: string): number {
    const row = this.stmt(
      `SELECT COUNT(*) AS cnt FROM auto_commit_batches
       WHERE client_id = ? AND committed_at >= ? AND reverted_at IS NULL AND commit_source = 'auto'`,
    ).get(clientId, sinceIso) as { cnt: number };
    return row.cnt;
  }

  markBatchCommitReverted(commitSha: string, revertedAt = new Date().toISOString()): void {
    this.stmt('UPDATE auto_commit_batches SET reverted_at = ? WHERE commit_sha = ?').run(
      revertedAt,
      commitSha,
    );
  }

  listActiveBatchSummaries(
    limit = 200,
  ): Array<{ batch_id: string; client_id: string; cnt: number; last_at: string }> {
    return this.stmt(
      `SELECT batch_id, client_id, COUNT(*) AS cnt, MAX(committed_at) AS last_at
       FROM auto_commit_batches WHERE reverted_at IS NULL
       GROUP BY batch_id, client_id ORDER BY last_at DESC LIMIT ?`,
    ).all(limit) as Array<{ batch_id: string; client_id: string; cnt: number; last_at: string }>;
  }

  upsertUser(row: UserRow): void {
    this.stmt(
      `INSERT INTO users (
        user_id, display_name, role, allowed_workspaces_json, l2_arbiter_user_id,
        status, created_at, admin_password_hash, totp_secret,
        web_state, totp_secret_enc, totp_binding_id, totp_confirmed_at,
        mfa_ever_bound, recovery_codes_pending_claim, dr_reconfirm_allowed
      ) VALUES (
        @user_id, @display_name, @role, @allowed_workspaces_json, @l2_arbiter_user_id,
        @status, @created_at, @admin_password_hash, @totp_secret,
        @web_state, @totp_secret_enc, @totp_binding_id, @totp_confirmed_at,
        @mfa_ever_bound, @recovery_codes_pending_claim, @dr_reconfirm_allowed
      )
      ON CONFLICT(user_id) DO UPDATE SET
        display_name = excluded.display_name,
        role = excluded.role,
        allowed_workspaces_json = excluded.allowed_workspaces_json,
        l2_arbiter_user_id = excluded.l2_arbiter_user_id,
        status = excluded.status,
        admin_password_hash = COALESCE(excluded.admin_password_hash, users.admin_password_hash),
        totp_secret = COALESCE(excluded.totp_secret, users.totp_secret),
        web_state = CASE
          WHEN @has_web_state = 1 THEN excluded.web_state
          ELSE users.web_state
        END,
        totp_secret_enc = COALESCE(excluded.totp_secret_enc, users.totp_secret_enc),
        totp_binding_id = COALESCE(excluded.totp_binding_id, users.totp_binding_id),
        totp_confirmed_at = COALESCE(excluded.totp_confirmed_at, users.totp_confirmed_at),
        mfa_ever_bound = CASE
          WHEN excluded.mfa_ever_bound = 1 THEN 1
          ELSE users.mfa_ever_bound
        END,
        recovery_codes_pending_claim = CASE
          WHEN @has_recovery_pending = 1 THEN excluded.recovery_codes_pending_claim
          ELSE users.recovery_codes_pending_claim
        END,
        dr_reconfirm_allowed = CASE
          WHEN @has_dr_reconfirm = 1 THEN excluded.dr_reconfirm_allowed
          ELSE users.dr_reconfirm_allowed
        END`,
    ).run({
      ...row,
      admin_password_hash: row.admin_password_hash ?? null,
      totp_secret: row.totp_secret ?? null,
      web_state: row.web_state ?? 'UNPROVISIONED',
      totp_secret_enc: row.totp_secret_enc ?? null,
      totp_binding_id: row.totp_binding_id ?? null,
      totp_confirmed_at: row.totp_confirmed_at ?? null,
      mfa_ever_bound: row.mfa_ever_bound ?? 0,
      recovery_codes_pending_claim: row.recovery_codes_pending_claim ?? 0,
      dr_reconfirm_allowed: row.dr_reconfirm_allowed ?? 0,
      has_web_state: row.web_state !== undefined ? 1 : 0,
      has_recovery_pending: row.recovery_codes_pending_claim !== undefined ? 1 : 0,
      has_dr_reconfirm: row.dr_reconfirm_allowed !== undefined ? 1 : 0,
    });
    if (row.admin_password_hash || row.totp_secret || row.totp_secret_enc) {
      this.markAdminSessionAuthEnabled();
    }
  }

  getUser(userId: string): UserRow | null {
    const row = this.stmt('SELECT * FROM users WHERE user_id = ?').get(userId) as
      | UserRow
      | undefined;
    return row ?? null;
  }

  getActiveUser(userId: string): UserRow | null {
    const row = this.stmt(`SELECT * FROM users WHERE user_id = ? AND status = 'ACTIVE'`).get(
      userId,
    ) as UserRow | undefined;
    return row ?? null;
  }

  getFirstActiveAdmin(): UserRow | null {
    const row = this.stmt(
      `SELECT * FROM users WHERE role = 'admin' AND status = 'ACTIVE' ORDER BY created_at ASC LIMIT 1`,
    ).get() as UserRow | undefined;
    return row ?? null;
  }

  listUsers(): UserRow[] {
    return this.stmt('SELECT * FROM users ORDER BY created_at ASC').all() as UserRow[];
  }

  setUserStatus(userId: string, status: 'ACTIVE' | 'DISABLED'): boolean {
    const info = this.stmt('UPDATE users SET status = ? WHERE user_id = ?').run(status, userId);
    return info.changes > 0;
  }

  setUserAdminAuth(
    userId: string,
    opts: { adminPasswordHash?: string | null; totpSecret?: string | null },
  ): void {
    if (opts.adminPasswordHash !== undefined) {
      this.stmt('UPDATE users SET admin_password_hash = ? WHERE user_id = ?').run(
        opts.adminPasswordHash,
        userId,
      );
      if (opts.adminPasswordHash) {
        this.markAdminSessionAuthEnabled();
      }
    }
    if (opts.totpSecret !== undefined) {
      this.stmt('UPDATE users SET totp_secret = ? WHERE user_id = ?').run(
        opts.totpSecret,
        userId,
      );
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
    const row = this.stmt(
      "SELECT 1 AS ok FROM users WHERE (admin_password_hash IS NOT NULL AND TRIM(admin_password_hash) != '') OR (totp_secret IS NOT NULL AND TRIM(totp_secret) != '') LIMIT 1",
    ).get() as { ok: number } | undefined;
    return Boolean(row);
  }

  hasAnyUserAdminPassword(): boolean {
    const row = this.stmt(
      "SELECT 1 AS ok FROM users WHERE status = 'ACTIVE' AND admin_password_hash IS NOT NULL LIMIT 1",
    ).get() as { ok: number } | undefined;
    return Boolean(row);
  }

  hasAnyUserTotpSecret(): boolean {
    const row = this.stmt(
      "SELECT 1 AS ok FROM users WHERE status = 'ACTIVE' AND totp_secret IS NOT NULL AND TRIM(totp_secret) != '' LIMIT 1",
    ).get() as { ok: number } | undefined;
    return Boolean(row);
  }

  upsertClientCredential(row: ClientCredentialUpsertInput): void {
    upsertClientCredentialChecked(this, row);
  }

  updateClientCredentialPermissions(
    clientId: string,
    perms: {
      can_curate?: boolean;
      can_arbitrate?: boolean;
      can_read_l2?: boolean;
    },
  ): ClientCredentialRow {
    return updateClientCredentialPermissionsChecked(this, clientId, perms);
  }

  insertProposal(
    row: Omit<
      ProposalQueueRow,
      | 'status'
      | 'resolved_at'
      | 'target_audience'
      | 'target_owner_id'
      | 'target_domain'
      | 'proposed_action'
    > & {
      target_audience?: Audience | null;
      target_owner_id?: string | null;
      target_domain?: string | null;
      proposed_action?: ProposalProposedAction | null;
    },
  ): void {
    this.stmt(
      `INSERT INTO proposals_queue (
        proposal_id, proposer_user_id, proposer_client_id, exception_type,
        target_entry_id, target_audience, target_owner_id, target_domain,
        base_version, old_summary_line, new_summary_line,
        source_line, payload_ref, arbiter_user_id, status, created_at, proposed_action
      ) VALUES (
        @proposal_id, @proposer_user_id, @proposer_client_id, @exception_type,
        @target_entry_id, @target_audience, @target_owner_id, @target_domain,
        @base_version, @old_summary_line, @new_summary_line,
        @source_line, @payload_ref, @arbiter_user_id, 'PENDING', @created_at, @proposed_action
      )`,
    ).run({
      ...row,
      target_audience: row.target_audience ?? null,
      target_owner_id: row.target_owner_id ?? null,
      target_domain: row.target_domain ?? null,
      proposed_action: row.proposed_action ?? null,
    });
  }

  getProposal(proposalId: string): ProposalQueueRow | null {
    const row = this.stmt('SELECT * FROM proposals_queue WHERE proposal_id = ?').get(proposalId) as
      | ProposalQueueRow
      | undefined;
    return row ?? null;
  }

  listPendingProposals(arbiterUserId?: string): ProposalQueueRow[] {
    if (arbiterUserId) {
      return this.stmt(
        `SELECT * FROM proposals_queue
         WHERE status = 'PENDING' AND arbiter_user_id = ?
         ORDER BY created_at ASC`,
      ).all(arbiterUserId) as ProposalQueueRow[];
    }
    return this.stmt(
      `SELECT * FROM proposals_queue WHERE status = 'PENDING' ORDER BY created_at ASC`,
    ).all() as ProposalQueueRow[];
  }

  listResolvedProposals(limit?: number): ProposalQueueRow[] {
    if (limit !== undefined) {
      return this.stmt(
        `SELECT * FROM proposals_queue WHERE status != 'PENDING' ORDER BY COALESCE(resolved_at, created_at) DESC LIMIT ?`,
      ).all(limit) as ProposalQueueRow[];
    }
    return this.stmt(
      `SELECT * FROM proposals_queue WHERE status != 'PENDING' ORDER BY COALESCE(resolved_at, created_at) DESC`,
    ).all() as ProposalQueueRow[];
  }

  listClientCredentials(opts?: { activeBearerOnly?: boolean }): ClientCredentialRow[] {
    if (opts?.activeBearerOnly) {
      return this.stmt(
        `SELECT * FROM client_credentials WHERE revoked_at IS NULL AND auth_type = 'bearer'`,
      ).all() as ClientCredentialRow[];
    }
    return this.stmt('SELECT * FROM client_credentials ORDER BY created_at DESC').all() as ClientCredentialRow[];
  }

  getClientCredential(clientId: string): ClientCredentialRow | null {
    const row = this.stmt('SELECT * FROM client_credentials WHERE client_id = ?').get(clientId) as
      | ClientCredentialRow
      | undefined;
    return row ?? null;
  }

  rotateClientCredentialSecret(clientId: string, secretHash: string): boolean {
    const info = this.stmt(
      'UPDATE client_credentials SET secret_hash = ?, revoked_at = NULL WHERE client_id = ?',
    ).run(secretHash, clientId);
    return info.changes > 0;
  }

  revokeClientCredential(clientId: string, revokedAtIso = new Date().toISOString()): boolean {
    const info = this.stmt('UPDATE client_credentials SET revoked_at = ? WHERE client_id = ?').run(
      revokedAtIso,
      clientId,
    );
    return info.changes > 0;
  }

  resolveProposalStatus(
    proposalId: string,
    status: 'APPROVED' | 'REJECTED',
    resolvedAt = new Date().toISOString(),
  ): void {
    this.stmt('UPDATE proposals_queue SET status = ?, resolved_at = ? WHERE proposal_id = ?').run(
      status,
      resolvedAt,
      proposalId,
    );
  }

  resolveProposalStatusIfPending(
    proposalId: string,
    status: 'APPROVED' | 'REJECTED',
    resolvedAt = new Date().toISOString(),
  ): boolean {
    const info = this.stmt(
      "UPDATE proposals_queue SET status = ?, resolved_at = ? WHERE proposal_id = ? AND status = 'PENDING'",
    ).run(status, resolvedAt, proposalId);
    return info.changes > 0;
  }

  insertAccessTicket(
    row: Omit<AccessTicketRow, 'status' | 'used_reads' | 'expires_at' | 'max_reads'> & {
      max_reads?: number;
    },
  ): void {
    this.stmt(
      `INSERT INTO access_tickets (
        ticket_id, user_id, client_id, mode, target_ids_json, intent,
        arbiter_user_id, status, max_reads, used_reads, created_at, expires_at
      ) VALUES (
        @ticket_id, @user_id, @client_id, @mode, @target_ids_json, @intent,
        @arbiter_user_id, 'PENDING', @max_reads, 0, @created_at, NULL
      )`,
    ).run({ ...row, max_reads: row.max_reads ?? 3 });
  }

  getAccessTicket(ticketId: string): AccessTicketRow | null {
    const row = this.stmt('SELECT * FROM access_tickets WHERE ticket_id = ?').get(ticketId) as
      | AccessTicketRow
      | undefined;
    return row ?? null;
  }

  listAccessTickets(opts: { pending: boolean; limit?: number; arbiterUserId?: string }): AccessTicketRow[] {
    return listAccessTicketsFiltered(this, opts);
  }

  approveAccessTicket(ticketId: string, expiresAt: string, maxReads?: number): void {
    if (maxReads !== undefined) {
      this.stmt(
        `UPDATE access_tickets SET status = 'APPROVED', expires_at = ?, max_reads = ? WHERE ticket_id = ?`,
      ).run(expiresAt, maxReads, ticketId);
    } else {
      this.stmt(`UPDATE access_tickets SET status = 'APPROVED', expires_at = ? WHERE ticket_id = ?`).run(
        expiresAt,
        ticketId,
      );
    }
  }

  approveAccessTicketIfPending(ticketId: string, expiresAt: string, maxReads?: number): boolean {
    return approveAccessTicketIfPendingCas(this, ticketId, expiresAt, maxReads);
  }

  denyAccessTicket(ticketId: string): void {
    this.stmt(`UPDATE access_tickets SET status = 'DENIED' WHERE ticket_id = ?`).run(ticketId);
  }

  denyAccessTicketIfPending(ticketId: string): boolean {
    return denyAccessTicketIfPendingCas(this, ticketId);
  }

  markAccessTicketExpired(ticketId: string): void {
    this.stmt(`UPDATE access_tickets SET status = 'EXPIRED' WHERE ticket_id = ?`).run(ticketId);
  }

  consumeAccessTicketRead(ticketId: string, now = new Date().toISOString()): AccessTicketRow | null {
    const row = this.stmt(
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
    this.stmtCache.clear();
    this.db.close();
  }
}
