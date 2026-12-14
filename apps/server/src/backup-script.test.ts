import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '../../../ops/systemd/fkb-backup.sh');
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
let sandbox: string | undefined;
afterEach(() => { if (sandbox) rmSync(sandbox, { recursive: true, force: true }); sandbox = undefined; });

function fixture(snapshotSucceeds: boolean): { script: string; log: string; root: string; bin: string } {
  const root = mkdtempSync(join(tmpdir(), 'fkb-backup-script-'));
  sandbox = root;
  const bin = join(root, 'bin');
  const data = join(root, 'data');
  const backup = join(data, 'state/backup');
  const log = join(root, 'restic.log');
  mkdirSync(bin);
  mkdirSync(backup, { recursive: true });
  const executable = (name: string, body: string): void => {
    writeFileSync(join(bin, name), `#!/bin/bash\nset -euo pipefail\n${body}\n`, { mode: 0o700 });
  };
  executable('id', 'echo 0');
  executable('systemctl', 'echo 1234');
  executable('restic', `[[ "$RESTIC_PASSWORD" == dummy-test-only ]]\nprintf '%s|%s\\n' "$PWD" "$*" >> ${quote(log)}`);
  executable('runuser', `
[[ -z "\u0024{RESTIC_PASSWORD+x}" && -z "\u0024{AWS_SECRET_ACCESS_KEY+x}" ]]
shift 5
case "$1" in
  --snapshot)
    ${snapshotSucceeds ? ':' : 'exit 1'}
    mkdir -p ${quote(join(backup, 'ready'))}
    printf '%s\\n' "$2" > ${quote(join(backup, 'ready/.request-id'))}
    printf '%s\\n' "$2" > ${quote(backup)}/complete-"$2"
    ;;
  --verify)
    [[ "$(cat ${quote(join(backup, 'ready/.request-id'))})" == "$2" ]]
    stat -c '%d:%i' ${quote(join(backup, 'ready'))}
    ;;
  --release)
    printf 'released\\n' > ${quote(join(root, 'released'))}
    rm -rf ${quote(join(backup, 'ready'))}
    ;;
  *) exit 1 ;;
esac`);
  const credentials = join(root, 'test.env');
  writeFileSync(credentials, 'AWS_ACCESS_KEY_ID=dummy\nAWS_SECRET_ACCESS_KEY=dummy\nRESTIC_PASSWORD=dummy-test-only\nOSS_REGION=test\nOSS_BUCKET=test\n', { mode: 0o600 });
  const script = join(root, 'backup.sh');
  writeFileSync(script, readFileSync(source, 'utf8')
    .replaceAll('/var/lib/fkb', data)
    .replaceAll('/run/lock/fkb-backup.lock', join(root, 'backup.lock'))
    .replaceAll('/etc/fkb/restic-oss.env', credentials)
    .replaceAll('/usr/sbin/runuser', join(bin, 'runuser')));
  return { script, log, root, bin };
}

describe('备份脚本隔离模拟（不运行真实服务或 Restic）', () => {
  it('脚本可解析；只上传完成后的稳定目录，导出凭据且上传后以 helper 清理', () => {
    execFileSync('/bin/bash', ['-n', source], { stdio: 'ignore' });
    const f = fixture(true);
    execFileSync('/bin/bash', [f.script], { env: { PATH: `${f.bin}:/usr/bin:/bin` }, stdio: 'ignore' });
    const calls = readFileSync(f.log, 'utf8').trim().split('\n');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain(`${f.root}/data/state/backup/ready|`);
    expect(calls[0]).toContain('backup . --tag=daily');
    expect(calls[1]).toContain('forget --group-by=host,tags');
    expect(readFileSync(join(f.root, 'released'), 'utf8')).toBe('released\n');
  });

  it('服务未发布本次快照时不调用 Restic，也不执行保留清理', () => {
    const f = fixture(false);
    const result = spawnSync('/bin/bash', [f.script], { env: { PATH: `${f.bin}:/usr/bin:/bin` }, stdio: 'ignore' });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(existsSync(f.log)).toBe(false);
    expect(existsSync(join(f.root, 'released'))).toBe(false);
  });

  it.each(['missing', 'stale', 'matching'] as const)('协议标记 %s 时仅匹配当前进程才允许进入信号步骤', (scenario) => {
    const f = fixture(true);
    writeFileSync(join(f.bin, 'id'), '#!/bin/bash\necho fkb\n', { mode: 0o700 });
    writeFileSync(join(f.bin, 'stat'), `#!/bin/bash\nif [[ "$2" == '%U' ]]; then echo fkb; elif [[ "$2" == '%a' ]]; then echo 700; else exec /usr/bin/stat "$@"; fi\n`, { mode: 0o700 });
    const backup = join(f.root, 'data/state/backup');
    const procStat = readFileSync('/proc/self/stat', 'utf8');
    const start = procStat.slice(procStat.lastIndexOf(')') + 2).split(' ')[19];
    if (scenario !== 'missing') writeFileSync(join(backup, 'protocol'), `v1 ${process.pid} ${scenario === 'stale' ? '0' : start}\n`);
    const signalLog = join(f.root, 'signal');
    // 替换信号系统调用，绝不向测试进程或真实服务发送 SIGUSR2。
    writeFileSync(f.script, readFileSync(f.script, 'utf8').replace('kill -USR2 "${server_pid}"', `printf signal > ${quote(signalLog)}; exit 79`));
    const result = spawnSync('/bin/bash', [f.script, '--snapshot', 'ad446da1-0094-4355-8656-53f4265afafc', String(process.pid)], {
      env: { PATH: `${f.bin}:/usr/bin:/bin` }, stdio: 'ignore',
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(scenario === 'matching' ? 79 : 1);
    expect(existsSync(signalLog)).toBe(scenario === 'matching');
  });
});
