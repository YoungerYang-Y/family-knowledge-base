import { ulid } from 'ulid';
import type { UserRow } from '../control-db.js';
import {
  generateAuthToken,
  isEffectiveAdminRow,
  LOGIN_TOTP_FLOW_TTL_MS,
  RESTRICTED_FLOW_TTL_MS,
  sha256Hex,
  timingSafeHashEquals,
  TRUSTED_DEVICE_TTL_MS,
  WEB_SESSION_TTL_MS,
  type ControlAuthHost,
  type TrustedDeviceRow,
  type WebAuthFlowPurpose,
  type WebAuthFlowRow,
  type WebSessionRow,
} from './types.js';

/* ===================== 短期中间认证流程 ===================== */

export function createWebAuthFlow(
  host: ControlAuthHost,
  opts: {
    userId: string;
    purpose: WebAuthFlowPurpose;
    ttlMs?: number;
    nowIso: string;
  },
): { flowId: string; rawToken: string; expiresAt: string } {
  const flowId = ulid();
  const rawToken = generateAuthToken('fkb_mfa', 40);
  const ttl =
    opts.ttlMs ?? (opts.purpose === 'LOGIN_TOTP' ? LOGIN_TOTP_FLOW_TTL_MS : RESTRICTED_FLOW_TTL_MS);
  const expiresAt = new Date(Date.parse(opts.nowIso) + ttl).toISOString();
  host
    .stmt(
      `INSERT INTO web_auth_flows (flow_id, token_hash, user_id, purpose, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(flowId, sha256Hex(rawToken), opts.userId, opts.purpose, expiresAt, opts.nowIso);
  return { flowId, rawToken, expiresAt };
}

export function getValidWebAuthFlow(
  host: ControlAuthHost,
  rawToken: string | null | undefined,
  expectedPurpose: WebAuthFlowPurpose | WebAuthFlowPurpose[],
  nowMs: number,
): WebAuthFlowRow | null {
  if (!rawToken || !rawToken.trim()) return null;
  const hash = sha256Hex(rawToken.trim());
  const row = host
    .stmt(
      `SELECT * FROM web_auth_flows
       WHERE token_hash = ? AND consumed_at IS NULL AND revoked_at IS NULL`,
    )
    .get(hash) as WebAuthFlowRow | undefined;
  if (!row) return null;
  if (!timingSafeHashEquals(row.token_hash, hash)) return null;
  const allowed = Array.isArray(expectedPurpose) ? expectedPurpose : [expectedPurpose];
  if (!allowed.includes(row.purpose)) return null;
  if (Date.parse(row.expires_at) <= nowMs) return null;
  return row;
}

export function consumeWebAuthFlow(host: ControlAuthHost, flowId: string, nowIso: string): boolean {
  const info = host
    .stmt(
      `UPDATE web_auth_flows
       SET consumed_at = ?
       WHERE flow_id = ? AND consumed_at IS NULL AND revoked_at IS NULL`,
    )
    .run(nowIso, flowId);
  return info.changes > 0;
}

export function revokeUserLoginFlows(host: ControlAuthHost, userId: string, nowIso: string): void {
  host
    .stmt(
      `UPDATE web_auth_flows
       SET revoked_at = ?
       WHERE user_id = ? AND purpose = 'LOGIN_TOTP' AND consumed_at IS NULL AND revoked_at IS NULL`,
    )
    .run(nowIso, userId);
}

/* ===================== 管理面正式会话（8 小时） ===================== */

export function createWebSession(
  host: ControlAuthHost,
  opts: {
    userId: string;
    userAgentLabel?: string;
    nowIso: string;
  },
): { sessionId: string; rawToken: string; expiresAt: string } {
  const sessionId = ulid();
  const rawToken = generateAuthToken('fkb_sess', 40);
  const expiresAt = new Date(Date.parse(opts.nowIso) + WEB_SESSION_TTL_MS).toISOString();
  const label = (opts.userAgentLabel ?? '').slice(0, 80);
  host
    .stmt(
      `INSERT INTO web_sessions (
        session_id, user_id, token_hash, user_agent_label, created_at, last_seen_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionId, opts.userId, sha256Hex(rawToken), label, opts.nowIso, opts.nowIso, expiresAt);
  return { sessionId, rawToken, expiresAt };
}

export function getValidWebSession(
  host: ControlAuthHost,
  rawToken: string | null | undefined,
  nowMs: number,
): { session: WebSessionRow; user: UserRow } | null {
  if (!rawToken || !rawToken.trim()) return null;
  const hash = sha256Hex(rawToken.trim());
  const session = host
    .stmt('SELECT * FROM web_sessions WHERE token_hash = ? AND revoked_at IS NULL')
    .get(hash) as WebSessionRow | undefined;
  if (!session || !timingSafeHashEquals(session.token_hash, hash)) return null;
  if (Date.parse(session.expires_at) <= nowMs) return null;

  const user = host.getUser(session.user_id);
  if (!user || user.status !== 'ACTIVE' || user.web_state !== 'ACTIVE') return null;
  if (user.role === 'admin' && !isEffectiveAdminRow(user)) return null;

  return { session, user };
}

export function touchWebSession(host: ControlAuthHost, sessionId: string, nowIso: string): void {
  host
    .stmt('UPDATE web_sessions SET last_seen_at = ? WHERE session_id = ? AND revoked_at IS NULL')
    .run(nowIso, sessionId);
}

export function listUserWebSessions(
  host: ControlAuthHost,
  userId: string,
  nowMs: number,
): WebSessionRow[] {
  const rows = host
    .stmt(
      'SELECT * FROM web_sessions WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC',
    )
    .all(userId) as WebSessionRow[];
  return rows.filter((r) => Date.parse(r.expires_at) > nowMs);
}

export function revokeWebSession(
  host: ControlAuthHost,
  userId: string,
  sessionId: string,
  nowIso: string,
): boolean {
  const info = host
    .stmt(
      'UPDATE web_sessions SET revoked_at = ? WHERE session_id = ? AND user_id = ? AND revoked_at IS NULL',
    )
    .run(nowIso, sessionId, userId);
  return info.changes > 0;
}

export function revokeOtherWebSessions(
  host: ControlAuthHost,
  userId: string,
  keepSessionId: string,
  nowIso: string,
): number {
  const info = host
    .stmt(
      'UPDATE web_sessions SET revoked_at = ? WHERE user_id = ? AND session_id != ? AND revoked_at IS NULL',
    )
    .run(nowIso, userId, keepSessionId);
  return info.changes;
}

/* ===================== 成员可信设备（固定 30 天不续期，管理员禁用） ===================== */

export function createTrustedDevice(
  host: ControlAuthHost,
  opts: {
    userId: string;
    deviceLabel?: string;
    nowIso: string;
  },
): { deviceId: string; rawToken: string; expiresAt: string } {
  const user = host.getUser(opts.userId);
  if (!user || user.status !== 'ACTIVE' || user.role !== 'member') {
    throw new Error('ERR_TRUSTED_DEVICE_FORBIDDEN: 仅普通成员可启用可信设备，管理员不允许');
  }
  const deviceId = ulid();
  const rawToken = generateAuthToken('fkb_dev', 40);
  const expiresAt = new Date(Date.parse(opts.nowIso) + TRUSTED_DEVICE_TTL_MS).toISOString();
  const label = (opts.deviceLabel ?? '').slice(0, 80);
  host
    .stmt(
      `INSERT INTO trusted_devices (
        device_id, user_id, token_hash, device_label, created_at, last_used_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(deviceId, opts.userId, sha256Hex(rawToken), label, opts.nowIso, opts.nowIso, expiresAt);
  return { deviceId, rawToken, expiresAt };
}

export function verifyTrustedDeviceForMember(
  host: ControlAuthHost,
  userId: string,
  rawToken: string | null | undefined,
  nowMs: number,
): TrustedDeviceRow | null {
  if (!rawToken || !rawToken.trim()) return null;
  const user = host.getUser(userId);
  if (!user || user.status !== 'ACTIVE' || user.role !== 'member') return null;
  const hash = sha256Hex(rawToken.trim());
  const row = host
    .stmt(
      'SELECT * FROM trusted_devices WHERE token_hash = ? AND user_id = ? AND revoked_at IS NULL',
    )
    .get(hash, userId) as TrustedDeviceRow | undefined;
  if (!row || !timingSafeHashEquals(row.token_hash, hash)) return null;
  // 固定 30 天到期：日常登录绝不自动续期
  if (Date.parse(row.expires_at) <= nowMs) return null;
  host
    .stmt('UPDATE trusted_devices SET last_used_at = ? WHERE device_id = ?')
    .run(new Date(nowMs).toISOString(), row.device_id);
  return row;
}

export function listUserTrustedDevices(
  host: ControlAuthHost,
  userId: string,
  nowMs: number,
): TrustedDeviceRow[] {
  const rows = host
    .stmt(
      'SELECT * FROM trusted_devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC',
    )
    .all(userId) as TrustedDeviceRow[];
  return rows.filter((r) => Date.parse(r.expires_at) > nowMs);
}

export function revokeTrustedDevice(
  host: ControlAuthHost,
  userId: string,
  deviceId: string,
  nowIso: string,
): boolean {
  const info = host
    .stmt(
      'UPDATE trusted_devices SET revoked_at = ? WHERE device_id = ? AND user_id = ? AND revoked_at IS NULL',
    )
    .run(nowIso, deviceId, userId);
  return info.changes > 0;
}

export function revokeTrustedDeviceByToken(
  host: ControlAuthHost,
  userId: string,
  rawToken: string,
  nowIso: string,
): boolean {
  const hash = sha256Hex(rawToken.trim());
  const info = host
    .stmt(
      'UPDATE trusted_devices SET revoked_at = ? WHERE token_hash = ? AND user_id = ? AND revoked_at IS NULL',
    )
    .run(nowIso, hash, userId);
  return info.changes > 0;
}
