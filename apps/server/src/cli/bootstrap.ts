import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { detectL3Violation, VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import { EntryFrontmatterSchema } from '@fkb/schema';
import {
  ControlDatabase,
  ensureDataLayout,
  GitArchiveRepo,
  parseEntryMarkdown,
  rebuildIndex,
  IndexDatabase,
  publishArchive,
  VaultL2Store,
} from '@fkb/storage';

export interface BootstrapOptions {
  dataDir: string;
  sourceDir: string;
  dryRun: boolean;
}

export interface BootstrapResult {
  dryRun: boolean;
  totalFiles: number;
  l1Count: number;
  l2Count: number;
  gitCommitSha: string | null;
}

function collectMarkdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.md')) results.push(full);
    }
  };
  walk(dir);
  return results.sort();
}

/**
 * v1.1 P1: Offline genesis import bypassing MCP capture/proposal queues.
 * - Full schema validation + L3 hard-block aborting with exact file path.
 * - L2 entries are public-key sealed directly into vault_l2/archived/ + redacted Git stub (works when LOCKED).
 * - Produces a single genesis Git commit (`chore(bootstrap): genesis import`) with anti-rerun guard.
 */
export async function runGenesisBootstrap(opts: BootstrapOptions): Promise<BootstrapResult> {
  const paths = ensureDataLayout(opts.dataDir);
  const controlDb = new ControlDatabase(paths.controlDbFile);

  try {
    if (!opts.dryRun && controlDb.getState('genesis_bootstrapped_at')) {
      throw new Error(
        `ERR_BOOTSTRAP_ALREADY_DONE: genesis import already ran at ${controlDb.getState('genesis_bootstrapped_at')}`,
      );
    }

    const files = collectMarkdownFiles(opts.sourceDir);
    const parsedEntries = files.map((filePath) => {
      const raw = readFileSync(filePath, 'utf8');
      const l3 = detectL3Violation(raw);
      if (l3) {
        throw new Error(`ERR_L3_RAW_FORBIDDEN: ${filePath} triggered L3 rule ${l3}`);
      }
      const { frontmatter, body } = parseEntryMarkdown(raw);
      const validated = EntryFrontmatterSchema.parse({
        ...frontmatter,
        ...(frontmatter.knowledge_kind !== 'observation' &&
        frontmatter.knowledge_kind !== 'suggestion' &&
        frontmatter.knowledge_kind !== 'reference' &&
        frontmatter.confidence === 'verified'
          ? { origin_verified: true }
          : {}),
      });
      return { filePath, frontmatter: validated, body };
    });

    if (new Set(parsedEntries.map(e => e.frontmatter.id)).size !== parsedEntries.length) {
      throw new Error('ERR_DUPLICATE_ENTRY_ID: repeated bootstrap entry');
    }
    const l2Count = parsedEntries.filter((e) => e.frontmatter.sensitivity === 'L2').length;
    const l1Count = parsedEntries.length - l2Count;

    if (opts.dryRun) {
      return {
        dryRun: true,
        totalFiles: parsedEntries.length,
        l1Count,
        l2Count,
        gitCommitSha: null,
      };
    }

    if (!existsSync(paths.vaultConfigFile)) {
      throw new Error(`ERR_VAULT_NOT_INITIALIZED: missing ${paths.vaultConfigFile}`);
    }
    const vaultConfig = JSON.parse(readFileSync(paths.vaultConfigFile, 'utf8')) as VaultConfigFile;
    const keyring = new VaultKeyring(vaultConfig);
    const vaultStore = new VaultL2Store(paths.vaultL2Dir, keyring);

    const repo = new GitArchiveRepo(paths.repoDir);
    repo.init();

    const writes: Array<() => string> = [];
    for (const { frontmatter, body } of parsedEntries) {
      if (frontmatter.sensitivity === 'L2') {
        writes.push(await vaultStore.prepareArchived({
          id: frontmatter.id, version: frontmatter.version, body, ext: frontmatter.ext,
        }));
      }
    }

    let gitCommitSha: string | null = null;
    if (parsedEntries.length > 0) {
      rebuildIndex(paths.root);
      const indexDb = new IndexDatabase(paths.indexDbFile);
      try {
        if (parsedEntries.some(e => indexDb.getEntryMeta(e.frontmatter.id))) {
          throw new Error('ERR_DUPLICATE_ENTRY_ID: bootstrap would overwrite an existing entry');
        }
        gitCommitSha = publishArchive(
          { paths, gitRepo: repo, controlDb, indexDb }, parsedEntries,
          { message: 'chore(bootstrap): genesis import', actorUserId: 'bootstrap', actorClientId: 'cli' },
          () => controlDb.setState('genesis_bootstrapped_at', new Date().toISOString()),
          () => { for (const write of writes) write(); },
        );
      } finally {
        indexDb.close();
      }
    }

    return {
      dryRun: false,
      totalFiles: parsedEntries.length,
      l1Count,
      l2Count,
      gitCommitSha,
    };
  } finally {
    if (controlDb.db.open) {
      controlDb.close();
    }
  }
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1]!)).href;

if (isMainModule) {
  const args = process.argv.slice(2);
  let dataDir = process.env['FKB_DATA_DIR'] ?? '/var/lib/fkb';
  let sourceDir = '';
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--data-dir' && args[i + 1]) dataDir = args[++i]!;
    if (args[i] === '--dir' && args[i + 1]) sourceDir = args[++i]!;
    if (args[i] === '--dry-run') dryRun = true;
  }
  if (!sourceDir) {
    console.error('Usage: fkb-bootstrap --dir <init-data-dir> [--data-dir <path>] [--dry-run]');
    process.exit(1);
  }
  runGenesisBootstrap({ dataDir, sourceDir, dryRun })
    .then((res) => console.log(JSON.stringify(res, null, 2)))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
