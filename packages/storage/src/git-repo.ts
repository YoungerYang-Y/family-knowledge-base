import { execFileSync } from 'node:child_process';
import {
  existsSync,
  chmodSync,
  rmSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import {
  DecisionGovernanceRecordSchema,
  DomainPackRuleSchema,
  EntryFrontmatterSchema,
  type DecisionGovernanceRecord,
  type DomainPackRule,
  type EntryFrontmatter,
} from '@fkb/schema';
import matter from 'gray-matter';
import { computeEntryContentHash, projectPublicFrontmatter } from './content-hash.js';
import { withGitOutput } from './git-output.js';

export const L2_STUB_BODY_PLACEHOLDER = '<!-- SEALED_IN_VAULT_L2 -->';

export interface CommitEntryOptions {
  message: string;
  actorUserId: string;
  actorClientId: string;
  batchId?: string;
  transactionId?: string;
}

export interface ParsedEntryFile {
  relPath: string;
  frontmatter: EntryFrontmatter;
  body: string;
  commitSha: string;
}

export interface HistoricalEntryVersion {
  frontmatter: EntryFrontmatter;
  body: string;
  commitSha: string;
  contentHash: string;
}

export interface RepoExtraFile {
  relPath: string;
  content: string;
}

export interface RevertBatchResult {
  revertedShas: string[];
  conflictSha?: string;
}

function stripUndefinedDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripUndefinedDeep);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out;
  }
  return value;
}

const SAFE_PATH_SEGMENT_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

function assertSafeTrailerValue(name: string, value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error(`ERR_INVALID_TRAILER: newline not allowed in ${name}`);
  }
  return value;
}

export function resolveEntryRelPath(frontmatter: EntryFrontmatter): string {
  switch (frontmatter.audience) {
    case 'private': {
      if (!frontmatter.owner_id || !SAFE_PATH_SEGMENT_REGEX.test(frontmatter.owner_id)) {
        throw new Error('ERR_INVALID_OWNER_ID: invalid owner_id for private entry');
      }
      return join('entries', 'private', frontmatter.owner_id, `${frontmatter.id}.md`);
    }
    case 'family':
      return join('entries', 'family', `${frontmatter.id}.md`);
    case 'workspace': {
      if (!SAFE_PATH_SEGMENT_REGEX.test(frontmatter.domain)) {
        throw new Error('ERR_INVALID_DOMAIN: invalid domain for workspace entry');
      }
      return join('entries', 'workspace', frontmatter.domain, `${frontmatter.id}.md`);
    }
  }
}

/**
 * Serializes an entry to Markdown with YAML frontmatter.
 * Hard INV-03 enforcement: L2 entries omit `ext` and replace body with placeholder in Git.
 */
export function serializeEntryMarkdown(frontmatter: EntryFrontmatter, body: string): string {
  const validated = EntryFrontmatterSchema.parse(frontmatter);
  const isL2 = validated.sensitivity === 'L2';
  const serializableFm = stripUndefinedDeep(
    projectPublicFrontmatter(validated),
  ) as Record<string, unknown>;
  const safeBody = isL2 ? L2_STUB_BODY_PLACEHOLDER : body;
  // 只让 gray-matter 生成头部，避免自动补尾换行或把正文中的 --- 解析为另一个头部。
  const header = matter.stringify('', serializableFm).slice(0, -1);
  return header + safeBody;
}

export function parseEntryMarkdown(raw: string): { frontmatter: EntryFrontmatter; body: string } {
  const parsed = matter(raw);
  const frontmatter = EntryFrontmatterSchema.parse(parsed.data);
  return {
    frontmatter,
    body: parsed.content,
  };
}

export class GitArchiveRepo {
  public readonly repoDir: string;

  constructor(repoDir: string) {
    this.repoDir = repoDir;
  }

