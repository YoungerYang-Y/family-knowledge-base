import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '../../../ops/systemd/fkb-backup.sh');
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
let sandbox: string | undefined;
afterEach(() => {
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
  sandbox = undefined;
});

interface FixtureOptions {
  snapshotSucceeds?: boolean;
  modeEnv?: string;
  resticBackupFails?: boolean;
  dockerPsOutput?: string;
  dockerInspectSequence?: string[];
  dockerExecBehavior?: 'complete' | 'failed' | 'fail-exec';
}

function fixture(opts: FixtureOptions = {}): {
  script: string;
  log: string;
  dockerLog: string;
  root: string;
  bin: string;
  backup: string;
  modeEnvPath: string;
} {
  const snapshotSucceeds = opts.snapshotSucceeds ?? true;
  const root = mkdtempSync(join(tmpdir(), 'fkb-backup-script-'));
  sandbox = root;
  const bin = join(root, 'bin');
  const data = join(root, 'data');
  const backup = join(data, 'state/backup');
  const log = join(root, 'restic.log');
  const dockerLog = join(root, 'docker.log');
  const inspectCountFile = join(root, 'inspect.count');
  mkdirSync(bin);
  mkdirSync(backup, { recursive: true, mode: 0o700 });
  const executable = (name: string, body: string): void => {
    writeFileSync(join(bin, name), `#!/bin/bash\nset -euo pipefail\n${body}\n`, { mode: 0o700 });
  };
  executable('id', 'echo 0');
  executable('systemctl', 'echo 1234');
  executable(
    'restic',
    `[[ "$RESTIC_PASSWORD" == dummy-test-only ]]
printf '%s|%s\\n' "$PWD" "$*" >> ${quote(log)}
if [[ "$*" == *"backup ."* && ${quote(opts.resticBackupFails ? '1' : '0')} == 1 ]]; then
  exit 1
fi`,
  );

  const inspectList = opts.dockerInspectSequence ?? [
    'running|false|healthy|2026-12-15T00:00:00Z|4567',
  ];
  const inspectCases = inspectList
    .map((val, idx) => `    ${idx}) echo ${quote(val)} ;;`)
    .join('\n');
  const lastInspect = inspectList[inspectList.length - 1] ?? 'running|false|healthy|2026-12-15T00:00:00Z|4567';

  executable(
    'docker',
    `printf '%s\\n' "$*" >> ${quote(dockerLog)}
case "$1" in
  ps)
    printf '%s' ${quote(opts.dockerPsOutput ?? 'cid-fkb-0001\n')}
    ;;
  inspect)
    c=0
    if [[ -f ${quote(inspectCountFile)} ]]; then c="$(cat ${quote(inspectCountFile)})"; fi
    echo $((c + 1)) > ${quote(inspectCountFile)}
    case "$c" in
${inspectCases}
      *) echo ${quote(lastInspect)} ;;
    esac
    ;;
  exec)
    req_id="\${@: -1}"
    case ${quote(opts.dockerExecBehavior ?? 'complete')} in
      fail-exec) exit 1 ;;
      failed)
        printf '%s\\n' "$req_id" > ${quote(backup)}/failed-"$req_id"
        ;;
      complete)
        mkdir -p -m 700 ${quote(join(backup, 'ready'))}
        printf '%s\\n' "$req_id" > ${quote(join(backup, 'ready/.request-id'))}
        printf '%s\\n' "$req_id" > ${quote(backup)}/complete-"$req_id"
        ;;
    esac
    ;;
  *) exit 1 ;;
esac`,
  );

  executable(
    'runuser',
    `
[[ -z "\u0024{RESTIC_PASSWORD+x}" && -z "\u0024{AWS_SECRET_ACCESS_KEY+x}" ]]
shift 5
case "$1" in
  --prepare)
    printf 'prepared\\n' > ${quote(join(root, 'prepared'))}
    ;;
  --snapshot)
    ${snapshotSucceeds ? ':' : 'exit 1'}
    mkdir -p -m 700 ${quote(join(backup, 'ready'))}
    printf '%s\\n' "$2" > ${quote(join(backup, 'ready/.request-id'))}
    printf '%s\\n' "$2" > ${quote(backup)}/complete-"$2"
    ;;
  --poll)
    if [[ -e ${quote(backup)}/failed-"$2" ]]; then exit 2; fi
    if [[ -f ${quote(backup)}/complete-"$2" && -f ${quote(join(backup, 'ready/.request-id'))} && "$(cat ${quote(join(backup, 'ready/.request-id'))})" == "$2" ]]; then
      exit 0
    fi
    exit 10
    ;;
  --verify)
    [[ "$(cat ${quote(join(backup, 'ready/.request-id'))})" == "$2" ]]
    stat -c '%d:%i' ${quote(join(backup, 'ready'))}
    ;;
  --mark-success)
    printf '%s\\n' "$2" > ${quote(join(backup, 'last-success'))}
    ;;
  --release)
    printf 'released\\n' > ${quote(join(root, 'released'))}
    rm -rf ${quote(join(backup, 'ready'))}
    ;;
  *) exit 1 ;;
esac`,
  );

  const credentials = join(root, 'test.env');
  writeFileSync(
    credentials,
    'AWS_ACCESS_KEY_ID=dummy\nAWS_SECRET_ACCESS_KEY=dummy\nRESTIC_PASSWORD=dummy-test-only\nOSS_REGION=test\nOSS_BUCKET=test\n',
    { mode: 0o600 },
  );
  const modeEnvPath = join(root, 'backup-mode.env');
  if (opts.modeEnv !== undefined) {
    writeFileSync(modeEnvPath, opts.modeEnv, { mode: 0o600 });
  }
  const script = join(root, 'backup.sh');
  writeFileSync(
    script,
    readFileSync(source, 'utf8')
      .replaceAll('/var/lib/fkb', data)
      .replaceAll('/run/lock/fkb-backup.lock', join(root, 'backup.lock'))
      .replaceAll('/etc/fkb/restic-oss.env', credentials)
      .replaceAll('/etc/fkb/backup-mode.env', modeEnvPath)
      .replaceAll('/usr/sbin/runuser', join(bin, 'runuser')),
  );
  return { script, log, dockerLog, root, bin, backup, modeEnvPath };
}

