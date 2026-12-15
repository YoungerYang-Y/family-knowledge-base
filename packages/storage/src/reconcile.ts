import { existsSync, renameSync, unlinkSync } from 'node:fs';
import { recoverPublication } from './archive-publication.js';
import { ControlDatabase } from './control-db.js';
import { GitArchiveRepo } from './git-repo.js';
import { IndexDatabase, nextFirstValidFrom } from './index-db.js';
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
    const parsedEntries = gitRepo.readEntryFiles();
    const headEntries: Array<ReturnType<GitArchiveRepo['readEntryFile']>> = [];
    for (const parsed of parsedEntries) {
      const previousPath = entryPathsById.get(parsed.frontmatter.id);
      if (previousPath !== undefined) {
        throw new Error(`ERR_DUPLICATE_ENTRY_ID: ${parsed.frontmatter.id} in ${previousPath} and ${parsed.relPath}`);
      }
      entryPathsById.set(parsed.frontmatter.id, parsed.relPath);
      headEntries.push(parsed);
    }

    // Determine which entries are currently eligible for historical L1 indexing (INV-03/INV-08/P1-03)
    const eligibleHistoryIds = new Set<string>(
      headEntries
        .filter((e) => e.frontmatter.sensitivity === 'L1' && e.frontmatter.stage !== 'deleted')
        .map((e) => e.frontmatter.id),
    );

    // Replay surviving non-reverted Git history purely from Git trailers (INV-10)
    const historyByEntry = gitRepo.readSurvivingEntryHistory();
    gitRepo.assertClean();
    const activeCaptures = captureStore.readAllActiveCaptures();
    const decisionGovs = gitRepo.listDecisionGovernanceFiles();
    const domainPacks = gitRepo.listDomainPackFiles();

    // Populate the rebuilt index inside a single SQLite transaction to eliminate per-row WAL fsync overhead
    const populate = tmpIndexDb.db.transaction(() => {
      const earliestValidFromById = new Map<string, string>();
      const indexedHistoryKeys = new Set<string>();
      for (const [entryId, versions] of historyByEntry.entries()) {
        let previous: Parameters<typeof nextFirstValidFrom>[0];
        for (const { frontmatter: fm } of versions) {
          previous = {
            stage: fm.stage, recorded_at: fm.recorded_at, deprecated_at: fm.deprecated_at ?? null,
            first_valid_from: nextFirstValidFrom(previous, fm),
          };
        }
        if (previous) earliestValidFromById.set(entryId, previous.first_valid_from);
        if (!eligibleHistoryIds.has(entryId)) continue;
        let seq = 0;
        for (const ver of versions) {
          if (ver.frontmatter.sensitivity !== 'L1' || ver.frontmatter.stage === 'deleted') continue;
          seq++;
          tmpIndexDb.upsertHistoryRevision(ver.frontmatter, ver.body, ver.commitSha, seq);
          indexedHistoryKeys.add(`${ver.frontmatter.id}:${ver.frontmatter.version}:${ver.commitSha}`);
        }
      }

      for (const parsed of headEntries) {
        const bodyPlain = parsed.frontmatter.sensitivity === 'L2' ? null : parsed.body;
        const headHistKey = `${parsed.frontmatter.id}:${parsed.frontmatter.version}:${parsed.commitSha}`;
        tmpIndexDb.upsertEntry(parsed.frontmatter, bodyPlain, parsed.commitSha, {
          firstValidFrom: earliestValidFromById.get(parsed.frontmatter.id) ?? parsed.frontmatter.valid_from,
          bulkRebuild: true,
          skipHistoryUpsert: indexedHistoryKeys.has(headHistKey),
        });
        for (const cid of parsed.frontmatter.source.capture_ids) {
          consolidatedCaptureIds.add(cid);
        }
        entriesIndexed++;
      }

      // Re-purge observation FTS rows (current & per-version historical) for any deleted/non-L1/missing source lineage (P1-05/P1-08)
      tmpIndexDb.purgeInvalidatedObservationFts({ treatMissingAsInvalid: true });

      // Rebuild decision governance & domain pack rules from repo/governance/ (INV-10)
      for (const gov of decisionGovs) {
        tmpIndexDb.upsertDecisionGovernance(gov);
      }
      for (const pack of domainPacks) {
        tmpIndexDb.upsertDomainPack(pack);
      }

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
          occurred_at: cap.occurred_at ?? null,
          consolidated: consolidatedCaptureIds.has(cap.id) ? 1 : 0,
        });
        capturesIndexed++;
      }
    });
    populate();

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
