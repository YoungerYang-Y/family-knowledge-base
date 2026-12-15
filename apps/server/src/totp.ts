import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  }
  return output;
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(byteLength = 20): string {
  return base32Encode(randomBytes(byteLength));
}

/** Pure node:crypto RFC 6238 TOTP (SHA-1, 30s step, 6 digits). */
export function generateTotpCode(secretBase32: string, timestampMs = Date.now(), stepSec = 30): string {
  const counter = Math.floor(timestampMs / 1000 / stepSec);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const key = base32Decode(secretBase32);
  const hmac = createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const code =
    (((hmac[offset]! & 0x7f) << 24) |
      ((hmac[offset + 1]! & 0xff) << 16) |
      ((hmac[offset + 2]! & 0xff) << 8) |
      (hmac[offset + 3]! & 0xff)) %
    1_000_000;
  return String(code).padStart(6, '0');
}

export function verifyTotpCode(
  secretBase32: string,
  candidate: string,
  timestampMs = Date.now(),
  windowSteps = 1,
): boolean {
  const clean = candidate.trim();
  if (!/^\d{6}$/.test(clean)) return false;
  const candidateBuf = Buffer.from(clean, 'utf8');

  for (let delta = -windowSteps; delta <= windowSteps; delta++) {
    const expected = generateTotpCode(secretBase32, timestampMs + delta * 30_000);
    if (timingSafeEqual(candidateBuf, Buffer.from(expected, 'utf8'))) {
      return true;
    }
  }
  return false;
}

/** Tracks failed admin login/TOTP attempts per IP and bans for 15 minutes after 5 consecutive failures. */
export class AdminAttemptGuard {
  private static readonly PRUNE_THRESHOLD = 256;
  private readonly failures = new Map<
    string,
    { count: number; bannedUntilMs: number; lastFailedAtMs: number }
  >();
  private readonly maxFailures: number;
  private readonly banDurationMs: number;

  constructor(opts?: { maxFailures?: number; banDurationMs?: number }) {
    this.maxFailures = opts?.maxFailures ?? 5;
    this.banDurationMs = opts?.banDurationMs ?? 15 * 60 * 1000;
  }

  private pruneExpired(nowMs: number): void {
    if (this.failures.size <= AdminAttemptGuard.PRUNE_THRESHOLD) return;
    for (const [key, rec] of this.failures.entries()) {
      const banExpired = rec.bannedUntilMs > 0 && rec.bannedUntilMs <= nowMs;
      const staleUnbanned = rec.bannedUntilMs === 0 && nowMs - rec.lastFailedAtMs >= this.banDurationMs;
      if (banExpired || staleUnbanned) {
        this.failures.delete(key);
      }
    }
  }

  isBanned(ip: string, nowMs = Date.now()): boolean {
    const rec = this.failures.get(ip);
    if (!rec) return false;
    if (rec.bannedUntilMs > nowMs) return true;
    if (
      (rec.bannedUntilMs > 0 && rec.bannedUntilMs <= nowMs) ||
      (rec.bannedUntilMs === 0 && nowMs - rec.lastFailedAtMs >= this.banDurationMs)
    ) {
      this.failures.delete(ip);
    }
    return false;
  }

  recordFailure(ip: string, nowMs = Date.now()): { banned: boolean; count: number } {
    this.pruneExpired(nowMs);
    const existing = this.failures.get(ip);
    const isStale =
      existing !== undefined &&
      ((existing.bannedUntilMs > 0 && existing.bannedUntilMs <= nowMs) ||
        (existing.bannedUntilMs === 0 && nowMs - existing.lastFailedAtMs >= this.banDurationMs));
    const rec = existing && !isStale ? existing : { count: 0, bannedUntilMs: 0, lastFailedAtMs: nowMs };
    const nextCount = rec.count + 1;
    const banned = nextCount >= this.maxFailures;
    this.failures.set(ip, {
      count: nextCount,
      bannedUntilMs: banned ? nowMs + this.banDurationMs : 0,
      lastFailedAtMs: nowMs,
    });
    return { banned, count: nextCount };
  }

  recordSuccess(ip: string): void {
    this.failures.delete(ip);
  }
}
