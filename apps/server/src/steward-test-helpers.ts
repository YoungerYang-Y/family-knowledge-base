import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FkbCoreEngine, type AuthContext } from '@fkb/core';
import { generateAuthSecretKeyHex, generateTotpCode, VaultKeyring } from '@fkb/crypto';
import type { Audience, EntryFrontmatter } from '@fkb/schema';
import { generateUlid, type AuditLogRecord } from '@fkb/storage';
import type { Hono } from 'hono';
import { createAdminApp } from './admin-app.js';
import { generateBearerToken, hashBearerToken, SlidingWindowLimiter } from './auth-gateway.js';
import { createPublicApp } from './index.js';
import {
  createAuthenticatedTestAdmin,
  seedActiveAdminUser,
  seedActiveMemberUser,
} from './test-auth-helper.js';

export const STEWARD_TEST_PASS = 'v18-vault-master-passphrase-2026';

export interface StewardTestHarness {
  sandboxDir: string;
  authSecretKey: string;
  keyring: VaultKeyring;
  engine: FkbCoreEngine;
  publicApp: Hono;
  adminApp: Hono;
  adminCookie: string;
  adminTotpSecret: string;
  adminPassphrase: string;
  limiter: SlidingWindowLimiter;
  nowMs: () => number;
  advanceMs: (deltaMs: number) => void;
  totp: (offsetSteps?: number) => string;
  tokens: {
    arbiter: string;
    arbiterNoL2: string;
    steward: string;
    daily: string;
    coding: string;
    member: string;
  };
  issueCred: (opts: {
    clientId: string;
    userId: string;
    label: string;
    audiences: Audience[];
    workspaceWhitelist?: string[] | null;
    canCurate?: boolean;
    canArbitrate?: boolean;
    canReadL2?: boolean;
    dailyWriteQuota?: number;
  }) => string;
  reopenEngine: () => FkbCoreEngine;
  cleanup: () => void;
}

export async function createStewardHarness(opts?: {
  dailyWriteQuota?: number;
  dryRun?: boolean;
  startTimeIso?: string;
}): Promise<StewardTestHarness> {
  const sandboxDir = mkdtempSync(join(tmpdir(), 'fkb-v18-steward-'));
  let currentNowMs = Date.parse(opts?.startTimeIso ?? '2026-12-17T10:00:00+08:00');
  const authSecretKey = generateAuthSecretKeyHex();
  const vaultConfig = await VaultKeyring.initialize(STEWARD_TEST_PASS);
  const keyring = new VaultKeyring(vaultConfig);

  const makeEngine = (): FkbCoreEngine =>
    new FkbCoreEngine({
      dataDir: sandboxDir,
      keyring,
      authKey: { authSecretKey },
      now: () => new Date(currentNowMs),
    });

  let engine = makeEngine();
  writeFileSync(engine.paths.vaultConfigFile, JSON.stringify(vaultConfig), { mode: 0o600 });
  engine.setDryRun(opts?.dryRun ?? false);

  const auth = await createAuthenticatedTestAdmin(engine, {
    authSecretKey,
    userId: 'u_admin',
    usePreviousTotpStepForLogin: true,
  });

  seedActiveMemberUser(engine, {
    authSecretKey,
    userId: 'u_member_01',
    displayName: 'Partner',
    passphrase: 'member-pass-2026',
    allowedWorkspaces: [],
    l2ArbiterUserId: 'u_admin',
  });

  const issueCred: StewardTestHarness['issueCred'] = (c) => {
    const token = generateBearerToken();
    engine.controlDb.upsertClientCredential({
      client_id: c.clientId,
      user_id: c.userId,
      label: c.label,
      auth_type: 'bearer',
      secret_hash: hashBearerToken(token),
      allowed_audiences_json: JSON.stringify(c.audiences),
      workspace_whitelist_json:
        c.workspaceWhitelist === undefined || c.workspaceWhitelist === null
          ? null
          : JSON.stringify(c.workspaceWhitelist),
      can_curate: c.canCurate ? 1 : 0,
      can_arbitrate: c.canArbitrate ? 1 : 0,
      can_read_l2: c.canReadL2 ? 1 : 0,
      rate_limit_rpm: 300,
      daily_write_quota: c.dailyWriteQuota ?? opts?.dailyWriteQuota ?? 300,
      revoked_at: null,
      created_at: new Date(currentNowMs).toISOString(),
    });
    return token;
  };

  const tokens = {
    arbiter: issueCred({
      clientId: 'c_admin_arbiter',
      userId: 'u_admin',
      label: 'Arbiter Workbench',
      audiences: ['private', 'family', 'workspace'],
      canCurate: true,
      canArbitrate: true,
      canReadL2: true,
    }),
    arbiterNoL2: issueCred({
      clientId: 'c_admin_arbiter_l1',
      userId: 'u_admin',
      label: 'Arbiter L1 Only',
      audiences: ['private', 'family', 'workspace'],
      canCurate: true,
      canArbitrate: true,
      canReadL2: false,
    }),
    steward: issueCred({
      clientId: 'c_admin_steward',
      userId: 'u_admin',
      label: 'Cloud Steward',
      audiences: ['private', 'family', 'workspace'],
      canCurate: true,
      canArbitrate: false,
      canReadL2: false,
    }),
    daily: issueCred({
      clientId: 'c_admin_daily',
      userId: 'u_admin',
      label: 'Admin Daily',
      audiences: ['private', 'family', 'workspace'],
    }),
    coding: issueCred({
      clientId: 'c_admin_coding',
      userId: 'u_admin',
      label: 'Coding Narrow',
      audiences: ['workspace'],
      workspaceWhitelist: ['coding'],
      canArbitrate: true,
    }),
    member: issueCred({
      clientId: 'c_member_wb',
      userId: 'u_member_01',
      label: 'Member WB',
      audiences: ['private', 'family'],
      workspaceWhitelist: [],
    }),
  };

  const limiter = new SlidingWindowLimiter();
  const publicApp = createPublicApp({ engine, limiter });

  const harness: StewardTestHarness = {
    sandboxDir,
    authSecretKey,
    keyring,
    engine,
    publicApp,
    adminApp: auth.app,
    adminCookie: auth.adminCookie,
    adminTotpSecret: auth.adminTotpSecret,
    adminPassphrase: auth.adminPassphrase,
    limiter,
    nowMs: () => currentNowMs,
    advanceMs: (deltaMs) => {
      currentNowMs += deltaMs;
    },
    totp: (offsetSteps = 0) =>
      generateTotpCode(auth.adminTotpSecret, currentNowMs + offsetSteps * 30_000),
    tokens,
    issueCred,
    reopenEngine: () => {
      engine.close();
      engine = makeEngine();
      harness.engine = engine;
      harness.publicApp = createPublicApp({ engine, limiter });
      harness.adminApp = createAdminApp({ engine, authSecretKey });
      return engine;
    },
    cleanup: () => {
      engine.close();
      keyring.lock();
      rmSync(sandboxDir, { recursive: true, force: true });
    },
  };

  return harness;
}

