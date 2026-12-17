import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encryptTotpSecret, generateAuthSecretKeyHex, parseAuthSecretKey, VaultKeyring } from '@fkb/crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createAuthKeyResolver } from './auth-key.js';
import { ControlDatabase } from './control-db.js';
import { AuditStreamStore } from './jsonl-streams.js';
import { VaultL2Store } from './vault-store.js';

describe('@fkb/storage v1.8 governance storage, handover & cleanup contracts', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function setupDb() {
    const dir = mkdtempSync(join(tmpdir(), 'fkb-gov-storage-'));
    dirs.push(dir);
    const db = new ControlDatabase(join(dir, 'control.sqlite'));
    const authKeyHex = generateAuthSecretKeyHex();
    const authKey = parseAuthSecretKey(authKeyHex);
    const nowIso = '2026-12-17T10:00:00+08:00';

    const seedAdmin = (userId: string) => {
      db.upsertUser({
        user_id: userId,
        display_name: userId,
        role: 'admin',
        allowed_workspaces_json: '["coding"]',
        l2_arbiter_user_id: userId,
        status: 'ACTIVE',
        created_at: nowIso,
        admin_password_hash: 'scrypt:dummy',
        web_state: 'ACTIVE',
        totp_secret_enc: encryptTotpSecret(authKey, userId, 'JBSWY3DPEHPK3PXP'),
        totp_binding_id: `bind_${userId}`,
        totp_confirmed_at: nowIso,
        mfa_ever_bound: 1,
      });
    };

    seedAdmin('u_admin_1');
    seedAdmin('u_admin_2');
    db.auth.ensureAuthKeyPairing(authKey, nowIso, true);
    return { dir, db, authKeyHex, nowIso };
  }

  it('enforces admin-only can_arbitrate/can_read_l2, preserves secret_hash on perm edits, and zeroes on demotion', () => {
    const { db, nowIso } = setupDb();
    db.auth.saveUserAccountByAdmin({
      userId: 'u_member',
      displayName: 'Member',
      role: 'member',
      allowedWorkspaces: [],
      l2ArbiterUserId: 'u_admin_1',
      nowIso,
    });

    // Reject member privileged credential
    expect(() =>
      db.upsertClientCredential({
        client_id: 'c_mem_bad',
        user_id: 'u_member',
        label: 'bad',
        auth_type: 'bearer',
        secret_hash: 'hash_m',
        allowed_audiences_json: '["family"]',
        workspace_whitelist_json: null,
        can_curate: 0,
        can_arbitrate: 1,
        rate_limit_rpm: 60,
        daily_write_quota: 300,
        revoked_at: null,
        created_at: nowIso,
      }),
    ).toThrow(/admin/i);

    db.upsertClientCredential({
      client_id: 'c_admin2_wb',
      user_id: 'u_admin_2',
      label: 'Admin2 WB',
      auth_type: 'bearer',
      secret_hash: 'secret_hash_keep_me',
      allowed_audiences_json: '["family","private"]',
      workspace_whitelist_json: null,
      can_curate: 1,
      can_arbitrate: 0,
      can_read_l2: 0,
      rate_limit_rpm: 60,
      daily_write_quota: 300,
      revoked_at: null,
      created_at: nowIso,
    });

    const updated = db.updateClientCredentialPermissions('c_admin2_wb', {
      can_arbitrate: true,
      can_read_l2: true,
    });
    expect(updated.secret_hash).toBe('secret_hash_keep_me');
    expect(updated.can_curate).toBe(1);
    expect(updated.can_arbitrate).toBe(1);
    expect(updated.can_read_l2).toBe(1);

    // Demoting u_admin_2 clears can_arbitrate and can_read_l2 atomically
    db.auth.saveUserAccountByAdmin({
      userId: 'u_admin_2',
      displayName: 'Former Admin 2',
      role: 'member',
      allowedWorkspaces: [],
      l2ArbiterUserId: 'u_admin_1',
      nowIso,
    });
    const afterDemote = db.getClientCredential('c_admin2_wb')!;
    expect(afterDemote.can_curate).toBe(1);
    expect(afterDemote.can_arbitrate).toBe(0);
    expect(afterDemote.can_read_l2).toBe(0);

    db.revokeClientCredential('c_admin2_wb', nowIso);
    expect(() => db.updateClientCredentialPermissions('c_admin2_wb', { can_curate: false })).toThrow(
      /revoked/i,
    );
    db.close();
  });

  it('enforces arbiter handover on member reassignment and admin disable, keeping resolved tickets untouched', () => {
    const { db, nowIso } = setupDb();
    db.auth.saveUserAccountByAdmin({
      userId: 'u_member',
      displayName: 'Member',
      role: 'member',
      allowedWorkspaces: [],
      l2ArbiterUserId: 'u_admin_2',
      nowIso,
    });

    db.insertAccessTicket({
      ticket_id: '01J00000000000000000000201',
      user_id: 'u_member',
      client_id: 'c_mem',
      mode: 'consume',
      target_ids_json: '["01J00000000000000000000001"]',
      intent: 'read l2',
      arbiter_user_id: 'u_admin_2',
      created_at: nowIso,
    });
    db.insertAccessTicket({
      ticket_id: '01J00000000000000000000202',
      user_id: 'u_member',
      client_id: 'c_mem',
      mode: 'consume',
      target_ids_json: '["01J00000000000000000000001"]',
      intent: 'already denied',
      arbiter_user_id: 'u_admin_2',
      created_at: nowIso,
    });
    expect(db.denyAccessTicketIfPending('01J00000000000000000000202')).toBe(true);
    expect(db.denyAccessTicketIfPending('01J00000000000000000000202')).toBe(false);

    // Disabling u_admin_2 without replacement fails
    expect(() => db.auth.changeUserStatusWithHandoverByAdmin('u_admin_2', 'DISABLED', nowIso)).toThrow(
      /ERR_ARBITER_HANDOVER_REQUIRED/,
    );
    expect(db.getUser('u_admin_2')?.status).toBe('ACTIVE');

    // Disabling with valid replacement migrates both u_member and u_admin_2 self-binding & pending ticket
    const handover = db.auth.changeUserStatusWithHandoverByAdmin('u_admin_2', 'DISABLED', nowIso, {
      replacementArbiterUserId: 'u_admin_1',
    });
    expect(handover?.user.status).toBe('DISABLED');
    expect(handover?.reassignedTickets).toEqual([
      {
        ticket_id: '01J00000000000000000000201',
        user_id: 'u_member',
        old_arbiter_user_id: 'u_admin_2',
        new_arbiter_user_id: 'u_admin_1',
      },
    ]);
    expect(db.getUser('u_member')?.l2_arbiter_user_id).toBe('u_admin_1');
    expect(db.getUser('u_admin_2')?.l2_arbiter_user_id).toBe('u_admin_1');
    expect(db.getAccessTicket('01J00000000000000000000202')?.arbiter_user_id).toBe('u_admin_2');
    expect(db.listAccessTickets({ pending: true, arbiterUserId: 'u_admin_1' })).toHaveLength(1);
    expect(db.listAccessTickets({ pending: true, arbiterUserId: 'u_admin_2' })).toHaveLength(0);
    db.close();
  });

  it('tracks commit_source quota separation, MCP_MFA rate limits, cleanup-protected idempotency, and audit lookup', async () => {
    const { dir, db, authKeyHex, nowIso } = setupDb();
    const resolver = createAuthKeyResolver(db, { authSecretKey: authKeyHex });
    expect(resolver.isAvailable()).toBe(true);

    db.recordBatchCommit({
      commit_sha: 'sha_auto_1',
      batch_id: 'b_auto',
      entry_id: '01J00000000000000000000001',
      previous_entry_id: null,
      client_id: 'c_st',
      committed_at: nowIso,
      commit_source: 'auto',
    });
    db.recordBatchCommit({
      commit_sha: 'sha_approve_1',
      batch_id: 'approve-batch-01',
      entry_id: '01J00000000000000000000002',
      previous_entry_id: null,
      client_id: 'c_st',
      committed_at: nowIso,
      commit_source: 'approve',
    });
    expect(db.countAutoCommitsSince('c_st', '2026-12-16T00:00:00+08:00')).toBe(1);

    // MCP_MFA rate limit status & bannedUntilMs
    const t0 = Date.parse(nowIso);
    for (let i = 0; i < 4; i++) {
      const r = db.auth.recordAuthFailure({ purpose: 'MCP_MFA', accountId: 'u_admin_1', nowMs: t0 });
      expect(r.banned).toBe(false);
    }
    const r5 = db.auth.recordAuthFailure({ purpose: 'MCP_MFA', accountId: 'u_admin_1', nowMs: t0 });
    expect(r5.banned).toBe(true);
    expect(r5.bannedUntilMs).toBeGreaterThan(t0);
    expect(
      db.auth.getRateLimitStatus({ purpose: 'MCP_MFA', accountId: 'u_admin_1', nowMs: t0 }).limited,
    ).toBe(true);
    expect(
      db.auth.getRateLimitStatus({ purpose: 'LOGIN', accountId: 'u_admin_1', nowMs: t0 }).limited,
    ).toBe(false);

    // Cleanup-protected idempotency pruning
    db.putIdempotency({
      idem_key: 'idem_keep',
      client_id: 'c_st',
      tool_name: 'propose',
      req_hash: 'h_keep',
      response_json: '{"status":"APPROVAL_PROGRESS"}',
      created_at: '2026-01-01T00:00:00Z',
    });
    db.insertApprovalCleanup({
      event_id: '01J00000000000000000000901',
      batch_id: 'approve-batch-01',
      proposal_id: '01J00000000000000000000902',
      entry_id: '01J00000000000000000000903',
      target_ids_json: '["01J00000000000000000000903"]',
      actor_user_id: 'u_admin_1',
      actor_client_id: 'c_st',
      commit_sha: 'sha_approve_1',
      idem_key: 'idem_keep',
      client_id: 'c_st',
      event_ym: '2026-12',
      has_sealed_quarantine: 0,
      needs_scrub: 0,
      created_at: nowIso,
    });
    expect(db.pruneExpiredIdempotency('2026-12-01T00:00:00Z')).toBe(0);
    expect(db.markApprovalCleanupCompleted('01J00000000000000000000901', nowIso)).toBe(true);
    expect(db.pruneExpiredIdempotency('2026-12-01T00:00:00Z')).toBe(1);

    // Audit monthly lookup & vault unsealQuarantineRaw
    const audit = new AuditStreamStore(join(dir, 'audit'));
    audit.append({
      timestamp: nowIso,
      actor_user_id: 'u_admin_1',
      actor_client_id: 'c_st',
      action: 'PROPOSAL_APPROVED',
      target_ids: ['01J00000000000000000000903'],
      result: 'APPROVED:p1:evt=01J00000000000000000000901',
    });
    expect(
      audit.hasAuditEventInMonth('2026-12', (r) => r.result.includes('01J00000000000000000000901')),
    ).toBe(true);
    expect(audit.hasAuditEventInMonth('2026-11', () => true)).toBe(false);

    const cfg = await VaultKeyring.initialize('test-passphrase-high-entropy');
    const keyring = new VaultKeyring(cfg);
    const vault = new VaultL2Store(join(dir, 'vault'), keyring);
    await vault.sealQuarantine('01J00000000000000000000999', { hello: 'world' });
    await expect(vault.unsealQuarantineRaw('01J00000000000000000000999')).rejects.toMatchObject({
      code: 'ERR_VAULT_LOCKED',
    });
    await keyring.unlock('test-passphrase-high-entropy');
    expect(await vault.unsealQuarantineRaw('01J00000000000000000000999')).toBe('{"hello":"world"}');
    await expect(vault.unsealQuarantineRaw('01J00000000000000000000998')).rejects.toMatchObject({
      code: 'ERR_STORAGE_FAILURE',
    });
    db.close();
  });
});
