import { FkbError, SafeActorIdSchema } from '@fkb/schema';
import type Database from 'better-sqlite3';
import type {
  AccessTicketRow,
  ApprovalCleanupRow,
  ClientCredentialRow,
  ClientCredentialUpsertInput,
  UserRow,
} from './control-db.js';

export interface ControlGovernanceHost {
  readonly db: Database.Database;
  stmt(sql: string): Database.Statement;
  getUser(userId: string): UserRow | null;
  getClientCredential(clientId: string): ClientCredentialRow | null;
}

/**
 * 事务内写入/更新客户端凭证：
 * - ON CONFLICT(client_id) 保留库内既有 user_id，并以实际生效 user_id 对应 users.role 兜底校验；
 * - 强制拒绝为非 admin 账号开启 can_arbitrate=1 或 can_read_l2=1。
 */
export function upsertClientCredentialChecked(
  host: ControlGovernanceHost,
  row: ClientCredentialUpsertInput,
): void {
  if (!SafeActorIdSchema.safeParse(row.client_id).success) {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'Invalid client_id format');
  }
  const tx = host.db.transaction(() => {
    const canArbitrate = row.can_arbitrate ? 1 : 0;
    const canReadL2 = row.can_read_l2 ? 1 : 0;
    const existing = host.getClientCredential(row.client_id);
    const effectiveUserId = existing ? existing.user_id : row.user_id;
    const user = host.getUser(effectiveUserId);
    if (!user) {
      throw new FkbError('ERR_NOT_FOUND', `User "${effectiveUserId}" does not exist`);
    }
    if (user.role !== 'admin' && (canArbitrate === 1 || canReadL2 === 1)) {
      throw new FkbError(
        'ERR_INVALID_ARGUMENT',
        'can_arbitrate and can_read_l2 can only be granted to admin accounts',
      );
    }
    host
      .stmt(
        `INSERT INTO client_credentials (
          client_id, user_id, label, auth_type, secret_hash, allowed_audiences_json,
          workspace_whitelist_json, can_curate, rate_limit_rpm, daily_write_quota,
          revoked_at, created_at, can_arbitrate, can_read_l2
        ) VALUES (
          @client_id, @user_id, @label, @auth_type, @secret_hash, @allowed_audiences_json,
          @workspace_whitelist_json, @can_curate, @rate_limit_rpm, @daily_write_quota,
          @revoked_at, @created_at, @can_arbitrate, @can_read_l2
        )
        ON CONFLICT(client_id) DO UPDATE SET
          label = excluded.label,
          secret_hash = excluded.secret_hash,
          allowed_audiences_json = excluded.allowed_audiences_json,
          workspace_whitelist_json = excluded.workspace_whitelist_json,
          can_curate = excluded.can_curate,
          revoked_at = excluded.revoked_at,
          can_arbitrate = excluded.can_arbitrate,
          can_read_l2 = excluded.can_read_l2`,
      )
      .run({
        ...row,
        can_arbitrate: canArbitrate,
        can_read_l2: canReadL2,
      });
  });
  tx.immediate();
}

/**
 * 局部热编辑凭证三能力位（绝不触碰 secret_hash）：
 * - 未传字段保留库内原值；
 * - 拒绝不存在、已吊销凭证以及为非 admin 开启 can_arbitrate/can_read_l2。
 */
export function updateClientCredentialPermissionsChecked(
  host: ControlGovernanceHost,
  clientId: string,
  perms: {
    can_curate?: boolean;
    can_arbitrate?: boolean;
    can_read_l2?: boolean;
  },
): ClientCredentialRow {
  const tx = host.db.transaction(() => {
    const existing = host.getClientCredential(clientId);
    if (!existing) {
      throw new FkbError('ERR_NOT_FOUND', `Credential "${clientId}" not found`);
    }
    if (existing.revoked_at !== null) {
      throw new FkbError('ERR_INVALID_ARGUMENT', 'Cannot edit permissions of a revoked credential');
    }
    if (
      perms.can_curate === undefined &&
      perms.can_arbitrate === undefined &&
      perms.can_read_l2 === undefined
    ) {
      throw new FkbError('ERR_INVALID_ARGUMENT', 'At least one permission flag must be specified');
    }
    const nextCurate = perms.can_curate !== undefined ? (perms.can_curate ? 1 : 0) : existing.can_curate;
    const nextArbitrate =
      perms.can_arbitrate !== undefined ? (perms.can_arbitrate ? 1 : 0) : existing.can_arbitrate;
    const nextReadL2 =
      perms.can_read_l2 !== undefined ? (perms.can_read_l2 ? 1 : 0) : existing.can_read_l2;

    const user = host.getUser(existing.user_id);
    if (!user) {
      throw new FkbError('ERR_NOT_FOUND', `Owner user "${existing.user_id}" not found`);
    }
    if (user.role !== 'admin' && (nextArbitrate === 1 || nextReadL2 === 1)) {
      throw new FkbError(
        'ERR_INVALID_ARGUMENT',
        'can_arbitrate and can_read_l2 can only be enabled for admin accounts',
      );
    }

    host
      .stmt(
        `UPDATE client_credentials
         SET can_curate = ?, can_arbitrate = ?, can_read_l2 = ?
         WHERE client_id = ? AND revoked_at IS NULL`,
      )
      .run(nextCurate, nextArbitrate, nextReadL2, clientId);
    return host.getClientCredential(clientId)!;
  });
  return tx.immediate();
}

