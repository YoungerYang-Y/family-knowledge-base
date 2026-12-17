import type { UserRow } from '../control-db.js';
import { countEffectiveAdmins } from './host-ops.js';
import {
  isEffectiveAdminRow,
  type BrokenArbiterBindingSummary,
  type ControlAuthHost,
  type TicketReassignmentRecord,
} from './types.js';

/** 校验目标裁决人是否满足有效管理员要求（初装零有效管理员时允许首位待激活管理员预设指向自己）。 */
export function assertValidArbiterTargetInTx(
  host: ControlAuthHost,
  arbiterUserId: string,
  opts?: { allowSelfBootstrapForUserId?: string; disallowUserId?: string },
): UserRow {
  if (opts?.disallowUserId && arbiterUserId === opts.disallowUserId) {
    throw new Error('ERR_ARBITER_INVALID: 裁决人不能指向正在停用或降级的原管理员');
  }
  const arbiter = host.getUser(arbiterUserId);
  if (arbiter && isEffectiveAdminRow(arbiter)) {
    return arbiter;
  }
  // 初装尚无有效管理员时，允许首位管理员预设指向自己（激活前仍不可签发新票据）
  if (
    opts?.allowSelfBootstrapForUserId &&
    arbiterUserId === opts.allowSelfBootstrapForUserId &&
    countEffectiveAdmins(host) === 0
  ) {
    if (arbiter) return arbiter;
    return {
      user_id: arbiterUserId,
      display_name: arbiterUserId,
      role: 'admin',
      allowed_workspaces_json: '[]',
      l2_arbiter_user_id: arbiterUserId,
      status: 'ACTIVE',
      created_at: '',
    };
  }
  throw new Error(
    `ERR_ARBITER_INVALID: 裁决人 "${arbiterUserId}" 不存在或尚未完成管理员激活与 MFA 绑定`,
  );
}

/** 同步将指定申请人的全部 PENDING 票据改派给新裁决人（仅改派未决单，保留历史已裁决记录）。 */
export function reassignUserPendingTicketsInTx(
  host: ControlAuthHost,
  applicantUserId: string,
  newArbiterUserId: string,
): TicketReassignmentRecord[] {
  const pendingRows = host
    .stmt(
      `SELECT ticket_id, user_id, arbiter_user_id
       FROM access_tickets
       WHERE user_id = ? AND status = 'PENDING' AND arbiter_user_id != ?
       ORDER BY created_at ASC, ticket_id ASC`,
    )
    .all(applicantUserId, newArbiterUserId) as Array<{
    ticket_id: string;
    user_id: string;
    arbiter_user_id: string;
  }>;

  if (pendingRows.length === 0) return [];
  const upd = host.stmt(
    `UPDATE access_tickets
     SET arbiter_user_id = ?
     WHERE ticket_id = ? AND status = 'PENDING' AND arbiter_user_id = ?`,
  );
  const reassigned: TicketReassignmentRecord[] = [];
  for (const row of pendingRows) {
    const info = upd.run(newArbiterUserId, row.ticket_id, row.arbiter_user_id);
    if (info.changes === 1) {
      reassigned.push({
        ticket_id: row.ticket_id,
        user_id: row.user_id,
        old_arbiter_user_id: row.arbiter_user_id,
        new_arbiter_user_id: newArbiterUserId,
      });
    }
  }
  return reassigned;
}

/**
 * 停用、降级或撤销原管理员资格前的事务内裁决交接检查与执行：
 * - 若仍存在指向该原管理员的用户绑定（`users.l2_arbiter_user_id = formerAdminId`，含本人）
 *   或待批票据（`access_tickets.status = 'PENDING' AND arbiter_user_id = formerAdminId`），
 *   必须提供满足 `isEffectiveAdminRow` 且非本人的 `replacementArbiterUserId`；
 * - 否则抛出 `ERR_ARBITER_HANDOVER_REQUIRED` 令外层事务回滚并返回 HTTP 409。
 */
