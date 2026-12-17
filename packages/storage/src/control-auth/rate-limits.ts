import {
  RATE_LIMIT_BAN_MS,
  RATE_LIMIT_MAX_FAILURES,
  type AuthRateLimitPurpose,
  type AuthRateLimitRow,
  type ControlAuthHost,
} from './types.js';

function bucketKey(scope: 'account' | 'ip', target: string, purpose: AuthRateLimitPurpose): string {
  return `${purpose}:${scope}:${target.trim().slice(0, 128) || '__empty__'}`;
}

function getBucketBanUntilMs(host: ControlAuthHost, key: string, nowMs: number): number {
  const row = host
    .stmt('SELECT * FROM auth_rate_limits WHERE bucket_key = ?')
    .get(key) as AuthRateLimitRow | undefined;
  if (!row) return 0;
  if (row.banned_until_ms > nowMs) return row.banned_until_ms;
  if (
    (row.banned_until_ms > 0 && row.banned_until_ms <= nowMs) ||
    (row.banned_until_ms === 0 && nowMs - row.last_failed_at_ms >= RATE_LIMIT_BAN_MS)
  ) {
    host.stmt('DELETE FROM auth_rate_limits WHERE bucket_key = ?').run(key);
  }
  return 0;
}

function recordBucketFailure(
  host: ControlAuthHost,
  key: string,
  nowMs: number,
): { banned: boolean; count: number; bannedUntilMs: number } {
  const row = host
    .stmt('SELECT * FROM auth_rate_limits WHERE bucket_key = ?')
    .get(key) as AuthRateLimitRow | undefined;
  const isStale =
    row !== undefined &&
    ((row.banned_until_ms > 0 && row.banned_until_ms <= nowMs) ||
      (row.banned_until_ms === 0 && nowMs - row.last_failed_at_ms >= RATE_LIMIT_BAN_MS));
  const nextCount = row && !isStale ? row.failure_count + 1 : 1;
  const banned = nextCount >= RATE_LIMIT_MAX_FAILURES;
  const bannedUntil = banned ? nowMs + RATE_LIMIT_BAN_MS : 0;
  host
    .stmt(
      `INSERT INTO auth_rate_limits (bucket_key, failure_count, banned_until_ms, last_failed_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         failure_count = excluded.failure_count,
         banned_until_ms = excluded.banned_until_ms,
         last_failed_at_ms = excluded.last_failed_at_ms`,
    )
    .run(key, nextCount, bannedUntil, nowMs);
  return { banned, count: nextCount, bannedUntilMs: bannedUntil };
}

/** 返回指定账号及可信非回环 IP 在当前用途下的封禁状态与最晚解封时间戳（毫秒）。 */
export function getRateLimitStatus(
  host: ControlAuthHost,
  opts: {
    purpose: AuthRateLimitPurpose;
    accountId: string;
    verifiedNonLoopbackIp?: string | null;
    nowMs: number;
  },
): { limited: boolean; bannedUntilMs: number } {
  const accUntil = getBucketBanUntilMs(
    host,
    bucketKey('account', opts.accountId, opts.purpose),
    opts.nowMs,
  );
  const ipUntil = opts.verifiedNonLoopbackIp
    ? getBucketBanUntilMs(host, bucketKey('ip', opts.verifiedNonLoopbackIp, opts.purpose), opts.nowMs)
    : 0;
  const bannedUntilMs = Math.max(accUntil, ipUntil);
  return { limited: bannedUntilMs > opts.nowMs, bannedUntilMs };
}

/** 判断指定账号或可信非回环来源 IP 在当前用途下是否处于限流封禁期。 */
export function isRateLimited(
  host: ControlAuthHost,
  opts: {
    purpose: AuthRateLimitPurpose;
    accountId: string;
    verifiedNonLoopbackIp?: string | null;
    nowMs: number;
  },
): boolean {
  return getRateLimitStatus(host, opts).limited;
}

/** 累加账号及可信非回环 IP 的验证失败次数，达到阈值后触发 15 分钟封禁。 */
export function recordAuthFailure(
  host: ControlAuthHost,
  opts: {
    purpose: AuthRateLimitPurpose;
    accountId: string;
    verifiedNonLoopbackIp?: string | null;
    nowMs: number;
  },
): { banned: boolean; accountCount: number; bannedUntilMs: number } {
  const acc = recordBucketFailure(
    host,
    bucketKey('account', opts.accountId, opts.purpose),
    opts.nowMs,
  );
  let ipBanned = false;
  let ipBannedUntilMs = 0;
  if (opts.verifiedNonLoopbackIp) {
    const ip = recordBucketFailure(
      host,
      bucketKey('ip', opts.verifiedNonLoopbackIp, opts.purpose),
      opts.nowMs,
    );
    ipBanned = ip.banned;
    ipBannedUntilMs = ip.bannedUntilMs;
  }
  return {
    banned: acc.banned || ipBanned,
    accountCount: acc.count,
    bannedUntilMs: Math.max(acc.bannedUntilMs, ipBannedUntilMs),
  };
}

/** 在完整认证成功后清空对应账号与可信非回环 IP 的失败计数。 */
export function clearAuthFailures(
  host: ControlAuthHost,
  opts: {
    purpose: AuthRateLimitPurpose;
    accountId: string;
    verifiedNonLoopbackIp?: string | null;
  },
): void {
  host
    .stmt('DELETE FROM auth_rate_limits WHERE bucket_key = ?')
    .run(bucketKey('account', opts.accountId, opts.purpose));
  if (opts.verifiedNonLoopbackIp) {
    host
      .stmt('DELETE FROM auth_rate_limits WHERE bucket_key = ?')
      .run(bucketKey('ip', opts.verifiedNonLoopbackIp, opts.purpose));
  }
}
