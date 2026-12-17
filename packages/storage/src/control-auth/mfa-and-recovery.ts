import {
  decryptPendingTotpSecret,
  encryptPendingTotpSecret,
  encryptTotpSecret,
} from '@fkb/crypto';
import { ulid } from 'ulid';
import { ensureAuthKeyPairing, revokeAllUserWebAuthState } from './host-ops.js';
import {
  generateRecoveryCodeRaw,
  hasConfirmedPersonalTotp,
  RESTRICTED_FLOW_TTL_MS,
  sha256Hex,
  timingSafeHashEquals,
  type ControlAuthHost,
  type MfaEnrollmentMode,
  type MfaPendingEnrollmentRow,
  type RecoveryCodeRow,
} from './types.js';

/* ===================== 待确认 TOTP 绑定 ===================== */

export function createPendingMfaEnrollment(
  host: ControlAuthHost,
  opts: {
    userId: string;
    flowId?: string | null;
    mode: MfaEnrollmentMode;
    base32Secret: string;
    authKey: Buffer;
    ttlMs?: number;
    nowIso: string;
  },
): { enrollmentId: string; expiresAt: string } {
  const tx = host.db.transaction(() => {
    ensureAuthKeyPairing(host, opts.authKey, opts.nowIso, true);
    // 作废该用户先前未确认的待绑定记录
    host
      .stmt(
        'UPDATE mfa_pending_enrollments SET invalidated_at = ? WHERE user_id = ? AND invalidated_at IS NULL',
      )
      .run(opts.nowIso, opts.userId);
    const enrollmentId = ulid();
    const secretEnc = encryptPendingTotpSecret(
      opts.authKey,
      opts.userId,
      enrollmentId,
      opts.base32Secret,
    );
    const expiresAt = new Date(
      Date.parse(opts.nowIso) + (opts.ttlMs ?? RESTRICTED_FLOW_TTL_MS),
    ).toISOString();

    host
      .stmt(
        `INSERT INTO mfa_pending_enrollments (
          enrollment_id, user_id, flow_id, mode, secret_enc, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        enrollmentId,
        opts.userId,
        opts.flowId ?? null,
        opts.mode,
        secretEnc,
        expiresAt,
        opts.nowIso,
      );
    return { enrollmentId, expiresAt };
  });
  return tx.immediate();
}

export function getActivePendingEnrollment(
  host: ControlAuthHost,
  opts: {
    userId: string;
    enrollmentId?: string;
    flowId?: string;
    nowMs: number;
  },
): MfaPendingEnrollmentRow | null {
  let row: MfaPendingEnrollmentRow | undefined;
  if (opts.enrollmentId) {
    row = host
      .stmt(
        `SELECT * FROM mfa_pending_enrollments
         WHERE enrollment_id = ? AND user_id = ? AND invalidated_at IS NULL`,
      )
      .get(opts.enrollmentId, opts.userId) as MfaPendingEnrollmentRow | undefined;
  } else if (opts.flowId) {
    row = host
      .stmt(
        `SELECT * FROM mfa_pending_enrollments
         WHERE flow_id = ? AND user_id = ? AND invalidated_at IS NULL
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(opts.flowId, opts.userId) as MfaPendingEnrollmentRow | undefined;
  } else {
    row = host
      .stmt(
        `SELECT * FROM mfa_pending_enrollments
         WHERE user_id = ? AND invalidated_at IS NULL
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(opts.userId) as MfaPendingEnrollmentRow | undefined;
  }
  if (!row) return null;
  if (Date.parse(row.expires_at) <= opts.nowMs) return null;
  return row;
}

export function decryptPendingEnrollmentSecret(
  row: MfaPendingEnrollmentRow,
  authKey: Buffer,
): string {
  return decryptPendingTotpSecret(authKey, row.user_id, row.enrollment_id, row.secret_enc);
}

/**
 * 原子启用已确认的个人 TOTP 绑定：登记首个已用时间步、作废旧恢复码并生成 10 个新恢复码，
 * 同时撤销该用户全部旧会话、可信设备与中间认证流程。
 */
export function confirmMfaEnrollment(
  host: ControlAuthHost,
  opts: {
    enrollmentId: string;
    userId: string;
    base32Secret: string;
    matchedTimeStep: number;
    authKey: Buffer;
    nowIso: string;
  },
): { bindingId: string; recoveryCodes: string[] } {
  const tx = host.db.transaction(() => {
    const user = host.getUser(opts.userId);
    if (!user || user.status !== 'ACTIVE') {
      throw new Error('ERR_USER_DISABLED');
    }
    const enrollment = host
      .stmt(
        `SELECT * FROM mfa_pending_enrollments
         WHERE enrollment_id = ? AND user_id = ? AND invalidated_at IS NULL`,
      )
      .get(opts.enrollmentId, opts.userId) as MfaPendingEnrollmentRow | undefined;
    if (!enrollment || Date.parse(enrollment.expires_at) <= Date.parse(opts.nowIso)) {
      throw new Error('ERR_ENROLLMENT_EXPIRED');
    }

    ensureAuthKeyPairing(host, opts.authKey, opts.nowIso, true);
    const oldBindingId = user.totp_binding_id;
    const newBindingId = ulid();
    const sealedActive = encryptTotpSecret(opts.authKey, opts.userId, opts.base32Secret);

    // 更新用户个人 TOTP 绑定并将 web_state 推进为 ACTIVE
    host
      .stmt(
        `UPDATE users
         SET totp_secret = NULL,
             totp_secret_enc = ?,
             totp_binding_id = ?,
             totp_confirmed_at = ?,
             mfa_ever_bound = 1,
             recovery_codes_pending_claim = 0,
             dr_reconfirm_allowed = 0,
             web_state = 'ACTIVE'
         WHERE user_id = ?`,
      )
      .run(sealedActive, newBindingId, opts.nowIso, opts.userId);

    // 记录首次绑定已用时间步，防止同一时间步动态码立即被重放用于登录或票据审批
    host
      .stmt(
        `INSERT INTO totp_used_steps (binding_id, time_step, user_id, purpose, used_at)
         VALUES (?, ?, ?, 'BIND', ?)`,
      )
      .run(newBindingId, opts.matchedTimeStep, opts.userId, opts.nowIso);

    // 换绑时清理旧绑定的已用时间步记录
    if (oldBindingId) {
      host.stmt('DELETE FROM totp_used_steps WHERE binding_id = ?').run(oldBindingId);
    }

    // 作废该用户全部未确认待绑定记录
    host
      .stmt(
        'UPDATE mfa_pending_enrollments SET invalidated_at = ? WHERE user_id = ? AND invalidated_at IS NULL',
      )
      .run(opts.nowIso, opts.userId);

    // 替换旧恢复码并生成 10 个新的一次性恢复码
    const recoveryCodes = replaceRecoveryCodesInternal(host, opts.userId, newBindingId, opts.nowIso);

    // 撤销全部旧会话、可信设备与未完成中间流程
    revokeAllUserWebAuthState(host, opts.userId, opts.nowIso);

    return { bindingId: newBindingId, recoveryCodes };
  });

  return tx.immediate();
}

export function skipInitialMemberMfa(
  host: ControlAuthHost,
  userId: string,
  flowId: string,
  nowIso: string,
): void {
  const tx = host.db.transaction(() => {
    const user = host.getUser(userId);
    if (!user || user.status !== 'ACTIVE') {
      throw new Error('ERR_USER_DISABLED');
    }
    if (user.role !== 'member') {
      throw new Error('ERR_ADMIN_MFA_REQUIRED: 管理员必须绑定个人验证器，不可跳过');
    }
    if (user.web_state !== 'PENDING_MFA_BIND') {
      throw new Error('ERR_INVALID_STATE: 当前状态不允许跳过验证器绑定');
    }
    if (user.mfa_ever_bound === 1 || hasConfirmedPersonalTotp(user)) {
      throw new Error('ERR_MFA_ALREADY_BOUND: 已绑定过验证器的成员不能跳过 MFA');
    }
    host
      .stmt("UPDATE users SET web_state = 'ACTIVE', dr_reconfirm_allowed = 0 WHERE user_id = ?")
      .run(userId);
    host
      .stmt('UPDATE web_auth_flows SET consumed_at = ? WHERE flow_id = ? AND consumed_at IS NULL')
      .run(nowIso, flowId);
    host
      .stmt(
        'UPDATE mfa_pending_enrollments SET invalidated_at = ? WHERE user_id = ? AND invalidated_at IS NULL',
      )
      .run(nowIso, userId);
  });
  tx.immediate();
}

/* ===================== 一次性恢复码 ===================== */

function replaceRecoveryCodesInternal(
  host: ControlAuthHost,
  userId: string,
  bindingId: string,
  nowIso: string,
): string[] {
  host.stmt('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
  const rawCodes: string[] = [];
  const insertStmt = host.stmt(
    `INSERT INTO recovery_codes (code_id, user_id, binding_id, code_hash, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (let i = 0; i < 10; i++) {
    const raw = generateRecoveryCodeRaw();
    rawCodes.push(raw);
    insertStmt.run(ulid(), userId, bindingId, sha256Hex(raw), nowIso);
  }
  return rawCodes;
}

export function mintRecoveryCodesForActiveBinding(
  host: ControlAuthHost,
  userId: string,
  bindingId: string,
  nowIso: string,
): string[] {
  const tx = host.db.transaction(() => {
    const codes = replaceRecoveryCodesInternal(host, userId, bindingId, nowIso);
    host
      .stmt('UPDATE users SET recovery_codes_pending_claim = 0 WHERE user_id = ?')
      .run(userId);
    return codes;
  });
  return tx.immediate();
}

export function countUnusedRecoveryCodes(host: ControlAuthHost, userId: string): number {
  const user = host.getUser(userId);
  if (!user?.totp_binding_id) return 0;
  const row = host
    .stmt(
      `SELECT COUNT(*) AS cnt FROM recovery_codes
       WHERE user_id = ? AND binding_id = ? AND used_at IS NULL`,
    )
    .get(userId, user.totp_binding_id) as { cnt: number };
  return row.cnt;
}

export function consumeRecoveryCode(
  host: ControlAuthHost,
  userId: string,
  rawCode: string,
  nowIso: string,
): boolean {
  const tx = host.db.transaction(() => {
    const user = host.getUser(userId);
    if (!user || user.status !== 'ACTIVE' || !user.totp_binding_id) return false;
    const normalized = rawCode.trim();
    const candidateHash = sha256Hex(normalized);
    const rows = host
      .stmt(
        `SELECT * FROM recovery_codes
         WHERE user_id = ? AND binding_id = ? AND used_at IS NULL`,
      )
      .all(userId, user.totp_binding_id) as RecoveryCodeRow[];

    for (const row of rows) {
      if (timingSafeHashEquals(row.code_hash, candidateHash)) {
        const info = host
          .stmt('UPDATE recovery_codes SET used_at = ? WHERE code_id = ? AND used_at IS NULL')
          .run(nowIso, row.code_id);
        return info.changes > 0;
      }
    }
    return false;
  });
  return tx.immediate();
}

/* ===================== TOTP 时间步原子防重放 ===================== */

export function isTotpTimeStepUsed(
  host: ControlAuthHost,
  bindingId: string,
  timeStep: number,
): boolean {
  const row = host
    .stmt('SELECT 1 AS used FROM totp_used_steps WHERE binding_id = ? AND time_step = ? LIMIT 1')
    .get(bindingId, timeStep) as { used: number } | undefined;
  return Boolean(row);
}

export function consumeTotpTimeStep(
  host: ControlAuthHost,
  bindingId: string,
  timeStep: number,
  userId: string,
  purpose: string,
  nowIso: string,
): { ok: true } | { ok: false; reused: true } {
  const tx = host.db.transaction(() => {
    try {
      host
        .stmt(
          `INSERT INTO totp_used_steps (binding_id, time_step, user_id, purpose, used_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(bindingId, timeStep, userId, purpose, nowIso);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('UNIQUE') || msg.includes('PRIMARY KEY') || msg.includes('CONSTRAINT')) {
        return { ok: false as const, reused: true as const };
      }
      throw err;
    }
    host
      .stmt('DELETE FROM totp_used_steps WHERE binding_id = ? AND time_step < ?')
      .run(bindingId, timeStep - 20);
    return { ok: true as const };
  });
  return tx.immediate();
}
