import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FkbCoreEngine, type AuthContext } from '@fkb/core';
import { VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import type { EntryFrontmatter } from '@fkb/schema';
import { ControlDatabase, ensureDataLayout, IndexDatabase, rebuildIndex, serializeEntryMarkdown } from '@fkb/storage';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runReconcileCli } from './cli/reconcile.js';
import { createProductionEngine } from './index.js';
import { runMaintenancePatrol } from './patrol.js';

const ctx: AuthContext = {
  user: {
    user_id: 'u_admin', display_name: 'Admin', role: 'admin',
    allowed_workspaces: ['coding'], l2_arbiter_user_id: 'u_admin',
  },
  client: {
    client_id: 'c_admin_daily', user_id: 'u_admin', label: 'Daily',
    allowed_audiences: ['private', 'family', 'workspace'],
    workspace_whitelist: null, can_curate: false,
  },
};
const captureId = '01J00000000000000000000901';
const entry: EntryFrontmatter = {
  id: '01J00000000000000000000902', version: 1, stage: 'archived',
  sensitivity: 'L1', importance: 'routine', audience: 'family',
  created_by: 'u_admin', updated_by: 'u_admin', type: 'fact',
  is_calibration: false, is_redline: false, domain: 'home', scope: 'global',
  recorded_at: '2025-10-05T10:00:00+08:00', valid_from: '2025-10-05T10:00:00+08:00',
  source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [] },
  confidence: 'verified', aliases: [], relations: [], attachments: [], stub_title: '恢复归档',
};
const now = new Date('2026-12-14T10:00:00+08:00');

