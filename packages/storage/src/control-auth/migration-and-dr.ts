import { computeAuthKeyCheck, decryptTotpSecret, encryptTotpSecret } from '@fkb/crypto';
import { ulid } from 'ulid';
import type { UserRow } from '../control-db.js';
import { countEffectiveAdmins, ensureAuthKeyPairing } from './host-ops.js';
import {
  RATE_LIMIT_BAN_MS,
  timingSafeHashEquals,
  type ControlAuthHost,
  type DisasterRecoveryCleanupResult,
  type LegacyMigrationResult,
  type WebState,
} from './types.js';

/**
 * 将存量用户的明文 totp_secret 加密迁移至 totp_secret_enc，并收口 web_state 与受限态。
 * 对已完成 v1.6 迁移的实例重跑时保持幂等：仅核对认证密钥配对，保留已有激活/待绑定/灾备核实进度及有效会话、设备与流程。
 */
export function migrateLegacyWebAuth(
  host: ControlAuthHost,
  opts: {
    configDir: string;
    authKey: Buffer | null;
    nowIso: string;
  },
): LegacyMigrationResult {
  const tx = host.db.transaction(() => {
    const users = host.listUsers();
    const alreadyMigrated = Boolean(host.getState('v16_auth_migrated_at'));
    const hasPlaintextTotp = users.some((u) => Boolean(u.totp_secret && u.totp_secret.trim()));

    if (hasPlaintextTotp && !opts.authKey) {
      throw new Error(
        'ERR_AUTH_KEY_MISSING: 存量个人 TOTP 密钥加密迁移需要独立的认证密钥（FKB_AUTH_KEY_FILE / FKB_AUTH_SECRET_KEY）',
      );
    }
    if (opts.authKey) {
      ensureAuthKeyPairing(host, opts.authKey, opts.nowIso, true);
    }

    // 已完成 v1.6 迁移且无遗留明文 TOTP 时，幂等返回并保留全部账号进度及活跃会话、可信设备与中间流程
    if (alreadyMigrated && !hasPlaintextTotp) {
      const effectiveAdmins = countEffectiveAdmins(host);
      const drState = host.getState('dr_state');
      const isDrRestricted = Boolean(
        drState && (drState.startsWith('PREPARING:') || drState.startsWith('RESTRICTED:')),
      );
      const restricted =
        effectiveAdmins === 0 ||
        host.getState('admin_bootstrap_login_required') === 'true' ||
        isDrRestricted;
      return {
        shouldRotateSessionSecret: false,
        result: {
          migratedUsers: 0,
          encryptedTotpUsers: 0,
          effectiveAdmins,
          restricted,
        },
      };
    }

    let encryptedTotpUsers = 0;
    let migratedUsers = 0;

    for (const user of users) {
      let totpEnc = user.totp_secret_enc ?? null;
      let bindingId = user.totp_binding_id ?? null;
      let confirmedAt = user.totp_confirmed_at ?? null;
      let everBound = user.mfa_ever_bound ?? 0;
      let pendingClaim = user.recovery_codes_pending_claim ?? 0;
      const hadRawTotp = Boolean(user.totp_secret && user.totp_secret.trim());

      if (hadRawTotp) {
        const rawSecret = user.totp_secret!.trim();
        const sealed = encryptTotpSecret(opts.authKey!, user.user_id, rawSecret);
        // 清空旧明文字段前先解密回验，确保密文完整可解
        const roundTrip = decryptTotpSecret(opts.authKey!, user.user_id, sealed);
        if (roundTrip !== rawSecret) {
          throw new Error(`ERR_MIGRATION_VERIFY_FAILED: user ${user.user_id}`);
        }
        totpEnc = sealed;
        bindingId = bindingId ?? ulid();
        confirmedAt = confirmedAt ?? opts.nowIso;
        everBound = 1;
        pendingClaim = 1;
        encryptedTotpUsers++;
      }

      const hasPass = Boolean(user.admin_password_hash && user.admin_password_hash.trim());
      const hasTotp = Boolean(totpEnc && confirmedAt && bindingId);
      const currentState = user.web_state;
      let nextWebState: WebState;
      if (
        !hadRawTotp &&
        (currentState === 'PENDING_ACTIVATION' ||
          currentState === 'PENDING_MFA_BIND' ||
          currentState === 'DR_UNVERIFIED')
      ) {
        nextWebState = currentState;
      } else if (user.role === 'admin') {
        nextWebState = hasPass && hasTotp ? 'ACTIVE' : 'PENDING_ACTIVATION';
      } else {
        nextWebState = hasPass ? 'ACTIVE' : hasTotp ? 'PENDING_ACTIVATION' : 'UNPROVISIONED';
      }

      host
        .stmt(
          `UPDATE users
           SET totp_secret = NULL,
               totp_secret_enc = ?,
               totp_binding_id = ?,
               totp_confirmed_at = ?,
               mfa_ever_bound = ?,
               recovery_codes_pending_claim = ?,
               web_state = ?
           WHERE user_id = ?`,
        )
        .run(totpEnc, bindingId, confirmedAt, everBound, pendingClaim, nextWebState, user.user_id);
      migratedUsers++;
    }

    // 首次从旧版升级（或库内仍存在存量明文 TOTP）时清空旧会话、设备信任与中间流程，并进入受限引导态
    host.stmt('DELETE FROM web_sessions').run();
    host.stmt('DELETE FROM trusted_devices').run();
    host.stmt('DELETE FROM web_auth_flows').run();
    host.setState('v16_auth_migrated_at', opts.nowIso, opts.nowIso);
    host.setState('admin_bootstrap_login_required', 'true', opts.nowIso);

    const effectiveAdmins = countEffectiveAdmins(host);
    return {
      shouldRotateSessionSecret: true,
      result: {
        migratedUsers,
        encryptedTotpUsers,
        effectiveAdmins,
        restricted: true,
      },
    };
  });

  const outcome = tx.immediate();
  if (outcome.shouldRotateSessionSecret) {
    host.rotateAdminSessionSecret(opts.configDir);
  }
  return outcome.result;
}

