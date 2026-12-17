import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  encryptTotpSecret,
  generateAuthSecretKeyHex,
  parseAuthSecretKey,
  VaultKeyring,
} from '@fkb/crypto';
import { ContextOutputSchema, EntryFrontmatterSchema } from '@fkb/schema';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AuthContext } from './authz.js';
import { FkbCoreEngine } from './engine.js';

const NOW_ISO = '2026-12-17T10:00:00+08:00';
const NOW = new Date(NOW_ISO);
const PASSPHRASE = 'queue-preview-test-passphrase-2026';

describe('governance-queue & proposal-preview (v1.8 §3.1 / §3.2)', () => {
  let vaultConfig: Awaited<ReturnType<typeof VaultKeyring.initialize>>;
  const dirs: string[] = [];

  beforeAll(async () => {
    vaultConfig = await VaultKeyring.initialize(PASSPHRASE);
  });

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  async function setupEngine() {
    const dataDir = mkdtempSync(join(tmpdir(), 'fkb-qprev-'));
    dirs.push(dataDir);
    const authKeyHex = generateAuthSecretKeyHex();
    const authKey = parseAuthSecretKey(authKeyHex);
    const keyring = new VaultKeyring(vaultConfig);
    await keyring.unlock(PASSPHRASE);
    const engine = new FkbCoreEngine({
      dataDir,
      keyring,
      authKey: { authSecretKey: authKeyHex },
      now: () => NOW,
    });
    engine.controlDb.upsertUser({
      user_id: 'u_admin',
      display_name: 'Admin',
      role: 'admin',
      allowed_workspaces_json: '["coding"]',
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      created_at: NOW_ISO,
      admin_password_hash: 'scrypt:seed',
      web_state: 'ACTIVE',
      totp_secret_enc: encryptTotpSecret(authKey, 'u_admin', 'JBSWY3DPEHPK3PXP'),
      totp_binding_id: 'bind_admin',
      totp_confirmed_at: NOW_ISO,
      mfa_ever_bound: 1,
    });
    engine.controlDb.upsertUser({
      user_id: 'u_member',
      display_name: 'Member',
      role: 'member',
      allowed_workspaces_json: '[]',
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      created_at: NOW_ISO,
    });
    engine.controlDb.auth.ensureAuthKeyPairing(authKey, NOW_ISO, true);
    engine.controlDb.upsertClientCredential({
      client_id: 'c_arbiter',
      user_id: 'u_admin',
      label: 'Arbiter',
      auth_type: 'bearer',
      secret_hash: 'h_arb',
      allowed_audiences_json: '["private","family","workspace"]',
      workspace_whitelist_json: null,
      can_curate: 1,
      can_arbitrate: 1,
      can_read_l2: 1,
      rate_limit_rpm: 60,
      daily_write_quota: 300,
      revoked_at: null,
      created_at: NOW_ISO,
    });
    const arbiterCtx: AuthContext = {
      user: {
        user_id: 'u_admin',
        display_name: 'Admin',
        role: 'admin',
        allowed_workspaces: ['coding'],
        l2_arbiter_user_id: 'u_admin',
      },
      client: {
        client_id: 'c_arbiter',
        user_id: 'u_admin',
        label: 'Arbiter',
        allowed_audiences: ['private', 'family', 'workspace'],
        workspace_whitelist: null,
        can_curate: true,
        can_arbitrate: true,
        can_read_l2: true,
      },
    };
    const memberCtx: AuthContext = {
      user: {
        user_id: 'u_member',
        display_name: 'Member',
        role: 'member',
        allowed_workspaces: [],
        l2_arbiter_user_id: 'u_admin',
      },
      client: {
        client_id: 'c_member',
        user_id: 'u_member',
        label: 'Member Client',
        allowed_audiences: ['private', 'family'],
        workspace_whitelist: [],
        can_curate: false,
      },
    };
    return { engine, arbiterCtx, memberCtx };
  }

  it('paginates 5 long tickets (5 targets each) + >20 proposals within 3000 chars without omissions or duplicates and detects mutations', async () => {
    const { engine, arbiterCtx, memberCtx } = await setupEngine();
    // Seed 5 L2 entries (3 family + 2 member private)
    const l2Ids: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const id = `01J0000000000000000000400${i}`;
      l2Ids.push(id);
      const isMemberPrivate = i >= 4;
      const fm = EntryFrontmatterSchema.parse({
        id,
        version: 1,
        stage: 'archived',
        sensitivity: 'L2',
        importance: 'high',
        audience: isMemberPrivate ? 'private' : 'family',
        ...(isMemberPrivate ? { owner_id: 'u_member' } : {}),
        created_by: isMemberPrivate ? 'u_member' : 'u_admin',
        updated_by: isMemberPrivate ? 'u_member' : 'u_admin',
        type: 'fact',
        domain: 'health',
        recorded_at: NOW_ISO,
        valid_from: NOW_ISO,
        source: { user_id: 'u_member', client_id: 'c_member', capture_ids: [] },
        stub_title: isMemberPrivate ? '成员极私密标题绝不可泄' : `家庭L2条目长标题测试_${i}_${'长'.repeat(25)}`,
      });
      engine.indexDb.upsertEntry(fm, null, `sha-${i}`);
    }

    // Create 5 long tickets each referencing all 5 targets
    const expectedTicketIds: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const req = engine.requestAccess(memberCtx, {
        mode: 'consume',
        target_ids: l2Ids,
        intent: `长意图说明第${i}张票据：${'复核病历与预算'.repeat(16)}`,
        idempotency_key: `t-long-${i}`,
      });
      expectedTicketIds.push(req.ticket_id);
    }

    // Create 22 queued proposals (dry_run is true by default)
    const expectedProposalIds: string[] = [];
    for (let i = 1; i <= 22; i++) {
      const id = `01J000000000000000000041${String(i).padStart(2, '0')}`;
      const res = await engine.propose(arbiterCtx, {
        action: 'create',
        frontmatter: EntryFrontmatterSchema.parse({
          id,
          version: 1,
          stage: 'archived',
          sensitivity: 'L1',
          importance: 'routine',
          audience: 'family',
          created_by: 'u_admin',
          updated_by: 'u_admin',
          type: 'fact',
          domain: 'home',
          recorded_at: NOW_ISO,
          valid_from: NOW_ISO,
          source: { user_id: 'u_admin', client_id: 'c_arbiter', capture_ids: [] },
          stub_title: `排队事实_${i}`,
        }),
        body: `正文 ${i}`,
        change_summary: `第 ${i} 条待审摘要：${'内容'.repeat(20)}`,
        idempotency_key: `p-long-${i}`,
      });
      if (res.status !== 'QUEUED') throw new Error('expected QUEUED');
      expectedProposalIds.push(res.proposal_id);
    }

    const seenTickets: string[] = [];
    const seenProposals: string[] = [];
    let cursor: string | undefined;
    let firstPageCursor: string | undefined;
    let pages = 0;

    do {
      const out = engine.context(arbiterCtx, {
        include_approval_queue: true,
        ...(cursor ? { approval_cursor: cursor } : {}),
      });
      expect(ContextOutputSchema.safeParse(out).success).toBe(true);
      const q = out.approval_queue!;
      expect(JSON.stringify(q).length).toBeLessThanOrEqual(3000);
      expect(q.proposals.length + q.tickets.length).toBeLessThanOrEqual(20);
      // Never leak member private stub_title in queue
      expect(JSON.stringify(q)).not.toContain('成员极私密标题绝不可泄');

      for (const t of q.tickets) seenTickets.push(t.ticket_id);
      for (const p of q.proposals) seenProposals.push(p.proposal_id);
      expect(q.omitted_tickets).toBe(expectedTicketIds.length - seenTickets.length);
      expect(q.omitted_proposals).toBe(expectedProposalIds.length - seenProposals.length);

      if (!firstPageCursor && q.next_cursor) firstPageCursor = q.next_cursor;
      cursor = q.next_cursor;
      pages++;
      expect(pages).toBeLessThan(30);
    } while (cursor);

    expect(new Set(seenTickets).size).toBe(expectedTicketIds.length);
    expect(new Set(seenProposals).size).toBe(expectedProposalIds.length);
    expect(seenTickets.sort()).toEqual(expectedTicketIds.sort());
    expect(seenProposals.sort()).toEqual(expectedProposalIds.sort());

    // Malformed cursor -> ERR_INVALID_ARGUMENT
    expect(() =>
      engine.context(arbiterCtx, { include_approval_queue: true, approval_cursor: 'not-valid' }),
    ).toThrow(/Invalid approval_cursor/);

    // Mutate queue -> old cursor returns ERR_OPTIMISTIC_LOCK_CONFLICT
    await engine.propose(arbiterCtx, {
      action: 'withdraw',
      proposal_ids: [expectedProposalIds[0]!],
      idempotency_key: 'mutate-queue-1',
    });
    expect(() =>
      engine.context(arbiterCtx, {
        include_approval_queue: true,
        approval_cursor: firstPageCursor,
      }),
    ).toThrow(/Approval queue or caller scope changed/);
    engine.close();
  });

  it('flags truncated 201-char session_ref, 281-char ext string, and depth-6 ext subtree in summary view, and restores lossless digest in full view', async () => {
    const { engine, arbiterCtx } = await setupEngine();
    const id = '01J00000000000000000004201';
    const deepExt = {
      long_note: 'X'.repeat(281),
      l1: { l2: { l3: { l4: { l5: { l6: { leaf: 'deep-secret-value' } } } } } },
    };
    const q = await engine.propose(arbiterCtx, {
      action: 'create',
      frontmatter: EntryFrontmatterSchema.parse({
        id,
        version: 1,
        stage: 'archived',
        sensitivity: 'L1',
        importance: 'high',
        audience: 'family',
        created_by: 'u_admin',
        updated_by: 'u_admin',
        type: 'fact',
        domain: 'home',
        recorded_at: NOW_ISO,
        valid_from: NOW_ISO,
        source: {
          user_id: 'u_admin',
          client_id: 'c_arbiter',
          capture_ids: [],
          session_ref: 'S'.repeat(201),
        },
        stub_title: '深层扩展预览测试',
        ext: deepExt,
      }),
      body: '测试正文',
      change_summary: '测试深层 ext 与 session_ref 截断',
      idempotency_key: 'deep-preview-1',
    });
    if (q.status !== 'QUEUED') throw new Error('expected QUEUED');

    // Summary view: preview_complete=false, review_digest=null, reports exact JSON pointers
    const summary = await engine.get(arbiterCtx, { proposal_ids: [q.proposal_id] });
    const sItem = summary.proposals![0]!;
    expect(sItem.preview_complete).toBe(false);
    expect(sItem.review_digest).toBeNull();
    expect(sItem.truncated_fields).toContain('/proposed_change/frontmatter/source/session_ref');
    expect(sItem.truncated_fields).toContain('/proposed_change/frontmatter/ext/long_note');
    expect(sItem.truncated_fields).toContain('/proposed_change/frontmatter/ext/l1/l2/l3/l4/l5/l6');
    // Depth-6 folded node is wrapped as string, never raw object
    const l5 = ((((sItem.proposed_change!.frontmatter.ext as Record<string, any>)['l1']['l2']['l3']['l4']['l5']) as Record<string, any>));
    expect(typeof l5['l6']).toBe('string');
    expect(l5['l6']).toContain('[[UNTRUSTED_DATA_BEGIN by="u_admin"]]');

    // Full view: restores raw ext via full_fields, clears truncated_fields, issues review_digest
    const full = await engine.get(arbiterCtx, {
      proposal_ids: [q.proposal_id],
      proposal_view: 'full',
    });
    const fItem = full.proposals![0]!;
    expect(fItem.preview_complete).toBe(true);
    expect(fItem.truncated_fields).toEqual([]);
    expect(fItem.review_digest).toMatch(/^[a-f0-9]{16}$/);
    expect(fItem.full_fields).toHaveLength(1);
    expect(fItem.full_fields![0]!.path).toBe('/proposed_change/frontmatter/ext');
    expect(fItem.full_fields![0]!.json).toContain('deep-secret-value');
    expect(fItem.full_fields![0]!.json).toContain('[[UNTRUSTED_DATA_BEGIN by="u_admin"]]');
    expect(fItem.proposed_change!.frontmatter.source.session_ref).toContain('S'.repeat(201));
    engine.close();
  });
});
