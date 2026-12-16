import { existsSync, lstatSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { recoverPublication } from './archive-publication.js';
import { ControlDatabase } from './control-db.js';
import { GitArchiveRepo } from './git-repo.js';
import { IndexDatabase, nextFirstValidFrom } from './index-db.js';
import { CaptureStreamStore } from './jsonl-streams.js';
import { resolveDataPaths } from './paths.js';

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

function assertReconcileDirectory(dirPath: string, label: string, expectedUid?: number): void {
  if (!existsSync(dirPath)) {
    throw new Error(`ERR_PREFLIGHT_MISSING_DATA: missing required directory ${label} (${dirPath})`);
  }
  const stat = lstatSync(dirPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`ERR_PREFLIGHT_INVALID_LAYOUT: ${label} must be a regular directory (${dirPath})`);
  }
  if (expectedUid !== undefined && stat.uid !== expectedUid) {
    throw new Error(
      `ERR_PREFLIGHT_BAD_OWNER: ${label} owner UID ${stat.uid} does not match expected UID ${expectedUid}`,
    );
  }
}

/**
 * 从 Git 归档与活跃 L1 流水无损重建 state/index.sqlite（INV-10）。
 * 不修改或删除 control.sqlite 业务表，仅更新 system_state.last_reconciled_git_head。
 */
export function rebuildIndex(
  dataDir: string,
  opts?: { expectedUid?: number },
): RebuildIndexResult {
  const paths = resolveDataPaths(dataDir);
  const expectedUid = opts?.expectedUid ?? process.getuid?.();
  assertReconcileDirectory(paths.root, 'data root', expectedUid);
  assertReconcileDirectory(paths.repoDir, 'repo', expectedUid);
  assertReconcileDirectory(join(paths.repoDir, '.git'), 'repo/.git', expectedUid);
  assertReconcileDirectory(paths.casDir, 'cas', expectedUid);
  assertReconcileDirectory(paths.casSha256Dir, 'cas/sha256', expectedUid);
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

    // 筛选当前允许入历史索引的 L1 非删除条目（INV-03/INV-08/P1-03）
    const eligibleHistoryIds = new Set<string>(
      headEntries
        .filter((e) => e.frontmatter.sensitivity === 'L1' && e.frontmatter.stage !== 'deleted')
        .map((e) => e.frontmatter.id),
    );

    // 纯按 Git trailer 回放未被撤回的有效历史版本（INV-10）
    const historyByEntry = gitRepo.readSurvivingEntryHistory();
    gitRepo.assertClean();
    const activeCaptures = captureStore.readAllActiveCaptures();
    const decisionGovs = gitRepo.listDecisionGovernanceFiles();
    const domainPacks = gitRepo.listDomainPackFiles();

    // 在单次 SQLite 事务内批量灌入重建索引，消除逐行 WAL 落盘开销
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

      // 对来源已删、升敏或缺失的观察条目重清当前与历史 FTS 记录（P1-05/P1-08）
      tmpIndexDb.purgeInvalidatedObservationFts({ treatMissingAsInvalid: true });

      // 从 repo/governance/ 重建决定治理记录与问题场景域包（INV-10）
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

    // 原子替换前将 WAL 合并回主索引文件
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
