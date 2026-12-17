import { ulid } from 'ulid';
import type { UserRow } from '../control-db.js';
import {
  assertValidArbiterTargetInTx,
  handoverFormerAdminArbiterInTx,
  reassignUserPendingTicketsInTx,
} from './arbiter-handover.js';
import {
  countActiveAdmins,
  countEffectiveAdmins,
  revokeAllUserWebAuthState,
} from './host-ops.js';
import {
  DEFAULT_ACTIVATION_CODE_TTL_MS,
  DEFAULT_EMERGENCY_CODE_TTL_MS,
  DEFAULT_RESET_CODE_TTL_MS,
  generateAuthToken,
  hasConfirmedPersonalTotp,
  isEffectiveAdminRow,
  sha256Hex,
  timingSafeHashEquals,
  type ControlAuthHost,
  type TicketReassignmentRecord,
  type WebAuthCodePurpose,
  type WebAuthCodeRow,
  type WebState,
} from './types.js';

export function isDrRestricted(host: ControlAuthHost): boolean {
  const state = host.getState('dr_state');
  return Boolean(state && (state.startsWith('PREPARING:') || state.startsWith('RESTRICTED:')));
}

export function isManagementRestricted(host: ControlAuthHost): boolean {
  return (
    countEffectiveAdmins(host) === 0 ||
    host.getState('admin_bootstrap_login_required') === 'true' ||
    isDrRestricted(host)
  );
}

export function clearBootstrapAndDrRestriction(host: ControlAuthHost, nowIso: string): void {
  host.setState('admin_bootstrap_login_required', 'false', nowIso);
  const drState = host.getState('dr_state');
  if (drState && drState.startsWith('RESTRICTED:')) {
    host.setState('dr_state', 'CLEAR', nowIso);
  }
}

/**
 * 管理员事务内创建/编辑成员，并强制执行最后一位有效管理员保护。
 * 严禁通过此接口直接写入密码或 TOTP 字段（v1.6 §2.1）。
 */
