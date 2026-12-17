import { decryptTotpSecret, matchTotpCodeStep } from '@fkb/crypto';
import {
  FkbError,
  type Audience,
  type RequestAccessInput,
  type RequestAccessOutput,
  type RequestAccessPendingOutput,
  type RequestAccessTicketsUpdatedOutput,
} from '@fkb/schema';
import {
  generateUlid,
  hasConfirmedPersonalTotp,
  isEffectiveAdminRow,
  type AccessTicketRow,
  type UserRow,
} from '@fkb/storage';
import {
  assertNotManagementRestricted,
  canAccessSpace,
  type AuthContext,
} from './authz.js';
import type { GovernanceHost } from './governance-ops.js';
import { canArbitrateTicket } from './governance-queue-reader.js';

export interface VerifiedModeBTotp {
  bindingId: string;
  timeStep: number;
  userId: string;
}

/**
 * 模式 B Step 4 非消费性个人 TOTP 核验（v1.8 §2.1）：
 * 严格遵循：mfa_not_bound -> auth_key_unavailable -> MCP_MFA 封禁检查 -> ERR_MFA_REQUIRED ->
 * 6 位格式与时间步比对（仅此处计失败次数）-> isTotpTimeStepUsed 只读防重放预检。
 */
export function verifyMcpModeBTotpNonConsuming(
  host: GovernanceHost,
  userRow: UserRow,
  rawTotp: string | undefined,
  nowMs: number,
): VerifiedModeBTotp {
  if (!hasConfirmedPersonalTotp(userRow)) {
    throw new FkbError('ERR_MFA_INVALID', 'Personal TOTP MFA is not bound for this admin account', {
      reason: 'mfa_not_bound',
    });
  }

  let base32Secret: string;
  try {
    const authKey = host.authKeyResolver.requireKey(false);
    base32Secret = decryptTotpSecret(authKey, userRow.user_id, userRow.totp_secret_enc!);
  } catch {
    throw new FkbError(
      'ERR_UNAUTHORIZED',
      'Authentication key unavailable or corrupted; cannot verify MFA',
      { reason: 'auth_key_unavailable' },
    );
  }

  const rateStatus = host.controlDb.auth.getRateLimitStatus({
    purpose: 'MCP_MFA',
    accountId: userRow.user_id,
    nowMs,
  });
  if (rateStatus.limited) {
    throw new FkbError('ERR_MFA_RATE_LIMITED', 'MCP MFA temporarily locked due to repeated failures', {
      banned_until: new Date(rateStatus.bannedUntilMs).toISOString(),
    });
  }

  if (rawTotp === undefined || rawTotp.trim().length === 0) {
    throw new FkbError(
      'ERR_MFA_REQUIRED',
      'This high-risk operation requires a 6-digit personal TOTP code',
    );
  }

  const candidate = rawTotp.trim();
  const matchedStep = /^\d{6}$/.test(candidate)
    ? matchTotpCodeStep(base32Secret, candidate, nowMs, 1)
    : null;
  if (matchedStep === null) {
    const failure = host.controlDb.auth.recordAuthFailure({
      purpose: 'MCP_MFA',
      accountId: userRow.user_id,
      nowMs,
    });
    if (failure.banned) {
      throw new FkbError(
        'ERR_MFA_RATE_LIMITED',
        'MCP MFA locked for 15 minutes after 5 failed attempts',
        { banned_until: new Date(failure.bannedUntilMs).toISOString() },
      );
    }
    throw new FkbError('ERR_MFA_INVALID', 'Invalid 6-digit personal TOTP code', {
      reason: 'invalid_code',
    });
  }

  if (host.controlDb.auth.isTotpTimeStepUsed(userRow.totp_binding_id!, matchedStep)) {
    throw new FkbError(
      'ERR_MFA_INVALID',
      'This TOTP time step has already been used; wait for the next 30s code',
      { reason: 'reused_step' },
    );
  }

  return {
    bindingId: userRow.totp_binding_id!,
    timeStep: matchedStep,
    userId: userRow.user_id,
  };
}

