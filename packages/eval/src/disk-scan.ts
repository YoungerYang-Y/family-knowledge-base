import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface DiskLeakScanOptions {
  /** Skip files ending with any of these suffixes (e.g. ['.sealed'] when scanning for L2 plaintext leaks). */
  ignoreSuffixes?: string[];
}

/**
 * Recursively scans every file under `sandboxDir` at the raw byte level
 * and throws if any forbidden plaintext substring appears anywhere on disk.
 */
export function assertZeroDiskLeak(
  sandboxDir: string,
  forbidden: string[],
  opts?: DiskLeakScanOptions,
): void {
  const ignoreSuffixes = opts?.ignoreSuffixes ?? [];

  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return [full];
    });

  for (const file of walk(sandboxDir)) {
    if (ignoreSuffixes.some((suffix) => file.endsWith(suffix))) {
      continue;
    }
    const raw = readFileSync(file);
    for (const needle of forbidden) {
      if (raw.includes(Buffer.from(needle, 'utf8'))) {
        throw new Error(`CRITICAL_DISK_LEAK: ${file} contains forbidden plaintext "${needle}"`);
      }
    }
  }
}