export function saveUserAccountByAdmin(
  host: ControlAuthHost,
  input: {
    userId: string;
    displayName: string;
    role: 'admin' | 'member';
    allowedWorkspaces: string[];
    l2ArbiterUserId: string;
    replacementArbiterUserId?: string;
    openWebForNewMember?: boolean;
    nowIso: string;
  },
): {
  user: UserRow;
  created: boolean;
  roleChanged: boolean;
  reassignedTickets: TicketReassignmentRecord[];
} {
  const tx = host.db.transaction(() => {
    const beforeEffective = countEffectiveAdmins(host);
    const existing = host.getUser(input.userId);
    const workspacesJson = JSON.stringify(input.allowedWorkspaces);

    if (!existing) {
      assertValidArbiterTargetInTx(host, input.l2ArbiterUserId, {
        allowSelfBootstrapForUserId: input.role === 'admin' ? input.userId : undefined,
      });
      const initialWebState: WebState =
        input.role === 'member' && input.openWebForNewMember !== false
          ? 'PENDING_ACTIVATION'
          : 'UNPROVISIONED';
      host
        .stmt(
          `INSERT INTO users (
            user_id, display_name, role, allowed_workspaces_json, l2_arbiter_user_id,
            status, created_at, web_state
          ) VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
        )
        .run(
          input.userId,
          input.displayName,
          input.role,
          workspacesJson,
          input.l2ArbiterUserId,
          input.nowIso,
          initialWebState,
        );
      return {
        user: host.getUser(input.userId)!,
        created: true,
        roleChanged: false,
        reassignedTickets: [],
      };
    }

    const roleChanged = existing.role !== input.role;
    const isDemotingAdmin = existing.role === 'admin' && input.role === 'member';
    if (isDemotingAdmin && isEffectiveAdminRow(existing) && beforeEffective <= 1) {
      throw new Error(
        'ERR_LAST_ADMIN_PROTECTED: 至少须保留一名已完成激活并绑定 MFA 的有效管理员，请先完成另一位管理员的激活',
      );
    }
    const effectiveL2Arbiter =
      isDemotingAdmin && input.l2ArbiterUserId === input.userId && input.replacementArbiterUserId?.trim()
        ? input.replacementArbiterUserId.trim()
        : input.l2ArbiterUserId;

    assertValidArbiterTargetInTx(host, effectiveL2Arbiter, {
      allowSelfBootstrapForUserId: input.role === 'admin' ? input.userId : undefined,
      disallowUserId: isDemotingAdmin ? input.userId : undefined,
    });

    let nextWebState: WebState = (existing.web_state ?? 'UNPROVISIONED') as WebState;

    if (roleChanged) {
      revokeAllUserWebAuthState(host, input.userId, input.nowIso, {
        includePendingEnrollments: true,
        includeAuthCodes: true,
      });
      if (input.role === 'admin') {
        const hasPass = Boolean(existing.admin_password_hash?.trim());
        const hasTotp = hasConfirmedPersonalTotp(existing);
        if (!hasPass || !hasTotp) {
          nextWebState = 'PENDING_ACTIVATION';
        }
      }
    }

    host
      .stmt(
        `UPDATE users
         SET display_name = ?, role = ?, allowed_workspaces_json = ?, l2_arbiter_user_id = ?, web_state = ?
         WHERE user_id = ?`,
      )
      .run(
        input.displayName,
        input.role,
        workspacesJson,
        effectiveL2Arbiter,
        nextWebState,
        input.userId,
      );

    const afterEffective = countEffectiveAdmins(host);
    if (beforeEffective >= 1 && afterEffective === 0) {
      throw new Error(
        'ERR_LAST_ADMIN_PROTECTED: 至少须保留一名已完成激活并绑定 MFA 的有效管理员，请先完成另一位管理员的激活',
      );
    }

    const reassignedTickets: TicketReassignmentRecord[] = [];
    // 成员改派或修复绑定时，同步迁移该申请人名下未决票据至新裁决人
    reassignedTickets.push(...reassignUserPendingTicketsInTx(host, input.userId, effectiveL2Arbiter));

    if (isDemotingAdmin) {
      // 管理员降级为成员：同事务自动清零该用户名下全部凭证的 can_arbitrate 与 can_read_l2
      host
        .stmt('UPDATE client_credentials SET can_arbitrate = 0, can_read_l2 = 0 WHERE user_id = ?')
        .run(input.userId);
      // 若仍有其他成员绑定或待批票据归属该原管理员，强制要求有效接任管理员完成同事务交接
      reassignedTickets.push(
        ...handoverFormerAdminArbiterInTx(host, input.userId, input.replacementArbiterUserId),
      );
    }

    return {
      user: host.getUser(input.userId)!,
      created: false,
      roleChanged,
      reassignedTickets,
    };
  });

  return tx.immediate();
}

/** 管理员事务内切换账号 ACTIVE / DISABLED 状态，受最后一位有效管理员与裁决交接约束保护。 */
export function changeUserStatusWithHandoverByAdmin(
  host: ControlAuthHost,
  userId: string,
  nextStatus: 'ACTIVE' | 'DISABLED',
  nowIso: string,
  opts?: { replacementArbiterUserId?: string },
): { user: UserRow; reassignedTickets: TicketReassignmentRecord[] } | null {
  const tx = host.db.transaction(() => {
    const existing = host.getUser(userId);
    if (!existing) return null;
    const beforeEffective = countEffectiveAdmins(host);

    host.stmt('UPDATE users SET status = ? WHERE user_id = ?').run(nextStatus, userId);

    const afterEffective = countEffectiveAdmins(host);
    if (beforeEffective >= 1 && afterEffective === 0) {
      throw new Error(
        'ERR_LAST_ADMIN_PROTECTED: 至少须保留一名已完成激活并绑定 MFA 的有效管理员，请先完成另一位管理员的激活',
      );
    }

    let reassignedTickets: TicketReassignmentRecord[] = [];
    if (nextStatus === 'DISABLED') {
      if (existing.role === 'admin') {
        reassignedTickets = handoverFormerAdminArbiterInTx(
          host,
          userId,
          opts?.replacementArbiterUserId,
        );
      }
      revokeAllUserWebAuthState(host, userId, nowIso, {
        includePendingEnrollments: true,
        includeAuthCodes: true,
      });
    }

    return { user: host.getUser(userId)!, reassignedTickets };
  });

  return tx.immediate();
}

export function changeUserStatusByAdmin(
  host: ControlAuthHost,
  userId: string,
  nextStatus: 'ACTIVE' | 'DISABLED',
  nowIso: string,
  opts?: { replacementArbiterUserId?: string },
): UserRow | null {
  return changeUserStatusWithHandoverByAdmin(host, userId, nextStatus, nowIso, opts)?.user ?? null;
}

/**
 * 仅限零启用管理员时的离线应急初始化：创建全新 ID 的 PENDING_ACTIVATION 管理员。
 * 不自动启用被禁用账号、不提升现有成员，也不签发 MCP Bearer 凭证。
 */
export function bootstrapNewPendingAdminOffline(
  host: ControlAuthHost,
  opts: {
    userId: string;
    displayName: string;
    ttlMs?: number;
    nowIso: string;
  },
): { user: UserRow; activationCode: string; expiresAt: string; codeId: string } {
  const tx = host.db.transaction(() => {
    if (countActiveAdmins(host) > 0) {
      throw new Error(
        'ERR_ACTIVE_ADMIN_EXISTS: 已存在启用中的管理员，请使用 issue-activation 或 issue-emergency-code',
      );
    }
    if (host.getUser(opts.userId)) {
      throw new Error(
        'ERR_USER_ALREADY_EXISTS: 离线初始化必须创建全新用户 ID，禁止自动启用被禁用账号或提升现有成员',
      );
    }
    host
      .stmt(
        `INSERT INTO users (
          user_id, display_name, role, allowed_workspaces_json, l2_arbiter_user_id,
          status, created_at, web_state
        ) VALUES (?, ?, 'admin', '["coding"]', ?, 'ACTIVE', ?, 'PENDING_ACTIVATION')`,
      )
      .run(opts.userId, opts.displayName, opts.userId, opts.nowIso);

    host.setState('admin_bootstrap_login_required', 'true', opts.nowIso);
    const issued = issueWebAuthCodeInternal(host, {
      userId: opts.userId,
      purpose: 'ACTIVATE',
      issuedBy: 'cli:bootstrap-admin',
      ttlMs: opts.ttlMs ?? DEFAULT_ACTIVATION_CODE_TTL_MS,
      nowIso: opts.nowIso,
    });

    return {
      user: host.getUser(opts.userId)!,
      activationCode: issued.rawCode,
      expiresAt: issued.expiresAt,
      codeId: issued.codeId,
    };
  });

  return tx.immediate();
}

function issueWebAuthCodeInternal(
  host: ControlAuthHost,
  opts: {
    userId: string;
    purpose: WebAuthCodePurpose;
    issuedBy: string;
    ttlMs: number;
    nowIso: string;
  },
): { codeId: string; rawCode: string; expiresAt: string } {
  const user = host.getUser(opts.userId);
  if (!user) throw new Error('ERR_NOT_FOUND: user does not exist');
  if (user.status !== 'ACTIVE') {
    throw new Error('ERR_USER_DISABLED: 账号已停用，禁止签发验证码或重新启用');
  }
  if (opts.purpose === 'ACTIVATE' && user.web_state === 'DR_UNVERIFIED') {
    throw new Error('ERR_DR_UNVERIFIED: 账号处于灾备待核实状态，请先完成离线核实并前往 /recover 重验');
  }

  // 作废该用户同用途先前未消费的验证码
  host
    .stmt(
      `UPDATE web_auth_codes
       SET revoked_at = ?
       WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL AND revoked_at IS NULL`,
    )
    .run(opts.nowIso, opts.userId, opts.purpose);

  // 重发激活码或应急恢复码时，一并废止先前的受限流程与未确认二维码绑定
  if (opts.purpose === 'ACTIVATE' || opts.purpose === 'EMERGENCY_RECOVER') {
    host
      .stmt(
        `UPDATE web_auth_flows
         SET revoked_at = ?
         WHERE user_id = ? AND purpose IN ('ACTIVATE_BIND', 'EMERGENCY_RECOVER', 'RECOVERY_REBIND')
           AND consumed_at IS NULL AND revoked_at IS NULL`,
      )
      .run(opts.nowIso, opts.userId);
    host
      .stmt(
        `UPDATE mfa_pending_enrollments
         SET invalidated_at = ?
         WHERE user_id = ? AND invalidated_at IS NULL`,
      )
      .run(opts.nowIso, opts.userId);
  }

  if (opts.purpose === 'ACTIVATE' && user.web_state === 'UNPROVISIONED') {
    host
      .stmt("UPDATE users SET web_state = 'PENDING_ACTIVATION' WHERE user_id = ?")
      .run(opts.userId);
  }

  const prefix =
    opts.purpose === 'ACTIVATE'
      ? 'fkb_act'
      : opts.purpose === 'RESET_PASSWORD'
        ? 'fkb_rst'
        : 'fkb_emg';
  const rawCode = generateAuthToken(prefix, 32);
  const codeId = ulid();
  const expiresAt = new Date(Date.parse(opts.nowIso) + opts.ttlMs).toISOString();

  host
    .stmt(
      `INSERT INTO web_auth_codes (
        code_id, user_id, purpose, code_hash, issued_by, issued_role, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      codeId,
      opts.userId,
      opts.purpose,
      sha256Hex(rawCode),
      opts.issuedBy,
      user.role,
      expiresAt,
      opts.nowIso,
    );

  return { codeId, rawCode, expiresAt };
}

export function issueWebAuthCode(
  host: ControlAuthHost,
  opts: {
    userId: string;
    purpose: WebAuthCodePurpose;
    issuedBy: string;
    ttlMs?: number;
    nowIso: string;
  },
): { codeId: string; rawCode: string; expiresAt: string } {
  const defaultTtl =
    opts.purpose === 'ACTIVATE'
      ? DEFAULT_ACTIVATION_CODE_TTL_MS
      : opts.purpose === 'RESET_PASSWORD'
        ? DEFAULT_RESET_CODE_TTL_MS
        : DEFAULT_EMERGENCY_CODE_TTL_MS;
  const tx = host.db.transaction(() =>
    issueWebAuthCodeInternal(host, {
      userId: opts.userId,
      purpose: opts.purpose,
      issuedBy: opts.issuedBy,
      ttlMs: opts.ttlMs ?? defaultTtl,
      nowIso: opts.nowIso,
    }),
  );
  return tx.immediate();
}

export function findValidWebAuthCode(
  host: ControlAuthHost,
  opts: {
    userId: string;
    purpose: WebAuthCodePurpose;
    rawCode: string;
    nowMs: number;
  },
): WebAuthCodeRow | null {
  const user = host.getUser(opts.userId);
  if (!user || user.status !== 'ACTIVE') return null;
  const candidateHash = sha256Hex(opts.rawCode.trim());
  const rows = host
    .stmt(
      `SELECT * FROM web_auth_codes
       WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL AND revoked_at IS NULL`,
    )
    .all(opts.userId, opts.purpose) as WebAuthCodeRow[];

  for (const row of rows) {
    if (row.issued_role !== user.role) continue;
    if (Date.parse(row.expires_at) <= opts.nowMs) continue;
    if (timingSafeHashEquals(row.code_hash, candidateHash)) {
      return row;
    }
  }
  return null;
}

export function consumeWebAuthCodeById(
  host: ControlAuthHost,
  codeId: string,
  nowIso: string,
): boolean {
  const info = host
    .stmt(
      `UPDATE web_auth_codes
       SET consumed_at = ?
       WHERE code_id = ? AND consumed_at IS NULL AND revoked_at IS NULL`,
    )
    .run(nowIso, codeId);
  return info.changes > 0;
}
