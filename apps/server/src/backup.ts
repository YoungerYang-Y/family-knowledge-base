import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync,
  mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { FkbCoreEngine } from '@fkb/core';
import type { ServerLifecycleCoordinator } from './lifecycle.js';

const REQUEST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function prepareBackupDirectory(engine: FkbCoreEngine): string {
  const dir = join(engine.paths.stateDir, 'backup');
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('Unsafe backup directory');
  }
  return dir;
}

export function handleBackupRequest(engine: FkbCoreEngine): boolean {
  const dir = prepareBackupDirectory(engine);
  const request = join(dir, 'request');
  let fd: number;
  try {
    fd = openSync(request, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  let requestId: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || stat.size !== 37 || (stat.mode & 0o077) !== 0) {
      throw new Error('Unsafe backup request');
    }
    requestId = readFileSync(fd, 'utf8').trim();
    if (!REQUEST_ID.test(requestId)) throw new Error('Invalid backup request ID');
  } finally {
    closeSync(fd);
  }
  unlinkSync(request);
  let status = 'complete';
  try {
    createBackupSnapshot(engine, requestId);
  } catch {
    // 标记只包含关联 ID，不把磁盘内容、密钥或详细异常交给备份 helper。
    status = 'failed';
  }
  const marker = join(dir, `${status}-${requestId}`);
  const temporary = `${marker}.tmp`;
  writeFileSync(temporary, `${requestId}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(temporary, marker);
  return true;
}

export function installBackupSignalHandler(
  engine: FkbCoreEngine,
  lifecycle?: ServerLifecycleCoordinator,
): () => void {
  const dir = prepareBackupDirectory(engine);
  // Linux starttime 防止旧协议标记因 PID 回收而误匹配不支持此协议的进程。
  const processStat = readFileSync('/proc/self/stat', 'utf8');
  const startTime = processStat.slice(processStat.lastIndexOf(')') + 2).split(' ')[19];
  if (!startTime || !/^[0-9]+$/.test(startTime)) throw new Error('Cannot identify backup signal process');
  const handler = (): void => {
    if (lifecycle?.isDraining()) return;
    const run = () => {
      try {
        handleBackupRequest(engine);
      } catch {
        console.error('Backup snapshot request failed');
      }
    };
    if (lifecycle) {
      void lifecycle.trackTask(run);
    } else {
      run();
    }
  };
  process.on('SIGUSR2', handler);
  const protocol = join(dir, 'protocol');
  // v1.7 §3: 使用随机 UUID 临时文件名，避免 PID 1 容器崩溃重启后被遗留的 .protocol-1 阻塞。
  const temporary = join(dir, `.protocol-${randomUUID()}`);
  try {
    writeFileSync(temporary, `v1 ${process.pid} ${startTime}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, protocol);
  } catch (error) {
    rmSync(temporary, { force: true });
    process.off('SIGUSR2', handler);
    throw error;
  }
  return () => {
    process.off('SIGUSR2', handler);
    rmSync(protocol, { force: true });
  };
}

function copySnapshotTree(source: string, target: string): void {
  const stat = lstatSync(source);
  if (stat.isDirectory()) {
    mkdirSync(target, { mode: 0o700 });
    for (const name of readdirSync(source)) copySnapshotTree(join(source, name), join(target, name));
  } else if (stat.isFile()) {
    // FICLONE 不支持时自动退回独立复制，不能用会随活跃流水一起变化的硬链接。
    copyFileSync(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    chmodSync(target, 0o600);
  } else {
    throw new Error('Backup source contains a symbolic link or special file');
  }
}

/** 仅在服务进程的同步 tick 调用；不得与离线写入进程并行。 */
export function createBackupSnapshot(engine: FkbCoreEngine, requestId: string): string {
  if (!REQUEST_ID.test(requestId)) throw new Error('Invalid backup request ID');
  if (existsSync(join(engine.paths.stateDir, 'archive-pending.json'))) {
    throw new Error('Archive recovery is pending');
  }
  const dir = prepareBackupDirectory(engine);
  const staging = join(dir, `.staging-${requestId}`);
  const ready = join(dir, 'ready');
  if (existsSync(ready)) throw new Error('Previous backup snapshot has not been released');
  mkdirSync(staging, { mode: 0o700 });
  try {
    mkdirSync(join(staging, 'state'), { mode: 0o700 });
    engine.controlDb.db.prepare('VACUUM INTO ?').run(join(staging, 'state/control.snapshot.sqlite'));
    chmodSync(join(staging, 'state/control.snapshot.sqlite'), 0o600);
    for (const name of ['config', 'repo', 'vault_l2', 'cas', 'streams']) {
      copySnapshotTree(join(engine.paths.root, name), join(staging, name));
    }
    writeFileSync(join(staging, '.request-id'), `${requestId}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(staging, ready);
    return ready;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}