  private git(args: string[]): string {
    return execFileSync('git', args, {
      cwd: this.repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      // 容器以宿主机映射数字 UID 运行且该 UID 不在容器 /etc/passwd 中时，显式兜底 Git 提交身份，防止 getpwuid 失败
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: process.env['GIT_AUTHOR_NAME'] || 'FKB Server',
        GIT_AUTHOR_EMAIL: process.env['GIT_AUTHOR_EMAIL'] || 'fkb@local',
        GIT_COMMITTER_NAME: process.env['GIT_COMMITTER_NAME'] || 'FKB Server',
        GIT_COMMITTER_EMAIL: process.env['GIT_COMMITTER_EMAIL'] || 'fkb@local',
      },
    }).trim();
  }

  init(): void {
    mkdirSync(this.repoDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(this.repoDir, 'entries'), { recursive: true, mode: 0o700 });
    mkdirSync(join(this.repoDir, 'tombstones'), { recursive: true, mode: 0o700 });
    mkdirSync(join(this.repoDir, 'governance', 'decisions'), { recursive: true, mode: 0o700 });
    mkdirSync(join(this.repoDir, 'governance', 'domain-packs'), { recursive: true, mode: 0o700 });

    if (!existsSync(join(this.repoDir, '.git'))) {
      this.git(['init', '-b', 'main']);
    }
    // Isolate internal data repo commits from host GPG/user config
    this.git(['config', 'user.name', 'FKB Server']);
    this.git(['config', 'user.email', 'fkb@local']);
    this.git(['config', 'commit.gpgsign', 'false']);
  }

  assertClean(): void {
    // 无仓库时仅允许首次启动的空目录，不能误用上级工程的 Git 仓库。
    if (!existsSync(join(this.repoDir, '.git'))) {
      if (!this.listEntryFiles().length) return;
      throw new Error('ERR_ARCHIVE_DIRTY: missing data repository');
    }
    const targets = ['entries'];
    if (existsSync(join(this.repoDir, 'governance'))) {
      targets.push('governance');
    }
    if (this.git(['status', '--porcelain', '--untracked-files=all', '--ignored', '--', ...targets])) {
      throw new Error('ERR_ARCHIVE_DIRTY: reconcile uncommitted entries before continuing');
    }
  }

  commitEntry(frontmatter: EntryFrontmatter, body: string, opts: CommitEntryOptions): string {
    return this.commitEntries([{ frontmatter, body }], opts);
  }

  /** 同一次取代的前后两条记录及可选治理记录共用一个提交，回滚时一起还原。 */
  commitEntries(
    entries: { frontmatter: EntryFrontmatter; body: string }[],
    opts: CommitEntryOptions,
    extraFiles: RepoExtraFile[] = [],
  ): string {
    const files = [
      ...entries.map(({ frontmatter, body }) => ({
        path: resolveEntryRelPath(frontmatter),
        content: serializeEntryMarkdown(frontmatter, body),
      })),
      ...extraFiles.map((f) => ({ path: f.relPath, content: f.content })),
    ];
    return this.commitRawFiles(files, opts);
  }

  private commitRawFiles(
    files: Array<{ path: string; content: string }>,
    opts: CommitEntryOptions,
  ): string {
    const actor = `${assertSafeTrailerValue('actorUserId', opts.actorUserId)}/${assertSafeTrailerValue('actorClientId', opts.actorClientId)}`;
    const trailers = [`FKB-Actor: ${actor}`];
    if (opts.transactionId) trailers.push(`FKB-Transaction: ${opts.transactionId}`);
    if (opts.batchId) {
      trailers.push(`FKB-Batch-Id: ${assertSafeTrailerValue('batchId', opts.batchId)}`);
    }

    for (const file of files) {
      const fullPath = join(this.repoDir, file.path);
      mkdirSync(dirname(fullPath), { recursive: true, mode: 0o700 });
      const tmpPath = `${fullPath}.tmp.${opts.transactionId ?? process.pid}`;
      writeFileSync(tmpPath, file.content, { encoding: 'utf8', mode: 0o600, flush: true });
      renameSync(tmpPath, fullPath);
    }
    const paths = files.map((f) => f.path);
    this.git(['add', '--', ...paths]);
    if (!this.git(['status', '--porcelain', '--', ...paths])) return this.getHeadSha()!;
    const safeMessage = opts.message.replace(/[\r\n]+/g, ' ').trim() || 'archive commit';
    this.git(['commit', '-m', safeMessage, '-m', trailers.join('\n'), '--', ...paths]);
    return this.getHeadSha()!;
  }

  /**
   * Reverts commits in the exact order given (caller passes reverse-chronological list).
   * Writes `FKB-Rollback: 1` and `FKB-Reverts: <sha>` trailers so `rebuildIndex` can exclude
   * reverted commits purely from Git history (INV-10). Stops immediately and aborts on merge conflict (v1.1 P5).
   */
  revertCommits(commitShas: string[]): RevertBatchResult {
    this.assertClean();
    if (this.git(['status', '--porcelain', '--untracked-files=no'])) {
      throw new Error('ERR_ARCHIVE_DIRTY: uncommitted changes in data repository');
    }
    const revertedShas: string[] = [];
    for (const sha of commitShas) {
      try {
        const subject = this.git(['show', '-s', '--format=%s', sha]) || sha;
        this.git(['revert', '--no-commit', sha]);
        if (this.git(['status', '--porcelain'])) {
          this.git([
            'commit',
            '-m',
            `Revert "${subject.replace(/[\r\n]+/g, ' ')}"`,
            '-m',
            `FKB-Rollback: 1\nFKB-Reverts: ${sha}`,
          ]);
        }
        revertedShas.push(sha);
      } catch {
        try {
          this.git(['revert', '--abort']);
        } catch {
          try {
            this.git(['reset', '--hard', 'HEAD']);
          } catch {
            // ignore if repo has no clean reset target
          }
        }
        return { revertedShas, conflictSha: sha };
      }
    }
    return { revertedShas };
  }

  /** 仅撤销本地数据仓库中可证明属于本次发布的文件与提交。 */
  undoPublication(id: string, parent: string | null, paths: string[]): void {
    if (!existsSync(join(this.repoDir, '.git'))) throw new Error('ERR_ARCHIVE_REPOSITORY_MISSING');
    const head = this.getHeadSha();
    if (head !== parent) {
      if (!head || this.git(['show', '-s', '--format=%P', head]) !== (parent ?? '') ||
          !this.git(['show', '-s', '--format=%B', head]).split('\n').includes(`FKB-Transaction: ${id}`)) {
        throw new Error('ERR_ARCHIVE_HEAD_CHANGED');
      }
      if (parent) this.git(['update-ref', 'HEAD', parent, head]);
      else this.git(['update-ref', '-d', 'HEAD', head]);
    }
    for (const path of paths) {
      const fullPath = join(this.repoDir, path);
      rmSync(`${fullPath}.tmp.${id}`, { force: true });
      if (parent && this.git(['ls-tree', '--name-only', parent, '--', path])) {
        this.git(['restore', '--source', parent, '--staged', '--worktree', '--', path]);
        chmodSync(fullPath, 0o600);
      } else {
        this.git(['rm', '--cached', '--force', '--ignore-unmatch', '--', path]);
        rmSync(fullPath, { force: true });
      }
    }
    this.assertClean();
  }

  getHeadSha(): string | null {
    const gitDir = join(this.repoDir, '.git');
    const headFile = join(gitDir, 'HEAD');
    if (!existsSync(headFile)) return null;
    try {
      const headContent = readFileSync(headFile, 'utf8').trim();
      if (/^[0-9a-f]{40}$/i.test(headContent)) {
        return headContent.toLowerCase();
      }
      if (headContent.startsWith('ref: ')) {
        const refRelPath = headContent.slice(5).trim();
        if (refRelPath.startsWith('refs/') && !refRelPath.includes('..')) {
          const refFile = join(gitDir, refRelPath);
          if (existsSync(refFile)) {
            const sha = readFileSync(refFile, 'utf8').trim();
            if (/^[0-9a-f]{40}$/i.test(sha)) {
              return sha.toLowerCase();
            }
          } else if (!existsSync(join(gitDir, 'packed-refs'))) {
            return null;
          }
        }
      }
      return this.git(['rev-parse', 'HEAD']);
    } catch {
      return null;
    }
  }

  getFileLastCommitSha(relPath: string): string {
    try {
      const sha = this.git(['log', '-n', '1', '--format=%H', '--', relPath]);
      return sha || this.getHeadSha() || 'UNCOMMITTED';
    } catch {
      return this.getHeadSha() || 'UNCOMMITTED';
    }
  }

  listEntryFiles(): string[] {
    const entriesRoot = join(this.repoDir, 'entries');
    if (!existsSync(entriesRoot)) return [];

    const results: string[] = [];
    const walk = (dir: string): void => {
      for (const dirent of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, dirent.name);
        if (dirent.isDirectory()) {
          walk(full);
        } else if (dirent.isFile() && dirent.name.endsWith('.md')) {
          results.push(relative(this.repoDir, full));
        }
      }
    };
    walk(entriesRoot);
    return results.sort();
  }

  /** 单次流式遍历 entries/ 的 Git 提交日志，批量解析每个归档文件的最近提交哈希（消除逐文件子进程开销）。 */
  listEntryLastCommitShas(): Map<string, string> {
    const lastCommitByPath = new Map<string, string>();
    if (!existsSync(join(this.repoDir, '.git')) || !this.getHeadSha()) {
      return lastCommitByPath;
    }
    return withGitOutput(
      this.repoDir,
      [
        '-c',
        'core.quotePath=false',
        'log',
        '--raw',
        '--no-abbrev',
        '-z',
        '--format=%H%x00',
        'HEAD',
        '--',
        'entries',
      ],
      (output) => {
        const readField = (): string | null => output.readUntil(0)?.toString('utf8') ?? null;
        let field = readField();
        while (field !== null) {
          const sha = field.replace(/^\n+/, '');
          if (!sha) {
            field = readField();
            continue;
          }
          if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('ERR_GIT_HISTORY_FORMAT');
          field = readField();
          while (field !== null) {
            const line = field.replace(/^\n+/, '');
            if (!line) {
              field = readField();
              continue;
            }
            if (!line.startsWith(':')) break;
            const metaParts = line.slice(1).trim().split(/\s+/);
            const srcPath = readField();
            if (srcPath === null) throw new Error('ERR_GIT_HISTORY_TRUNCATED');
            const status = metaParts[4];
            let targetPath = srcPath;
            if (status?.startsWith('R') || status?.startsWith('C')) {
              const destPath = readField();
              if (destPath === null) throw new Error('ERR_GIT_HISTORY_TRUNCATED');
              if (!lastCommitByPath.has(srcPath)) lastCommitByPath.set(srcPath, sha);
              targetPath = destPath;
            }
            if (!lastCommitByPath.has(targetPath)) {
              lastCommitByPath.set(targetPath, sha);
            }
            field = readField();
          }
        }
        return lastCommitByPath;
      },
    );
  }

  readEntryFile(relPath: string): ParsedEntryFile {
    const fullPath = join(this.repoDir, relPath);
    const raw = readFileSync(fullPath, 'utf8');
    const { frontmatter, body } = parseEntryMarkdown(raw);
    const commitSha = this.getFileLastCommitSha(relPath);
    return { relPath, frontmatter, body, commitSha };
  }

  /** 批量读取并解析条目文件，复用单次 Git 日志遍历获取各文件最近提交哈希。 */
  readEntryFiles(relPaths?: readonly string[]): ParsedEntryFile[] {
    const files = relPaths ? [...relPaths] : this.listEntryFiles();
    if (files.length === 0) return [];
    const lastShas = this.listEntryLastCommitShas();
    const fallbackSha = this.getHeadSha() || 'UNCOMMITTED';
    return files.map((relPath) => {
      const fullPath = join(this.repoDir, relPath);
      const raw = readFileSync(fullPath, 'utf8');
      const { frontmatter, body } = parseEntryMarkdown(raw);
      const commitSha = lastShas.get(relPath) ?? fallbackSha;
      return { relPath, frontmatter, body, commitSha };
    });
  }

  /** 按第一父链重放未撤回提交；日志和正文均按记录读取，不依赖控制库与累计输出缓冲。 */
  readSurvivingEntryHistory(): Map<string, HistoricalEntryVersion[]> {
    const result = new Map<string, HistoricalEntryVersion[]>();
    if (!existsSync(join(this.repoDir, '.git')) || !this.getHeadSha()) return result;

    interface ParsedCommit {
      sha: string;
      reverts: string[];
      blobs: Array<{ path: string; blobSha: string }>;
    }

    const commitsNewestFirst = withGitOutput(this.repoDir, [
      '-c', 'core.quotePath=false', 'log', '--first-parent', '--root', '--raw', '--no-abbrev',
      '-z', '--format=%H%x00%B%x00', 'HEAD',
    ], (output) => {
      const commits: ParsedCommit[] = [];
      const readField = (): string | null => output.readUntil(0)?.toString('utf8') ?? null;
      // NUL 分隔提交字段和路径，不让自由摘要中的标记或换行改变记录边界。
      let field = readField();
      while (field !== null) {
        const sha = field.replace(/^\n+/, '');
        if (!sha) {
          field = readField();
          continue;
        }
        if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('ERR_GIT_HISTORY_FORMAT');
        const body = readField();
        if (body === null) throw new Error('ERR_GIT_HISTORY_TRUNCATED');
        const reverts: string[] = [];
        const bodyLines = body.split('\n');
        const subjectLine = bodyLines[0] ?? '';
        const afterSubject = bodyLines.slice(1).join('\n');
        const isArchiveCommit =
          /^FKB-Transaction:\s*\S+/m.test(afterSubject) || /^FKB-Actor:\s*\S+/m.test(afterSubject);
        if (!isArchiveCommit) {
          const hasRollbackMarker = /^FKB-Rollback:\s*1\s*$/m.test(afterSubject);
          const isRevertSubject = subjectLine.startsWith('Revert ');
          if (hasRollbackMarker || isRevertSubject || /^FKB-Reverts:\s*[0-9a-f]{40}\s*$/m.test(afterSubject)) {
            for (const m of afterSubject.matchAll(/^FKB-Reverts:\s*([0-9a-f]{40})\s*$/gm)) {
              if (m[1]) reverts.push(m[1]);
            }
            if (hasRollbackMarker || isRevertSubject) {
              for (const m of afterSubject.matchAll(/^This reverts commit ([0-9a-f]{40})\.\s*$/gm)) {
                if (m[1] && !reverts.includes(m[1])) reverts.push(m[1]);
              }
            }
          }
        }

        const blobs: Array<{ path: string; blobSha: string }> = [];
        field = readField();
        while (field !== null) {
          const line = field.replace(/^\n+/, '');
          if (!line) {
            field = readField();
            continue;
          }
          if (!line.startsWith(':')) break;
          const metaParts = line.slice(1).trim().split(/\s+/);
          const path = readField();
          if (path === null) throw new Error('ERR_GIT_HISTORY_TRUNCATED');
          const newBlob = metaParts[3];
          const status = metaParts[4];
          if ((status?.startsWith('R') || status?.startsWith('C')) && readField() === null) {
            throw new Error('ERR_GIT_HISTORY_TRUNCATED');
          }
          if (
            newBlob && !/^0+$/.test(newBlob) && (status === 'A' || status === 'M') &&
            path.startsWith('entries/') && path.endsWith('.md')
          ) {
            blobs.push({ path, blobSha: newBlob });
          }
          field = readField();
        }
        commits.push({ sha, reverts, blobs });
      }
      return commits;
    });

    const revertedShas = new Set<string>();
    const survivingChrono: ParsedCommit[] = [];
    for (const commit of commitsNewestFirst) {
      if (revertedShas.has(commit.sha)) continue;
      if (commit.reverts.length > 0) {
        for (const r of commit.reverts) revertedShas.add(r);
        continue;
      }
      survivingChrono.push(commit);
    }
    survivingChrono.reverse();

    const uniqueBlobs = Array.from(
      new Set(survivingChrono.flatMap((c) => c.blobs.map((b) => b.blobSha))),
    );
    if (uniqueBlobs.length === 0) return result;

    const blobContents = withGitOutput(this.repoDir, ['cat-file', '--batch'], (output) => {
      const contents = new Map<string, Omit<HistoricalEntryVersion, 'commitSha'>>();
      for (const requestedOid of uniqueBlobs) {
        const header = output.readUntil(0x0a)?.toString('utf8');
        if (!header) throw new Error('ERR_GIT_HISTORY_TRUNCATED');
        const [oid, kind, size] = header.split(' ');
        if (oid !== requestedOid || kind !== 'blob' || !size || !/^\d+$/.test(size)) {
          throw new Error('ERR_GIT_HISTORY_FORMAT');
        }
        const raw = output.readBytes(Number(size)).toString('utf8');
        if (output.readBytes(1)[0] !== 0x0a) throw new Error('ERR_GIT_HISTORY_FORMAT');
        try {
          const { frontmatter, body } = parseEntryMarkdown(raw);
          contents.set(oid, { frontmatter, body, contentHash: computeEntryContentHash(frontmatter, body) });
        } catch {
          // 保持旧版兼容：跳过无法解析的历史 Markdown。
        }
      }
      return contents;
    }, `${uniqueBlobs.join('\n')}\n`);

    for (const commit of survivingChrono) {
      for (const { blobSha } of commit.blobs) {
        const content = blobContents.get(blobSha);
        if (!content) continue;
        const { frontmatter, body, contentHash } = content;
        const list = result.get(frontmatter.id) ?? [];
        const prev = list[list.length - 1];
        if (prev && prev.frontmatter.version === frontmatter.version && prev.contentHash === contentHash) {
          // 相同版本及内容只刷新阶段等元数据，不产生重复历史版本。
          list[list.length - 1] = { frontmatter, body, commitSha: commit.sha, contentHash };
        } else {
          list.push({ frontmatter, body, commitSha: commit.sha, contentHash });
        }
        result.set(frontmatter.id, list);
      }
    }
    return result;
  }

  listDecisionGovernanceFiles(): DecisionGovernanceRecord[] {
    const dir = join(this.repoDir, 'governance', 'decisions');
    if (!existsSync(dir)) return [];
    const results: DecisionGovernanceRecord[] = [];
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      if (!dirent.isFile() || !dirent.name.endsWith('.json')) continue;
      const raw = readFileSync(join(dir, dirent.name), 'utf8');
      results.push(DecisionGovernanceRecordSchema.parse(JSON.parse(raw)));
    }
    return results.sort((a, b) => a.entry_id.localeCompare(b.entry_id));
  }

  listDomainPackFiles(): DomainPackRule[] {
    const dir = join(this.repoDir, 'governance', 'domain-packs');
    if (!existsSync(dir)) return [];
    const results: DomainPackRule[] = [];
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      if (!dirent.isFile() || !dirent.name.endsWith('.json')) continue;
      const raw = readFileSync(join(dir, dirent.name), 'utf8');
      results.push(DomainPackRuleSchema.parse(JSON.parse(raw)));
    }
    return results.sort((a, b) => a.pack_id.localeCompare(b.pack_id));
  }
}
