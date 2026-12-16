import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FkbCoreEngine } from '@fkb/core';
import {
  encryptTotpSecret,
  generateAuthSecretKeyHex,
  parseAuthSecretKey,
  VaultKeyring,
  type VaultConfigFile,
} from '@fkb/crypto';
import { generateUlid } from '@fkb/storage';
import type { Hono } from 'hono';
import { createAdminApp, type AdminAppOptions } from './admin-app.js';
import { hashAdminPassphrase } from './admin/routes/auth.js';
import { generateTotpCode, generateTotpSecret } from './totp.js';

export function extractCookiePair(headers: Headers, cookieName: string): string | null {
  const getSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const list = getSetCookie ? getSetCookie.call(headers) : [headers.get('set-cookie') ?? ''];
  for (const raw of list) {
    const match = raw.match(new RegExp(`${cookieName}=([^;]+)`));
    if (match?.[1]) return `${cookieName}=${match[1]}`;
  }
  return null;
}

export function seedActiveAdminUser(
  engine: FkbCoreEngine,
  opts: {
    authSecretKey: string;
    userId?: string;
    displayName?: string;
    passphrase?: string;
    totpSecret?: string;
    allowedWorkspaces?: string[];
  },
): { userId: string; passphrase: string; totpSecret: string; bindingId: string } {
  const userId = opts.userId ?? 'u_admin';
  const passphrase = opts.passphrase ?? 'admin-test-pass-2026';
  const totpSecret = opts.totpSecret ?? generateTotpSecret();
  const bindingId = generateUlid();
  const nowIso = engine.currentTime().toISOString();
  const key = parseAuthSecretKey(opts.authSecretKey);
  engine.controlDb.auth.ensureAuthKeyPairing(key, nowIso, true);
  engine.controlDb.upsertUser({
    user_id: userId,
    display_name: opts.displayName ?? 'Admin',
    role: 'admin',
    allowed_workspaces_json: JSON.stringify(opts.allowedWorkspaces ?? ['coding']),
    l2_arbiter_user_id: userId,
    status: 'ACTIVE',
    created_at: nowIso,
    admin_password_hash: hashAdminPassphrase(passphrase),
    totp_secret: null,
    web_state: 'ACTIVE',
    totp_secret_enc: encryptTotpSecret(key, userId, totpSecret),
    totp_binding_id: bindingId,
    totp_confirmed_at: nowIso,
    mfa_ever_bound: 1,
  });
  engine.controlDb.setState('admin_bootstrap_login_required', 'false', nowIso);
  return { userId, passphrase, totpSecret, bindingId };
}

export function seedActiveMemberUser(
  engine: FkbCoreEngine,
  opts: {
    authSecretKey?: string;
    userId: string;
    displayName?: string;
    passphrase: string;
    totpSecret?: string;
    allowedWorkspaces?: string[];
    l2ArbiterUserId?: string;
  },
): { userId: string; passphrase: string; totpSecret?: string } {
  const nowIso = engine.currentTime().toISOString();
  let encTotp: string | null = null;
  let bindingId: string | null = null;
  let confirmedAt: string | null = null;
  if (opts.totpSecret) {
    if (!opts.authSecretKey) throw new Error('authSecretKey required when seeding member TOTP');
    const key = parseAuthSecretKey(opts.authSecretKey);
    engine.controlDb.auth.ensureAuthKeyPairing(key, nowIso, true);
    encTotp = encryptTotpSecret(key, opts.userId, opts.totpSecret);
    bindingId = generateUlid();
    confirmedAt = nowIso;
  }
  engine.controlDb.upsertUser({
    user_id: opts.userId,
    display_name: opts.displayName ?? opts.userId,
    role: 'member',
    allowed_workspaces_json: JSON.stringify(opts.allowedWorkspaces ?? []),
    l2_arbiter_user_id: opts.l2ArbiterUserId ?? 'u_admin',
    status: 'ACTIVE',
    created_at: nowIso,
    admin_password_hash: hashAdminPassphrase(opts.passphrase),
    totp_secret: null,
    web_state: 'ACTIVE',
    totp_secret_enc: encTotp,
    totp_binding_id: bindingId,
    totp_confirmed_at: confirmedAt,
    mfa_ever_bound: encTotp ? 1 : 0,
  });
  return { userId: opts.userId, passphrase: opts.passphrase, totpSecret: opts.totpSecret };
}

