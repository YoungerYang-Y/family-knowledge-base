import { existsSync, renameSync, unlinkSync } from 'node:fs';
import { recoverPublication } from './archive-publication.js';
import { ControlDatabase } from './control-db.js';
import { GitArchiveRepo } from './git-repo.js';
import { IndexDatabase } from './index-db.js';
import { CaptureStreamStore } from './jsonl-streams.js';
import { ensureDataLayout } from './paths.js';

export interface RebuildIndexResult {
  entriesIndexed: number;
  capturesIndexed: number;
  gitHead: string | null;
}

function removeSqliteSidecars(dbPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    const p = `${dbPath}${suffix}`;
    if (existsSync(p)) {
      unlinkSync(p);
    }
  }
}

/**
 * Losslessly rebuilds state/index.sqlite from Git archive + active L1 capture streams (INV-10).
 * Never mutates or drops control.sqlite tables; updates system_state.last_reconciled_git_head.
 */
export function rebuildIndex(dataDir: string): RebuildIndexResult {
  const paths = ensureDataLayout(dataDir);
  recoverPublication(paths);
  const gitRepo = new GitArchiveRepo(paths.repoDir);
  const captureStore = new CaptureStreamStore(paths.capturesDir);

  const tmpIndexPath = `${paths.indexDbFile}.rebuilding.${process.pid}`;
  if (existsSync(tmpIndexPath)) {
    unlinkSync(tmpIndexPath);
  }
  removeSqliteSidecars(tmpIndexPath);

  let entriesIndexed = 0;
  let capturesIndexed = 0;

  const tmpIndexDb = new IndexDatabase(tmpIndexPath);
  const consolidatedCaptureIds = new Set<string>();
  const entryPathsById = new Map<string, string>();
  let failed = false;
  try {
    const entryFiles = gitRepo.listEntryFiles();
    for (const relPath of entryFiles) {
      const parsed = gitRepo.readEntryFile(relPath);
      const previousPath = entryPathsById.get(parsed.frontmatter.id);
      if (previousPath !== undefined) {
        throw new Error(`ERR_DUPLICATE_ENTRY_ID: ${parsed.frontmatter.id} in ${previousPath} and ${relPath}`);
      }
      entryPathsById.set(parsed.frontmatter.id, relPath);
      const bodyPlain = parsed.frontmatter.sensitivity === 'L2' ? null : parsed.body;
      tmpIndexDb.upsertEntry(parsed.frontmatter, bodyPlain, parsed.commitSha);
      for (const cid of parsed.frontmatter.source.capture_ids) {
        consolidatedCaptureIds.add(cid);
      }
      entriesIndexed++;
    }

    gitRepo.assertClean();
    const activeCaptures = captureStore.readAllActiveCaptures();
    for (const cap of activeCaptures) {
      tmpIndexDb.upsertCaptureRecent({
        id: cap.id,
        user_id: cap.user_id,
        client_id: cap.client_id,
        audience: cap.audience,
        owner_id: cap.owner_id ?? null,
        domain: cap.domain,
        kind: cap.kind,
        content_l1: cap.content,
        recorded_at: cap.recorded_at,
        consolidated: consolidatedCaptureIds.has(cap.id) ? 1 : 0,
      });
      capturesIndexed++;
    }
    // Checkpoint WAL into main database file before atomic swap
    tmpIndexDb.db.pragma('wal_checkpoint(TRUNCATE)');
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    tmpIndexDb.close();
    if (failed) {
      if (existsSync(tmpIndexPath)) {
        unlinkSync(tmpIndexPath);
      }
      removeSqliteSidecars(tmpIndexPath);
    }
  }

  removeSqliteSidecars(tmpIndexPath);
  removeSqliteSidecars(paths.indexDbFile);
  renameSync(tmpIndexPath, paths.indexDbFile);

  const gitHead = gitRepo.getHeadSha();
  if (existsSync(paths.controlDbFile)) {
    const controlDb = new ControlDatabase(paths.controlDbFile);
    try {
      controlDb.setState('last_reconciled_git_head', gitHead ?? 'EMPTY');
    } finally {
      controlDb.close();
    }
  }

  return { entriesIndexed, capturesIndexed, gitHead };
}
