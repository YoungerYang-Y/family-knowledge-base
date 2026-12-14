import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { VaultKeyring } from '@fkb/crypto';
import { ControlDatabase, ensureDataLayout, GitArchiveRepo } from '@fkb/storage';
import { generateBearerToken, hashBearerToken } from '../auth-gateway.js';

export interface InitVaultResult {
  dataDir: string;
  vaultConfigFile: string;
  recipient: string;
  adminUserId: string;
  initialClientId: string;
  initialBearerToken: string;
}

export async function initVaultDataDir(opts: {
  dataDir: string;
  masterPassphrase: string;
  adminUserId?: string;
  adminDisplayName?: string;
}): Promise<InitVaultResult> {
  const paths = ensureDataLayout(opts.dataDir);
  if (existsSync(paths.vaultConfigFile)) {
    throw new Error(`ERR_ALREADY_INITIALIZED: ${paths.vaultConfigFile} already exists`);
  }

  const vaultConfig = await VaultKeyring.initialize(opts.masterPassphrase);
  writeFileSync(paths.vaultConfigFile, JSON.stringify(vaultConfig, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });

  const repo = new GitArchiveRepo(paths.repoDir);
  repo.init();

  const adminUserId = opts.adminUserId ?? 'u_admin';
  const adminDisplayName = opts.adminDisplayName ?? 'Admin';
  const initialClientId = 'c_admin_daily';
  const initialBearerToken = generateBearerToken();
  const nowIso = new Date().toISOString();

  const controlDb = new ControlDatabase(paths.controlDbFile);
  try {
    controlDb.upsertUser({
      user_id: adminUserId,
      display_name: adminDisplayName,
      role: 'admin',
      allowed_workspaces_json: JSON.stringify(['coding']),
      l2_arbiter_user_id: adminUserId,
      status: 'ACTIVE',
      created_at: nowIso,
    });
    controlDb.upsertClientCredential({
      client_id: initialClientId,
      user_id: adminUserId,
      label: 'Initial Admin Daily Credential',
      auth_type: 'bearer',
      secret_hash: hashBearerToken(initialBearerToken),
      allowed_audiences_json: JSON.stringify(['private', 'family', 'workspace']),
      workspace_whitelist_json: null,
      can_curate: 0,
      rate_limit_rpm: 60,
      daily_write_quota: 300,
      revoked_at: null,
      created_at: nowIso,
    });
    controlDb.setState('auto_archive_dry_run', 'true', nowIso);
  } finally {
    controlDb.close();
  }

  return {
    dataDir: paths.root,
    vaultConfigFile: paths.vaultConfigFile,
    recipient: vaultConfig.recipient,
    adminUserId,
    initialClientId,
    initialBearerToken,
  };
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1]!)).href;

if (isMainModule) {
  const args = process.argv.slice(2);
  let dataDir = process.env['FKB_DATA_DIR'] ?? '/var/lib/fkb';
  let passphrase = process.env['FKB_MASTER_PASSPHRASE'] ?? '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--data-dir' && args[i + 1]) dataDir = args[++i]!;
    if (args[i] === '--passphrase' && args[i + 1]) passphrase = args[++i]!;
  }
  if (!passphrase) {
    console.error('Usage: fkb-init-vault --data-dir <path> --passphrase <>=12 chars>');
    process.exit(1);
  }
  initVaultDataDir({ dataDir, masterPassphrase: passphrase })
    .then((res) => console.log(JSON.stringify(res, null, 2)))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
