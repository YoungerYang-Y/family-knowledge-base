import { fstatSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultKeyring } from '@fkb/crypto';
import type { EntryFrontmatter } from '@fkb/schema';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CasAttachmentStore } from './cas-store.js';
import { computeEntryContentHash } from './content-hash.js';
import { computeIdempotencyHmac, ControlDatabase } from './control-db.js';
import { GitArchiveRepo, L2_STUB_BODY_PLACEHOLDER, parseEntryMarkdown, serializeEntryMarkdown } from './git-repo.js';
import { withGitOutput } from './git-output.js';
import { IndexDatabase } from './index-db.js';
import { AuditStreamStore, CaptureStreamStore } from './jsonl-streams.js';
import { ensureDataLayout } from './paths.js';
import { rebuildIndex } from './reconcile.js';
import { VaultL2Store } from './vault-store.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof childProcess>(),
}));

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

  it('P0-05: revertCommits rejects dirty repo before touching git and preserves uncommitted edits', () => {
    const paths = ensureDataLayout(sandboxDir);
    const repo = new GitArchiveRepo(paths.repoDir);
    repo.init();
    const sha1 = repo.commitEntry(l1Entry, '版本1正文', {
      message: 'seed v1',
      actorUserId: 'u_admin',
      actorClientId: 'c_admin_daily',
    });
    const entryPath = join(paths.repoDir, 'entries', 'family', `${l1Entry.id}.md`);
    const dirtyContent = `${readFileSync(entryPath, 'utf8')}\n# UNCOMMITTED_USER_EDIT`;
    writeFileSync(entryPath, dirtyContent, 'utf8');

    expect(() => repo.revertCommits([sha1])).toThrow('ERR_ARCHIVE_DIRTY');
    expect(readFileSync(entryPath, 'utf8')).toContain('# UNCOMMITTED_USER_EDIT');
  });

  it('P1-04: normal archive commit message mentioning FKB-Reverts or git revert text never excludes valid commits', () => {
    const paths = ensureDataLayout(sandboxDir);
    const repo = new GitArchiveRepo(paths.repoDir);
    repo.init();

    const sha1 = repo.commitEntry({ ...l1Entry, version: 1 }, '初版正文 v1', {
      message: 'create v1',
      actorUserId: 'u_admin',
      actorClientId: 'c_admin_daily',
    });
    const sha2 = repo.commitEntry({ ...l1Entry, version: 2 }, '改版正文 v2', {
      message: `update summary\n\nFKB-Reverts: ${sha1}\nThis reverts commit ${sha1}.`,
      actorUserId: 'u_admin',
      actorClientId: 'c_admin_daily',
    });

    const surviving = repo.readSurvivingEntryHistory().get(l1Entry.id) ?? [];
    expect(surviving.map((v) => v.frontmatter.version)).toEqual([1, 2]);
    expect(surviving.map((v) => v.commitSha)).toEqual([sha1, sha2]);

    // Real rollback via revertCommits still excludes sha2
    const rev = repo.revertCommits([sha2]);
    expect(rev.revertedShas).toEqual([sha2]);
    const afterRevert = repo.readSurvivingEntryHistory().get(l1Entry.id) ?? [];
    expect(afterRevert.map((v) => v.frontmatter.version)).toEqual([1]);
  });

  it.each(['===FKB_COMMIT_START===', '===FKB_COMMIT_BODY_END==='])(
    'history preserves rollback trailers when the summary contains %s',
    (marker) => {
      const paths = ensureDataLayout(sandboxDir);
      const repo = new GitArchiveRepo(paths.repoDir);
      repo.init();
      const opts = { actorUserId: 'u_admin', actorClientId: 'c_admin_daily' };
      const sha1 = repo.commitEntry({ ...l1Entry, version: 1 }, '初版正文', {
        ...opts, message: 'create v1',
      });
      const sha2 = repo.commitEntry({ ...l1Entry, version: 2 }, '撤回正文', {
        ...opts, message: `合法摘要 ${marker}`,
      });

      const beforeRevert = repo.readSurvivingEntryHistory().get(l1Entry.id) ?? [];
      expect(beforeRevert.map((v) => v.commitSha)).toEqual([sha1, sha2]);
      expect(repo.revertCommits([sha2]).revertedShas).toEqual([sha2]);
      const afterRevert = repo.readSurvivingEntryHistory().get(l1Entry.id) ?? [];
      expect(afterRevert.map((v) => v.frontmatter.version)).toEqual([1]);
      expect(afterRevert[0]?.commitSha).toBe(sha1);
    },
  );

  it.each(['log', 'cat-file'])(
    'history reads %s beyond the child-process capture budget without truncating revisions',
    (command) => {
      const paths = ensureDataLayout(sandboxDir);
      const repo = new GitArchiveRepo(paths.repoDir);
      repo.init();
      const bodies = [1, 2, 3].map((version) => `版本 ${version}\n${'中文正文\n'.repeat(4000)}\n`);
      const shas = bodies.map((body, index) => repo.commitEntry({ ...l1Entry, version: index + 1 }, body, {
        message: `version ${index + 1}`,
        actorUserId: 'u_admin',
        actorClientId: 'c_admin_daily',
      }));

      // 只收紧进程边界的捕获预算，以小样本验证累计输出不会触发 maxBuffer。
      const runGit = childProcess.execFileSync;
      const captureLimit = vi.spyOn(childProcess, 'execFileSync').mockImplementation((file, args, options) =>
        runGit(file, args, args?.includes(command) ? { ...options, maxBuffer: 512 } : options),
      );
      try {
        const history = repo.readSurvivingEntryHistory().get(l1Entry.id) ?? [];
        expect(history.map((revision) => revision.frontmatter.version)).toEqual([1, 2, 3]);
        expect(history.map((revision) => revision.commitSha)).toEqual(shas);
        expect(history.map((revision) => revision.body)).toEqual(bodies);
      } finally {
        captureLimit.mockRestore();
      }
    },
  );

  it('history keeps multiline legacy commits and standard git revert compatibility', () => {
    const paths = ensureDataLayout(sandboxDir);
    const repo = new GitArchiveRepo(paths.repoDir);
    repo.init();
    const sha1 = repo.commitEntry({ ...l1Entry, version: 1 }, '初版正文', {
      message: 'create v1', actorUserId: 'u_admin', actorClientId: 'c_admin_daily',
    });
    const path = join(paths.repoDir, 'entries', 'family', `${l1Entry.id}.md`);
    const body = '\r\n  旧版正文\r\n\r\n';
    writeFileSync(path, serializeEntryMarkdown({ ...l1Entry, version: 2 }, body));
    withGitOutput(paths.repoDir, ['add', '--', path], () => undefined);
    const message = `旧版多行摘要\n\n===FKB_COMMIT_START===\n${'旧日志正文'.repeat(15000)}\n===FKB_COMMIT_BODY_END===\n`;
    withGitOutput(paths.repoDir, ['commit', '--quiet', '-F', '-'], () => undefined, message);
    const sha2 = repo.getHeadSha()!;
    const beforeRevert = repo.readSurvivingEntryHistory().get(l1Entry.id) ?? [];
    expect(beforeRevert.map((revision) => revision.commitSha)).toEqual([sha1, sha2]);
    expect(beforeRevert[1]?.body).toBe(body);

    withGitOutput(paths.repoDir, ['revert', '--no-edit', sha2], () => undefined);
    expect(repo.readSurvivingEntryHistory().get(l1Entry.id)?.map((revision) => revision.commitSha)).toEqual([sha1]);
  });

  it.each(['success', 'git failure', 'consumer failure'])(
    'git transfer releases anonymous private files after %s',
    (scenario) => {
      const paths = ensureDataLayout(sandboxDir);
      const repo = new GitArchiveRepo(paths.repoDir);
      repo.init();
      const descriptors = new Set<number>();
      const runGit = childProcess.execFileSync;
      const observeFiles = vi.spyOn(childProcess, 'execFileSync').mockImplementation((file, args, options) => {
        if (Array.isArray(options?.stdio)) {
          for (const fd of options.stdio.slice(0, 2)) {
            if (typeof fd !== 'number') continue;
            descriptors.add(fd);
            expect(fstatSync(fd).nlink).toBe(0);
            expect(fstatSync(fd).mode & 0o777).toBe(0o600);
          }
        }
        return runGit(file, args, options);
      });
      try {
        const readGit = () => withGitOutput(
          paths.repoDir,
          scenario === 'git failure' ? ['rev-parse', '--verify', 'refs/heads/not-present'] : ['hash-object', '--stdin'],
          (output) => {
            expect(output.readUntil(0x0a)?.toString()).toMatch(/^[0-9a-f]{40}$/);
            if (scenario === 'consumer failure') throw new Error('consumer failure');
            return 'read';
          },
          '隔离测试输入',
        );
        if (scenario === 'success') expect(readGit()).toBe('read');
        else expect(readGit).toThrow();
        expect(descriptors.size).toBe(2);
        for (const fd of descriptors) expect(() => fstatSync(fd)).toThrow();
      } finally {
        observeFiles.mockRestore();
      }
    },
  );

  it('P1-11: IndexDatabase migrates legacy entry_relations without edge_origin cleanly', () => {
    const paths = ensureDataLayout(sandboxDir);
    const legacy = new Database(paths.indexDbFile);
    legacy.exec(`
      CREATE TABLE entries_meta (
        id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        supersedes_id TEXT,
        stage TEXT NOT NULL,
        sensitivity TEXT NOT NULL,
        importance TEXT NOT NULL,
        audience TEXT NOT NULL,
        owner_id TEXT,
        created_by TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        type TEXT NOT NULL,
        is_calibration INTEGER NOT NULL DEFAULT 0,
        is_redline INTEGER NOT NULL DEFAULT 0,
        redline_l1_summary TEXT,
        domain TEXT NOT NULL,
        scope TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        valid_until TEXT,
        confidence TEXT NOT NULL,
        stub_title TEXT NOT NULL,
        aliases_json TEXT NOT NULL,
        relations_json TEXT NOT NULL,
        source_json TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        ext_json TEXT,
        body_plain TEXT,
        git_commit_sha TEXT NOT NULL
      );
      CREATE TABLE entry_relations (
        entry_id TEXT NOT NULL REFERENCES entries_meta(id) ON DELETE CASCADE,
        target_id TEXT NOT NULL,
        PRIMARY KEY (entry_id, target_id)
      );
    `);
    legacy.close();

    const migrated = new IndexDatabase(paths.indexDbFile);
    const relCols = (
      migrated.db.prepare('PRAGMA table_info(entry_relations)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(relCols).toContain('edge_origin');
    expect(relCols).toContain('rel_type');
    migrated.close();
  });

  it('projects L1 todos into entry_todos, clears on soft-delete/L2, isolates L2 todo stubs, and rebuilds losslessly', async () => {
    const paths = ensureDataLayout(sandboxDir);
    const repo = new GitArchiveRepo(paths.repoDir);
    repo.init();
    const index = new IndexDatabase(paths.indexDbFile);

    const todoId = '01J00000000000000000000901';
    const l2TodoId = '01J00000000000000000000902';
    const dueIso = '2026-12-20T18:00:00+08:00';
    const l1Todo: EntryFrontmatter = {
      ...l1Entry,
      id: todoId,
      type: 'todo',
      tags: ['厨房', '待确认'],
      stub_title: '确认橱柜尺寸',
      ext: {
        status: 'doing',
        quadrant: 'q1',
        priority: 'high',
        project_id: '01J00000000000000000000013',
        assignee_id: 'u_admin',
        due_at: dueIso,
        blocked_reason: '等设计师复尺',
      },
    };
    const l2Todo: EntryFrontmatter = {
      ...l1Entry,
      id: l2TodoId,
      type: 'todo',
      sensitivity: 'L2',
      tags: ['机密标签'],
      stub_title: '房贷尾款 25 万支付',
      ext: {
        status: 'todo',
        quadrant: 'q1',
        priority: 'high',
      },
    };

    const sha1 = repo.commitEntry(l1Todo, '核对台面高度', {
      message: 'todo: create l1',
      actorUserId: 'u_admin',
      actorClientId: 'c_admin_daily',
    });
    index.upsertEntry(l1Todo, '核对台面高度', sha1);

    const sha2 = repo.commitEntry(l2Todo, '银行转账 25 万', {
      message: 'todo: create l2',
      actorUserId: 'u_admin',
      actorClientId: 'c_admin_daily',
    });
    index.upsertEntry(l2Todo, null, sha2);

    const todoRow = index.getEntryTodo(todoId);
    expect(todoRow).toMatchObject({
      entry_id: todoId,
      status: 'doing',
      quadrant: 'q1',
      priority: 'high',
      project_id: '01J00000000000000000000013',
      assignee_id: 'u_admin',
      due_at: Date.parse(dueIso),
      is_blocked: 1,
    });

    // L2 todo stub replaces title, clears tags, omits ext, and never writes entry_todos
    expect(index.getEntryTodo(l2TodoId)).toBeNull();
    const l2Meta = index.getEntryMeta(l2TodoId);
    expect(l2Meta?.stub_title).toBe('[L2 受控待办]');
    expect(l2Meta?.tags_json).toBe('[]');
    expect(l2Meta?.ext_json).toBeNull();
    const rawL2TodoMd = readFileSync(join(paths.repoDir, `entries/family/${l2TodoId}.md`), 'utf8');
    expect(rawL2TodoMd).not.toContain('房贷尾款');
    expect(rawL2TodoMd).not.toContain('机密标签');

    // Soft-delete explicitly removes entry_todos even though entries_meta parent row remains
    const deletedTodo: EntryFrontmatter = { ...l1Todo, version: 2, stage: 'deleted' };
    index.upsertEntry(deletedTodo, '', 'sha-del');
    expect(index.getEntryMeta(todoId)?.stage).toBe('deleted');
    expect(index.getEntryTodo(todoId)).toBeNull();
    index.close();

    // Rebuild index from Git restores L1 todo row and keeps L2 todo absent
    rmSync(paths.indexDbFile, { force: true });
    rebuildIndex(sandboxDir);
    const rebuilt = new IndexDatabase(paths.indexDbFile);
    expect(rebuilt.getEntryTodo(todoId)?.due_at).toBe(Date.parse(dueIso));
    expect(rebuilt.getEntryTodo(l2TodoId)).toBeNull();
    expect(rebuilt.getEntryMeta(l2TodoId)?.stub_title).toBe('[L2 受控待办]');
    rebuilt.close();

    // VaultL2Store preserves optional stub_title & tags
    const config = await VaultKeyring.initialize('todo-vault-passphrase');
    const keyring = new VaultKeyring(config);
    const vault = new VaultL2Store(paths.vaultL2Dir, keyring);
    await vault.sealArchived({
      id: l2TodoId,
      version: 1,
      stub_title: '房贷尾款 25 万支付',
      tags: ['机密标签'],
      body: '银行转账 25 万',
      ext: { status: 'todo', quadrant: 'q1', priority: 'high' },
    });
    await keyring.unlock('todo-vault-passphrase');
    const dec = await vault.unsealArchived(l2TodoId);
    expect(dec.stub_title).toBe('房贷尾款 25 万支付');
    expect(dec.tags).toEqual(['机密标签']);
    keyring.lock();
  });

  it('batch-resolves last commit SHAs via readEntryFiles identically to per-file readEntryFile across edits and reverts', () => {
    const paths = ensureDataLayout(sandboxDir);
    const repo = new GitArchiveRepo(paths.repoDir);
    repo.init();

    const e1: EntryFrontmatter = {
      ...l1Entry,
      id: '01J00000000000000000000911',
      stub_title: '条目一 v1',
    };
    const e2: EntryFrontmatter = {
      ...l1Entry,
      id: '01J00000000000000000000912',
      audience: 'private',
      owner_id: 'u_admin',
      stub_title: '条目二 v1',
    };
    const sha1 = repo.commitEntry(e1, '正文一 v1', {
      message: 'add e1',
      actorUserId: 'u_admin',
      actorClientId: 'c_admin_daily',
    });
    const sha2 = repo.commitEntry(e2, '正文二 v1', {
      message: 'add e2',
      actorUserId: 'u_admin',
      actorClientId: 'c_admin_daily',
    });
    const sha3 = repo.commitEntry({ ...e1, version: 2, stub_title: '条目一 v2' }, '正文一 v2', {
      message: 'update e1',
      actorUserId: 'u_admin',
      actorClientId: 'c_admin_daily',
    });
    expect(sha1).not.toBe(sha2);
    expect(sha3).not.toBe(sha2);

    const relPaths = repo.listEntryFiles();
    expect(repo.readEntryFiles()).toEqual(relPaths.map((p) => repo.readEntryFile(p)));

    // After reverting sha3, batch resolution must still match per-file git log -n 1
    repo.revertCommits([sha3]);
    expect(repo.readEntryFiles()).toEqual(relPaths.map((p) => repo.readEntryFile(p)));
  });

  it('AuditStreamStore keeps hash chain intact across O(1) tail-cache writes and >4KB UTF-8 cold-start reloads', () => {
    const paths = ensureDataLayout(sandboxDir);
    const store1 = new AuditStreamStore(paths.auditDir);

    for (let i = 0; i < 60; i++) {
      store1.append({
        timestamp: `2026-12-14T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}+08:00`,
        actor_user_id: 'u_admin',
        actor_client_id: 'c_admin_daily',
        action: 'PROPOSAL_APPROVED',
        target_ids: [`entry_${i}`],
        result: 'APPROVED',
      });
    }

    // Write a >5KB UTF-8 CJK + sealed_detail record spanning multiple 4KB tail chunks
    const hugeDetail = '中文审计明细🔒'.repeat(450);
    const largeRec = store1.append({
      timestamp: '2026-12-14T11:00:00+08:00',
      actor_user_id: 'u_admin',
      actor_client_id: 'c_admin_daily',
      action: 'ADMIN_L2_DECRYPT',
      target_ids: ['entry_large'],
      result: 'OK',
      sealed_detail: hugeDetail,
    });
    expect(largeRec.seq).toBe(61);

    // Cold-start new store instance must hydrate from tail chunk without reading full file
    const store2 = new AuditStreamStore(paths.auditDir);
    const nextRec = store2.append({
      timestamp: '2026-12-14T11:01:00+08:00',
      actor_user_id: 'u_admin',
      actor_client_id: 'c_admin_daily',
      action: 'PATROL',
      target_ids: [],
      result: 'OK',
    });
    expect(nextRec.seq).toBe(62);
    expect(nextRec.prev_hash).toBe(largeRec.hash);
    expect(store2.verifyMonthChain('2026-12')).toEqual({ valid: true, count: 62 });
  });

  it('IndexDatabase listCandidateActiveProjects, listIndexedTodoEntries, and bulk rebuildIndex purge invalidated observations', () => {
    const paths = ensureDataLayout(sandboxDir);
    const repo = new GitArchiveRepo(paths.repoDir);
    repo.init();

    const proj: EntryFrontmatter = {
      ...l1Entry,
      id: '01J00000000000000000000951',
      type: 'project',
      stub_title: '春季焕新项目',
      ext: { status: 'active' },
    };
    const todoV1: EntryFrontmatter = {
      ...l1Entry,
      id: '01J00000000000000000000952',
      type: 'todo',
      stub_title: '预约空调清洗',
      ext: {
        status: 'doing',
        quadrant: 'q1',
        priority: 'high',
        project_id: proj.id,
        assignee_id: 'u_admin',
        due_at: '2026-12-20T12:00:00+08:00',
      },
    };
    const todoV2: EntryFrontmatter = {
      ...todoV1,
      version: 2,
      valid_from: '2026-12-25T00:00:00+08:00',
      ext: {
        status: 'done',
        quadrant: 'q2',
        priority: 'low',
        project_id: proj.id,
        assignee_id: 'u_admin',
        completed_at: '2026-12-25T00:00:00+08:00',
      },
    };
    const deletedSrc: EntryFrontmatter = {
      ...l1Entry,
      id: '01J00000000000000000000953',
      type: 'fact',
      stage: 'deleted',
      stub_title: '已删来源',
    };
    const obs: EntryFrontmatter = {
      ...l1Entry,
      id: '01J00000000000000000000954',
      type: 'fact',
      knowledge_kind: 'observation',
      confidence: 'inferred',
      stub_title: '依赖已删来源的观察',
      evidence: [
        {
          entry_id: deletedSrc.id,
          version: 1,
          content_hash: computeEntryContentHash(deletedSrc, 'deleted body'),
          role: 'supports',
        },
      ],
    };

    repo.commitEntry(proj, '项目详情', { message: 'proj', actorUserId: 'u_admin', actorClientId: 'c_admin_daily' });
    repo.commitEntry(todoV1, '待办 v1', { message: 'todo v1', actorUserId: 'u_admin', actorClientId: 'c_admin_daily' });
    repo.commitEntry(todoV2, '待办 v2', { message: 'todo v2', actorUserId: 'u_admin', actorClientId: 'c_admin_daily' });
    repo.commitEntry(deletedSrc, 'deleted body', { message: 'del src', actorUserId: 'u_admin', actorClientId: 'c_admin_daily' });
    repo.commitEntry(obs, '失效观察独占词条XYZ', { message: 'obs', actorUserId: 'u_admin', actorClientId: 'c_admin_daily' });

    const stats = rebuildIndex(sandboxDir);
    expect(stats.entriesIndexed).toBe(4);

    const db = new IndexDatabase(paths.indexDbFile);
    try {
      expect(db.listCandidateActiveProjects().map((r) => r.id)).toEqual([proj.id]);
      // Multi-version todo (v2 is 'done') is still returned when includeMultiVersionFallback=true for 'doing' query
      expect(
        db
          .listIndexedTodoEntries({
            statuses: ['doing'],
            includeMultiVersionFallback: true,
          })
          .map((r) => r.id),
      ).toEqual([todoV2.id]);
      expect(
        db
          .listIndexedTodoEntries({
            statuses: ['doing'],
            includeMultiVersionFallback: false,
          })
          .map((r) => r.id),
      ).toEqual([]);
      // Bulk rebuild must still purge FTS for observation citing deleted source
      expect(db.searchFts('失效观察独占词条XYZ')).toEqual([]);
      expect(db.searchHistoryFts('失效观察独占词条XYZ')).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('ControlDatabase prunes expired idempotency rows and bounds listResolvedProposals(limit)', () => {
    const paths = ensureDataLayout(sandboxDir);
    const control = new ControlDatabase(paths.controlDbFile);
    try {
      control.putIdempotency({
        idem_key: 'k-old',
        client_id: 'c_admin_daily',
        tool_name: 'capture',
        req_hash: 'h1',
        response_json: '{"status":"CAPTURED"}',
        created_at: '2026-10-01T00:00:00.000Z',
      });
      control.putIdempotency({
        idem_key: 'k-fresh',
        client_id: 'c_admin_daily',
        tool_name: 'capture',
        req_hash: 'h2',
        response_json: '{"status":"CAPTURED"}',
        created_at: '2026-12-10T00:00:00.000Z',
      });

      const pruned = control.pruneExpiredIdempotency('2026-11-14T00:00:00.000Z');
      expect(pruned).toBe(1);
      expect(control.getIdempotency('k-old', 'c_admin_daily')).toBeNull();
      expect(control.getIdempotency('k-fresh', 'c_admin_daily')?.req_hash).toBe('h2');

      for (let i = 1; i <= 5; i++) {
        const pid = `prop_res_${i}`;
        control.insertProposal({
          proposal_id: pid,
          proposer_user_id: 'u_admin',
          proposer_client_id: 'c_admin_daily',
          exception_type: 'HIGH_IMPORTANCE',
          target_entry_id: null,
          base_version: null,
          old_summary_line: null,
          new_summary_line: `summary ${i}`,
          source_line: 'src',
          payload_ref: '{}',
          arbiter_user_id: 'u_admin',
          created_at: `2026-12-0${i}T00:00:00.000Z`,
        });
        control.resolveProposalStatus(pid, 'APPROVED', `2026-12-0${i}T01:00:00.000Z`);
      }

      expect(control.listResolvedProposals(2).map((p) => p.proposal_id)).toEqual([
        'prop_res_5',
        'prop_res_4',
      ]);
      expect(control.listResolvedProposals()).toHaveLength(5);
    } finally {
      control.close();
    }
  });
});
import * as childProcess from 'node:child_process';
