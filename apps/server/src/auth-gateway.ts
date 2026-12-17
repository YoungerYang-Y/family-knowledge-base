import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AuthContext } from '@fkb/core';
import { FkbError, type Audience } from '@fkb/schema';
import type { ClientCredentialRow, ControlDatabase } from '@fkb/storage';

const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

export function generateBearerToken(): string {
  const bytes = randomBytes(32);
  let body = '';
  for (let i = 0; i < 32; i++) {
    body += BASE62_ALPHABET[bytes[i]! % BASE62_ALPHABET.length]!;
  }
  return `fkb_live_${body}`;
}

export function hashBearerToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export interface AuthenticatedSession {
  ctx: AuthContext;
  rateLimitRpm: number;
  dailyWriteQuota: number;
}

/**
 * Pure Bearer authentication against control.sqlite using constant-time SHA-256 comparison.
 * Zero OAuth 2.1 / PKCE / discovery endpoints.
 */
export function authenticateBearer(
  controlDb: ControlDatabase,
  authHeader: string | undefined,
): AuthenticatedSession {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new FkbError('ERR_UNAUTHORIZED', 'Missing or malformed Bearer token');
  }
  const rawToken = authHeader.slice('Bearer '.length).trim();
  if (!rawToken) {
    throw new FkbError('ERR_UNAUTHORIZED', 'Empty Bearer token');
  }

  const candidateDigest = Buffer.from(hashBearerToken(rawToken), 'hex');

  const creds = controlDb.listClientCredentials({ activeBearerOnly: true });

  let matchedCred: ClientCredentialRow | null = null;
  for (const cred of creds) {
    if (cred.secret_hash.length !== 64) continue;
    const storedDigest = Buffer.from(cred.secret_hash, 'hex');
    if (storedDigest.length === candidateDigest.length && timingSafeEqual(storedDigest, candidateDigest)) {
      matchedCred = cred;
    }
  }

  if (!matchedCred) {
    throw new FkbError('ERR_UNAUTHORIZED', 'Invalid or revoked Bearer token');
  }

  const userRow = controlDb.getActiveUser(matchedCred.user_id);

  if (!userRow) {
    throw new FkbError('ERR_UNAUTHORIZED', 'User account is disabled or missing');
  }

  const ctx: AuthContext = {
    user: {
      user_id: userRow.user_id,
      display_name: userRow.display_name,
      role: userRow.role,
      allowed_workspaces: JSON.parse(userRow.allowed_workspaces_json) as string[],
      l2_arbiter_user_id: userRow.l2_arbiter_user_id,
    },
    client: {
      client_id: matchedCred.client_id,
      user_id: matchedCred.user_id,
      label: matchedCred.label,
      allowed_audiences: JSON.parse(matchedCred.allowed_audiences_json) as Audience[],
      workspace_whitelist: matchedCred.workspace_whitelist_json
        ? (JSON.parse(matchedCred.workspace_whitelist_json) as string[])
        : null,
      can_curate: matchedCred.can_curate === 1,
      can_arbitrate: matchedCred.can_arbitrate === 1,
      can_read_l2: matchedCred.can_read_l2 === 1,
    },
  };

  return {
    ctx,
    rateLimitRpm: matchedCred.rate_limit_rpm,
    dailyWriteQuota: matchedCred.daily_write_quota,
  };
}

export class SlidingWindowLimiter {
  private static readonly PRUNE_THRESHOLD = 256;
  private readonly rpmHits = new Map<string, number[]>();
  private readonly dailyWrites = new Map<string, number[]>();

  private checkWindow(
    store: Map<string, number[]>,
    clientId: string,
    limit: number,
    windowMs: number,
    nowMs: number,
  ): boolean {
    const windowStart = nowMs - windowMs;
    if (store.size > SlidingWindowLimiter.PRUNE_THRESHOLD) {
      for (const [key, timestamps] of store.entries()) {
        const fresh = timestamps.filter((ts) => ts > windowStart);
        if (fresh.length === 0) store.delete(key);
        else if (fresh.length !== timestamps.length) store.set(key, fresh);
      }
    }
    const existing = store.get(clientId);
    const hits = existing ? existing.filter((ts) => ts > windowStart) : [];
    if (hits.length >= limit) {
      if (hits.length === 0) store.delete(clientId);
      else store.set(clientId, hits);
      return false;
    }
    hits.push(nowMs);
    store.set(clientId, hits);
    return true;
  }

  checkRpm(clientId: string, limitRpm: number, nowMs = Date.now()): boolean {
    return this.checkWindow(this.rpmHits, clientId, limitRpm, 60_000, nowMs);
  }

  checkDailyWrite(clientId: string, dailyLimit: number, nowMs = Date.now()): boolean {
    return this.checkWindow(this.dailyWrites, clientId, dailyLimit, 86_400_000, nowMs);
  }
}
