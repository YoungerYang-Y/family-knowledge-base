import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { preflightProductionDataDir, rebuildIndex } from '@fkb/storage';

export function runReconcileCli(argv: string[]): void {
  let rebuild = false;
  let dataDir = process.env['FKB_DATA_DIR'] ?? '/var/lib/fkb';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--rebuild-index') {
      rebuild = true;
    } else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i]!;
    }
  }

  if (!rebuild) {
    console.error('Usage: fkb-reconcile --rebuild-index [--data-dir <path>]');
    process.exitCode = 1;
    return;
  }

  // v1.7 §2.4：在重建索引、补建目录或可写开库之前，先执行只读预检
  preflightProductionDataDir(dataDir, {
    idempotencyHmacKey: process.env['FKB_IDEMPOTENCY_HMAC_KEY'],
  });

  const result = rebuildIndex(dataDir);
  console.log(
    JSON.stringify({
      status: 'ok',
      dataDir: resolve(dataDir),
      ...result,
    }),
  );
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1]!)).href;

if (isMainModule) {
  runReconcileCli(process.argv.slice(2));
}