export async function loginAdminSession(
  app: Hono,
  opts: {
    userId: string;
    passphrase: string;
    totpSecret?: string;
    timestampMs?: number;
    trustDevice?: boolean;
    trustedDeviceCookie?: string;
  },
): Promise<{ sessionCookie: string; trustedDeviceCookie: string | null; body: Record<string, unknown> }> {
  const step1Headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (opts.trustedDeviceCookie) step1Headers['Cookie'] = opts.trustedDeviceCookie;

  const res1 = await app.request('/login', {
    method: 'POST',
    headers: step1Headers,
    body: JSON.stringify({ user_id: opts.userId, passphrase: opts.passphrase }),
  });
  if (res1.status !== 200) {
    throw new Error(`Login step 1 failed (${res1.status}): ${await res1.text()}`);
  }
  const body1 = (await res1.json()) as Record<string, unknown>;
  if (body1['status'] === 'LOGGED_IN') {
    const sess = extractCookiePair(res1.headers, 'fkb_admin_sess');
    if (!sess) throw new Error('Missing fkb_admin_sess cookie');
    return {
      sessionCookie: sess,
      trustedDeviceCookie: extractCookiePair(res1.headers, 'fkb_trusted_dev'),
      body: body1,
    };
  }
  if (body1['status'] !== 'MFA_REQUIRED' || typeof body1['flow_token'] !== 'string') {
    throw new Error(`Unexpected step 1 response: ${JSON.stringify(body1)}`);
  }
  if (!opts.totpSecret) {
    throw new Error(`MFA required for ${opts.userId} but no totpSecret provided`);
  }
  const ts = opts.timestampMs ?? Date.now();
  const res2 = await app.request('/login/totp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      flow_token: body1['flow_token'],
      totp: generateTotpCode(opts.totpSecret, ts),
      ...(opts.trustDevice ? { trust_device: true } : {}),
    }),
  });
  if (res2.status !== 200) {
    throw new Error(`Login step 2 failed (${res2.status}): ${await res2.text()}`);
  }
  const body2 = (await res2.json()) as Record<string, unknown>;
  const sess = extractCookiePair(res2.headers, 'fkb_admin_sess');
  if (!sess) throw new Error('Missing fkb_admin_sess cookie after step 2');
  return {
    sessionCookie: sess,
    trustedDeviceCookie: extractCookiePair(res2.headers, 'fkb_trusted_dev'),
    body: body2,
  };
}

export async function createAuthenticatedTestAdmin(
  engine: FkbCoreEngine,
  opts?: {
    authSecretKey?: string;
    userId?: string;
    passphrase?: string;
    totpSecret?: string;
    /** 默认在 nowMs - 30_000 执行登录，避免紧接着在同一时间步审批票据时触发防重放拦截。 */
    usePreviousTotpStepForLogin?: boolean;
    appOptions?: Partial<AdminAppOptions>;
  },
): Promise<{
  app: Hono;
  authSecretKey: string;
  adminCookie: string;
  adminTotpSecret: string;
  adminPassphrase: string;
}> {
  const authSecretKey = opts?.authSecretKey ?? generateAuthSecretKeyHex();
  const seeded = seedActiveAdminUser(engine, {
    authSecretKey,
    userId: opts?.userId,
    passphrase: opts?.passphrase,
    totpSecret: opts?.totpSecret,
  });
  const app = createAdminApp({
    engine,
    authSecretKey,
    ...(opts?.appOptions ?? {}),
  });
  const nowMs = engine.currentTime().getTime();
  const loginTs = opts?.usePreviousTotpStepForLogin !== false ? nowMs - 30_000 : nowMs;
  const { sessionCookie } = await loginAdminSession(app, {
    userId: seeded.userId,
    passphrase: seeded.passphrase,
    totpSecret: seeded.totpSecret,
    timestampMs: loginTs,
  });
  return {
    app,
    authSecretKey,
    adminCookie: sessionCookie,
    adminTotpSecret: seeded.totpSecret,
    adminPassphrase: seeded.passphrase,
  };
}

export const MFA_TEST_MASTER_PASS = 'v16-vault-master-passphrase-2026';
export const MFA_TEST_ADMIN_PASS = 'admin-personal-pass-2026';
export const MFA_TEST_MEMBER_PASS = 'member-personal-pass-2026';

export interface MfaTestContext {
  sandboxDir: string;
  extraDirs: string[];
  authSecretKey: string;
  engine: FkbCoreEngine;
  nowMs: () => number;
  advanceMs: (deltaMs: number) => void;
  makeAdminApp: (extra?: {
    authSecretKey?: string;
    resolveVerifiedClientIp?: (c: unknown) => string | null | undefined;
  }) => Hono;
  cleanup: () => void;
}

/** 创建带可推进虚拟时钟、独立认证密钥与自动清理能力的 v1.6 MFA 测试上下文。 */
export function createMfaTestContext(vaultConfig: VaultConfigFile): MfaTestContext {
  const sandboxDir = mkdtempSync(join(tmpdir(), 'fkb-v16-mfa-'));
  const extraDirs: string[] = [];
  let currentNowMs = Date.parse('2026-12-15T10:00:00+08:00');
  const authSecretKey = generateAuthSecretKeyHex();
  const engine = new FkbCoreEngine({
    dataDir: sandboxDir,
    keyring: new VaultKeyring(vaultConfig),
    now: () => new Date(currentNowMs),
  });
  writeFileSync(engine.paths.vaultConfigFile, JSON.stringify(vaultConfig), { mode: 0o600 });

  return {
    sandboxDir,
    extraDirs,
    authSecretKey,
    engine,
    nowMs: () => currentNowMs,
    advanceMs: (deltaMs: number) => {
      currentNowMs += deltaMs;
    },
    makeAdminApp: (extra) =>
      createAdminApp({
        engine,
        authSecretKey: extra && 'authSecretKey' in extra ? extra.authSecretKey : authSecretKey,
        resolveVerifiedClientIp: extra?.resolveVerifiedClientIp as never,
      }),
    cleanup: () => {
      engine.close();
      engine.keyring.lock();
      rmSync(sandboxDir, { recursive: true, force: true });
      for (const d of extraDirs) rmSync(d, { recursive: true, force: true });
    },
  };
}
