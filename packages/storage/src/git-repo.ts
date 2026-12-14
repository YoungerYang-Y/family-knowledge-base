import { execFileSync } from 'node:child_process';
import {
  existsSync,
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
  const safeBody = isL2 ? `${L2_STUB_BODY_PLACEHOLDER}\n` : body;
  return matter.stringify(safeBody, serializableFm);
}

export function parseEntryMarkdown(raw: string): { frontmatter: EntryFrontmatter; body: string } {
  const parsed = matter(raw);
  const frontmatter = EntryFrontmatterSchema.parse(parsed.data);
  return {
    frontmatter,
    body: parsed.content.trim(),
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

  commitEntry(frontmatter: EntryFrontmatter, body: string, opts: CommitEntryOptions): string {
    const relPath = resolveEntryRelPath(frontmatter);
    const fullPath = join(this.repoDir, relPath);
    mkdirSync(dirname(fullPath), { recursive: true, mode: 0o700 });

    const serialized = serializeEntryMarkdown(frontmatter, body);
    const tmpPath = `${fullPath}.tmp.${process.pid}`;
    writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, fullPath);

    this.git(['add', '--', relPath]);

    // If file content is byte-identical to HEAD, avoid empty commit failure
    const stagedStatus = this.git(['status', '--porcelain', '--', relPath]);
    if (!stagedStatus) {
      return this.getHeadSha()!;
    }

    const actor = `${assertSafeTrailerValue('actorUserId', opts.actorUserId)}/${assertSafeTrailerValue('actorClientId', opts.actorClientId)}`;
    const trailers = [`FKB-Actor: ${actor}`];
    if (opts.batchId) {
      trailers.push(`FKB-Batch-Id: ${assertSafeTrailerValue('batchId', opts.batchId)}`);
    }

    this.git(['commit', '-m', opts.message, '-m', trailers.join('\n')]);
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
