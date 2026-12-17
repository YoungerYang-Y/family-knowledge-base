export {
  base32Decode,
  base32Encode,
  generateTotpCode,
  generateTotpSecret,
  matchTotpCodeStep,
  verifyTotpCode,
} from '@fkb/crypto';

/** 按来源维度追踪登录/TOTP 失败次数，连续 5 次失败后封禁 15 分钟。 */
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
