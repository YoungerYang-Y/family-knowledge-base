import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function withAnonymousFile<T>(useFile: (fd: number) => T): T {
  const tempDir = mkdtempSync(join(tmpdir(), 'fkb-git-output-'));
  let fd: number | undefined;
  try {
    const path = join(tempDir, 'data');
    fd = openSync(path, 'wx+', 0o600);
    // 子进程开始前即移除目录项，异常或进程退出后也不会留下归档副本。
    unlinkSync(path);
    rmSync(tempDir, { recursive: true });
    return useFile(fd);
  } finally {
    try {
      if (fd !== undefined) closeSync(fd);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

export class GitOutputReader {
  private readonly chunk = Buffer.allocUnsafe(64 * 1024);
  private offset = 0;
  private start = 0;
  private end = 0;

  constructor(private readonly fd: number) {}

  private fill(): boolean {
    if (this.start < this.end) return true;
    this.end = readSync(this.fd, this.chunk, 0, this.chunk.length, this.offset);
    this.offset += this.end;
    this.start = 0;
    return this.end > 0;
  }

  readUntil(delimiter: number): Buffer | null {
    const parts: Buffer[] = [];
    while (this.fill()) {
      const end = this.chunk.indexOf(delimiter, this.start);
      if (end >= this.start && end < this.end) {
        parts.push(Buffer.from(this.chunk.subarray(this.start, end)));
        this.start = end + 1;
        return Buffer.concat(parts);
      }
      parts.push(Buffer.from(this.chunk.subarray(this.start, this.end)));
      this.start = this.end;
    }
    if (parts.length) throw new Error('ERR_GIT_HISTORY_TRUNCATED');
    return null;
  }

  readBytes(length: number): Buffer {
    if (!Number.isSafeInteger(length) || length < 0) throw new Error('ERR_GIT_HISTORY_FORMAT');
    const bytes = Buffer.allocUnsafe(length);
    let copied = 0;
    while (copied < length) {
      if (!this.fill()) throw new Error('ERR_GIT_HISTORY_TRUNCATED');
      const take = Math.min(length - copied, this.end - this.start);
      this.chunk.copy(bytes, copied, this.start, this.start + take);
      this.start += take;
      copied += take;
    }
    return bytes;
  }
}

/** 同步接口使用匿名文件传输，按记录读取，避免 stdout 的累计 maxBuffer 与管道 EOF 限制。 */
export function withGitOutput<T>(
  repoDir: string,
  args: string[],
  readOutput: (output: GitOutputReader) => T,
  input?: string,
): T {
  return withAnonymousFile((outputFd) => {
    const run = (inputFd: number | 'ignore'): T => {
      execFileSync('git', args, { cwd: repoDir, stdio: [inputFd, outputFd, 'pipe'] });
      return readOutput(new GitOutputReader(outputFd));
    };
    if (input === undefined) return run('ignore');
    return withAnonymousFile((inputFd) => {
      const bytes = Buffer.from(input);
      let written = 0;
      // 显式按位置写入，保持文件描述符的读取位置为零，子进程可直接读至 EOF。
      while (written < bytes.length) {
        written += writeSync(inputFd, bytes, written, bytes.length - written, written);
      }
      return run(inputFd);
    });
  });
}
