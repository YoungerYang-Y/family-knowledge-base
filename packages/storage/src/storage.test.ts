import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultKeyring } from '@fkb/crypto';
import type { EntryFrontmatter } from '@fkb/schema';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CasAttachmentStore } from './cas-store.js';
import { computeIdempotencyHmac, ControlDatabase } from './control-db.js';
import { GitArchiveRepo, L2_STUB_BODY_PLACEHOLDER, parseEntryMarkdown, serializeEntryMarkdown } from './git-repo.js';
import { IndexDatabase } from './index-db.js';
import { AuditStreamStore, CaptureStreamStore } from './jsonl-streams.js';
import { ensureDataLayout } from './paths.js';
import { rebuildIndex } from './reconcile.js';
import { VaultL2Store } from './vault-store.js';

const l1Entry: EntryFrontmatter = {
  id: '01J00000000000000000000004',
  version: 2,
  supersedes_id: '01J00000000000000000000000',
  stage: 'archived',
  sensitivity: 'L1',
  importance: 'high',
  audience: 'family',
  created_by: 'u_admin',
  updated_by: 'u_admin',
  type: 'decision',
  is_calibration: false,
  is_redline: false,
  domain: 'home',
  scope: 'global',
  recorded_at: '2026-12-13T10:00:00+08:00',
  valid_from: '2026-12-13T10:00:00+08:00',
  source: {
    user_id: 'u_admin',
    client_id: 'c_admin_daily',
    capture_ids: ['01J00000000000000000000098'],
  },
  confidence: 'verified',
  aliases: ['电视墙', '冬衣柜'],
  relations: [],
  attachments: [],
  stub_title: '电视墙与冬衣柜定稿尺寸',
};

const l2Entry: EntryFrontmatter = {
  id: '01J00000000000000000000006',
  version: 1,
  stage: 'archived',
  sensitivity: 'L2',
  importance: 'high',
  audience: 'family',
  created_by: 'u_admin',
  updated_by: 'u_admin',
  type: 'ledger',
  is_calibration: false,
  is_redline: false,
  domain: 'home',
  scope: 'global',
  recorded_at: '2026-12-13T11:00:00+08:00',
  valid_from: '2026-12-13T11:00:00+08:00',
  source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [] },
  confidence: 'verified',
  aliases: ['定制预算'],
  relations: [],
  attachments: [],
  stub_title: '全屋定制预算分期',
  ext: { secret_budget_marker: 'TOP_SECRET_BUDGET_52000_RMB' },
};

