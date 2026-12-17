import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlDatabase } from './control-db.js';

describe('control-schema 单一 DDL 真源等价性验证（审查项 11）', () => {
  const dirsToClean: string[] = [];

  afterEach(() => {
    while (dirsToClean.length > 0) {
      rmSync(dirsToClean.pop()!, { recursive: true, force: true });
    }
  });

  function snapshotSchema(dbPath: string) {
    const ro = new Database(dbPath, { readonly: true });
    try {
      const objects = ro
        .prepare(
          "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
        )
        .all() as Array<{ type: string; name: string; tbl_name: string; sql: string }>;
      const colsOf = (table: string) =>
        (
          ro.prepare(`PRAGMA table_info(${table})`).all() as Array<{
            name: string;
            type: string;
            notnull: number;
            dflt_value: string | null;
          }>
        ).map((c) => `${c.name}:${c.type}:${c.notnull}:${c.dflt_value ?? ''}`);
      const userCols = colsOf('users');
      const credCols = colsOf('client_credentials');
      const batchCols = colsOf('auto_commit_batches');
      const pqCols = colsOf('proposals_queue');
      const mfaTables = new Set([
        'web_auth_codes',
        'mfa_pending_enrollments',
        'recovery_codes',
        'totp_used_steps',
        'web_auth_flows',
        'web_sessions',
        'trusted_devices',
        'auth_rate_limits',
        'approval_cleanup',
      ]);
      return {
        tables: objects.filter((o) => o.type === 'table').map((o) => o.name),
        indexes: objects.filter((o) => o.type === 'index').map((o) => `${o.name}=>${o.sql}`),
        mfaTableSql: objects
          .filter((o) => o.type === 'table' && mfaTables.has(o.name))
          .map((o) => `${o.name}:${o.sql}`),
        userCols,
        credCols,
        batchCols,
        pqCols,
      };
    } finally {
      ro.close();
    }
  }

  it('空库初始化、pre-v1.6 旧库升级与重复打开后的表、约束与索引完全一致且旧数据无损', () => {
    const base = mkdtempSync(join(tmpdir(), 'fkb-schema-eq-'));
    dirsToClean.push(base);
    const freshPath = join(base, 'fresh.sqlite');
    const legacyPath = join(base, 'legacy.sqlite');

    // 1. 空库初始化
    const fresh = new ControlDatabase(freshPath);
    fresh.close();
    const freshSchema = snapshotSchema(freshPath);

    // 2. 构造 pre-v1.6 旧表结构并写入既有用户与幂等数据，再由 ControlDatabase 升级
    const rawLegacy = new Database(legacyPath);
    rawLegacy.exec(`
      CREATE TABLE users (
        user_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, role TEXT NOT NULL,
        allowed_workspaces_json TEXT NOT NULL DEFAULT '[]', l2_arbiter_user_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE', created_at TEXT NOT NULL
      );
      CREATE TABLE client_credentials (
        client_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT NOT NULL, auth_type TEXT NOT NULL DEFAULT 'bearer',
        secret_hash TEXT NOT NULL, allowed_audiences_json TEXT NOT NULL, workspace_whitelist_json TEXT,
        can_curate INTEGER NOT NULL DEFAULT 0, rate_limit_rpm INTEGER NOT NULL DEFAULT 60,
        daily_write_quota INTEGER NOT NULL DEFAULT 300, revoked_at TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE proposals_queue (
        proposal_id TEXT PRIMARY KEY, proposer_user_id TEXT NOT NULL, proposer_client_id TEXT NOT NULL,
        exception_type TEXT NOT NULL, target_entry_id TEXT, base_version INTEGER, old_summary_line TEXT,
        new_summary_line TEXT NOT NULL, source_line TEXT NOT NULL, payload_ref TEXT NOT NULL,
        arbiter_user_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING', created_at TEXT NOT NULL, resolved_at TEXT
      );
      CREATE TABLE access_tickets (
        ticket_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, client_id TEXT NOT NULL, mode TEXT NOT NULL,
        target_ids_json TEXT NOT NULL, intent TEXT NOT NULL, arbiter_user_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING', max_reads INTEGER NOT NULL DEFAULT 3, used_reads INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, expires_at TEXT
      );
      CREATE TABLE idempotency_store (
        idem_key TEXT NOT NULL, client_id TEXT NOT NULL, tool_name TEXT NOT NULL,
        req_hash TEXT NOT NULL, response_json TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY (idem_key, client_id)
      );
      CREATE TABLE system_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE auto_commit_batches (
        commit_sha TEXT PRIMARY KEY, batch_id TEXT NOT NULL, entry_id TEXT NOT NULL,
        previous_entry_id TEXT, client_id TEXT NOT NULL, committed_at TEXT NOT NULL, reverted_at TEXT
      );
      INSERT INTO users VALUES ('u_old', 'Old Admin', 'admin', '["coding"]', 'u_old', 'ACTIVE', '2026-01-01T00:00:00Z');
      INSERT INTO client_credentials VALUES ('c_old', 'u_old', 'Legacy', 'bearer', 'h_sec', '["family"]', NULL, 1, 60, 300, NULL, '2026-01-01T00:00:00Z');
      INSERT INTO proposals_queue VALUES ('01J00000000000000000000101', 'u_old', 'c_old', 'CONFLICT', NULL, NULL, NULL, '常规修改', 'src', '{"action":"supersede"}', 'u_old', 'PENDING', '2026-01-01T00:00:00Z', NULL);
      INSERT INTO proposals_queue VALUES ('01J00000000000000000000102', 'u_old', 'c_old', 'SENSITIVITY_FUSE', NULL, NULL, NULL, '[L2 熔断捕获] 体检', 'src', 'vault_l2/quarantine/01J00000000000000000000102.sealed', 'u_old', 'PENDING', '2026-01-01T00:00:00Z', NULL);
      INSERT INTO proposals_queue VALUES ('01J00000000000000000000103', 'u_old', 'c_old', 'CONFLICT', NULL, NULL, NULL, '脏载荷', 'src', '{not-json', 'u_old', 'PENDING', '2026-01-01T00:00:00Z', NULL);
      INSERT INTO proposals_queue VALUES ('01J00000000000000000000104', 'u_old', 'c_old', 'CONFLICT', NULL, NULL, NULL, '未知动作', 'src', '{"action":"evil_op"}', 'u_old', 'PENDING', '2026-01-01T00:00:00Z', NULL);
      INSERT INTO auto_commit_batches VALUES ('sha_old_01', 'batch_1', '01J00000000000000000000001', NULL, 'c_old', '2026-01-01T00:00:00Z', NULL);
      INSERT INTO idempotency_store VALUES ('k1', 'c1', 'capture', 'h1', '{"ok":true}', '2026-01-01T00:00:00Z');
    `);
    rawLegacy.close();

    const upgraded = new ControlDatabase(legacyPath);
    expect(upgraded.getUser('u_old')?.display_name).toBe('Old Admin');
    expect(upgraded.getIdempotency('k1', 'c1')?.req_hash).toBe('h1');
    expect(upgraded.getClientCredential('c_old')).toMatchObject({
      can_curate: 1,
      can_arbitrate: 0,
      can_read_l2: 0,
    });
    expect(upgraded.getProposal('01J00000000000000000000101')?.proposed_action).toBe('supersede');
    expect(upgraded.getProposal('01J00000000000000000000102')?.proposed_action).toBe('capture_fuse');
    expect(upgraded.getProposal('01J00000000000000000000103')?.proposed_action).toBeNull();
    expect(upgraded.getProposal('01J00000000000000000000104')?.proposed_action).toBeNull();
    expect(upgraded.listBatchCommits('batch_1')[0]?.commit_source).toBe('auto');
    upgraded.close();
    const upgradedSchema = snapshotSchema(legacyPath);

    // 3. 重复打开
    const reopened = new ControlDatabase(legacyPath);
    expect(reopened.getUser('u_old')?.display_name).toBe('Old Admin');
    reopened.close();
    const reopenedSchema = snapshotSchema(legacyPath);

    expect(upgradedSchema.tables).toEqual(freshSchema.tables);
    expect(upgradedSchema.userCols).toEqual(freshSchema.userCols);
    expect(upgradedSchema.credCols).toEqual(freshSchema.credCols);
    expect(upgradedSchema.batchCols).toEqual(freshSchema.batchCols);
    expect(new Set(upgradedSchema.pqCols)).toEqual(new Set(freshSchema.pqCols));
    expect(upgradedSchema.mfaTableSql).toEqual(freshSchema.mfaTableSql);
    expect(upgradedSchema.indexes).toEqual(freshSchema.indexes);
    expect(reopenedSchema).toEqual(upgradedSchema);
  });
});
