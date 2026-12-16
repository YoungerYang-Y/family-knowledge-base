import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FkbCoreEngine, type AuthContext } from '@fkb/core';
import { VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import { ensureDataLayout } from '@fkb/storage';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createBackupSnapshot, handleBackupRequest, installBackupSignalHandler, prepareBackupDirectory } from './backup.js';
import { submitBackupRequest } from './cli/backup-request.js';
import { createProductionEngine } from './index.js';

const ctx: AuthContext = {
  user: { user_id: 'u_admin', display_name: 'Admin', role: 'admin', allowed_workspaces: ['coding'], l2_arbiter_user_id: 'u_admin' },
  client: { client_id: 'c_admin', user_id: 'u_admin', label: 'Daily', allowed_audiences: ['family'], workspace_whitelist: null, can_curate: false },
};
const requestId = 'ad446da1-0094-4355-8656-53f4265afafc';

describe('单进程在线备份快照', () => {
  let root: string;
  let engine: FkbCoreEngine;
  let restored: FkbCoreEngine | undefined;
  let vaultConfig: VaultConfigFile;
  beforeAll(async () => { vaultConfig = await VaultKeyring.initialize('backup-test-passphrase-2026'); });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'fkb-backup-'));
    const paths = ensureDataLayout(join(root, 'live'));
    writeFileSync(paths.vaultConfigFile, JSON.stringify(vaultConfig), { mode: 0o600 });
    engine = new FkbCoreEngine({ dataDir: paths.root, keyring: new VaultKeyring(vaultConfig) });
    engine.controlDb.upsertUser({
      user_id: 'u_admin',
      display_name: 'Admin',
      role: 'admin',
      allowed_workspaces_json: JSON.stringify(['coding']),
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      created_at: new Date().toISOString(),
    });
  });
  afterEach(() => {
    restored?.close();
    restored = undefined;
    engine.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('快照后继续追加不改变备份；恢复回放原请求不增加流水', async () => {
    const input = { content: '备份前的流水', domain: 'home', kind: 'note' as const, audience: 'family' as const, idempotency_key: 'before-snapshot' };
    const response = await engine.capture(ctx, input);
    const snapshot = createBackupSnapshot(engine, requestId);
    const snapshotFiles = new Map(readdirSync(join(snapshot, 'streams/captures')).map((name) => {
      const path = join(snapshot, 'streams/captures', name);
      return [path, readFileSync(path)] as const;
    }));

    await engine.capture(ctx, { ...input, content: '备份后的新流水', idempotency_key: 'after-snapshot' });
    expect(engine.captureStore.readAllActiveCaptures()).toHaveLength(2);
    for (const [path, bytes] of snapshotFiles) expect(readFileSync(path)).toEqual(bytes);
    expect(existsSync(join(snapshot, 'state/index.sqlite'))).toBe(false);
    expect(existsSync(join(snapshot, 'state/control.sqlite-wal'))).toBe(false);
    expect(statSync(join(snapshot, 'config/idempotency.key')).mode & 0o777).toBe(0o600);

    const restoreDir = join(root, 'restored');
    cpSync(snapshot, restoreDir, { recursive: true });
    renameSync(join(restoreDir, 'state/control.snapshot.sqlite'), join(restoreDir, 'state/control.sqlite'));
    restored = createProductionEngine(restoreDir);
    expect(await restored.capture(ctx, input)).toEqual(response);
    await expect(restored.capture(ctx, { ...input, content: '篡改原请求' })).rejects.toThrow(/different payload/);
    expect(restored.captureStore.readAllActiveCaptures()).toHaveLength(1);
    expect(restored.controlDb.getIdempotency('after-snapshot', ctx.client.client_id)).toBeNull();
  });

  it('处理本次随机请求后发布完成标记；重复信号不重复创建快照', () => {
    const dir = prepareBackupDirectory(engine);
    writeFileSync(join(dir, 'request'), `${requestId}\n`, { mode: 0o600 });
    expect(handleBackupRequest(engine)).toBe(true);
    expect(readFileSync(join(dir, `complete-${requestId}`), 'utf8')).toBe(`${requestId}\n`);
    expect(readFileSync(join(dir, 'ready/.request-id'), 'utf8')).toBe(`${requestId}\n`);
    expect(handleBackupRequest(engine)).toBe(false);
  });

  it.each(['pending', 'symlink'] as const)('%s 时拒绝并标记失败，不发布半份快照', (scenario) => {
    const dir = prepareBackupDirectory(engine);
    if (scenario === 'pending') writeFileSync(join(engine.paths.stateDir, 'archive-pending.json'), '{}');
    else symlinkSync(engine.paths.vaultConfigFile, join(engine.paths.configDir, 'unsafe-link'));
    writeFileSync(join(dir, 'request'), `${requestId}\n`, { mode: 0o600 });
    expect(handleBackupRequest(engine)).toBe(true);
    expect(readFileSync(join(dir, `failed-${requestId}`), 'utf8')).toBe(`${requestId}\n`);
    expect(existsSync(join(dir, 'ready'))).toBe(false);
    expect(readdirSync(dir).filter((name) => name.startsWith('.staging'))).toEqual([]);
    expect(existsSync(join(dir, `complete-${requestId}`))).toBe(false);
  });

  it('路径载荷、符号链接请求和未释放的旧快照均不能覆盖现有备份', () => {
    expect(() => createBackupSnapshot(engine, '../escape')).toThrow(/Invalid/);
    const dir = prepareBackupDirectory(engine);
    symlinkSync(engine.paths.vaultConfigFile, join(dir, 'request'));
    expect(() => handleBackupRequest(engine)).toThrow();
    rmSync(join(dir, 'request'));
    const ready = createBackupSnapshot(engine, requestId);
    const bytes = readFileSync(join(ready, 'state/control.snapshot.sqlite'));
    expect(() => createBackupSnapshot(engine, 'bd446da1-0094-4355-8656-53f4265afafc')).toThrow(/Previous/);
    expect(readFileSync(join(ready, 'state/control.snapshot.sqlite'))).toEqual(bytes);
  });

  it('安装信号处理器后发布本进程协议标记，撤销处理器时删除标记；遗留 .protocol-1 不阻塞启动', () => {
    const dir = prepareBackupDirectory(engine);
    writeFileSync(join(dir, '.protocol-1'), 'v1 1 99999\n', { mode: 0o600 });
    writeFileSync(join(dir, '.protocol-stale-uuid'), 'v1 1 88888\n', { mode: 0o600 });
    const remove = installBackupSignalHandler(engine);
    const protocol = join(engine.paths.stateDir, 'backup/protocol');
    try {
      expect(readFileSync(protocol, 'utf8')).toMatch(new RegExp(`^v1 ${process.pid} [0-9]+\\n$`));
    } finally {
      remove();
    }
    expect(existsSync(protocol)).toBe(false);
  });

  it('v1.7 容器侧 backup-request CLI：校验 UUID/权限/PID 1 启动时间，原子发布 request 并投递 SIGUSR2', () => {
    const dir = prepareBackupDirectory(engine);
    const fakeProc = join(root, 'fake-proc');
    mkdirSync(join(fakeProc, '1'), { recursive: true });
    // Linux /proc/<pid>/stat 中 ") " 之后状态位在索引 0，进程启动时间（starttime）位于索引 19（0 起始）
    const fields = Array.from({ length: 22 }, (_, i) => (i === 18 ? '424242' : '0')).join(' ');
    writeFileSync(join(fakeProc, '1', 'stat'), `1 (node) S ${fields}\n`);
    writeFileSync(join(dir, 'protocol'), 'v1 1 424242\n', { mode: 0o600 });
    // 遗留的临时协议文件必须被忽略
    writeFileSync(join(dir, '.protocol-1'), 'v1 1 111111\n', { mode: 0o600 });

    const signals: Array<{ pid: number; sig: NodeJS.Signals | 0 }> = [];
    const signalFn = (pid: number, sig: NodeJS.Signals | 0) => {
      signals.push({ pid, sig });
    };

    const res = submitBackupRequest({
      dataDir: engine.paths.root,
      requestId,
      targetPid: 1,
      procRoot: fakeProc,
      signalFn,
    });
    expect(res).toEqual({ requestId, targetPid: 1, startTime: '424242' });
    expect(readFileSync(join(dir, 'request'), 'utf8')).toBe(`${requestId}\n`);
    expect(signals).toEqual([
      { pid: 1, sig: 0 },
      { pid: 1, sig: 'SIGUSR2' },
    ]);

    // 已有待处理 request 时拒绝重复提交
    expect(() =>
      submitBackupRequest({
        dataDir: engine.paths.root,
        requestId: 'bd446da1-0094-4355-8656-53f4265afafc',
        targetPid: 1,
        procRoot: fakeProc,
        signalFn,
      }),
    ).toThrow(/ERR_BACKUP_REQUEST_IN_FLIGHT/);

    // 非法 UUID、启动时间不匹配、过宽权限及已存在 ready/ 均拒绝
    rmSync(join(dir, 'request'));
    expect(() =>
      submitBackupRequest({
        dataDir: engine.paths.root,
        requestId: 'NOT-A-UUID',
        targetPid: 1,
        procRoot: fakeProc,
        signalFn,
      }),
    ).toThrow(/ERR_INVALID_REQUEST_ID/);

    writeFileSync(join(dir, 'protocol'), 'v1 1 999999\n', { mode: 0o600 });
    expect(() =>
      submitBackupRequest({
        dataDir: engine.paths.root,
        requestId,
        targetPid: 1,
        procRoot: fakeProc,
        signalFn,
      }),
    ).toThrow(/ERR_BACKUP_PROTOCOL_MISMATCH/);

    writeFileSync(join(dir, 'protocol'), 'v1 1 424242\n', { mode: 0o600 });
    chmodSync(dir, 0o755);
    expect(() =>
      submitBackupRequest({
        dataDir: engine.paths.root,
        requestId,
        targetPid: 1,
        procRoot: fakeProc,
        signalFn,
      }),
    ).toThrow(/ERR_UNSAFE_BACKUP_DIR/);
    chmodSync(dir, 0o700);

    mkdirSync(join(dir, 'ready'), { mode: 0o700 });
    expect(() =>
      submitBackupRequest({
        dataDir: engine.paths.root,
        requestId,
        targetPid: 1,
        procRoot: fakeProc,
        signalFn,
      }),
    ).toThrow(/ERR_BACKUP_READY_EXISTS/);
  });
});
