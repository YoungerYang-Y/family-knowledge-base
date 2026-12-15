import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface FkbDataPaths {
  root: string;
  configDir: string;
  vaultConfigFile: string;
  repoDir: string;
  repoEntriesDir: string;
  repoTombstonesDir: string;
  repoGovernanceDir: string;
  repoDecisionsDir: string;
  repoDomainPacksDir: string;
  vaultL2Dir: string;
  vaultL2ArchivedDir: string;
  vaultL2QuarantineDir: string;
  casDir: string;
  casSha256Dir: string;
  streamsDir: string;
  capturesDir: string;
  auditDir: string;
  stateDir: string;
  controlDbFile: string;
  indexDbFile: string;
}

export function resolveDataPaths(dataDir: string): FkbDataPaths {
  const root = resolve(dataDir);
  const configDir = join(root, 'config');
  const repoDir = join(root, 'repo');
  const vaultL2Dir = join(root, 'vault_l2');
  const casDir = join(root, 'cas');
  const streamsDir = join(root, 'streams');
  const stateDir = join(root, 'state');

  return {
    root,
    configDir,
    vaultConfigFile: join(configDir, 'vault.json'),
    repoDir,
    repoEntriesDir: join(repoDir, 'entries'),
    repoTombstonesDir: join(repoDir, 'tombstones'),
    repoGovernanceDir: join(repoDir, 'governance'),
    repoDecisionsDir: join(repoDir, 'governance', 'decisions'),
    repoDomainPacksDir: join(repoDir, 'governance', 'domain-packs'),
    vaultL2Dir,
    vaultL2ArchivedDir: join(vaultL2Dir, 'archived'),
    vaultL2QuarantineDir: join(vaultL2Dir, 'quarantine'),
    casDir,
    casSha256Dir: join(casDir, 'sha256'),
    streamsDir,
    capturesDir: join(streamsDir, 'captures'),
    auditDir: join(streamsDir, 'audit'),
    stateDir,
    controlDbFile: join(stateDir, 'control.sqlite'),
    indexDbFile: join(stateDir, 'index.sqlite'),
  };
}

export function ensureDataLayout(dataDir: string): FkbDataPaths {
  const paths = resolveDataPaths(dataDir);
  const dirs = [
    paths.root,
    paths.configDir,
    paths.repoDir,
    paths.repoEntriesDir,
    paths.repoTombstonesDir,
    paths.repoGovernanceDir,
    paths.repoDecisionsDir,
    paths.repoDomainPacksDir,
    paths.vaultL2Dir,
    paths.vaultL2ArchivedDir,
    paths.vaultL2QuarantineDir,
    paths.casDir,
    paths.casSha256Dir,
    paths.streamsDir,
    paths.capturesDir,
    paths.auditDir,
    paths.stateDir,
  ];
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return paths;
}