describe('备份脚本隔离模拟（systemd 与 compose 双模式，不运行真实服务或 Docker）', () => {
  it('systemd 模式：脚本可解析；只上传完成后的稳定目录，上传后更新 last-success 并以 helper 清理', () => {
    execFileSync('/bin/bash', ['-n', source], { stdio: 'ignore' });
    const f = fixture({ snapshotSucceeds: true });
    execFileSync('/bin/bash', [f.script], { env: { PATH: `${f.bin}:/usr/bin:/bin` }, stdio: 'ignore' });
    const calls = readFileSync(f.log, 'utf8').trim().split('\n');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain(`${f.root}/data/state/backup/ready|`);
    expect(calls[0]).toContain('backup . --tag=daily');
    expect(calls[1]).toContain('forget --group-by=host,tags');
    expect(readFileSync(join(f.root, 'released'), 'utf8')).toBe('released\n');
    expect(existsSync(join(f.backup, 'last-success'))).toBe(true);
  });

  it('服务未发布本次快照时不调用 Restic，也不执行保留清理或写入 last-success', () => {
    const f = fixture({ snapshotSucceeds: false });
    const result = spawnSync('/bin/bash', [f.script], { env: { PATH: `${f.bin}:/usr/bin:/bin` }, stdio: 'ignore' });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(existsSync(f.log)).toBe(false);
    expect(existsSync(join(f.root, 'released'))).toBe(false);
    expect(existsSync(join(f.backup, 'last-success'))).toBe(false);
  });

  it('Restic 上传失败时不执行 forget 清理、不更新 last-success，且释放本次 ready/', () => {
    const f = fixture({ snapshotSucceeds: true, resticBackupFails: true });
    const result = spawnSync('/bin/bash', [f.script], { env: { PATH: `${f.bin}:/usr/bin:/bin` }, stdio: 'ignore' });
    expect(result.status).toBe(1);
    const calls = readFileSync(f.log, 'utf8').trim().split('\n');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('backup . --tag=daily');
    expect(existsSync(join(f.backup, 'last-success'))).toBe(false);
    expect(readFileSync(join(f.root, 'released'), 'utf8')).toBe('released\n');
  });

  it('compose 模式：唯一健康容器通过 docker exec backup-request.js 触发并完成 Restic 上传', () => {
    const f = fixture({
      modeEnv: 'FKB_BACKUP_MODE=compose\nFKB_COMPOSE_PROJECT=fkb\nFKB_COMPOSE_SERVICE=fkb\nFKB_BACKUP_POLL_INTERVAL_SEC=0\n',
    });
    execFileSync('/bin/bash', [f.script], { env: { PATH: `${f.bin}:/usr/bin:/bin` }, stdio: 'ignore' });
    const dockerCalls = readFileSync(f.dockerLog, 'utf8');
    expect(dockerCalls).toContain('ps -q --no-trunc');
    expect(dockerCalls).toMatch(/exec --user [0-9]+:[0-9]+ cid-fkb-0001 node \/opt\/fkb\/apps\/server\/dist\/cli\/backup-request\.js/);
    const resticCalls = readFileSync(f.log, 'utf8').trim().split('\n');
    expect(resticCalls).toHaveLength(2);
    expect(existsSync(join(f.backup, 'last-success'))).toBe(true);
    expect(readFileSync(join(f.root, 'released'), 'utf8')).toBe('released\n');
  });

  it.each([
    ['非法模式值', 'FKB_BACKUP_MODE=auto\n', 'cid-1\n', ['running|false|healthy|2026-12-15T00:00:00Z|4567']],
    ['零容器匹配', 'FKB_BACKUP_MODE=compose\n', '', ['running|false|healthy|2026-12-15T00:00:00Z|4567']],
    ['多容器不唯一', 'FKB_BACKUP_MODE=compose\n', 'cid-1\ncid-2\n', ['running|false|healthy|2026-12-15T00:00:00Z|4567']],
    ['容器不健康', 'FKB_BACKUP_MODE=compose\n', 'cid-1\n', ['running|false|unhealthy|2026-12-15T00:00:00Z|4567']],
    ['容器重启中', 'FKB_BACKUP_MODE=compose\n', 'cid-1\n', ['running|true|healthy|2026-12-15T00:00:00Z|4567']],
  ] as const)('compose 模式异常（%s）：立即非零退出，不回退 systemd、不调用 Restic', (_label, modeEnv, psOut, inspectSeq) => {
    const f = fixture({
      modeEnv: `${modeEnv}FKB_BACKUP_POLL_INTERVAL_SEC=0\n`,
      dockerPsOutput: psOut,
      dockerInspectSequence: [...inspectSeq],
    });
    const res = spawnSync('/bin/bash', [f.script], { env: { PATH: `${f.bin}:/usr/bin:/bin` }, stdio: 'ignore' });
    expect(res.status).toBe(1);
    expect(existsSync(f.log)).toBe(false);
    expect(existsSync(join(f.backup, 'last-success'))).toBe(false);
  });

  it('compose 模式：上传前容器 StartedAt 变化（进程重启）或出现 failed-<UUID> 时中止上传', () => {
    // 1. 上传前容器 StartedAt 发生变化（进程重启）
    const fRestart = fixture({
      modeEnv: 'FKB_BACKUP_MODE=compose\nFKB_BACKUP_POLL_INTERVAL_SEC=0\n',
      dockerInspectSequence: [
        'running|false|healthy|2026-12-15T00:00:00Z|4567',
        'running|false|healthy|2026-12-15T00:00:00Z|4567',
        'running|false|healthy|2026-12-15T00:05:00Z|4568',
      ],
    });
    expect(
      spawnSync('/bin/bash', [fRestart.script], { env: { PATH: `${fRestart.bin}:/usr/bin:/bin` }, stdio: 'ignore' }).status,
    ).toBe(1);
    expect(existsSync(fRestart.log)).toBe(false);

    // 2. 容器写出 failed-<UUID> 失败标记
    const fFailed = fixture({
      modeEnv: 'FKB_BACKUP_MODE=compose\nFKB_BACKUP_POLL_INTERVAL_SEC=0\n',
      dockerExecBehavior: 'failed',
    });
    expect(
      spawnSync('/bin/bash', [fFailed.script], { env: { PATH: `${fFailed.bin}:/usr/bin:/bin` }, stdio: 'ignore' }).status,
    ).toBe(1);
    expect(existsSync(fFailed.log)).toBe(false);
  });

  it('真实 --prepare 分支：安全回收已废弃旧 ready/；存在进行中 request/.staging/符号链接/非法标记时拒绝删除', () => {
    const f = fixture();
    writeFileSync(join(f.bin, 'id'), '#!/bin/bash\necho fkb\n', { mode: 0o700 });
    writeFileSync(
      join(f.bin, 'stat'),
      '#!/bin/bash\nif [[ "$2" == \'%U\' ]]; then echo fkb; else exec /usr/bin/stat "$@"; fi\n',
      { mode: 0o700 },
    );
    const oldId = '11111111-1111-1111-1111-111111111111';
    const newId = '22222222-2222-2222-2222-222222222222';
    const env = { PATH: `${f.bin}:/usr/bin:/bin` };

    // 场景 1：已确认废弃的旧 ready/ 被安全回收
    mkdirSync(join(f.backup, 'ready'), { mode: 0o700 });
    writeFileSync(join(f.backup, 'ready/.request-id'), `${oldId}\n`, { mode: 0o600 });
    writeFileSync(join(f.backup, `complete-${oldId}`), `${oldId}\n`, { mode: 0o600 });
    expect(spawnSync('/bin/bash', [f.script, '--prepare', newId], { env, stdio: 'ignore' }).status).toBe(0);
    expect(existsSync(join(f.backup, 'ready'))).toBe(false);
    expect(existsSync(join(f.backup, `complete-${oldId}`))).toBe(false);

    // 场景 2：存在进行中的 request 文件时拒绝 --prepare
    writeFileSync(join(f.backup, 'request'), `${oldId}\n`, { mode: 0o600 });
    expect(spawnSync('/bin/bash', [f.script, '--prepare', newId], { env, stdio: 'ignore' }).status).toBe(1);
    expect(existsSync(join(f.backup, 'request'))).toBe(true);
    rmSync(join(f.backup, 'request'));

    // 场景 3：存在进行中的 .staging-* 目录时拒绝 --prepare
    mkdirSync(join(f.backup, `.staging-${oldId}`), { mode: 0o700 });
    expect(spawnSync('/bin/bash', [f.script, '--prepare', newId], { env, stdio: 'ignore' }).status).toBe(1);
    expect(existsSync(join(f.backup, `.staging-${oldId}`))).toBe(true);
    rmSync(join(f.backup, `.staging-${oldId}`), { recursive: true, force: true });

    // 场景 4：ready 为符号链接或权限异常时拒绝删除
    const decoy = join(f.root, 'decoy');
    mkdirSync(decoy, { mode: 0o700 });
    symlinkSync(decoy, join(f.backup, 'ready'));
    expect(spawnSync('/bin/bash', [f.script, '--prepare', newId], { env, stdio: 'ignore' }).status).toBe(1);
    expect(existsSync(decoy)).toBe(true);
    rmSync(join(f.backup, 'ready'));

    // 场景 5：ready/ 内缺少 .request-id 标记时拒绝删除
    mkdirSync(join(f.backup, 'ready'), { mode: 0o700 });
    chmodSync(join(f.backup, 'ready'), 0o700);
    expect(spawnSync('/bin/bash', [f.script, '--prepare', newId], { env, stdio: 'ignore' }).status).toBe(1);
    expect(existsSync(join(f.backup, 'ready'))).toBe(true);
  });

  it.each(['missing', 'stale', 'matching'] as const)('协议标记 %s 时仅匹配当前进程才允许进入信号步骤', (scenario) => {
    const f = fixture({ snapshotSucceeds: true });
    writeFileSync(join(f.bin, 'id'), '#!/bin/bash\necho fkb\n', { mode: 0o700 });
    writeFileSync(
      join(f.bin, 'stat'),
      `#!/bin/bash\nif [[ "$2" == '%U' ]]; then echo fkb; elif [[ "$2" == '%a' ]]; then echo 700; else exec /usr/bin/stat "$@"; fi\n`,
      { mode: 0o700 },
    );
    const backup = join(f.root, 'data/state/backup');
    const procStat = readFileSync('/proc/self/stat', 'utf8');
    const start = procStat.slice(procStat.lastIndexOf(')') + 2).split(' ')[19];
    if (scenario !== 'missing') writeFileSync(join(backup, 'protocol'), `v1 ${process.pid} ${scenario === 'stale' ? '0' : start}\n`);
    const signalLog = join(f.root, 'signal');
    // 替换信号系统调用，绝不向测试进程或真实服务发送 SIGUSR2。
    writeFileSync(f.script, readFileSync(f.script, 'utf8').replace('kill -USR2 "${server_pid}"', `printf signal > ${quote(signalLog)}; exit 79`));
    const result = spawnSync('/bin/bash', [f.script, '--snapshot', 'ad446da1-0094-4355-8656-53f4265afafc', String(process.pid)], {
      env: { PATH: `${f.bin}:/usr/bin:/bin` },
      stdio: 'ignore',
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(scenario === 'matching' ? 79 : 1);
    expect(existsSync(signalLog)).toBe(scenario === 'matching');
  });
});
