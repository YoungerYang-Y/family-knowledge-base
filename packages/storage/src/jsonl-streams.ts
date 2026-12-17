import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Audience } from '@fkb/schema';

export interface CaptureStreamRecord {
  id: string;
  recorded_at: string;
  occurred_at?: string;
  user_id: string;
  client_id: string;
  audience: Audience;
  owner_id?: string;
  domain: string;
  kind: 'note' | 'event';
  content: string;
  sha256: string;
}

export interface CaptureTombstoneRecord {
  capture_id: string;
  recorded_at: string;
  user_id: string;
  client_id: string;
  sha256: string;
}

export interface AuditLogInput {
  timestamp: string;
  actor_user_id: string;
  actor_client_id: string;
  action: string;
  target_ids: string[];
  result: string;
  /** Must be age-armored if containing L2 context; NEVER contain L3 raw data. */
  sealed_detail?: string;
}

export interface AuditLogRecord extends AuditLogInput {
  seq: number;
  prev_hash: string;
  hash: string;
}

const YYYY_MM_REGEX = /^\d{4}-\d{2}$/;

function extractYearMonth(isoTimestamp: string): string {
  const ym = isoTimestamp.slice(0, 7);
  if (!YYYY_MM_REGEX.test(ym)) {
    throw new Error(`ERR_INVALID_TIMESTAMP: cannot extract YYYY-MM from "${isoTimestamp}"`);
  }
  return ym;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export class CaptureStreamStore {
  private readonly capturesDir: string;

  constructor(capturesDir: string) {
    this.capturesDir = capturesDir;
    mkdirSync(this.capturesDir, { recursive: true, mode: 0o700 });
  }

  appendCapture(input: Omit<CaptureStreamRecord, 'sha256'>): CaptureStreamRecord {
    const ym = extractYearMonth(input.recorded_at);
    const record: CaptureStreamRecord = {
      ...input,
      sha256: sha256Hex(input.content),
    };
    const filePath = join(this.capturesDir, `captures-${ym}.jsonl`);
    appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    return record;
  }

  readMonth(yearMonth: string): CaptureStreamRecord[] {
    if (!YYYY_MM_REGEX.test(yearMonth)) {
      throw new Error(`ERR_INVALID_YEAR_MONTH: ${yearMonth}`);
    }
    const filePath = join(this.capturesDir, `captures-${yearMonth}.jsonl`);
    if (!existsSync(filePath)) return [];
    const lines = readFileSync(filePath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0);
    return lines.map((line) => JSON.parse(line) as CaptureStreamRecord);
  }

  readAllActiveCaptures(): CaptureStreamRecord[] {
    if (!existsSync(this.capturesDir)) return [];
    const files = readdirSync(this.capturesDir)
      .filter((f) => /^captures-\d{4}-\d{2}\.jsonl$/.test(f))
      .sort();

    const all: CaptureStreamRecord[] = [];
    for (const file of files) {
      const ym = file.slice('captures-'.length, 'captures-'.length + 7);
      all.push(...this.readMonth(ym));
    }
    return all;
  }

  /**
   * Compacts a monthly capture shard into a content-free tombstone file
   * retaining only { capture_id, recorded_at, user_id, client_id, sha256 }.
   */
  compactMonthToTombstone(yearMonth: string): { compactedCount: number; tombstonePath: string } {
    if (!YYYY_MM_REGEX.test(yearMonth)) {
      throw new Error(`ERR_INVALID_YEAR_MONTH: ${yearMonth}`);
    }
    const sourcePath = join(this.capturesDir, `captures-${yearMonth}.jsonl`);
    const tombstonePath = join(this.capturesDir, `captures-${yearMonth}.tombstone.jsonl`);
    if (!existsSync(sourcePath)) {
      return { compactedCount: 0, tombstonePath };
    }

    const records = this.readMonth(yearMonth);
    const tombstones: CaptureTombstoneRecord[] = records.map((r) => ({
      capture_id: r.id,
      recorded_at: r.recorded_at,
      user_id: r.user_id,
      client_id: r.client_id,
      sha256: r.sha256,
    }));

    const tmpPath = `${tombstonePath}.tmp.${process.pid}`;
    const body = tombstones.map((t) => JSON.stringify(t)).join('\n') + (tombstones.length ? '\n' : '');
    writeFileSync(tmpPath, body, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, tombstonePath);
    unlinkSync(sourcePath);

    return { compactedCount: tombstones.length, tombstonePath };
  }

  readTombstones(yearMonth: string): CaptureTombstoneRecord[] {
    if (!YYYY_MM_REGEX.test(yearMonth)) {
      throw new Error(`ERR_INVALID_YEAR_MONTH: ${yearMonth}`);
    }
    const tombstonePath = join(this.capturesDir, `captures-${yearMonth}.tombstone.jsonl`);
    if (!existsSync(tombstonePath)) return [];
    return readFileSync(tombstonePath, 'utf8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as CaptureTombstoneRecord);
  }

  hasCompactedTombstone(captureId: string): boolean {
    if (!existsSync(this.capturesDir)) return false;
    const files = readdirSync(this.capturesDir)
      .filter((f) => /^captures-\d{4}-\d{2}\.tombstone\.jsonl$/.test(f))
      .sort();
    for (const file of files) {
      const ym = file.slice('captures-'.length, 'captures-'.length + 7);
      if (this.readTombstones(ym).some((t) => t.capture_id === captureId)) {
        return true;
      }
    }
    return false;
  }
}

const GENESIS_HASH = '0'.repeat(64);
const TAIL_CHUNK_SIZE = 4096;

function isAsciiWhitespace(byte: number): boolean {
  return byte === 0x0a || byte === 0x0d || byte === 0x20 || byte === 0x09;
}

/** 逆向分块读取审计文件最后一条非空 JSON 记录，避免按字节截断多字节 UTF-8 或整文件重读。 */
function readLastAuditRecordFromTail(
  filePath: string,
  fileSize: number,
): { seq: number; hash: string } | null {
  if (fileSize <= 0) return null;
  const fd = openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(Math.min(TAIL_CHUNK_SIZE, fileSize));
    let pos = fileSize;
    let lineEnd = -1;

    while (pos > 0 && lineEnd === -1) {
      const readStart = Math.max(0, pos - chunk.length);
      const readLen = pos - readStart;
      const bytesRead = readSync(fd, chunk, 0, readLen, readStart);
      if (bytesRead <= 0) break;
      for (let i = bytesRead - 1; i >= 0; i--) {
        if (!isAsciiWhitespace(chunk[i]!)) {
          lineEnd = readStart + i + 1;
          break;
        }
      }
      pos = readStart;
    }
    if (lineEnd <= 0) return null;

    let lineStart = 0;
    pos = lineEnd;
    while (pos > 0) {
      const readStart = Math.max(0, pos - chunk.length);
      const readLen = pos - readStart;
      const bytesRead = readSync(fd, chunk, 0, readLen, readStart);
      if (bytesRead <= 0) break;
      const nlIdx = chunk.subarray(0, bytesRead).lastIndexOf(0x0a);
      if (nlIdx !== -1) {
        lineStart = readStart + nlIdx + 1;
        break;
      }
      pos = readStart;
    }

    const lineLen = lineEnd - lineStart;
    const lineBuf = Buffer.allocUnsafe(lineLen);
    let offset = 0;
    while (offset < lineLen) {
      const n = readSync(fd, lineBuf, offset, lineLen - offset, lineStart + offset);
      if (n <= 0) break;
      offset += n;
    }
    const lastLine = lineBuf.subarray(0, offset).toString('utf8').trim();
    if (!lastLine) return null;
    const last = JSON.parse(lastLine) as AuditLogRecord;
    return { seq: last.seq, hash: last.hash };
  } finally {
    closeSync(fd);
  }
}

function computeAuditRecordHash(recordWithoutHash: Omit<AuditLogRecord, 'hash'>): string {
  return sha256Hex(JSON.stringify(recordWithoutHash));
}

export class AuditStreamStore {
  private readonly auditDir: string;
  private tailCache: {
    ym: string;
    fileSize: number;
    mtimeMs: number;
    seq: number;
    hash: string;
  } | null = null;

  constructor(auditDir: string) {
    this.auditDir = auditDir;
    mkdirSync(this.auditDir, { recursive: true, mode: 0o700 });
  }

  append(input: AuditLogInput): AuditLogRecord {
    const ym = extractYearMonth(input.timestamp);
    const filePath = join(this.auditDir, `audit-${ym}.jsonl`);

    let seq = 1;
    let prevHash = GENESIS_HASH;
    if (existsSync(filePath)) {
      const st = statSync(filePath);
      if (st.size > 0) {
        if (
          this.tailCache &&
          this.tailCache.ym === ym &&
          this.tailCache.fileSize === st.size &&
          this.tailCache.mtimeMs === st.mtimeMs
        ) {
          seq = this.tailCache.seq + 1;
          prevHash = this.tailCache.hash;
        } else {
          const last = readLastAuditRecordFromTail(filePath, st.size);
          if (last) {
            seq = last.seq + 1;
            prevHash = last.hash;
          }
        }
      }
    }

    const base: Omit<AuditLogRecord, 'hash'> = {
      seq,
      timestamp: input.timestamp,
      actor_user_id: input.actor_user_id,
      actor_client_id: input.actor_client_id,
      action: input.action,
      target_ids: input.target_ids,
      result: input.result,
      ...(input.sealed_detail !== undefined ? { sealed_detail: input.sealed_detail } : {}),
      prev_hash: prevHash,
    };

    const record: AuditLogRecord = {
      ...base,
      hash: computeAuditRecordHash(base),
    };

    appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    const postStat = statSync(filePath);
    this.tailCache = {
      ym,
      fileSize: postStat.size,
      mtimeMs: postStat.mtimeMs,
      seq: record.seq,
      hash: record.hash,
    };
    return record;
  }

  verifyMonthChain(yearMonth: string): { valid: boolean; count: number; brokenAtSeq?: number } {
    if (!YYYY_MM_REGEX.test(yearMonth)) {
      throw new Error(`ERR_INVALID_YEAR_MONTH: ${yearMonth}`);
    }
    const filePath = join(this.auditDir, `audit-${yearMonth}.jsonl`);
    if (!existsSync(filePath)) {
      return { valid: true, count: 0 };
    }

    const lines = readFileSync(filePath, 'utf8')
      .split('\n')
      .filter((l) => l.trim().length > 0);

    let expectedPrev = GENESIS_HASH;
    let expectedSeq = 1;

    for (const line of lines) {
      let rec: AuditLogRecord;
      try {
        rec = JSON.parse(line) as AuditLogRecord;
      } catch {
        return { valid: false, count: lines.length, brokenAtSeq: expectedSeq };
      }
      if (rec.seq !== expectedSeq || rec.prev_hash !== expectedPrev) {
        return { valid: false, count: lines.length, brokenAtSeq: rec.seq };
      }
      const { hash, ...rest } = rec;
      const recomputed = computeAuditRecordHash(rest);
      if (recomputed !== hash) {
        return { valid: false, count: lines.length, brokenAtSeq: rec.seq };
      }
      expectedPrev = hash;
      expectedSeq++;
    }

    return { valid: true, count: lines.length };
  }

  /** 按指定事件月份分片扫描核对是否已落盘匹配的审计记录，供审批收尾重试去重。 */
  hasAuditEventInMonth(yearMonth: string, predicate: (rec: AuditLogRecord) => boolean): boolean {
    if (!YYYY_MM_REGEX.test(yearMonth)) {
      throw new Error(`ERR_INVALID_YEAR_MONTH: ${yearMonth}`);
    }
    const filePath = join(this.auditDir, `audit-${yearMonth}.jsonl`);
    if (!existsSync(filePath)) return false;
    const lines = readFileSync(filePath, 'utf8')
      .split('\n')
      .filter((l) => l.trim().length > 0);
    for (const line of lines) {
      try {
        const rec = JSON.parse(line) as AuditLogRecord;
        if (predicate(rec)) return true;
      } catch {
        continue;
      }
    }
    return false;
  }
}