export function handoverFormerAdminArbiterInTx(
  host: ControlAuthHost,
  formerAdminId: string,
  replacementArbiterUserId?: string,
): TicketReassignmentRecord[] {
  const boundUsers = host
    .stmt('SELECT user_id FROM users WHERE l2_arbiter_user_id = ?')
    .all(formerAdminId) as Array<{ user_id: string }>;
  const pendingTickets = host
    .stmt(
      `SELECT ticket_id, user_id, arbiter_user_id
       FROM access_tickets
       WHERE status = 'PENDING' AND arbiter_user_id = ?
       ORDER BY created_at ASC, ticket_id ASC`,
    )
    .all(formerAdminId) as Array<{
    ticket_id: string;
    user_id: string;
    arbiter_user_id: string;
  }>;

  if (boundUsers.length === 0 && pendingTickets.length === 0) {
    return [];
  }

  const targetReplacement = replacementArbiterUserId?.trim();
  if (!targetReplacement) {
    throw new Error(
      `ERR_ARBITER_HANDOVER_REQUIRED: 管理员 "${formerAdminId}" 仍有 ${boundUsers.length} 个绑定账号和 ${pendingTickets.length} 张待批票据，请先指定接任的有效管理员（replacement_arbiter_user_id）`,
    );
  }
  if (targetReplacement === formerAdminId) {
    throw new Error(
      'ERR_ARBITER_HANDOVER_REQUIRED: 接任裁决人不能是正在停用或降级的原管理员本人',
    );
  }
  const repUser = host.getUser(targetReplacement);
  if (!repUser || !isEffectiveAdminRow(repUser)) {
    throw new Error(
      `ERR_ARBITER_HANDOVER_REQUIRED: 接任裁决人 "${targetReplacement}" 不存在或不是已完成激活与 MFA 绑定的有效管理员`,
    );
  }

  host
    .stmt('UPDATE users SET l2_arbiter_user_id = ? WHERE l2_arbiter_user_id = ?')
    .run(targetReplacement, formerAdminId);

  const updTicket = host.stmt(
    `UPDATE access_tickets
     SET arbiter_user_id = ?
     WHERE ticket_id = ? AND status = 'PENDING' AND arbiter_user_id = ?`,
  );
  const reassigned: TicketReassignmentRecord[] = [];
  for (const t of pendingTickets) {
    const info = updTicket.run(targetReplacement, t.ticket_id, formerAdminId);
    if (info.changes === 1) {
      reassigned.push({
        ticket_id: t.ticket_id,
        user_id: t.user_id,
        old_arbiter_user_id: formerAdminId,
        new_arbiter_user_id: targetReplacement,
      });
    }
  }
  return reassigned;
}

/** 显式修复指定申请人的失效裁决绑定及存量未决票据（兼容用户默认裁决人已更新但存量票据仍指旧裁决人的场景）。 */
export function repairMemberArbiterBinding(
  host: ControlAuthHost,
  applicantUserId: string,
  newArbiterUserId: string,
): { user: UserRow; reassignedTickets: TicketReassignmentRecord[] } {
  const tx = host.db.transaction(() => {
    const applicant = host.getUser(applicantUserId);
    if (!applicant) {
      throw new Error(`ERR_NOT_FOUND: user "${applicantUserId}" does not exist`);
    }
    assertValidArbiterTargetInTx(host, newArbiterUserId);
    host
      .stmt('UPDATE users SET l2_arbiter_user_id = ? WHERE user_id = ?')
      .run(newArbiterUserId, applicantUserId);
    const reassignedTickets = reassignUserPendingTicketsInTx(
      host,
      applicantUserId,
      newArbiterUserId,
    );
    return {
      user: host.getUser(applicantUserId)!,
      reassignedTickets,
    };
  });
  return tx.immediate();
}

/** 汇总升级或灾备恢复后存在的失效裁决绑定与孤儿待批票据，供 `:8788` 管理台展示与显式改派修复。 */
export function listBrokenArbiterBindings(host: ControlAuthHost): BrokenArbiterBindingSummary {
  const users = host.listUsers();
  const userMap = new Map(users.map((u) => [u.user_id, u]));
  const effectiveAdminIds = new Set(users.filter(isEffectiveAdminRow).map((u) => u.user_id));

  const pendingTickets = host
    .stmt(
      `SELECT ticket_id, user_id, arbiter_user_id
       FROM access_tickets
       WHERE status = 'PENDING'
       ORDER BY created_at ASC, ticket_id ASC`,
    )
    .all() as Array<{ ticket_id: string; user_id: string; arbiter_user_id: string }>;

  const orphanedPendingTickets: BrokenArbiterBindingSummary['orphanedPendingTickets'] = [];
  const pendingCountByApplicant = new Map<string, number>();

  for (const t of pendingTickets) {
    const applicant = userMap.get(t.user_id);
    const arbiterInvalid = !effectiveAdminIds.has(t.arbiter_user_id);
    const outOfSync = Boolean(applicant && applicant.l2_arbiter_user_id !== t.arbiter_user_id);
    if (arbiterInvalid || outOfSync) {
      orphanedPendingTickets.push(t);
      pendingCountByApplicant.set(t.user_id, (pendingCountByApplicant.get(t.user_id) ?? 0) + 1);
    }
  }

  const brokenUsers: BrokenArbiterBindingSummary['brokenUsers'] = [];
  for (const u of users) {
    if (u.status !== 'ACTIVE') continue;
    const arbiterBroken = !effectiveAdminIds.has(u.l2_arbiter_user_id);
    const orphanedCount = pendingCountByApplicant.get(u.user_id) ?? 0;
    if (arbiterBroken || orphanedCount > 0) {
      brokenUsers.push({
        user_id: u.user_id,
        display_name: u.display_name,
        current_arbiter_user_id: u.l2_arbiter_user_id,
        pending_ticket_count: orphanedCount,
      });
    }
  }

  return {
    brokenUsers,
    orphanedPendingTickets,
    totalBrokenUsers: brokenUsers.length,
    totalOrphanedPendingTickets: orphanedPendingTickets.length,
  };
}