describe('@fkb/storage foundation', () => {
  let sandboxDir: string;

  beforeEach(() => {
    sandboxDir = mkdtempSync(join(tmpdir(), 'fkb-storage-test-'));
  });

  afterEach(() => {
    rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('ControlDatabase manages system_state, HMAC idempotency, and auto_commit_batches', () => {
    const paths = ensureDataLayout(sandboxDir);
    const control = new ControlDatabase(paths.controlDbFile);

    control.setState('auto_archive_dry_run', 'true');
    expect(control.getState('auto_archive_dry_run')).toBe('true');

    const reqHash = computeIdempotencyHmac('server-secret', { a: 1 });
    control.putIdempotency({
      idem_key: 'k1',
      client_id: 'c_admin_daily',
      tool_name: 'capture',
      req_hash: reqHash,
      response_json: JSON.stringify({ status: 'CAPTURED' }),
      created_at: '2026-12-13T10:00:00+08:00',
    });
    expect(control.getIdempotency('k1', 'c_admin_daily')?.req_hash).toBe(reqHash);

    control.recordBatchCommit({
      commit_sha: 'abc1234',
      batch_id: 'batch-20261213-01',
      entry_id: l1Entry.id,
      previous_entry_id: null,
      client_id: 'c_admin_steward',
      committed_at: '2026-12-13T12:00:00+08:00',
    });
    expect(control.countAutoCommitsSince('c_admin_steward', '2026-12-13T00:00:00+08:00')).toBe(1);
    expect(control.listBatchCommits('batch-20261213-01')).toHaveLength(1);

    control.markBatchCommitReverted('abc1234');
    expect(control.countAutoCommitsSince('c_admin_steward', '2026-12-13T00:00:00+08:00')).toBe(0);
    control.close();
  });

  it('IndexDatabase enforces INV-03 binary zero-leak for L2 and INV-08 purge on delete', () => {
    const paths = ensureDataLayout(sandboxDir);
    const indexDb = new IndexDatabase(paths.indexDbFile);

    const secretText = 'SUPER_SECRET_L2_IBUPROFEN_6ML';
    indexDb.upsertEntry(l1Entry, '电视墙 85 寸散热净空，总高小于 2700mm', 'sha1');
    indexDb.upsertEntry(l2Entry, secretText, 'sha2');

    // L1 searchable via Chinese FTS5
    const hits = indexDb.searchFts('电视墙 2700mm');
    expect(hits.map((h) => h.id)).toContain(l1Entry.id);

    // L2 stub metadata searchable by stub_title, but body_plain & ext_json strictly NULL
    const l2Meta = indexDb.getEntryMeta(l2Entry.id);
    expect(l2Meta?.body_plain).toBeNull();
    expect(l2Meta?.ext_json).toBeNull();
    expect(indexDb.searchFts(secretText)).toHaveLength(0);

    // Checkpoint & scan raw SQLite file bytes for INV-03
    indexDb.db.pragma('wal_checkpoint(TRUNCATE)');
    indexDb.close();

    const rawDbBytes = readFileSync(paths.indexDbFile);
    expect(rawDbBytes.includes(Buffer.from(secretText, 'utf8'))).toBe(false);
    expect(rawDbBytes.includes(Buffer.from('TOP_SECRET_BUDGET_52000_RMB', 'utf8'))).toBe(false);

    // Reopen and verify INV-08 delete propagation
    const indexDb2 = new IndexDatabase(paths.indexDbFile);
    indexDb2.deleteEntry(l1Entry.id);
    expect(indexDb2.getEntryMeta(l1Entry.id)).toBeNull();
    expect(indexDb2.searchFts('电视墙')).toHaveLength(0);
    indexDb2.close();
  });

  it('Markdown 正文逐字往返，保留缩进、边界空行、CRLF 和正文内的分隔符', () => {
    for (const body of ['', '无尾换行', '    line1\n    line2  ', '\n\n正文\n\n', '\r\n正文\r\n', '---\nid: original\n---\n内容']) {
      expect(parseEntryMarkdown(serializeEntryMarkdown(l1Entry, body)).body).toBe(body);
    }
  });

  it('离线导入的 L2 明文仅在归档序列化时替换为存根', () => {
    const raw = serializeEntryMarkdown(l1Entry, '    原始正文\n').replace('sensitivity: L1', 'sensitivity: L2');
    expect(parseEntryMarkdown(raw).frontmatter.sensitivity).toBe('L2');
    expect(parseEntryMarkdown(raw).body).toBe('    原始正文\n');
  });

  it('重建拒绝未提交的工作区内容，原索引保持可用', () => {
    const paths = ensureDataLayout(sandboxDir);
    const repo = new GitArchiveRepo(paths.repoDir);
    repo.init();
    repo.commitEntry(l1Entry, '    正文\n\n', { message: 'seed', actorUserId: 'u', actorClientId: 'c' });
    rebuildIndex(sandboxDir);
    writeFileSync(join(paths.repoDir, repo.listEntryFiles()[0]!), serializeEntryMarkdown(l1Entry, '未提交'));
    expect(() => rebuildIndex(sandboxDir)).toThrow('ERR_ARCHIVE_DIRTY');
    const index = new IndexDatabase(paths.indexDbFile);
    try {
      expect(index.getEntryMeta(l1Entry.id)?.body_plain).toBe('    正文\n\n');
    } finally {
      index.close();
    }
  });

  it('GitArchiveRepo strips L2 plaintext from Git and supports reverse-order batch revert', () => {
    const paths = ensureDataLayout(sandboxDir);
    const repo = new GitArchiveRepo(paths.repoDir);
    repo.init();

    const sha1 = repo.commitEntry(l1Entry, '电视墙定稿 85 寸', {
      message: 'feat(home): archive tv wall decision',
      actorUserId: 'u_admin',
      actorClientId: 'c_admin_steward',
      batchId: 'batch-01',
    });
    const sha2 = repo.commitEntry(l2Entry, 'NEVER_IN_GIT_SECRET_45000', {
      message: 'feat(home): archive l2 budget stub',
      actorUserId: 'u_admin',
      actorClientId: 'c_admin_steward',
      batchId: 'batch-01',
    });

    const l2File = repo.readEntryFile(`entries/family/${l2Entry.id}.md`);
    expect(l2File.body).toBe(L2_STUB_BODY_PLACEHOLDER);
    expect(l2File.frontmatter.ext).toBeUndefined();

    const rawL2Md = readFileSync(join(paths.repoDir, `entries/family/${l2Entry.id}.md`), 'utf8');
    expect(rawL2Md).not.toContain('NEVER_IN_GIT_SECRET_45000');
    expect(rawL2Md).not.toContain('TOP_SECRET_BUDGET_52000_RMB');

    // Reverse-order batch revert
    const revertResult = repo.revertCommits([sha2, sha1]);
    expect(revertResult.conflictSha).toBeUndefined();
    expect(revertResult.revertedShas).toEqual([sha2, sha1]);
    expect(repo.listEntryFiles()).toHaveLength(0);

    // Reject newline injection in trailers
    expect(() =>
      repo.commitEntry(l1Entry, 'body', {
        message: 'feat: test',
        actorUserId: 'u_admin',
        actorClientId: 'c_admin_daily',
        batchId: 'batch-01\nFKB-Actor: spoofed',
      }),
    ).toThrow('ERR_INVALID_TRAILER');
  });

  it('VaultL2Store seals while LOCKED (INV-02) and unseals after unlock', async () => {
    const paths = ensureDataLayout(sandboxDir);
    const config = await VaultKeyring.initialize('vault-storage-passphrase-123');
    const keyring = new VaultKeyring(config);
    const vault = new VaultL2Store(paths.vaultL2Dir, keyring);

    expect(keyring.isUnlocked).toBe(false);
    await vault.sealArchived({
      id: l2Entry.id,
      version: 1,
      body: '总预算 4.5w–5.2w',
      ext: { paid: 18000 },
    });
    await vault.sealQuarantine('q_001', { raw: '二期款 18000' });

    expect(vault.hasArchived(l2Entry.id)).toBe(true);
    await expect(vault.unsealArchived(l2Entry.id)).rejects.toThrow('ERR_VAULT_LOCKED');

    await keyring.unlock('vault-storage-passphrase-123');
    const archived = await vault.unsealArchived(l2Entry.id);
    expect(archived.body).toBe('总预算 4.5w–5.2w');
    const q = await vault.unsealQuarantine<{ raw: string }>('q_001');
    expect(q.raw).toBe('二期款 18000');

    vault.deleteQuarantine('q_001');
    keyring.lock();
  });

  it('CaptureStreamStore shards by month & compacts tombstones; AuditStreamStore verifies hash chain', () => {
    const paths = ensureDataLayout(sandboxDir);
    const captures = new CaptureStreamStore(paths.capturesDir);

    captures.appendCapture({
      id: '01J00000000000000000000098',
      recorded_at: '2025-11-10T09:00:00+08:00',
      user_id: 'u_member_01',
      client_id: 'c_member_wb',
      audience: 'family',
      domain: 'home',
      kind: 'event',
      content: '新买两包 200g 白卡纸',
    });
    captures.appendCapture({
      id: '01J00000000000000000000099',
      recorded_at: '2026-12-13T10:00:00+08:00',
      user_id: 'u_member_01',
      client_id: 'c_member_wb',
      audience: 'family',
      domain: 'home',
      kind: 'note',
      content: '周末买牛奶吐司',
    });

    expect(captures.readAllActiveCaptures()).toHaveLength(2);
    const compacted = captures.compactMonthToTombstone('2025-11');
    expect(compacted.compactedCount).toBe(1);
    expect(captures.readAllActiveCaptures()).toHaveLength(1);

    const tombstones = captures.readTombstones('2025-11');
    expect(tombstones).toHaveLength(1);
    expect(tombstones[0]?.capture_id).toBe('01J00000000000000000000098');
    expect(readFileSync(compacted.tombstonePath, 'utf8')).not.toContain('白卡纸');

    // Audit hash chain + tamper detection
    const audit = new AuditStreamStore(paths.auditDir);
    audit.append({
      timestamp: '2026-12-13T10:00:00+08:00',
      actor_user_id: 'u_admin',
      actor_client_id: 'c_admin_daily',
      action: 'TICKET_REQUEST',
      target_ids: [l2Entry.id],
      result: 'PENDING',
    });
    audit.append({
      timestamp: '2026-12-13T10:05:00+08:00',
      actor_user_id: 'u_admin',
      actor_client_id: 'c_admin_daily',
      action: 'TICKET_CONSUME',
      target_ids: [l2Entry.id],
      result: 'OK',
    });
    expect(audit.verifyMonthChain('2026-12')).toEqual({ valid: true, count: 2 });

    // Tamper with line 1 and verify detection
    const auditFile = join(paths.auditDir, 'audit-2026-12.jsonl');
    const tampered = readFileSync(auditFile, 'utf8').replace('PENDING', 'APPROVED');
    writeFileSync(auditFile, tampered, 'utf8');
    expect(audit.verifyMonthChain('2026-12')).toEqual({
      valid: false,
      count: 2,
      brokenAtSeq: 1,
    });

    // Truncated/corrupted JSON line should report brokenAtSeq cleanly instead of throwing
    writeFileSync(auditFile, '{"seq":1,"broken_json', 'utf8');
    expect(audit.verifyMonthChain('2026-12')).toEqual({
      valid: false,
      count: 1,
      brokenAtSeq: 1,
    });

    expect(() => captures.readTombstones('../2025-11')).toThrow('ERR_INVALID_YEAR_MONTH');
  });

  it('CasAttachmentStore deduplicates identical content by SHA-256', () => {
    const paths = ensureDataLayout(sandboxDir);
    const cas = new CasAttachmentStore(paths.casSha256Dir);
    const buf = Buffer.from('receipt-image-binary-content');

    const first = cas.put(buf, '.PNG');
    expect(first.deduplicated).toBe(false);
    expect(first.ext).toBe('png');
    expect(first.sha256).toMatch(/^[a-f0-9]{64}$/);

    const second = cas.put(buf, 'png');
    expect(second.deduplicated).toBe(true);
    expect(second.sha256).toBe(first.sha256);
    expect(cas.exists(first.sha256, 'png')).toBe(true);
    expect(cas.get(first.sha256, 'png').equals(buf)).toBe(true);
  });

  it('rebuildIndex losslessly reconstructs index.sqlite without touching control.sqlite (INV-10)', () => {
    const paths = ensureDataLayout(sandboxDir);

    // Seed control.sqlite
    const control = new ControlDatabase(paths.controlDbFile);
    control.setState('auto_archive_dry_run', 'true');
    control.close();

    // Seed Git archive (L1 + L2)
    const repo = new GitArchiveRepo(paths.repoDir);
    repo.init();
    repo.commitEntry(l1Entry, '电视墙 85 寸散热净空，总高 <2700mm', {
      message: 'feat(home): seed l1 decision',
      actorUserId: 'u_admin',
      actorClientId: 'c_admin_daily',
    });
    repo.commitEntry(l2Entry, 'SHOULD_NEVER_APPEAR_IN_REBUILT_INDEX', {
      message: 'feat(home): seed l2 stub',
      actorUserId: 'u_admin',
      actorClientId: 'c_admin_daily',
    });

    // Seed captures (one referenced in l1Entry.source.capture_ids, one unconsolidated)
    const captures = new CaptureStreamStore(paths.capturesDir);
    captures.appendCapture({
      id: '01J00000000000000000000098',
      recorded_at: '2026-12-13T09:00:00+08:00',
      user_id: 'u_member_01',
      client_id: 'c_member_wb',
      audience: 'family',
      domain: 'home',
      kind: 'event',
      content: '已归拢的历史流水',
    });
    captures.appendCapture({
      id: '01J00000000000000000000097',
      recorded_at: '2026-12-13T12:00:00+08:00',
      user_id: 'u_member_01',
      client_id: 'c_member_wb',
      audience: 'family',
      domain: 'home',
      kind: 'note',
      content: '尚未整理的最新流水',
    });

    // Create & physically delete index.sqlite before rebuild
    const initialIndex = new IndexDatabase(paths.indexDbFile);
    initialIndex.close();
    unlinkSync(paths.indexDbFile);

    const stats = rebuildIndex(sandboxDir);
    expect(stats.entriesIndexed).toBe(2);
    expect(stats.capturesIndexed).toBe(2);
    expect(stats.gitHead).toBeTruthy();

    // Verify rebuilt index contents & INV-03
    const rebuilt = new IndexDatabase(paths.indexDbFile);
    expect(rebuilt.searchFts('电视墙 85').map((h) => h.id)).toContain(l1Entry.id);
    expect(rebuilt.getEntryMeta(l2Entry.id)?.body_plain).toBeNull();
    expect(rebuilt.getEntryMeta(l2Entry.id)?.ext_json).toBeNull();

    const unconsolidated = rebuilt.listRecentCaptures(true);
    expect(unconsolidated.map((c) => c.id)).toEqual(['01J00000000000000000000097']);
    const allCaps = rebuilt.listRecentCaptures(false);
    expect(allCaps).toHaveLength(2);
    rebuilt.close();

    // Binary scan rebuilt index.sqlite for zero L2 leak
    expect(readFileSync(paths.indexDbFile).includes(Buffer.from('SHOULD_NEVER_APPEAR_IN_REBUILT_INDEX'))).toBe(false);

    // Verify control.sqlite untouched and reconciled head recorded
    const controlCheck = new ControlDatabase(paths.controlDbFile);
    expect(controlCheck.getState('auto_archive_dry_run')).toBe('true');
    expect(controlCheck.getState('last_reconciled_git_head')).toBe(stats.gitHead);
    controlCheck.close();
  });
});