export function listAccessTicketsFiltered(
  host: ControlGovernanceHost,
  opts: { pending: boolean; limit?: number; arbiterUserId?: string },
): AccessTicketRow[] {
  if (opts.pending) {
    if (opts.arbiterUserId) {
      return host
        .stmt(
          `SELECT * FROM access_tickets
           WHERE status = 'PENDING' AND arbiter_user_id = ?
           ORDER BY created_at ASC, ticket_id ASC`,
        )
        .all(opts.arbiterUserId) as AccessTicketRow[];
    }
    return host
      .stmt(
        `SELECT * FROM access_tickets
         WHERE status = 'PENDING'
         ORDER BY created_at ASC, ticket_id ASC`,
      )
      .all() as AccessTicketRow[];
  }
  const limit = opts.limit ?? 200;
  if (opts.arbiterUserId) {
    return host
      .stmt(
        `SELECT * FROM access_tickets
         WHERE status != 'PENDING' AND arbiter_user_id = ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(opts.arbiterUserId, limit) as AccessTicketRow[];
  }
  return host
    .stmt(`SELECT * FROM access_tickets WHERE status != 'PENDING' ORDER BY created_at DESC LIMIT ?`)
    .all(limit) as AccessTicketRow[];
}

export function approveAccessTicketIfPendingCas(
  host: ControlGovernanceHost,
  ticketId: string,
  expiresAt: string,
  maxReads?: number,
): boolean {
  if (maxReads !== undefined) {
    const info = host
      .stmt(
        `UPDATE access_tickets
         SET status = 'APPROVED', expires_at = ?, max_reads = ?
         WHERE ticket_id = ? AND status = 'PENDING'`,
      )
      .run(expiresAt, maxReads, ticketId);
    return info.changes === 1;
  }
  const info = host
    .stmt(
      `UPDATE access_tickets
       SET status = 'APPROVED', expires_at = ?
       WHERE ticket_id = ? AND status = 'PENDING'`,
    )
    .run(expiresAt, ticketId);
  return info.changes === 1;
}

export function denyAccessTicketIfPendingCas(
  host: ControlGovernanceHost,
  ticketId: string,
): boolean {
  const info = host
    .stmt(
      `UPDATE access_tickets
       SET status = 'DENIED'
       WHERE ticket_id = ? AND status = 'PENDING'`,
    )
    .run(ticketId);
  return info.changes === 1;
}

export function updateIdempotencyProgressCas(
  host: ControlGovernanceHost,
  opts: {
    idemKey: string;
    clientId: string;
    reqHash: string;
    expectedPrevResponseJson: string;
    nextResponseJson: string;
    createdAt: string;
  },
): boolean {
  const info = host
    .stmt(
      `UPDATE idempotency_store
       SET response_json = ?, created_at = ?
       WHERE idem_key = ? AND client_id = ? AND req_hash = ? AND response_json = ?`,
    )
    .run(
      opts.nextResponseJson,
      opts.createdAt,
      opts.idemKey,
      opts.clientId,
      opts.reqHash,
      opts.expectedPrevResponseJson,
    );
  return info.changes === 1;
}

export function insertApprovalCleanupRow(
  host: ControlGovernanceHost,
  row: Omit<ApprovalCleanupRow, 'completed_at'>,
): void {
  host
    .stmt(
      `INSERT INTO approval_cleanup (
        event_id, batch_id, proposal_id, entry_id, target_ids_json,
        actor_user_id, actor_client_id, commit_sha, idem_key, client_id,
        event_ym, has_sealed_quarantine, needs_scrub, created_at, completed_at
      ) VALUES (
        @event_id, @batch_id, @proposal_id, @entry_id, @target_ids_json,
        @actor_user_id, @actor_client_id, @commit_sha, @idem_key, @client_id,
        @event_ym, @has_sealed_quarantine, @needs_scrub, @created_at, NULL
      )`,
    )
    .run(row);
}

export function listPendingApprovalCleanupRows(host: ControlGovernanceHost): ApprovalCleanupRow[] {
  return host
    .stmt(
      `SELECT * FROM approval_cleanup
       WHERE completed_at IS NULL
       ORDER BY created_at ASC, event_id ASC`,
    )
    .all() as ApprovalCleanupRow[];
}

export function markApprovalCleanupCompletedRow(
  host: ControlGovernanceHost,
  eventId: string,
  completedAt: string,
): boolean {
  const info = host
    .stmt(
      `UPDATE approval_cleanup
       SET completed_at = ?
       WHERE event_id = ? AND completed_at IS NULL`,
    )
    .run(completedAt, eventId);
  return info.changes === 1;
}