export async function callMcpTool<T = Record<string, unknown>>(
  app: Hono,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{
  httpStatus: number;
  rpcError?: { code: number; message: string };
  isError: boolean;
  data: T;
}> {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: generateUlid(),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const json = (await res.json()) as {
    error?: { code: number; message: string };
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  if (json.error) {
    return {
      httpStatus: res.status,
      rpcError: json.error,
      isError: true,
      data: json.error as unknown as T,
    };
  }
  const text = json.result?.content?.[0]?.text ?? '{}';
  let parsed: unknown = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return {
    httpStatus: res.status,
    isError: Boolean(json.result?.isError),
    data: parsed as T,
  };
}

export function makeTestFrontmatter(
  overrides: Partial<EntryFrontmatter> & { stub_title: string },
  opts?: { userId?: string; clientId?: string; nowIso?: string },
): EntryFrontmatter {
  const userId = opts?.userId ?? 'u_admin';
  const clientId = opts?.clientId ?? 'c_admin_arbiter';
  const nowIso = opts?.nowIso ?? '2026-12-17T10:00:00+08:00';
  return {
    id: generateUlid(),
    version: 1,
    stage: 'archived',
    sensitivity: 'L1',
    importance: 'routine',
    audience: 'family',
    created_by: userId,
    updated_by: userId,
    type: 'fact',
    is_calibration: false,
    is_redline: false,
    domain: 'home',
    scope: 'global',
    recorded_at: nowIso,
    valid_from: nowIso,
    source: { user_id: userId, client_id: clientId, capture_ids: [] },
    confidence: 'verified',
    aliases: [],
    relations: [],
    attachments: [],
    ...overrides,
  };
}

export function scanDirForPlaintextStrings(
  rootDir: string,
  needles: string[],
  ignoreSuffixes: string[] = ['.sealed'],
): Array<{ file: string; needle: string }> {
  const hits: Array<{ file: string; needle: string }> = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === '.git') continue;
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      if (ignoreSuffixes.some((s) => full.endsWith(s))) continue;
      const buf = readFileSync(full);
      const text = buf.toString('utf8');
      for (const needle of needles) {
        if (text.includes(needle)) {
          hits.push({ file: full, needle });
        }
      }
    }
  };
  walk(rootDir);
  return hits;
}

export function makeAdminCtx(
  caps: { can_curate?: boolean; can_arbitrate?: boolean; can_read_l2?: boolean } = {},
  clientId = 'c_admin_arbiter',
): AuthContext {
  return {
    user: {
      user_id: 'u_admin',
      display_name: 'Admin',
      role: 'admin',
      allowed_workspaces: ['coding'],
      l2_arbiter_user_id: 'u_admin',
    },
    client: {
      client_id: clientId,
      user_id: 'u_admin',
      label: clientId,
      allowed_audiences: ['private', 'family', 'workspace'],
      workspace_whitelist: null,
      can_curate: Boolean(caps.can_curate),
      can_arbitrate: Boolean(caps.can_arbitrate),
      can_read_l2: Boolean(caps.can_read_l2),
    },
  };
}

export function readAuditMonth(engine: FkbCoreEngine, yearMonth: string): AuditLogRecord[] {
  const filePath = join(engine.paths.auditDir, `audit-${yearMonth}.jsonl`);
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as AuditLogRecord);
}

export { seedActiveAdminUser, seedActiveMemberUser };