/**
 * 执行 v1.6 §5 控制库旧快照回退清理（从旧快照恢复控制库）。
 * 清理前先标记 PREPARING 锁定管理面并校验独立认证密钥配对，防止中断后跳过清理。
 */
export function prepareDisasterRecoveryControlCleanup(
  host: ControlAuthHost,
  opts: {
    authKey: Buffer | null;
    nowIso: string;
    simulateInterruptAfterPreparing?: boolean;
  },
): DisasterRecoveryCleanupResult {
  const batchId = ulid();
  // 检查与清理开始前立即将管理面置为受限状态
  host.setState('dr_state', `PREPARING:${batchId}`, opts.nowIso);
  host.setState('admin_bootstrap_login_required', 'true', opts.nowIso);

  if (!opts.authKey) {
    throw new Error(
      'ERR_AUTH_KEY_MISSING: 控制库回退恢复前必须提供配对的独立认证密钥，禁止覆盖或降级',
    );
  }

  const savedCheck = host.getState('admin_auth_key_check');
  const actualCheck = computeAuthKeyCheck(opts.authKey);
  if (savedCheck && !timingSafeHashEquals(savedCheck, actualCheck)) {
    throw new Error(
      'ERR_AUTH_KEY_MISMATCH: 提供的认证密钥与控制库快照不匹配，停止恢复并保持管理面受限',
    );
  }

  const users = host.listUsers();
  for (const user of users) {
    if (user.totp_secret_enc) {
      decryptTotpSecret(opts.authKey, user.user_id, user.totp_secret_enc);
    }
  }

  if (opts.simulateInterruptAfterPreparing) {
    throw new Error('ERR_DR_CLEANUP_INTERRUPTED: 灾难恢复清理中断，管理面保持受限');
  }

  const tx = host.db.transaction(() => {
    const revokedSessions = host.stmt('DELETE FROM web_sessions').run().changes;
    const revokedDevices = host.stmt('DELETE FROM trusted_devices').run().changes;
    const revokedCodes = host.stmt('DELETE FROM web_auth_codes').run().changes;
    const revokedRecoveryCodes = host.stmt('DELETE FROM recovery_codes').run().changes;
    const revokedFlows = host.stmt('DELETE FROM web_auth_flows').run().changes;
    const revokedEnrollments = host.stmt('DELETE FROM mfa_pending_enrollments').run().changes;

    const affectedUsers = host
      .stmt(
        `UPDATE users
         SET web_state = 'DR_UNVERIFIED',
             dr_reconfirm_allowed = 0
         WHERE web_state != 'UNPROVISIONED'`,
      )
      .run().changes;

    host.setState('dr_state', `RESTRICTED:${batchId}`, opts.nowIso);
    host.setState('last_dr_batch_id', batchId, opts.nowIso);
    host.setState('admin_bootstrap_login_required', 'true', opts.nowIso);

    return {
      batchId,
      affectedUsers,
      revokedSessions,
      revokedDevices,
      revokedCodes,
      revokedRecoveryCodes,
      revokedFlows,
      revokedEnrollments,
    };
  });

  return tx.immediate();
}