/** 同步执行 `request_access` 三动作（request / approve / deny，v1.8 §3.4）。 */
export function executeRequestAccess(
  host: GovernanceHost,
  ctx: AuthContext,
  input: RequestAccessInput & { action: 'request' | 'approve' | 'deny' },
  save: (res: RequestAccessOutput) => void,
  opts?: { enforceWriteQuota?: () => void },
): RequestAccessOutput {
  const nowDate = host.currentTime();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();

  if (input.action === 'request') {
    if (input.mode === 'curate' && !ctx.client.can_curate) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', 'mode="curate" requires can_curate=true credential');
    }

    const applicantRow = host.controlDb.getUser(ctx.user.user_id);
    const arbiterUserId = applicantRow?.l2_arbiter_user_id ?? ctx.user.l2_arbiter_user_id;
    const arbiterRow = host.controlDb.getUser(arbiterUserId);
    if (!arbiterRow || !isEffectiveAdminRow(arbiterRow)) {
      throw new FkbError(
        'ERR_INVALID_ARGUMENT',
        'Assigned L2 arbiter is unavailable or not an active MFA-bound admin',
        { reason: 'arbiter_unavailable' },
      );
    }

    for (const id of input.target_ids!) {
      const row = host.indexDb.getEntryMeta(id);
      if (!row || row.stage === 'deleted') {
        throw new FkbError('ERR_NOT_FOUND', `Target stub "${id}" not found`);
      }
      if (
        !canAccessSpace(ctx, {
          audience: row.audience as Audience,
          owner_id: row.owner_id ?? undefined,
          domain: row.domain,
        })
      ) {
        throw new FkbError('ERR_SPACE_FORBIDDEN', 'Access denied for target space');
      }
    }

    opts?.enforceWriteQuota?.();

    const ticketId = generateUlid();
    const response: RequestAccessPendingOutput = {
      status: 'PENDING',
      ticket_id: ticketId,
      instruction: 'STOP_TOOL_LOOP_UNTIL_USER_CONFIRMS',
    };

    const tx = host.controlDb.db.transaction(() => {
      host.controlDb.insertAccessTicket({
        ticket_id: ticketId,
        user_id: ctx.user.user_id,
        client_id: ctx.client.client_id,
        mode: input.mode!,
        target_ids_json: JSON.stringify(input.target_ids!),
        intent: input.intent!,
        arbiter_user_id: arbiterUserId,
        created_at: nowIso,
      });
      save(response);
    });
    tx.immediate();

    host.auditStore.append({
      timestamp: nowIso,
      actor_user_id: ctx.user.user_id,
      actor_client_id: ctx.client.client_id,
      action: 'TICKET_REQUEST',
      target_ids: input.target_ids!,
      result: `PENDING:${ticketId}`,
    });

    return response;
  }

  if (input.action === 'approve') {
    const userRow = host.controlDb.getUser(ctx.user.user_id);
    assertNotManagementRestricted(host.controlDb, userRow);
    // 模式 B Step 3 校验管理员活跃身份与 can_arbitrate，个人 TOTP 绑定完备性留给 Step 4 返回 mfa_not_bound
    if (
      ctx.client.can_arbitrate !== true ||
      userRow.role !== 'admin' ||
      userRow.status !== 'ACTIVE' ||
      userRow.web_state !== 'ACTIVE'
    ) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', 'Approving access tickets requires an active admin with can_arbitrate=true');
    }

    const tickets: AccessTicketRow[] = [];
    for (const tid of input.ticket_ids!) {
      const ticket = host.controlDb.getAccessTicket(tid);
      if (!ticket) {
        throw new FkbError('ERR_NOT_FOUND', `Access ticket "${tid}" not found`);
      }
      const check = canArbitrateTicket(host.indexDb, ctx, userRow, ticket, 'approve');
      if (!check.allowed) {
        throw new FkbError(check.errorCode, `Cannot approve ticket "${tid}": ${check.reason}`);
      }
      if (ticket.status !== 'PENDING') {
        throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', `Access ticket "${tid}" is no longer PENDING`);
      }
      tickets.push(ticket);
    }

    // Step 4: 非消费性模式 B TOTP 核验
    const verifiedTotp = verifyMcpModeBTotpNonConsuming(host, userRow, input.totp, nowMs);

    // 预检与模式 B 核验全部通过后、首笔写事务前扣减一次日写配额（不烧时间步）
    opts?.enforceWriteQuota?.();

    const ttlMinutes = input.ttl_minutes ?? 30;
    const maxReads = input.max_reads ?? 5;
    const expiresAt = new Date(nowMs + ttlMinutes * 60 * 1000).toISOString();

    const response: RequestAccessTicketsUpdatedOutput = {
      status: 'TICKETS_UPDATED',
      action: 'approve',
      tickets: tickets.map((t) => ({
        ticket_id: t.ticket_id,
        status: 'APPROVED',
        expires_at: expiresAt,
        max_reads: maxReads,
      })),
    };

    // Step 5: 同步单事务原子消费时间步 + CAS 批准全部票据 + 保存幂等回执
    const tx = host.controlDb.db.transaction(() => {
      const freshUser = host.controlDb.getUser(ctx.user.user_id);
      assertNotManagementRestricted(host.controlDb, freshUser);
      if (freshUser.totp_binding_id !== verifiedTotp.bindingId) {
        throw new FkbError('ERR_MFA_INVALID', 'MFA binding changed during approval', {
          reason: 'mfa_not_bound',
        });
      }
      const stepConsumed = host.controlDb.auth.consumeTotpTimeStep(
        verifiedTotp.bindingId,
        verifiedTotp.timeStep,
        freshUser.user_id,
        'MCP_MFA',
        nowIso,
      );
      if (!stepConsumed.ok) {
        throw new FkbError(
          'ERR_MFA_INVALID',
          'This TOTP time step has already been used; wait for the next 30s code',
          { reason: 'reused_step' },
        );
      }

      for (const t of tickets) {
        const ok = host.controlDb.approveAccessTicketIfPending(t.ticket_id, expiresAt, maxReads);
        if (!ok) {
          throw new FkbError(
            'ERR_OPTIMISTIC_LOCK_CONFLICT',
            `Access ticket "${t.ticket_id}" is no longer PENDING`,
          );
        }
      }

      save(response);
      host.controlDb.setState('last_steward_sync_at', nowIso, nowIso);
    });
    tx.immediate();

    host.controlDb.auth.clearAuthFailures({
      purpose: 'MCP_MFA',
      accountId: userRow.user_id,
    });

    for (const t of tickets) {
      host.auditStore.append({
        timestamp: nowIso,
        actor_user_id: ctx.user.user_id,
        actor_client_id: ctx.client.client_id,
        action: 'TICKET_APPROVED',
        target_ids: JSON.parse(t.target_ids_json) as string[],
        result: `APPROVED:${t.ticket_id}:ttl=${ttlMinutes}m:max=${maxReads}`,
      });
    }

    return response;
  }

  // action === 'deny'（免 TOTP、豁免日写配额、reason 严禁明文落盘或入审计）
  const userRow = host.controlDb.getUser(ctx.user.user_id);
  assertNotManagementRestricted(host.controlDb, userRow);
  if (ctx.client.can_arbitrate !== true || !isEffectiveAdminRow(userRow)) {
    throw new FkbError(
      'ERR_SPACE_FORBIDDEN',
      'Denying access tickets requires an effective admin with can_arbitrate=true',
    );
  }

  const tickets: AccessTicketRow[] = [];
  for (const tid of input.ticket_ids!) {
    const ticket = host.controlDb.getAccessTicket(tid);
    if (!ticket) {
      throw new FkbError('ERR_NOT_FOUND', `Access ticket "${tid}" not found`);
    }
    const check = canArbitrateTicket(host.indexDb, ctx, userRow, ticket, 'read_or_deny');
    if (!check.allowed) {
      throw new FkbError(check.errorCode, `Cannot deny ticket "${tid}": ${check.reason}`);
    }
    if (ticket.status !== 'PENDING') {
      throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', `Access ticket "${tid}" is no longer PENDING`);
    }
    tickets.push(ticket);
  }

  const response: RequestAccessTicketsUpdatedOutput = {
    status: 'TICKETS_UPDATED',
    action: 'deny',
    tickets: tickets.map((t) => ({
      ticket_id: t.ticket_id,
      status: 'DENIED',
    })),
  };

  const tx = host.controlDb.db.transaction(() => {
    for (const t of tickets) {
      const ok = host.controlDb.denyAccessTicketIfPending(t.ticket_id);
      if (!ok) {
        throw new FkbError(
          'ERR_OPTIMISTIC_LOCK_CONFLICT',
          `Access ticket "${t.ticket_id}" is no longer PENDING`,
        );
      }
    }
    save(response);
    host.controlDb.setState('last_steward_sync_at', nowIso, nowIso);
  });
  tx.immediate();

  for (const t of tickets) {
    host.auditStore.append({
      timestamp: nowIso,
      actor_user_id: ctx.user.user_id,
      actor_client_id: ctx.client.client_id,
      action: 'TICKET_DENIED',
      target_ids: JSON.parse(t.target_ids_json) as string[],
      result: `DENIED:${t.ticket_id}`,
    });
  }

  return response;
}
