import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { UserRow } from '../control-db.js';

export type WebState =
  | 'UNPROVISIONED'
  | 'PENDING_ACTIVATION'
  | 'PENDING_MFA_BIND'
  | 'ACTIVE'
  | 'DR_UNVERIFIED';

export type WebAuthCodePurpose = 'ACTIVATE' | 'RESET_PASSWORD' | 'EMERGENCY_RECOVER';
export type MfaEnrollmentMode = 'INITIAL_BIND' | 'MEMBER_ENABLE' | 'REBIND' | 'RECOVERY_REBIND';
export type WebAuthFlowPurpose =
  | 'LOGIN_TOTP'
  | 'ACTIVATE_BIND'
  | 'RECOVERY_REBIND'
  | 'EMERGENCY_RECOVER'
  | 'DR_RECONFIRM';
export type AuthRateLimitPurpose =
  | 'LOGIN'
  | 'ACTIVATE'
  | 'RECOVER'
  | 'TICKET_APPROVE'
  | 'VAULT_UNLOCK'
  | 'MCP_MFA';

export interface TicketReassignmentRecord {
  ticket_id: string;
  user_id: string;
  old_arbiter_user_id: string;
  new_arbiter_user_id: string;
}

export interface BrokenArbiterBindingSummary {
  brokenUsers: Array<{
    user_id: string;
    display_name: string;
    current_arbiter_user_id: string;
    pending_ticket_count: number;
  }>;
  orphanedPendingTickets: Array<{
    ticket_id: string;
    user_id: string;
    arbiter_user_id: string;
  }>;
  totalBrokenUsers: number;
  totalOrphanedPendingTickets: number;
}

export interface WebAuthCodeRow {
  code_id: string;
  user_id: string;
  purpose: WebAuthCodePurpose;
  code_hash: string;
  issued_by: string;
  issued_role: 'admin' | 'member';
  expires_at: string;
  consumed_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface MfaPendingEnrollmentRow {
  enrollment_id: string;
  user_id: string;
  flow_id: string | null;
  mode: MfaEnrollmentMode;
  secret_enc: string;
  expires_at: string;
  invalidated_at: string | null;
  created_at: string;
}

export interface RecoveryCodeRow {
  code_id: string;
  user_id: string;
  binding_id: string;
  code_hash: string;
  used_at: string | null;
  created_at: string;
}

export interface WebAuthFlowRow {
  flow_id: string;
  token_hash: string;
  user_id: string;
  purpose: WebAuthFlowPurpose;
  expires_at: string;
  consumed_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface WebSessionRow {
  session_id: string;
  user_id: string;
  token_hash: string;
  user_agent_label: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  revoked_at: string | null;
}

export interface TrustedDeviceRow {
  device_id: string;
  user_id: string;
  token_hash: string;
  device_label: string;
  created_at: string;
  last_used_at: string;
  expires_at: string;
  revoked_at: string | null;
}

export interface AuthRateLimitRow {
  bucket_key: string;
  failure_count: number;
  banned_until_ms: number;
  last_failed_at_ms: number;
}

export interface LegacyMigrationResult {
  migratedUsers: number;
  encryptedTotpUsers: number;
  effectiveAdmins: number;
  restricted: boolean;
}

export interface DisasterRecoveryCleanupResult {
  batchId: string;
  affectedUsers: number;
  revokedSessions: number;
  revokedDevices: number;
  revokedCodes: number;
  revokedRecoveryCodes: number;
  revokedFlows: number;
  revokedEnrollments: number;
}

export interface ControlAuthHost {
  readonly db: Database.Database;
  stmt(sql: string): Database.Statement;
  getState(key: string): string | null;
  setState(key: string, value: string, updatedAt?: string): void;
  getUser(userId: string): UserRow | null;
  listUsers(): UserRow[];
  rotateAdminSessionSecret(configDir: string): Buffer;
}

export const WEB_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const TRUSTED_DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_ACTIVATION_CODE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_RESET_CODE_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_EMERGENCY_CODE_TTL_MS = 24 * 60 * 60 * 1000;
export const LOGIN_TOTP_FLOW_TTL_MS = 5 * 60 * 1000;
export const RESTRICTED_FLOW_TTL_MS = 30 * 60 * 1000;
export const RATE_LIMIT_MAX_FAILURES = 5;
export const RATE_LIMIT_BAN_MS = 15 * 60 * 1000;

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomFromAlphabet(alphabet: string, length: number): string {
  const bytes = randomBytes(length * 2);
  let out = '';
  for (let i = 0; i < bytes.length && out.length < length; i++) {
    const b = bytes[i]!;
    const limit = Math.floor(256 / alphabet.length) * alphabet.length;
    if (b >= limit) continue;
    out += alphabet[b % alphabet.length]!;
  }
  while (out.length < length) {
    out += alphabet[randomBytes(1)[0]! % alphabet.length]!;
  }
  return out;
}

/** 计算 UTF-8 字符串的 SHA-256 十六进制摘要。 */
export function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

/** 常量时间比较两个十六进制摘要字符串，防时序侧信道。 */
export function timingSafeHashEquals(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'utf8');
  const b = Buffer.from(bHex, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 生成带统一前缀的高熵认证令牌。 */
export function generateAuthToken(prefix: string, length = 32): string {
  return `${prefix}_${randomFromAlphabet(BASE62, length)}`;
}

/** 生成易抄写的一次性恢复码（剔除易混淆字符）。 */
export function generateRecoveryCodeRaw(): string {
  return `fkb_rec_${randomFromAlphabet(RECOVERY_ALPHABET, 16)}`;
}

/** 判断用户记录是否为已完成激活与 MFA 绑定的有效管理员。 */
export function isEffectiveAdminRow(user: UserRow): boolean {
  return (
    user.role === 'admin' &&
    user.status === 'ACTIVE' &&
    user.web_state === 'ACTIVE' &&
    Boolean(user.admin_password_hash && user.admin_password_hash.trim()) &&
    Boolean(user.totp_secret_enc && user.totp_secret_enc.trim()) &&
    Boolean(user.totp_confirmed_at && user.totp_confirmed_at.trim())
  );
}

/** 判断用户是否已完成个人 TOTP 验证器确认绑定。 */
export function hasConfirmedPersonalTotp(user: UserRow): boolean {
  return Boolean(
    user.totp_secret_enc &&
      user.totp_secret_enc.trim() &&
      user.totp_confirmed_at &&
      user.totp_confirmed_at.trim() &&
      user.totp_binding_id &&
      user.totp_binding_id.trim(),
  );
}