/**
 * 清理早于 cutoffIso（默认 30 天前）的已过期或已撤销临时认证记录，防止控制库与每日快照持续膨胀。
 * 保留所有仍在有效期内的会话、可信设备、未消费码与有效限流封禁桶。
 */
export function pruneExpiredWebAuthRecords(
  host: ControlAuthHost,
  cutoffIso: string,
  nowMs: number,
): number {
  const tx = host.db.transaction(() => {
    let deleted = 0;
    deleted += host
      .stmt(
        'DELETE FROM web_sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)',
      )
      .run(cutoffIso, cutoffIso).changes;
    deleted += host
      .stmt(
        'DELETE FROM trusted_devices WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)',
      )
      .run(cutoffIso, cutoffIso).changes;
    deleted += host
      .stmt(
        'DELETE FROM web_auth_flows WHERE expires_at < ? OR (consumed_at IS NOT NULL AND consumed_at < ?) OR (revoked_at IS NOT NULL AND revoked_at < ?)',
      )
      .run(cutoffIso, cutoffIso, cutoffIso).changes;
    deleted += host
      .stmt(
        'DELETE FROM web_auth_codes WHERE expires_at < ? OR (consumed_at IS NOT NULL AND consumed_at < ?) OR (revoked_at IS NOT NULL AND revoked_at < ?)',
      )
      .run(cutoffIso, cutoffIso, cutoffIso).changes;
    deleted += host
      .stmt(
        'DELETE FROM mfa_pending_enrollments WHERE expires_at < ? OR (invalidated_at IS NOT NULL AND invalidated_at < ?)',
      )
      .run(cutoffIso, cutoffIso).changes;
    deleted += host
      .stmt(
        'DELETE FROM auth_rate_limits WHERE (banned_until_ms > 0 AND banned_until_ms <= ?) OR (banned_until_ms = 0 AND last_failed_at_ms <= ?)',
      )
      .run(nowMs, nowMs - RATE_LIMIT_BAN_MS).changes;
    return deleted;
  });
  return tx.immediate();
}

/** 离线核实后放行单个处于 DR_UNVERIFIED 状态的活跃账号执行 Web 重验。 */
export function allowDisasterRecoveryReconfirm(host: ControlAuthHost, userId: string): UserRow {
  const user = host.getUser(userId);
  if (!user) throw new Error('ERR_NOT_FOUND: user does not exist');
  if (user.status !== 'ACTIVE') {
    throw new Error('ERR_USER_DISABLED: 禁用账号在灾难恢复中保持禁用，禁止放行');
  }
  if (user.web_state !== 'DR_UNVERIFIED') {
    throw new Error(`ERR_INVALID_STATE: 账号当前状态为 ${user.web_state}，无需 DR 核实放行`);
  }
  host.stmt('UPDATE users SET dr_reconfirm_allowed = 1 WHERE user_id = ?').run(userId);
  return host.getUser(userId)!;
}
