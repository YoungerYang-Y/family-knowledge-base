import { computeAuthKeyCheck, decryptTotpSecret } from '@fkb/crypto';
import {
  isEffectiveAdminRow,
  timingSafeHashEquals,
  type ControlAuthHost,
} from './types.js';

/** 统计当前已完成激活并绑定 MFA 的有效管理员人数。 */
export function countEffectiveAdmins(host: ControlAuthHost): number {
  return host.listUsers().filter(isEffectiveAdminRow).length;
}

/** 统计当前处于 ACTIVE 状态（含待激活）的管理员账号人数。 */
export function countActiveAdmins(host: ControlAuthHost): number {
  const row = host
    .stmt("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND status = 'ACTIVE'")
    .get() as { cnt: number };
  return row.cnt;
}

/** 校验外部独立认证密钥与 control.sqlite system_state 中记录的指纹是否一致。 */
export function ensureAuthKeyPairing(
  host: ControlAuthHost,
  authKey: Buffer,
  nowIso: string,
  allowInitialize = true,
): void {
  const check = computeAuthKeyCheck(authKey);
  const saved = host.getState('admin_auth_key_check');
  if (saved) {
    if (!timingSafeHashEquals(saved, check)) {
      throw new Error('ERR_AUTH_KEY_MISMATCH: independent authentication key does not match control.sqlite');
    }
    return;
  }
  if (!allowInitialize) {
    throw new Error('ERR_AUTH_KEY_MISMATCH: missing admin_auth_key_check in control.sqlite');
  }
  // 写入指纹前先验证库内全部已有密文均可由当前密钥解密
  for (const user of host.listUsers()) {
    if (user.totp_secret_enc) {
      decryptTotpSecret(authKey, user.user_id, user.totp_secret_enc);
    }
  }
  host.setState('admin_auth_key_check', check, nowIso);
}

/** 撤销指定用户的全部正式会话、可信设备与未完成中间认证流程。 */
export function revokeAllUserWebAuthState(
  host: ControlAuthHost,
  userId: string,
  nowIso: string,
  opts?: { includePendingEnrollments?: boolean; includeAuthCodes?: boolean },
): void {
  host
    .stmt('UPDATE web_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
    .run(nowIso, userId);
  host
    .stmt('UPDATE trusted_devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
    .run(nowIso, userId);
  host
    .stmt(
      'UPDATE web_auth_flows SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND consumed_at IS NULL',
    )
    .run(nowIso, userId);
  if (opts?.includePendingEnrollments) {
    host
      .stmt(
        'UPDATE mfa_pending_enrollments SET invalidated_at = ? WHERE user_id = ? AND invalidated_at IS NULL',
      )
      .run(nowIso, userId);
  }
  if (opts?.includeAuthCodes) {
    host
      .stmt(
        'UPDATE web_auth_codes SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND consumed_at IS NULL',
      )
      .run(nowIso, userId);
  }
}
