import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface CasStoreResult {
  sha256: string;
  ext: string;
  size: number;
  relPath: string;
  deduplicated: boolean;
}

const SAFE_EXT_REGEX = /^[a-z0-9]{1,10}$/;
const SHA256_REGEX = /^[a-f0-9]{64}$/;

function normalizeExt(rawExt: string): string {
  const clean = rawExt.replace(/^\./, '').toLowerCase();
  if (!SAFE_EXT_REGEX.test(clean)) {
    throw new Error(`ERR_INVALID_ATTACHMENT_EXT: "${rawExt}"`);
  }
  return clean;
}

export class CasAttachmentStore {
  private readonly sha256Dir: string;

  constructor(casSha256Dir: string) {
    this.sha256Dir = casSha256Dir;
    mkdirSync(this.sha256Dir, { recursive: true, mode: 0o700 });
  }

  put(content: Buffer, rawExt: string): CasStoreResult {
    const ext = normalizeExt(rawExt);
    const sha256 = createHash('sha256').update(content).digest('hex');
    const prefix = sha256.slice(0, 2);
    const relPath = join('sha256', prefix, `${sha256}.${ext}`);
    const bucketDir = join(this.sha256Dir, prefix);
    const targetPath = join(bucketDir, `${sha256}.${ext}`);

    if (existsSync(targetPath)) {
      return {
        sha256,
        ext,
        size: content.length,
        relPath,
        deduplicated: true,
      };
    }

    mkdirSync(bucketDir, { recursive: true, mode: 0o700 });
    const tmpPath = `${targetPath}.tmp.${process.pid}`;
    writeFileSync(tmpPath, content, { mode: 0o600 });
    renameSync(tmpPath, targetPath);

    return {
      sha256,
      ext,
      size: content.length,
      relPath,
      deduplicated: false,
    };
  }

  exists(sha256: string, rawExt: string): boolean {
    if (!SHA256_REGEX.test(sha256)) return false;
    const ext = normalizeExt(rawExt);
    return existsSync(join(this.sha256Dir, sha256.slice(0, 2), `${sha256}.${ext}`));
  }

  get(sha256: string, rawExt: string): Buffer {
    if (!SHA256_REGEX.test(sha256)) {
      throw new Error(`ERR_INVALID_SHA256: "${sha256}"`);
    }
    const ext = normalizeExt(rawExt);
    return readFileSync(join(this.sha256Dir, sha256.slice(0, 2), `${sha256}.${ext}`));
  }
}
