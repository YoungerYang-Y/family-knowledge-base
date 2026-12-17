import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EntryFrontmatter } from '@fkb/schema';
import { ControlDatabase } from './control-db.js';
import {
  GitArchiveRepo,
  resolveEntryRelPath,
  type CommitEntryOptions,
  type RepoExtraFile,
} from './git-repo.js';
import type { IndexDatabase } from './index-db.js';
import type { FkbDataPaths } from './paths.js';

export class ArchivePostCommitError extends Error {
  public readonly committed = true;
  public readonly committedSha: string;
  public readonly stage: 'journal_remove' | 'index_scrub';
  public override readonly cause: unknown;

  constructor(committedSha: string, stage: 'journal_remove' | 'index_scrub', cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Archive committed (${committedSha}) but post-commit ${stage} failed: ${detail}`);
    this.name = 'ArchivePostCommitError';
    this.committedSha = committedSha;
    this.stage = stage;
    this.cause = cause;
  }
}

export interface ArchiveStores {
  paths: FkbDataPaths;
  gitRepo: GitArchiveRepo;
  indexDb: IndexDatabase;
  controlDb: ControlDatabase;
}

interface PendingPublication {
  id: string;
  parent: string | null;
  files: string[];
  previous: { id: string; ciphertext: string | null }[];
}

const CHECKPOINT = 'last_archive_transaction';
const journalPath = (paths: FkbDataPaths) => join(paths.stateDir, 'archive-pending.json');
const sealedPath = (paths: FkbDataPaths, id: string) => join(paths.vaultL2ArchivedDir, id + '.sealed');

function restore(paths: FkbDataPaths, repo: GitArchiveRepo, pending: PendingPublication): void {
  repo.undoPublication(pending.id, pending.parent, pending.files);
  for (const { id, ciphertext } of pending.previous) {
    const target = sealedPath(paths, id);
    if (ciphertext === null) {
      rmSync(target, { force: true });
    } else if (!existsSync(target) || readFileSync(target, 'utf8') !== ciphertext) {
      const tmp = target + '.restoring';
      writeFileSync(tmp, ciphertext, { mode: 0o600, flush: true });
      renameSync(tmp, target);
    }
  }
}

const RECOVERABLE_FILE_REGEX =
  /^(?:entries\/(family|(?:private|workspace)\/[a-zA-Z0-9_-]{1,64})\/[a-zA-Z0-9]{26}\.md|governance\/decisions\/[a-zA-Z0-9]{26}\.json|governance\/domain-packs\/[a-z0-9-]{1,64}\.json)$/;

/** 若发布日志对应事务已写入控制库检查点，安全删除残留发布日志（供收尾重试调用）。 */
export function clearCommittedArchiveJournal(paths: FkbDataPaths, controlDb: ControlDatabase): boolean {
  const journal = journalPath(paths);
  if (!existsSync(journal)) return false;
  const pending = JSON.parse(readFileSync(journal, 'utf8')) as Partial<PendingPublication>;
  if (typeof pending.id === 'string' && controlDb.getState(CHECKPOINT) === pending.id) {
    rmSync(journal, { force: true });
    return true;
  }
  return false;
}

/** 进程中断后，依据与审批/幂等同一控制库事务的完成标记决定保留或撤销。 */
export function recoverPublication(paths: FkbDataPaths): { recovered: boolean; rolledBack: boolean } {
  const journal = journalPath(paths);
  if (!existsSync(journal)) return { recovered: false, rolledBack: false };
  const pending = JSON.parse(readFileSync(journal, 'utf8')) as PendingPublication;
  if (
    !existsSync(paths.controlDbFile) ||
    !/^[a-f0-9-]{36}$/.test(pending.id) ||
    (pending.parent !== null && !/^[a-f0-9]{40,64}$/.test(pending.parent)) ||
    !pending.files.length ||
    !pending.files.every((f) => RECOVERABLE_FILE_REGEX.test(f)) ||
    !pending.previous.every(
      (p) =>
        /^[a-zA-Z0-9]{26}$/.test(p.id) &&
        pending.files.some((f) => f.endsWith('/' + p.id + '.md')) &&
        (p.ciphertext === null || p.ciphertext.startsWith('-----BEGIN AGE ENCRYPTED FILE-----')),
    )
  ) {
    throw new Error('ERR_ARCHIVE_RECOVERY_INVALID');
  }
  const control = new ControlDatabase(paths.controlDbFile);
  let rolledBack = false;
  try {
    if (control.getState(CHECKPOINT) !== pending.id) {
      restore(paths, new GitArchiveRepo(paths.repoDir), pending);
      rolledBack = true;
    }
    rmSync(journal);
  } finally {
    control.close();
  }
  return { recovered: true, rolledBack };
}

/** 单写进程内同步发布。持久化回滚记录中只有路径、提交标识和旧密文。 */
export function publishArchive(
  stores: ArchiveStores,
  entries: { frontmatter: EntryFrontmatter; body: string }[],
  actor: CommitEntryOptions,
  finalize: (sha: string) => void,
  writeSealed?: () => void,
  extraFiles: RepoExtraFile[] = [],
  afterIndexUpsert?: (sha: string) => void,
): string {
  const { paths, gitRepo, controlDb, indexDb } = stores;
  const journal = journalPath(paths);
  if (existsSync(journal)) throw new Error('ERR_ARCHIVE_RECOVERY_REQUIRED');
  gitRepo.assertClean();
  const pending: PendingPublication = {
    id: randomUUID(),
    parent: gitRepo.getHeadSha(),
    files: [
      ...entries.map((e) => resolveEntryRelPath(e.frontmatter)),
      ...extraFiles.map((f) => f.relPath),
    ],
    previous: entries
      .filter((e) => e.frontmatter.sensitivity === 'L2' && writeSealed)
      .map(({ frontmatter }) => {
        const path = sealedPath(paths, frontmatter.id);
        return { id: frontmatter.id, ciphertext: existsSync(path) ? readFileSync(path, 'utf8') : null };
      }),
  };
  writeFileSync(journal + '.tmp', JSON.stringify(pending), { mode: 0o600, flush: true });
  renameSync(journal + '.tmp', journal);
  let indexCommitted = false;
  let sha: string;
  try {
    sha = controlDb.db.transaction(() => {
      const committed = indexDb.db.transaction(() => {
        const head = gitRepo.commitEntries(entries, { ...actor, transactionId: pending.id }, extraFiles);
        for (const { frontmatter, body } of entries) {
          indexDb.upsertEntry(frontmatter, body, head);
          indexDb.markCapturesConsolidated(frontmatter.source.capture_ids);
        }
        afterIndexUpsert?.(head);
        finalize(head);
        controlDb.setState('last_reconciled_git_head', head);
        controlDb.setState(CHECKPOINT, pending.id);
        writeSealed?.();
        return head;
      })();
      indexCommitted = true;
      return committed;
    })();
  } catch (err) {
    try {
      restore(paths, gitRepo, pending);
      // 若控制库提交失败而派生库已提交，保留恢复记录，停用索引直至重建。
      if (indexCommitted) throw new Error('ERR_ARCHIVE_RECOVERY_REQUIRED');
      rmSync(journal);
    } catch (rollbackError) {
      indexDb.close();
      throw new AggregateError([err, rollbackError], 'ERR_ARCHIVE_RECOVERY_REQUIRED');
    }
    throw err;
  }
  try {
    rmSync(journal);
  } catch (postErr) {
    throw new ArchivePostCommitError(sha, 'journal_remove', postErr);
  }
  if (entries.some((e) => e.frontmatter.sensitivity === 'L2' || e.frontmatter.stage === 'deleted')) {
    try {
      indexDb.scrubDeletedPlaintext();
    } catch (postErr) {
      throw new ArchivePostCommitError(sha, 'index_scrub', postErr);
    }
  }
  return sha;
}
