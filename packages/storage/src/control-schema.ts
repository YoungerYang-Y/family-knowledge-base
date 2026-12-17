import type Database from 'better-sqlite3';

/** v1.6 管理面个人多因子认证表与索引的唯一 DDL 定义（建库与旧库升级共享）。 */
export const V16_AUTH_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS web_auth_codes (
  code_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  purpose TEXT NOT NULL CHECK (purpose IN ('ACTIVATE', 'RESET_PASSWORD', 'EMERGENCY_RECOVER')),
  code_hash TEXT NOT NULL,
  issued_by TEXT NOT NULL,
  issued_role TEXT NOT NULL CHECK (issued_role IN ('admin', 'member')),
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mfa_pending_enrollments (
  enrollment_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  flow_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('INITIAL_BIND', 'MEMBER_ENABLE', 'REBIND', 'RECOVERY_REBIND')),
  secret_enc TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  invalidated_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recovery_codes (
  code_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  binding_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS totp_used_steps (
  binding_id TEXT NOT NULL,
  time_step INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  used_at TEXT NOT NULL,
  PRIMARY KEY (binding_id, time_step)
);

CREATE TABLE IF NOT EXISTS web_auth_flows (
  flow_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  purpose TEXT NOT NULL CHECK (
    purpose IN ('LOGIN_TOTP', 'ACTIVATE_BIND', 'RECOVERY_REBIND', 'EMERGENCY_RECOVER', 'DR_RECONFIRM')
  ),
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS web_sessions (
  session_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  token_hash TEXT NOT NULL UNIQUE,
  user_agent_label TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS trusted_devices (
  device_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  token_hash TEXT NOT NULL UNIQUE,
  device_label TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  failure_count INTEGER NOT NULL,
  banned_until_ms INTEGER NOT NULL DEFAULT 0,
  last_failed_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_web_auth_codes_user ON web_auth_codes(user_id, purpose, created_at);
CREATE INDEX IF NOT EXISTS idx_mfa_pending_user ON mfa_pending_enrollments(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_recovery_codes_user ON recovery_codes(user_id, binding_id);
CREATE INDEX IF NOT EXISTS idx_web_auth_flows_user ON web_auth_flows(user_id, purpose);
CREATE INDEX IF NOT EXISTS idx_web_sessions_user ON web_sessions(user_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_trusted_devices_user ON trusted_devices(user_id, revoked_at);
`;

/** v1.8 批量审批提交后收尾任务表的唯一 DDL 定义（建库与旧库升级共享）。 */
export const V18_GOVERNANCE_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS approval_cleanup (
  event_id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  target_ids_json TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_client_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  client_id TEXT NOT NULL,
  event_ym TEXT NOT NULL,
  has_sealed_quarantine INTEGER NOT NULL DEFAULT 0 CHECK (has_sealed_quarantine IN (0, 1)),
  needs_scrub INTEGER NOT NULL DEFAULT 0 CHECK (needs_scrub IN (0, 1)),
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_approval_cleanup_pending ON approval_cleanup(completed_at);
CREATE INDEX IF NOT EXISTS idx_approval_cleanup_idem ON approval_cleanup(idem_key, client_id);
`;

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
  totp_secret TEXT,
  web_state TEXT NOT NULL DEFAULT 'UNPROVISIONED' CHECK (
    web_state IN ('UNPROVISIONED', 'PENDING_ACTIVATION', 'PENDING_MFA_BIND', 'ACTIVE', 'DR_UNVERIFIED')
  ),
  totp_secret_enc TEXT,
  totp_binding_id TEXT,
  totp_confirmed_at TEXT,
  mfa_ever_bound INTEGER NOT NULL DEFAULT 0 CHECK (mfa_ever_bound IN (0, 1)),
  recovery_codes_pending_claim INTEGER NOT NULL DEFAULT 0 CHECK (recovery_codes_pending_claim IN (0, 1)),
  dr_reconfirm_allowed INTEGER NOT NULL DEFAULT 0 CHECK (dr_reconfirm_allowed IN (0, 1))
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
  created_at TEXT NOT NULL,
  can_arbitrate INTEGER NOT NULL DEFAULT 0 CHECK (can_arbitrate IN (0, 1)),
  can_read_l2 INTEGER NOT NULL DEFAULT 0 CHECK (can_read_l2 IN (0, 1))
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
  resolved_at TEXT,
  proposed_action TEXT CHECK (
    proposed_action IS NULL OR proposed_action IN (
      'create',
      'supersede',
      'freeze',
      'unfreeze',
      'deprecate',
      'merge_entity',
      'capture_fuse'
    )
  )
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
  reverted_at TEXT,
  commit_source TEXT NOT NULL DEFAULT 'auto' CHECK (commit_source IN ('auto', 'approve'))
);

CREATE INDEX IF NOT EXISTS idx_batches_lookup ON auto_commit_batches(batch_id, committed_at);
CREATE INDEX IF NOT EXISTS idx_batches_quota ON auto_commit_batches(client_id, committed_at);
CREATE INDEX IF NOT EXISTS idx_proposals_pending ON proposals_queue(status, created_at);
CREATE INDEX IF NOT EXISTS idx_tickets_lookup ON access_tickets(client_id, status);
CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency_store(created_at);
${V16_AUTH_TABLES_DDL}
${V18_GOVERNANCE_TABLES_DDL}
`;

export function runControlMigrations(db: Database.Database): void {
  const userCols = new Set(
    (db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!userCols.has('admin_password_hash')) {
    db.exec('ALTER TABLE users ADD COLUMN admin_password_hash TEXT');
  }
  if (!userCols.has('totp_secret')) {
    db.exec('ALTER TABLE users ADD COLUMN totp_secret TEXT');
  }
  if (!userCols.has('web_state')) {
    db.exec(
      "ALTER TABLE users ADD COLUMN web_state TEXT NOT NULL DEFAULT 'UNPROVISIONED' CHECK (web_state IN ('UNPROVISIONED', 'PENDING_ACTIVATION', 'PENDING_MFA_BIND', 'ACTIVE', 'DR_UNVERIFIED'))",
    );
  }
  if (!userCols.has('totp_secret_enc')) {
    db.exec('ALTER TABLE users ADD COLUMN totp_secret_enc TEXT');
  }
  if (!userCols.has('totp_binding_id')) {
    db.exec('ALTER TABLE users ADD COLUMN totp_binding_id TEXT');
  }
  if (!userCols.has('totp_confirmed_at')) {
    db.exec('ALTER TABLE users ADD COLUMN totp_confirmed_at TEXT');
  }
  if (!userCols.has('mfa_ever_bound')) {
    db.exec('ALTER TABLE users ADD COLUMN mfa_ever_bound INTEGER NOT NULL DEFAULT 0 CHECK (mfa_ever_bound IN (0, 1))');
  }
  if (!userCols.has('recovery_codes_pending_claim')) {
    db.exec(
      'ALTER TABLE users ADD COLUMN recovery_codes_pending_claim INTEGER NOT NULL DEFAULT 0 CHECK (recovery_codes_pending_claim IN (0, 1))',
    );
  }
  if (!userCols.has('dr_reconfirm_allowed')) {
    db.exec(
      'ALTER TABLE users ADD COLUMN dr_reconfirm_allowed INTEGER NOT NULL DEFAULT 0 CHECK (dr_reconfirm_allowed IN (0, 1))',
    );
  }

  db.exec(V16_AUTH_TABLES_DDL);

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
  if (!pqCols.has('proposed_action')) {
    const validActions = new Set([
      'create',
      'supersede',
      'freeze',
      'unfreeze',
      'deprecate',
      'merge_entity',
    ]);
    const migrateProposedAction = db.transaction(() => {
      db.exec(
        `ALTER TABLE proposals_queue ADD COLUMN proposed_action TEXT CHECK (
          proposed_action IS NULL OR proposed_action IN (
            'create',
            'supersede',
            'freeze',
            'unfreeze',
            'deprecate',
            'merge_entity',
            'capture_fuse'
          )
        )`,
      );
      const rows = db
        .prepare('SELECT proposal_id, payload_ref, new_summary_line FROM proposals_queue')
        .all() as Array<{ proposal_id: string; payload_ref: string; new_summary_line: string }>;
      const upd = db.prepare('UPDATE proposals_queue SET proposed_action = ? WHERE proposal_id = ?');
      for (const row of rows) {
        if (row.payload_ref.endsWith('.sealed')) {
          if (row.new_summary_line.startsWith('[L2 熔断捕获]')) {
            upd.run('capture_fuse', row.proposal_id);
          }
          continue;
        }
        try {
          const parsed = JSON.parse(row.payload_ref) as { action?: unknown } | null;
          if (parsed && typeof parsed.action === 'string' && validActions.has(parsed.action)) {
            upd.run(parsed.action, row.proposal_id);
          }
        } catch {
          // 脏 JSON 或未知动作保持 NULL，防止触发 CHECK 约束
        }
      }
    });
    migrateProposedAction();
  }

  const credCols = new Set(
    (db.prepare('PRAGMA table_info(client_credentials)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    ),
  );
  if (!credCols.has('can_arbitrate')) {
    db.exec(
      'ALTER TABLE client_credentials ADD COLUMN can_arbitrate INTEGER NOT NULL DEFAULT 0 CHECK (can_arbitrate IN (0, 1))',
    );
  }
  if (!credCols.has('can_read_l2')) {
    db.exec(
      'ALTER TABLE client_credentials ADD COLUMN can_read_l2 INTEGER NOT NULL DEFAULT 0 CHECK (can_read_l2 IN (0, 1))',
    );
  }

  const batchCols = new Set(
    (db.prepare('PRAGMA table_info(auto_commit_batches)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    ),
  );
  if (!batchCols.has('commit_source')) {
    db.exec(
      "ALTER TABLE auto_commit_batches ADD COLUMN commit_source TEXT NOT NULL DEFAULT 'auto' CHECK (commit_source IN ('auto', 'approve'))",
    );
  }

  db.exec(V18_GOVERNANCE_TABLES_DDL);
  db.exec('CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency_store(created_at)');
}
