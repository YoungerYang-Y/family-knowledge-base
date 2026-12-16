import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REQUEST_ID_REGEX = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const PROTOCOL_REGEX = /^v1 ([0-9]+) ([0-9]+)$/;

export interface BackupRequestCliOptions {
  dataDir: string;
  requestId: string;
  targetPid?: number;
  procRoot?: string;
  signalFn?: (pid: number, signal: NodeJS.Signals | 0) => void;
}

function assertOwnedDirectory(dirPath: string, requireMode700 = false): void {
  const stat = lstatSync(dirPath);
  const uid = process.getuid?.();
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`ERR_UNSAFE_BACKUP_DIR: not a real directory (${dirPath})`);
  }
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error(`ERR_UNSAFE_BACKUP_DIR: owner mismatch (${dirPath})`);
  }
  if (requireMode700 && (stat.mode & 0o077) !== 0) {
    throw new Error(`ERR_UNSAFE_BACKUP_DIR: mode must be 0700 (${dirPath})`);
  }
}

export function readProcStartTime(pid: number, procRoot = '/proc'): string {
  const raw = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8');
  const startTime = raw.slice(raw.lastIndexOf(')') + 2).split(' ')[19];
  if (!startTime || !/^[0-9]+$/.test(startTime)) {
    throw new Error(`ERR_BACKUP_PROC_STAT: cannot parse starttime for PID ${pid}`);
  }
  return startTime;
}

/**
 * 容器侧备份触发命令（v1.7 §3）：
 * 由宿主机备份调度器经 docker exec 以应用用户身份调用。
 * 绝不打开 SQLite 或修改业务数据；校验 UUID、目录属主与 0700 权限、
 * 核对 protocol 文件与容器 PID 1 启动时间后，原子发布 request 并发送 SIGUSR2。
 */
export function submitBackupRequest(opts: BackupRequestCliOptions): {
  requestId: string;
  targetPid: number;
  startTime: string;
} {
  const requestId = opts.requestId.trim();
  if (!REQUEST_ID_REGEX.test(requestId)) {
    throw new Error('ERR_INVALID_REQUEST_ID: backup request ID must be a lowercase UUID');
  }
  const targetPid = opts.targetPid ?? 1;
  if (!Number.isInteger(targetPid) || targetPid < 1) {
    throw new Error('ERR_INVALID_TARGET_PID: target PID must be a positive integer');
  }
  const signalFn = opts.signalFn ?? ((pid: number, sig: NodeJS.Signals | 0) => process.kill(pid, sig));

  const root = resolve(opts.dataDir);
  const stateDir = join(root, 'state');
  const backupDir = join(stateDir, 'backup');

  assertOwnedDirectory(root);
  assertOwnedDirectory(stateDir);
  if (!existsSync(backupDir)) {
    mkdirSync(backupDir, { mode: 0o700 });
  }
  assertOwnedDirectory(backupDir, true);

  if (existsSync(join(backupDir, 'ready'))) {
    throw new Error('ERR_BACKUP_READY_EXISTS: previous snapshot ready/ has not been released');
  }
  if (existsSync(join(backupDir, 'request'))) {
    throw new Error('ERR_BACKUP_REQUEST_IN_FLIGHT: another backup request is already pending');
  }

  // 核验目标进程存活并与 state/backup/protocol 中的 PID 和启动时间一致
  signalFn(targetPid, 0);
  const protocolPath = join(backupDir, 'protocol');
  const fd = openSync(protocolPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  let protocolText: string;
  try {
    const stat = fstatSync(fd);
    const uid = process.getuid?.();
    if (
      !stat.isFile() ||
      (uid !== undefined && stat.uid !== uid) ||
      stat.size > 80 ||
      (stat.mode & 0o077) !== 0
    ) {
      throw new Error('ERR_BACKUP_PROTOCOL_UNSAFE: invalid protocol file metadata');
    }
    protocolText = readFileSync(fd, 'utf8').trim();
  } finally {
    closeSync(fd);
  }

  const match = PROTOCOL_REGEX.exec(protocolText);
  if (!match) {
    throw new Error('ERR_BACKUP_PROTOCOL_INVALID: malformed protocol file');
  }
  const protoPid = Number(match[1]);
  const protoStart = match[2]!;
  const actualStart = readProcStartTime(targetPid, opts.procRoot ?? '/proc');
  if (protoPid !== targetPid || protoStart !== actualStart) {
    throw new Error('ERR_BACKUP_PROTOCOL_MISMATCH: protocol does not match running server PID/starttime');
  }

  const tempPath = join(backupDir, `.request-${randomUUID()}`);
  const finalPath = join(backupDir, 'request');
  try {
    writeFileSync(tempPath, `${requestId}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(tempPath, finalPath);
  } catch (err) {
    rmSync(tempPath, { force: true });
    throw err;
  }

  signalFn(targetPid, 'SIGUSR2');
  return { requestId, targetPid, startTime: actualStart };
}

export function runBackupRequestCli(argv: string[]): void {
  let dataDir = process.env['FKB_DATA_DIR'] ?? '/var/lib/fkb';
  let targetPid = 1;
  let requestId = '';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i]!;
    } else if (arg === '--target-pid' && argv[i + 1]) {
      targetPid = Number(argv[++i]!);
    } else if (!arg.startsWith('-') && !requestId) {
      requestId = arg;
    }
  }

  if (!requestId) {
    throw new Error('Usage: fkb-backup-request <UUID> [--data-dir <path>] [--target-pid <pid>]');
  }

  const result = submitBackupRequest({ dataDir, requestId, targetPid });
  console.log(JSON.stringify({ status: 'SIGNALED', ...result }));
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1]!)).href;

if (isMainModule) {
  try {
    runBackupRequestCli(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