describe('生产启动与离线恢复回归', () => {
  let sandboxDir: string;
  let vaultConfig: VaultConfigFile;
  let engine: FkbCoreEngine | undefined;
  let restoredDir: string | undefined;

  beforeAll(async () => {
    vaultConfig = await VaultKeyring.initialize('recovery-test-passphrase-2026');
  });
  beforeEach(() => {
    sandboxDir = mkdtempSync(join(tmpdir(), 'fkb-recovery-'));
    const paths = ensureDataLayout(sandboxDir);
    writeFileSync(paths.vaultConfigFile, JSON.stringify(vaultConfig), { mode: 0o600 });
    engine = new FkbCoreEngine({ dataDir: sandboxDir, keyring: new VaultKeyring(vaultConfig) });
    engine.controlDb.upsertUser({
      user_id: 'u_admin',
      display_name: 'Admin',
      role: 'admin',
      allowed_workspaces_json: JSON.stringify(['coding']),
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      created_at: now.toISOString(),
    });
  });
  afterEach(() => {
    engine?.close();
    engine?.keyring.lock();
    rmSync(sandboxDir, { recursive: true, force: true });
    if (restoredDir) rmSync(restoredDir, { recursive: true, force: true });
    restoredDir = undefined;
  });

  function stopEngine(): void {
    engine!.close();
    engine!.keyring.lock();
    engine = undefined;
  }

  function appendCapture(): void {
    engine!.captureStore.appendCapture({
      id: captureId, recorded_at: entry.recorded_at, user_id: 'u_admin',
      client_id: 'c_admin_daily', audience: 'family', domain: 'home',
      kind: 'note', content: '未整理流水正文',
    });
  }

  it('Git HEAD 未变但索引缺失时，生产启动恢复归档和未整理流水', async () => {
    const sha = engine!.gitRepo.commitEntry(entry, '归档正文', {
      message: '恢复测试归档', actorUserId: 'u_admin', actorClientId: 'c_admin_daily',
    });
    engine!.indexDb.upsertEntry(entry, '归档正文', sha);
    engine!.controlDb.setState('last_reconciled_git_head', sha);
    appendCapture();
    const indexFile = engine!.paths.indexDbFile;
    stopEngine();
    rmSync(indexFile);

    engine = createProductionEngine(sandboxDir);
    expect(engine.indexDb.getEntryMeta(entry.id)?.body_plain).toBe('归档正文');
    expect(engine.search(ctx, {
      query: '未整理流水正文', include_recent_captures: true, unconsolidated_only: true, limit: 10,
    }).results).toEqual([expect.objectContaining({ id: captureId, snippet: expect.stringContaining('未整理流水正文') })]);
    const patrol = await runMaintenancePatrol(engine, undefined, now);
    expect(patrol.compactedMonths).toEqual([]);
    expect(engine.captureStore.readMonth('2025-10')[0]?.content).toBe('未整理流水正文');
  });

  it.each(['无 Git 提交', '索引部分缺行'])('%s 时生产启动也恢复未整理流水', async (scenario) => {
    if (scenario === '索引部分缺行') {
      const sha = engine!.gitRepo.commitEntry(entry, '已有归档正文', {
        message: '恢复测试归档', actorUserId: 'u_admin', actorClientId: 'c_admin_daily',
      });
      engine!.indexDb.upsertEntry(entry, '已有归档正文', sha);
      engine!.controlDb.setState('last_reconciled_git_head', sha);
    }
    appendCapture();
    const indexFile = engine!.paths.indexDbFile;
    stopEngine();
    if (scenario === '无 Git 提交') rmSync(indexFile);

    engine = createProductionEngine(sandboxDir);
    expect(engine.indexDb.listRecentCaptures(true)).toEqual([
      expect.objectContaining({ id: captureId, content_l1: '未整理流水正文', consolidated: 0 }),
    ]);
    expect((await runMaintenancePatrol(engine, undefined, now)).compactedMonths).toEqual([]);
    expect(engine.captureStore.readMonth('2025-10')).toHaveLength(1);
  });

  it('压实逐条确认索引；缺行保留原分片并告警，未整理保留，全部已整理才压实', async () => {
    appendCapture();
    const secondId = '01J00000000000000000000903';
    engine!.captureStore.appendCapture({
      ...engine!.captureStore.readMonth('2025-10')[0]!, id: secondId, content: '另一条流水',
    });
    engine!.indexDb.upsertCaptureRecent({
      id: captureId, user_id: 'u_admin', client_id: 'c_admin_daily', audience: 'family',
      owner_id: null, domain: 'home', kind: 'note', content_l1: '未整理流水正文',
      recorded_at: entry.recorded_at, consolidated: 1,
    });
    const sourceFile = join(engine!.paths.capturesDir, 'captures-2025-10.jsonl');
    const original = readFileSync(sourceFile);
    const sent: string[] = [];
    const blocked = await runMaintenancePatrol(engine!, {
      async send(event) { sent.push(event.code); },
    }, now);
    expect(blocked.compactedMonths).toEqual([]);
    expect(blocked.alerts).toEqual([expect.objectContaining({ code: 'CAPTURE_COMPACTION_BLOCKED' })]);
    expect(sent).toEqual(['CAPTURE_COMPACTION_BLOCKED']);
    expect(readFileSync(sourceFile)).toEqual(original);
    expect(engine!.captureStore.readTombstones('2025-10')).toEqual([]);
    const audit = readFileSync(join(engine!.paths.auditDir, 'audit-2026-12.jsonl'), 'utf8');
    expect(audit).toContain('"action":"CAPTURE_COMPACTION_BLOCKED"');
    expect(audit).not.toContain('未整理流水正文');

    engine!.indexDb.upsertCaptureRecent({
      id: secondId, user_id: 'u_admin', client_id: 'c_admin_daily', audience: 'family',
      owner_id: null, domain: 'home', kind: 'note', content_l1: '另一条流水',
      recorded_at: entry.recorded_at, consolidated: 0,
    });
    expect((await runMaintenancePatrol(engine!, undefined, now)).compactedMonths).toEqual([]);
    expect(readFileSync(sourceFile)).toEqual(original);
    engine!.indexDb.markCapturesConsolidated([secondId]);
    expect((await runMaintenancePatrol(engine!, undefined, now)).compactedMonths).toEqual(['2025-10']);
    expect(existsSync(sourceFile)).toBe(false);
    expect(engine!.captureStore.readTombstones('2025-10').map((record) => record.capture_id))
      .toEqual([captureId, secondId]);
    expect(engine!.indexDb.listRecentCaptures()).toEqual([]);
  });

  it.each(['private', 'workspace', 'workspace-domain'] as const)('重建遇到跨 %s 路径的重复 ID 时报告冲突并保留原索引', (scenario) => {
    const originalEntry: EntryFrontmatter = scenario === 'workspace-domain'
      ? { ...entry, audience: 'workspace', domain: 'coding' }
      : entry;
    const sha = engine!.gitRepo.commitEntry(originalEntry, '可用归档正文', {
      message: '重复ID恢复测试', actorUserId: 'u_admin', actorClientId: 'c_admin_daily',
    });
    engine!.indexDb.upsertEntry(originalEntry, '可用归档正文', sha);
    engine!.controlDb.setState('last_reconciled_git_head', 'original-checkpoint');
    const paths = engine!.paths;
    // 直接构造历史遗留坏库，绕过在线写入的空间迁移保护。
    const audience = scenario === 'private' ? 'private' : 'workspace';
    const duplicateDomain = scenario === 'workspace-domain' ? 'home' : 'coding';
    const duplicateDir = join(paths.repoEntriesDir, audience, audience === 'private' ? 'u_admin' : duplicateDomain);
    mkdirSync(duplicateDir, { recursive: true });
    writeFileSync(join(duplicateDir, `${entry.id}.md`), serializeEntryMarkdown({
      ...entry, audience, owner_id: audience === 'private' ? 'u_admin' : undefined,
      domain: audience === 'workspace' ? duplicateDomain : 'home', version: 2,
    }, '重复旧路径正文'));
    stopEngine();
    const originalIndex = readFileSync(paths.indexDbFile);

    expect(() => rebuildIndex(sandboxDir)).toThrow(/ERR_DUPLICATE_ENTRY_ID/);
    expect(readFileSync(paths.indexDbFile)).toEqual(originalIndex);
    expect(readdirSync(paths.stateDir).filter((name) => name.includes('.rebuilding.'))).toEqual([]);
    const index = new IndexDatabase(paths.indexDbFile);
    const control = new ControlDatabase(paths.controlDbFile);
    try {
      expect(index.getEntryMeta(entry.id)).toMatchObject({
        version: 1, body_plain: '可用归档正文', audience: originalEntry.audience, domain: originalEntry.domain,
      });
      expect(control.getState('last_reconciled_git_head')).toBe('original-checkpoint');
    } finally {
      index.close();
      control.close();
    }
  });

  it('默认生产密钥在重启与备份恢复后回放原响应，变更载荷仍冲突且流水仅一条', async () => {
    stopEngine();
    engine = createProductionEngine(sandboxDir);
    const keyFile = join(engine.paths.configDir, 'idempotency.key');
    const key = readFileSync(keyFile, 'utf8');
    expect(key.trim()).toMatch(/^[a-f0-9]{64}$/);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    const input = {
      content: '服务重启后应回放原流水', domain: 'home', kind: 'note' as const,
      audience: 'family' as const, idempotency_key: 'production-restart-replay',
    };
    const original = await engine.capture(ctx, input);
    const originalHash = engine.controlDb.getIdempotency(input.idempotency_key, ctx.client.client_id)!.req_hash;
    stopEngine();

    engine = createProductionEngine(sandboxDir);
    expect(await engine.capture(ctx, input)).toEqual(original);
    await expect(engine.capture(ctx, { ...input, content: '另一个载荷' })).rejects.toThrow(/ERR_IDEMPOTENCY_CONFLICT|different payload/);
    expect(engine.captureStore.readAllActiveCaptures()).toHaveLength(1);
    stopEngine();

    restoredDir = mkdtempSync(join(tmpdir(), 'fkb-restored-'));
    cpSync(sandboxDir, restoredDir, { recursive: true });
    rmSync(join(restoredDir, 'state', 'index.sqlite'));
    engine = createProductionEngine(restoredDir);
    expect(await engine.capture(ctx, input)).toEqual(original);
    await expect(engine.capture(ctx, { ...input, content: '恢复后的其他载荷' })).rejects.toThrow(/ERR_IDEMPOTENCY_CONFLICT|different payload/);
    expect(engine.captureStore.readAllActiveCaptures()).toHaveLength(1);
    expect(engine.controlDb.getIdempotency(input.idempotency_key, ctx.client.client_id)!.req_hash).toBe(originalHash);
    expect(readFileSync(join(engine.paths.configDir, 'idempotency.key'), 'utf8')).toBe(key);
  });

  it('已有幂等记录但密钥丢失时拒绝生产启动，提供原环境密钥后恢复回放', async () => {
    stopEngine();
    const originalKey = 'legacy-explicit-hmac-key-kept-verbatim';
    engine = createProductionEngine(sandboxDir, originalKey);
    const input = {
      content: '原环境密钥的恢复回放', domain: 'home', kind: 'note' as const,
      audience: 'family' as const, idempotency_key: 'legacy-key-replay',
    };
    const original = await engine.capture(ctx, input);
    const keyFile = join(engine.paths.configDir, 'idempotency.key');
    stopEngine();
    rmSync(keyFile, { force: true });

    expect(() => createProductionEngine(sandboxDir)).toThrow(/ERR_IDEMPOTENCY_KEY_MISSING/);
    expect(existsSync(keyFile)).toBe(false);
    expect(() => createProductionEngine(sandboxDir, 'replacement-key')).toThrow(/ERR_IDEMPOTENCY_KEY_MISMATCH/);
    engine = createProductionEngine(sandboxDir, originalKey);
    expect(await engine.capture(ctx, input)).toEqual(original);
    expect(engine.captureStore.readAllActiveCaptures()).toHaveLength(1);
  });

  it('v1.7 只读预检：缺目录、空控制库、错误属主、过宽权限或缺真源目录时启动与离线重建均在写入前失败且不补建', () => {
    // 1. 缺失根目录
    const missingRoot = join(sandboxDir, 'does-not-exist');
    expect(() => createProductionEngine(missingRoot)).toThrow(/ERR_PREFLIGHT_MISSING_DATA/);
    expect(() => runReconcileCli(['--rebuild-index', '--data-dir', missingRoot])).toThrow(/ERR_PREFLIGHT_MISSING_DATA/);
    expect(existsSync(missingRoot)).toBe(false);

    // 2. 属主 UID 不匹配
    const paths = engine!.paths;
    stopEngine();
    const wrongUid = (process.getuid?.() ?? 0) + 12345;
    expect(() => createProductionEngine(sandboxDir, undefined, { expectedUid: wrongUid })).toThrow(
      /ERR_PREFLIGHT_BAD_OWNER/,
    );

    // 3. vault.json 权限过宽 (0644)
    chmodSync(paths.vaultConfigFile, 0o644);
    expect(() => createProductionEngine(sandboxDir)).toThrow(/ERR_PREFLIGHT_UNSAFE_MODE/);
    expect(() => runReconcileCli(['--rebuild-index', '--data-dir', sandboxDir])).toThrow(/ERR_PREFLIGHT_UNSAFE_MODE/);
    chmodSync(paths.vaultConfigFile, 0o600);

    // 4. 空控制库（users 为空）
    const emptyUsersDir = mkdtempSync(join(tmpdir(), 'fkb-empty-users-'));
    try {
      cpSync(sandboxDir, emptyUsersDir, { recursive: true });
      const db = new ControlDatabase(join(emptyUsersDir, 'state', 'control.sqlite'));
      db.db.exec('DELETE FROM users');
      db.close();
      expect(() => createProductionEngine(emptyUsersDir)).toThrow(/ERR_PREFLIGHT_CONTROL_DB_EMPTY/);
      expect(() => runReconcileCli(['--rebuild-index', '--data-dir', emptyUsersDir])).toThrow(
        /ERR_PREFLIGHT_CONTROL_DB_EMPTY/,
      );
    } finally {
      rmSync(emptyUsersDir, { recursive: true, force: true });
    }

    // 5. 缺少 control.sqlite / repo/.git / vault_l2 时拒绝且不补建
    for (const relTarget of ['state/control.sqlite', 'repo/.git', 'vault_l2']) {
      const brokenDir = mkdtempSync(join(tmpdir(), 'fkb-broken-'));
      try {
        cpSync(sandboxDir, brokenDir, { recursive: true });
        rmSync(join(brokenDir, relTarget), { recursive: true, force: true });
        expect(() => createProductionEngine(brokenDir)).toThrow(/ERR_PREFLIGHT_MISSING_DATA/);
        expect(() => runReconcileCli(['--rebuild-index', '--data-dir', brokenDir])).toThrow(
          /ERR_PREFLIGHT_MISSING_DATA/,
        );
        expect(existsSync(join(brokenDir, relTarget))).toBe(false);
      } finally {
        rmSync(brokenDir, { recursive: true, force: true });
      }
    }
  });

  it('v1.7 幂等密钥分支：非法格式报 INVALID；无历史或无校验值不误报 MISMATCH；reconcile 不生成密钥', async () => {
    const keyFile = join(engine!.paths.configDir, 'idempotency.key');
    const paths = engine!.paths;
    stopEngine();

    // 离线 reconcile 不生成 config/idempotency.key，也不写 idempotency_key_check
    rmSync(keyFile, { force: true });
    const resetCheckDb = new ControlDatabase(paths.controlDbFile);
    resetCheckDb.db.exec("DELETE FROM system_state WHERE key = 'idempotency_key_check'");
    resetCheckDb.close();
    runReconcileCli(['--rebuild-index', '--data-dir', sandboxDir]);
    expect(existsSync(keyFile)).toBe(false);
    const roControl = new ControlDatabase(paths.controlDbFile);
    expect(roControl.getState('idempotency_key_check')).toBeNull();
    roControl.close();

    // 空白环境变量或非法格式密钥文件报 ERR_IDEMPOTENCY_KEY_INVALID
    expect(() => createProductionEngine(sandboxDir, '   ')).toThrow(/ERR_IDEMPOTENCY_KEY_INVALID/);
    writeFileSync(keyFile, 'not-a-64-hex-key\n', { mode: 0o600 });
    expect(() => createProductionEngine(sandboxDir)).toThrow(/ERR_IDEMPOTENCY_KEY_INVALID/);
    rmSync(keyFile, { force: true });

    // 有历史记录但缺少 idempotency_key_check（模拟旧库迁移）：预检不因缺校验值误报 MISMATCH
    engine = createProductionEngine(sandboxDir, 'old-legacy-key-alpha');
    await engine.capture(ctx, {
      content: '旧库无 check 记录',
      domain: 'home',
      kind: 'note',
      audience: 'family',
      idempotency_key: 'no-check-legacy',
    });
    engine.controlDb.db.exec("DELETE FROM system_state WHERE key = 'idempotency_key_check'");
    stopEngine();
    expect(() => createProductionEngine(sandboxDir, 'different-key-when-no-check')).not.toThrow();

    // 清空历史记录后，即使更换环境密钥也不误报 MISMATCH
    const db = new ControlDatabase(paths.controlDbFile);
    db.db.exec('DELETE FROM idempotency_store');
    db.close();
    engine = createProductionEngine(sandboxDir, 'fresh-key-with-empty-history');
    expect(engine.controlDb.getState('idempotency_key_check')).toBeTruthy();
  });

  it('v1.7 离线索引重建保持 control.sqlite 业务表完全不变，仅更新 last_reconciled_git_head', async () => {
    const sha = engine!.gitRepo.commitEntry(entry, '重建对比正文', {
      message: 'reconcile invariance',
      actorUserId: 'u_admin',
      actorClientId: 'c_admin_daily',
    });
    await engine!.capture(ctx, {
      content: '幂等与流水保留校验',
      domain: 'home',
      kind: 'note',
      audience: 'family',
      idempotency_key: 'reconcile-keep-idem',
    });
    const paths = engine!.paths;
    const dumpControl = () => {
      const db = new ControlDatabase(paths.controlDbFile);
      try {
        return {
          users: db.db.prepare('SELECT * FROM users ORDER BY user_id').all(),
          creds: db.db.prepare('SELECT * FROM client_credentials ORDER BY client_id').all(),
          proposals: db.db.prepare('SELECT * FROM proposals_queue ORDER BY proposal_id').all(),
          tickets: db.db.prepare('SELECT * FROM access_tickets ORDER BY ticket_id').all(),
          idem: db.db.prepare('SELECT * FROM idempotency_store ORDER BY idem_key, client_id').all(),
          batches: db.db.prepare('SELECT * FROM auto_commit_batches ORDER BY batch_id').all(),
          otherState: db.db
            .prepare("SELECT key, value, updated_at FROM system_state WHERE key != 'last_reconciled_git_head' ORDER BY key")
            .all(),
          head: db.getState('last_reconciled_git_head'),
        };
      } finally {
        db.close();
      }
    };

    stopEngine();
    const before = dumpControl();
    rmSync(paths.indexDbFile, { force: true });

    runReconcileCli(['--rebuild-index', '--data-dir', sandboxDir]);
    const after = dumpControl();

    expect(after.users).toEqual(before.users);
    expect(after.creds).toEqual(before.creds);
    expect(after.proposals).toEqual(before.proposals);
    expect(after.tickets).toEqual(before.tickets);
    expect(after.idem).toEqual(before.idem);
    expect(after.batches).toEqual(before.batches);
    expect(after.otherState).toEqual(before.otherState);
    expect(after.head).toBe(sha);
  });
});
