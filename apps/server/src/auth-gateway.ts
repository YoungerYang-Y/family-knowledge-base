import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AuthContext } from '@fkb/core';
import { FkbError, type Audience } from '@fkb/schema';
import type { ClientCredentialRow, ControlDatabase, UserRow } from '@fkb/storage';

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

  const creds = controlDb.db
    .prepare(`SELECT * FROM client_credentials WHERE revoked_at IS NULL AND auth_type = 'bearer'`)
    .all() as ClientCredentialRow[];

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

  const userRow = controlDb.db
    .prepare(`SELECT * FROM users WHERE user_id = ? AND status = 'ACTIVE'`)
    .get(matchedCred.user_id) as UserRow | undefined;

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
    },
  };

  return {
    ctx,
    rateLimitRpm: matchedCred.rate_limit_rpm,
    dailyWriteQuota: matchedCred.daily_write_quota,
  };
}

export class SlidingWindowLimiter {
  private readonly rpmHits = new Map<string, number[]>();
  private readonly dailyWrites = new Map<string, number[]>();

  checkRpm(clientId: string, limitRpm: number, nowMs = Date.now()): boolean {
    const windowStart = nowMs - 60_000;
    const hits = (this.rpmHits.get(clientId) ?? []).filter((ts) => ts > windowStart);
    if (hits.length >= limitRpm) {
      this.rpmHits.set(clientId, hits);
      return false;
    }
    hits.push(nowMs);
    this.rpmHits.set(clientId, hits);
    return true;
  }

  checkDailyWrite(clientId: string, dailyLimit: number, nowMs = Date.now()): boolean {
    const windowStart = nowMs - 86_400_000;
    const hits = (this.dailyWrites.get(clientId) ?? []).filter((ts) => ts > windowStart);
    if (hits.length >= dailyLimit) {
      this.dailyWrites.set(clientId, hits);
      return false;
    }
    hits.push(nowMs);
    this.dailyWrites.set(clientId, hits);
    return true;
  }
}
