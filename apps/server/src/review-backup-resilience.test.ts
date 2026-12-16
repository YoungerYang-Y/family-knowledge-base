import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FkbCoreEngine } from '@fkb/core';
import { VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import { ensureDataLayout } from '@fkb/storage';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { handleBackupRequest, prepareBackupDirectory } from './backup.js';
import { submitBackupRequest } from './cli/backup-request.js';
import { MFA_TEST_MASTER_PASS } from './test-auth-helper.js';

const BACKUP_SCRIPT_SRC = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../ops/systemd/fkb-backup.sh',
);
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

describe('v1.7 备份韧性、自定义挂载源与互斥/超时回归验收（06、12）', () => {
  let vaultConfig: VaultConfigFile;
  const dirsToClean: string[] = [];

  beforeAll(async () => {
    vaultConfig = await VaultKeyring.initialize(MFA_TEST_MASTER_PASS);
  });

  afterEach(() => {
    while (dirsToClean.length > 0) {
      rmSync(dirsToClean.pop()!, { recursive: true, force: true });
    }
  });

  function mkTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirsToClean.push(dir);
    return dir;
  }

  function makeRealHelperFixture(opts: {
    customSubdir: string;
    execBehavior: 'complete' | 'hang-never-complete' | 'slow-complete';
    maxAttempts?: number;
  }) {
    const root = mkTemp('fkb-bk-real-');
    const bin = join(root, 'bin');
    const customDataDir = join(root, opts.customSubdir);
    const backupDir = join(customDataDir, 'state/backup');
    const resticLog = join(root, 'restic.log');
    const modeEnv = join(root, 'backup-mode.env');
    const credEnv = join(root, 'restic-oss.env');
    const lockFile = join(root, 'backup.lock');
    mkdirSync(bin, { mode: 0o700 });
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });

    const exe = (name: string, body: string) =>
      writeFileSync(join(bin, name), `#!/bin/bash\nset -euo pipefail\n${body}\n`, { mode: 0o700 });

    // 根流程里 id -u 返回 0，子进程里 id -un 返回 fkb
    exe('id', 'if [[ "${1:-}" == "-un" ]]; then echo fkb; else echo 0; fi');
    exe('stat', 'if [[ "${2:-}" == "%U" ]]; then echo fkb; else exec /usr/bin/stat "$@"; fi');
    // 模拟 runuser：直接执行真实脚本子进程并继承 env -i 透传的 FKB_HOST_DATA_DIR，证明无硬编码 /var/lib/fkb
    exe(
      'runuser',
      `[[ -z "\u0024{RESTIC_PASSWORD+x}" && -z "\u0024{AWS_SECRET_ACCESS_KEY+x}" ]]
shift 3
exec env PATH=${quote(`${bin}:/usr/bin:/bin`)} FKB_HOST_DATA_DIR="\${FKB_HOST_DATA_DIR:-}" "$@"`,
    );
    exe(
      'restic',
      `if [[ "$*" == *"backup ."* ]]; then
  printf 'UPLOAD|%s|%s|%s\\n' "$PWD" "$(cat .request-id)" "$(cat payload.txt)" >> ${quote(resticLog)}
else
  printf 'FORGET|%s\\n' "$*" >> ${quote(resticLog)}
fi`,
    );
    exe(
      'docker',
      `case "$1" in
  ps) echo cid-real-01 ;;
  inspect) echo 'running|false|healthy|2026-12-16T00:00:00Z|1234' ;;
  exec)
    req_id="\${@: -1}"
    case ${quote(opts.execBehavior)} in
      hang-never-complete) exit 0 ;;
      slow-complete)
        sleep 0.6
        mkdir -p -m 700 ${quote(join(backupDir, 'ready'))}
        printf '%s\\n' "$req_id" > ${quote(join(backupDir, 'ready/.request-id'))}
        printf 'NEW_SNAPSHOT\\n' > ${quote(join(backupDir, 'ready/payload.txt'))}
        printf '%s\\n' "$req_id" > ${quote(backupDir)}/complete-"$req_id"
        ;;
      complete)
        mkdir -p -m 700 ${quote(join(backupDir, 'ready'))}
        printf '%s\\n' "$req_id" > ${quote(join(backupDir, 'ready/.request-id'))}
        printf 'NEW_SNAPSHOT\\n' > ${quote(join(backupDir, 'ready/payload.txt'))}
        printf '%s\\n' "$req_id" > ${quote(backupDir)}/complete-"$req_id"
        ;;
    esac
    ;;
esac`,
    );

    writeFileSync(
      credEnv,
      'AWS_ACCESS_KEY_ID=a\nAWS_SECRET_ACCESS_KEY=b\nRESTIC_PASSWORD=c\nOSS_REGION=r\nOSS_BUCKET=bk\n',
      { mode: 0o600 },
    );
    writeFileSync(
      modeEnv,
      [
        'FKB_BACKUP_MODE=compose',
        'FKB_COMPOSE_PROJECT=fkb',
        'FKB_COMPOSE_SERVICE=fkb',
        `FKB_HOST_DATA_DIR=${customDataDir}`,
        `FKB_BACKUP_POLL_MAX_ATTEMPTS=${opts.maxAttempts ?? 10}`,
        'FKB_BACKUP_POLL_INTERVAL_SEC=0',
      ].join('\n') + '\n',
      { mode: 0o600 },
    );

    // 不替换脚本中的 /var/lib/fkb，直接验证脚本与子进程均由 FKB_HOST_DATA_DIR 驱动到自定义挂载源
    const script = join(root, 'fkb-backup.sh');
    writeFileSync(
      script,
      readFileSync(BACKUP_SCRIPT_SRC, 'utf8')
        .replaceAll('/run/lock/fkb-backup.lock', lockFile)
        .replaceAll('/etc/fkb/restic-oss.env', credEnv)
        .replaceAll('/etc/fkb/backup-mode.env', modeEnv)
        .replaceAll('/usr/sbin/runuser', join(bin, 'runuser')),
    );
    return { root, bin, script, customDataDir, backupDir, resticLog };
  }

  it('12a. 模拟 PID 1 临时协议中断后重启发布新 protocol，再由 backup-request 触发完整快照', () => {
    const base = mkTemp('fkb-p2-pid1-');
    const pid1Dir = join(base, 'pid1-live');
    const pid1Paths = ensureDataLayout(pid1Dir);
    writeFileSync(pid1Paths.vaultConfigFile, JSON.stringify(vaultConfig), { mode: 0o600 });
    const pid1Engine = new FkbCoreEngine({ dataDir: pid1Dir, keyring: new VaultKeyring(vaultConfig) });
    try {
      const bdir = prepareBackupDirectory(pid1Engine);
      // 模拟上一轮 PID 1 写入临时协议后崩溃，未及原子发布 protocol
      writeFileSync(join(bdir, '.protocol-1'), 'v1 1 111111\n', { mode: 0o600 });
      writeFileSync(join(bdir, '.protocol-deadbeef'), 'v1 1 111111\n', { mode: 0o600 });

      // 模拟容器 PID 1 重启后发布新的正式 protocol（新 starttime）
      const fakeProc = join(base, 'fake-proc');
      mkdirSync(join(fakeProc, '1'), { recursive: true });
      const fields = Array.from({ length: 22 }, (_, i) => (i === 18 ? '777888' : '0')).join(' ');
      writeFileSync(join(fakeProc, '1/stat'), `1 (node) S ${fields}\n`);
      writeFileSync(join(bdir, 'protocol'), 'v1 1 777888\n', { mode: 0o600 });

      const reqId = '33333333-3333-3333-3333-333333333333';
      let sigDelivered = false;
      submitBackupRequest({
        dataDir: pid1Dir,
        requestId: reqId,
        targetPid: 1,
        procRoot: fakeProc,
        signalFn: (_pid, sig) => {
          if (sig === 'SIGUSR2') {
            sigDelivered = true;
            expect(handleBackupRequest(pid1Engine)).toBe(true);
          }
        },
      });
      expect(sigDelivered).toBe(true);
      expect(readFileSync(join(bdir, `complete-${reqId}`), 'utf8')).toBe(`${reqId}\n`);
      expect(readFileSync(join(bdir, 'ready/.request-id'), 'utf8')).toBe(`${reqId}\n`);
    } finally {
      pid1Engine.close();
    }
  });

  it('06 & 12b. 自定义宿主挂载源下回收遗留旧 ready/ 并用新 UUID 完整重试，Restic 仅上传新快照', () => {
    const fRetry = makeRealHelperFixture({ customSubdir: 'srv/fkb', execBehavior: 'complete' });
    const oldId = '11111111-1111-1111-1111-111111111111';
    mkdirSync(join(fRetry.backupDir, 'ready'), { mode: 0o700 });
    writeFileSync(join(fRetry.backupDir, 'ready/.request-id'), `${oldId}\n`, { mode: 0o600 });
    writeFileSync(join(fRetry.backupDir, 'ready/payload.txt'), 'OLD_STALE_SNAPSHOT\n', { mode: 0o600 });
    writeFileSync(join(fRetry.backupDir, `complete-${oldId}`), `${oldId}\n`, { mode: 0o600 });

    const retryRes = spawnSync('/bin/bash', [fRetry.script], {
      env: { PATH: `${fRetry.bin}:/usr/bin:/bin` },
      encoding: 'utf8',
    });
    expect(retryRes.status).toBe(0);
    const resticLines = readFileSync(fRetry.resticLog, 'utf8').trim().split('\n');
    expect(resticLines).toHaveLength(2);
    expect(resticLines[0]).toContain(`${fRetry.customDataDir}/state/backup/ready`);
    expect(resticLines[0]).toContain('|NEW_SNAPSHOT');
    expect(resticLines[0]).not.toContain(oldId);
    expect(resticLines[0]).not.toContain('OLD_STALE_SNAPSHOT');
    expect(existsSync(join(fRetry.backupDir, 'ready'))).toBe(false);
    expect(existsSync(join(fRetry.backupDir, 'last-success'))).toBe(true);
  });

  it('12c. 并发 flock 互斥仅允许持锁任务执行，轮询超时非零退出且不更新成功标记', async () => {
    const fLock = makeRealHelperFixture({ customSubdir: 'srv/fkb-lock', execBehavior: 'slow-complete' });
    const runAsync = () =>
      new Promise<{ code: number | null; stderr: string }>((resolvePromise) => {
        const child = spawn('/bin/bash', [fLock.script], {
          env: { PATH: `${fLock.bin}:/usr/bin:/bin` },
        });
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('close', (code) => resolvePromise({ code, stderr }));
      });
    const firstRun = runAsync();
    await new Promise((r) => setTimeout(r, 150));
    const secondRun = await runAsync();
    const firstDone = await firstRun;
    expect(firstDone.code).toBe(0);
    expect(secondRun.code).toBe(1);
    expect(secondRun.stderr).toContain('Another backup is running');
    expect(readFileSync(fLock.resticLog, 'utf8').trim().split('\n')).toHaveLength(2);

    const fTimeout = makeRealHelperFixture({
      customSubdir: 'srv/fkb-timeout',
      execBehavior: 'hang-never-complete',
      maxAttempts: 2,
    });
    const toRes = spawnSync('/bin/bash', [fTimeout.script], {
      env: { PATH: `${fTimeout.bin}:/usr/bin:/bin` },
      encoding: 'utf8',
    });
    expect(toRes.status).toBe(1);
    expect(toRes.stderr).toContain('Backup snapshot timed out');
    expect(existsSync(fTimeout.resticLog)).toBe(false);
    expect(existsSync(join(fTimeout.backupDir, 'last-success'))).toBe(false);
  });
});
