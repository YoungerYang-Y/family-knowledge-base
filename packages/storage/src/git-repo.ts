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
import { EntryFrontmatterSchema, type EntryFrontmatter } from '@fkb/schema';
import matter from 'gray-matter';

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
    isL2 ? { ...validated, ext: undefined } : validated,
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
    }).trim();
  }

  init(): void {
    mkdirSync(this.repoDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(this.repoDir, 'entries'), { recursive: true, mode: 0o700 });
    mkdirSync(join(this.repoDir, 'tombstones'), { recursive: true, mode: 0o700 });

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
    if (this.git(['status', '--porcelain', '--untracked-files=all', '--ignored', '--', 'entries'])) {
      throw new Error('ERR_ARCHIVE_DIRTY: reconcile uncommitted entries before continuing');
    }
  }

  commitEntry(frontmatter: EntryFrontmatter, body: string, opts: CommitEntryOptions): string {
    return this.commitEntries([{ frontmatter, body }], opts);
  }

  /** 同一次取代的前后两条记录共用一个提交，回滚时一起还原。 */
  commitEntries(entries: { frontmatter: EntryFrontmatter; body: string }[], opts: CommitEntryOptions): string {
    const files = entries.map(({ frontmatter, body }) => ({
      path: resolveEntryRelPath(frontmatter),
      content: serializeEntryMarkdown(frontmatter, body),
    }));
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
    this.git(['commit', '-m', opts.message, '-m', trailers.join('\n'), '--', ...paths]);
    return this.getHeadSha()!;
  }

  /**
   * Reverts commits in the exact order given (caller passes reverse-chronological list).
   * Stops immediately and aborts on merge conflict (v1.1 P5).
   */
  revertCommits(commitShas: string[]): RevertBatchResult {
    const revertedShas: string[] = [];
    for (const sha of commitShas) {
      try {
        this.git(['revert', '--no-edit', sha]);
        revertedShas.push(sha);
      } catch {
        try {
          this.git(['revert', '--abort']);
        } catch {
          // ignore if revert did not leave sequencer state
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
    try {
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

  readEntryFile(relPath: string): ParsedEntryFile {
    const fullPath = join(this.repoDir, relPath);
    const raw = readFileSync(fullPath, 'utf8');
    const { frontmatter, body } = parseEntryMarkdown(raw);
    const commitSha = this.getFileLastCommitSha(relPath);
    return { relPath, frontmatter, body, commitSha };
  }
}
