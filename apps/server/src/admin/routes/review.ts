import {
  assertNotManagementRestricted,
  canAccessSpace,
  type FkbCoreEngine,
  type GovernanceActor,
} from '@fkb/core';
import { decryptTotpSecret, detectL3InPayload, matchTotpCodeStep } from '@fkb/crypto';
import {
  FkbError,
  type Audience,
  type ExecutionStatus,
  type RevisionRef,
  type ValidationScope,
} from '@fkb/schema';
import { hasConfirmedPersonalTotp } from '@fkb/storage';
import type { Hono } from 'hono';
import {
  buildUserAuthContext,
  clampInt,
  readJsonOrFormBody,
  respondError,
  respondFkbError,
  respondOrRedirect,
} from '../helpers.js';
import { renderProposalPreview, renderProposalPreviewWithMeta } from '../proposal-preview.js';
import type { AdminAuthTools } from './auth.js';

export { renderProposalPreview, renderProposalPreviewWithMeta };

function parseTicketTargetIds(rawJson: string, fallbackId: string): string[] {
  try {
    const parsed = JSON.parse(rawJson);
    return Array.isArray(parsed) ? parsed.map(String) : [fallbackId];
  } catch {
    return [fallbackId];
  }
}

function rejectIfL3Payload(c: Parameters<typeof respondFkbError>[0], payload: unknown, label: string) {
  const hit = detectL3InPayload(payload);
  if (!hit) return null;
  return respondFkbError(
    c,
    new FkbError('ERR_L3_RAW_FORBIDDEN', `Detected forbidden L3 sensitive pattern (${hit}) in ${label}.`, {
      rule: hit,
    }),
  );
}

function checkAdminTicketTargets(
  c: Parameters<typeof respondError>[0],
  engine: FkbCoreEngine,
  sessionUser: NonNullable<ReturnType<AdminAuthTools['getSessionUser']>>,
  targetIdsJson: string,
  allowDeleted: boolean,
) {
  const viewerCtx = buildUserAuthContext(sessionUser);
  for (const targetId of parseTicketTargetIds(targetIdsJson, '')) {
    if (!targetId) continue;
    const meta = engine.indexDb.getEntryMeta(targetId);
    if (!meta) continue; // 保持对存量无索引合成测试孤儿 ID 兼容
    if (!allowDeleted && meta.stage === 'deleted') {
      return respondError(c, { code: 'ERR_NOT_FOUND', error: `Target entry "${targetId}" deleted` }, '目标条目已删除，无法批准放行', 404);
    }
    const isForeignPrivate = meta.audience === 'private' && meta.owner_id !== sessionUser.user_id;
    if (!isForeignPrivate) {
      const metaSpace = { audience: meta.audience as Audience, owner_id: meta.owner_id, domain: meta.domain };
      if (
        !canAccessSpace(viewerCtx, { audience: metaSpace.audience, owner_id: metaSpace.owner_id ?? undefined, domain: metaSpace.domain }) ||
        !engine.canUserArbitrateSpace(sessionUser, metaSpace)
      ) {
        return respondError(c, { code: 'ERR_SPACE_FORBIDDEN', error: `No arbitration access to target "${targetId}"` }, '当前管理员无权裁决目标工作区的访问票据', 403);
      }
    }
  }
  return null;
}

/** 挂载审批队列与 L2 访问票据放行路由 */
export function registerReviewRoutes(
  app: Hono,
  engine: FkbCoreEngine,
  authTools: AdminAuthTools,
): void {
  app.post('/proposals/:id/approve', async (c) => {
    const proposalId = c.req.param('id');
    const sessionUser = authTools.getSessionUser(c);
    let body: Record<string, unknown> = {};
    try {
      const ct = (c.req.header('content-type') ?? '').trim();
      if (ct) {
        body = await readJsonOrFormBody(c);
      }
    } catch {
      body = {};
    }
    const l3Blocked = rejectIfL3Payload(c, body, 'proposal approval payload');
    if (l3Blocked) return l3Blocked;
    const rawTotp = typeof body['totp'] === 'string' ? body['totp'].trim() : undefined;
    const peerIp = authTools.getVerifiedNonLoopbackIp(c);

    const actor: GovernanceActor | undefined = sessionUser
      ? {
          userId: sessionUser.user_id,
          clientId: 'admin-ui',
          authCtx: buildUserAuthContext(sessionUser),
          verifiedSession: true,
        }
      : undefined;

    let modeBMatched: { userId: string; bindingId: string; timeStep: number; nowIso: string } | null =
      null;

    let archivedEntryId: string;
    try {
      archivedEntryId = await engine.approveProposal(proposalId, actor, {
        beforeSyncPublish: (prepared) => {
          if (!prepared.requiresModeB) return;
          if (!sessionUser) {
            throw new FkbError('ERR_UNAUTHORIZED', '模式 B 高危审批须登录管理员会话');
          }
          const nowDate = engine.currentTime();
          const nowMs = nowDate.getTime();
          const nowIso = nowDate.toISOString();
          const freshUser = engine.controlDb.getUser(sessionUser.user_id);
          assertNotManagementRestricted(engine.controlDb, freshUser);
          if (
            freshUser.web_state !== 'ACTIVE' ||
            !engine.canUserArbitrateSpace(freshUser, prepared.targetSpace)
          ) {
            throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户无权执行目标空间的模式 B 审批');
          }
          if (!hasConfirmedPersonalTotp(freshUser)) {
            throw new FkbError(
              'ERR_MFA_INVALID',
              '当前账号尚未完成个人 TOTP 绑定，请先在「账号安全」绑定验证器后再执行高危审批',
              { reason: 'mfa_not_bound' },
            );
          }

          let secretBase32: string;
          try {
            const key = authTools.authKey.requireKey(false, nowIso);
            secretBase32 = decryptTotpSecret(key, freshUser.user_id, freshUser.totp_secret_enc!);
          } catch {
            throw new FkbError('ERR_UNAUTHORIZED', '认证密钥不可用，无法核验个人动态码', {
              reason: 'auth_key_unavailable',
            });
          }

          const limitStatus = engine.controlDb.auth.getRateLimitStatus({
            purpose: 'TICKET_APPROVE',
            accountId: freshUser.user_id,
            verifiedNonLoopbackIp: peerIp,
            nowMs,
          });
          if (limitStatus.limited) {
            throw new FkbError('ERR_MFA_RATE_LIMITED', '动态码错误次数过多，请稍后再试', {
              banned_until: limitStatus.bannedUntilMs
                ? new Date(limitStatus.bannedUntilMs).toISOString()
                : undefined,
            });
          }

          if (!rawTotp) {
            throw new FkbError('ERR_MFA_REQUIRED', '批准既有 L2 档案作废或合并须提供本人 6 位 TOTP 动态码');
          }

          const matchedStep = /^\d{6}$/.test(rawTotp)
            ? matchTotpCodeStep(secretBase32, rawTotp, nowMs, 1)
            : null;
          if (matchedStep === null) {
            const failure = engine.controlDb.auth.recordAuthFailure({
              purpose: 'TICKET_APPROVE',
              accountId: freshUser.user_id,
              verifiedNonLoopbackIp: peerIp,
              nowMs,
            });
            if (failure.banned) {
              throw new FkbError('ERR_MFA_RATE_LIMITED', '动态码错误次数过多，请稍后再试', {
                banned_until: failure.bannedUntilMs
                  ? new Date(failure.bannedUntilMs).toISOString()
                  : undefined,
              });
            }
            throw new FkbError('ERR_MFA_INVALID', '个人 6 位动态码无效', { reason: 'invalid_code' });
          }

          if (engine.controlDb.auth.isTotpTimeStepUsed(freshUser.totp_binding_id!, matchedStep)) {
            throw new FkbError('ERR_MFA_INVALID', '该动态码刚刚已被使用，请等待下一枚动态码后再试', {
              reason: 'reused_step',
            });
          }

          modeBMatched = {
            userId: freshUser.user_id,
            bindingId: freshUser.totp_binding_id!,
            timeStep: matchedStep,
            nowIso,
          };
        },
        finalizeExtra: () => {
          if (!modeBMatched) return;
          const consumed = engine.controlDb.auth.consumeTotpTimeStep(
            modeBMatched.bindingId,
            modeBMatched.timeStep,
            modeBMatched.userId,
            'APPROVE_L2_PROPOSAL',
            modeBMatched.nowIso,
          );
          if (!consumed.ok) {
            throw new FkbError('ERR_MFA_INVALID', '该动态码刚刚已被使用，请等待下一枚动态码后再试', {
              reason: 'reused_step',
            });
          }
        },
        afterCommit: () => {
          if (!modeBMatched) return;
          engine.controlDb.auth.clearAuthFailures({
            purpose: 'TICKET_APPROVE',
            accountId: modeBMatched.userId,
            verifiedNonLoopbackIp: peerIp,
          });
        },
      });
    } catch (err) {
      if (!(err instanceof FkbError)) throw err;
      return respondFkbError(c, err);
    }
    return respondOrRedirect(
      c,
      { status: 'APPROVED', proposal_id: proposalId, entry_id: archivedEntryId },
      `提案 ${proposalId} 已批准入库（条目 ${archivedEntryId}）`,
    );
  });

  app.post('/proposals/:id/reject', (c) => {
    const proposalId = c.req.param('id');
    const prop = engine.controlDb.getProposal(proposalId);
    if (!prop || prop.status !== 'PENDING') {
      return respondError(c, { error: 'Proposal not found or already resolved' }, '提案不存在或已处理', 404);
    }
    const sessionUser = authTools.getSessionUser(c);
    if (prop.exception_type === 'DECISION_CONFIRM' && !sessionUser) {
      return respondError(
        c,
        { code: 'ERR_UNAUTHORIZED', message: '裁决决定提案须登录绑定 user_id 的管理面会话' },
        '裁决决定提案须登录绑定 user_id 的管理面会话',
        401,
      );
    }
    const actor: GovernanceActor | undefined = sessionUser
      ? {
          userId: sessionUser.user_id,
          clientId: 'admin-ui',
          authCtx: buildUserAuthContext(sessionUser),
          verifiedSession: true,
        }
      : undefined;
    try {
      engine.rejectProposal(proposalId, actor);
    } catch (err) {
      if (!(err instanceof FkbError)) throw err;
      return respondFkbError(c, err);
    }
    return respondOrRedirect(
      c,
      { status: 'REJECTED', proposal_id: proposalId },
      `提案 ${proposalId} 已拒绝`,
    );
  });

  app.post('/decisions/:id/execution', async (c) => {
    const entryId = c.req.param('id');
    const sessionUser = authTools.getSessionUser(c);
    if (!sessionUser) {
      return respondError(
        c,
        { code: 'ERR_UNAUTHORIZED', message: '更新决定执行状态须登录绑定 user_id 的管理面会话' },
        '更新决定执行状态须登录绑定 user_id 的管理面会话',
        401,
      );
    }

    const isJson = (c.req.header('content-type') ?? '').includes('application/json');
    let executionStatus: ExecutionStatus;
    let implementationEvidence: RevisionRef[] | undefined;
    let validationEvidence: RevisionRef[] | undefined;
    let validationScope: ValidationScope | undefined;

    let rawDecisionBody: unknown;
    if (isJson) {
      const b = await c.req.json<{
        execution_status: ExecutionStatus;
        implementation_evidence?: RevisionRef[];
        validation_evidence?: RevisionRef[];
        validation_scope?: ValidationScope;
      }>();
      rawDecisionBody = b;
      executionStatus = b.execution_status;
      implementationEvidence = b.implementation_evidence;
      validationEvidence = b.validation_evidence;
      validationScope = b.validation_scope;
    } else {
      const b = await c.req.parseBody();
      rawDecisionBody = b;
      executionStatus = String(b['execution_status'] ?? 'unknown') as ExecutionStatus;
      if (typeof b['implementation_evidence'] === 'string' && b['implementation_evidence'].trim()) {
        implementationEvidence = JSON.parse(b['implementation_evidence']) as RevisionRef[];
      }
      if (typeof b['validation_evidence'] === 'string' && b['validation_evidence'].trim()) {
        validationEvidence = JSON.parse(b['validation_evidence']) as RevisionRef[];
      }
      if (typeof b['validation_scope'] === 'string' && b['validation_scope'].trim()) {
        validationScope = JSON.parse(b['validation_scope']) as ValidationScope;
      }
    }

    const decisionL3Blocked = rejectIfL3Payload(c, rawDecisionBody, 'decision execution payload');
    if (decisionL3Blocked) return decisionL3Blocked;

    try {
      const updated = engine.updateDecisionExecution(
        {
          userId: sessionUser.user_id,
          clientId: 'admin-ui',
          authCtx: buildUserAuthContext(sessionUser),
          verifiedSession: true,
        },
        {
          entryId,
          executionStatus,
          implementationEvidence,
          validationEvidence,
          validationScope,
        },
      );
      return respondOrRedirect(
        c,
        { status: 'UPDATED', governance: updated },
        `决定 ${entryId} 执行状态已更新为 ${updated.execution_status}`,
      );
    } catch (err) {
      if (!(err instanceof FkbError)) throw err;
      return respondFkbError(c, err);
    }
  });

  app.post('/tickets/:id/approve', async (c) => {
    const sessionUser = authTools.getSessionUser(c);
    if (!sessionUser) {
      return respondError(c, { code: 'ERR_UNAUTHORIZED', error: 'Authentication required' }, '请先登录管理员账号', 401);
    }
    if (sessionUser.role !== 'admin') {
      return respondError(c, { error: 'Admin role required' }, '仅管理员可批准访问票据', 403);
    }
    const ticketId = c.req.param('id');
    // 先完成异步请求体解析，再执行 Step 1 L3 检测与零 await 同步区段，消除并发审批白烧 TOTP 时间步
    const body = await readJsonOrFormBody(c);
    const ticketL3Blocked = rejectIfL3Payload(c, body, 'ticket approval payload');
    if (ticketL3Blocked) return ticketL3Blocked;
    const totp = typeof body['totp'] === 'string' ? body['totp'].trim() : undefined;
    const ttlMinutes = clampInt(body['ttl_minutes'], 15, 1, 1440);
    const maxReads = clampInt(body['max_reads'], 3, 1, 50);

    const ticket = engine.controlDb.getAccessTicket(ticketId);
    if (!ticket) {
      return respondError(c, { code: 'ERR_NOT_FOUND', error: 'Ticket not found' }, '票据不存在', 404);
    }
    if (ticket.arbiter_user_id !== sessionUser.user_id) {
      return respondError(
        c,
        { code: 'ERR_SPACE_FORBIDDEN', error: 'Ticket does not belong to current arbiter' },
        '该票据归属其他管理员裁决，当前账号无权批准',
        403,
      );
    }
    const targetAccessErr = checkAdminTicketTargets(c, engine, sessionUser, ticket.target_ids_json, false);
    if (targetAccessErr) return targetAccessErr;
    const denyTargetAccessErr = checkAdminTicketTargets(c, engine, sessionUser, ticket.target_ids_json, true);
    if (denyTargetAccessErr) return denyTargetAccessErr;
    if (ticket.status !== 'PENDING') {
      return respondError(
        c,
        { code: 'ERR_OPTIMISTIC_LOCK_CONFLICT', error: 'Ticket is no longer pending' },
        '票据已被处理，无法重复批准',
        409,
      );
    }

    const check = authTools.verifyUserPersonalTotp(
      c,
      sessionUser,
      totp,
      'TICKET_APPROVE',
      'APPROVE_TICKET',
    );
    if (!check.ok) {
      if (check.status === 503) {
        return c.json({ error: check.error }, 503);
      }
      return respondError(c, { error: check.error }, check.error, check.status);
    }

    const expiresAt = new Date(engine.currentTime().getTime() + ttlMinutes * 60_000).toISOString();
    const updated = engine.controlDb.approveAccessTicketIfPending(ticketId, expiresAt, maxReads);
    if (!updated) {
      return respondError(
        c,
        { code: 'ERR_OPTIMISTIC_LOCK_CONFLICT', error: 'Ticket already resolved concurrently' },
        '票据已被其他端抢先处理',
        409,
      );
    }

    engine.controlDb.auth.clearAuthFailures({
      purpose: 'TICKET_APPROVE',
      accountId: sessionUser.user_id,
      verifiedNonLoopbackIp: authTools.getVerifiedNonLoopbackIp(c),
    });
    engine.auditStore.append({
      timestamp: engine.currentTime().toISOString(),
      actor_user_id: sessionUser.user_id,
      actor_client_id: 'admin-console',
      action: 'TICKET_APPROVED',
      target_ids: parseTicketTargetIds(ticket.target_ids_json, ticketId),
      result: `APPROVED:${ticketId}:ttl=${ttlMinutes}m:reads=${maxReads}`,
    });
    return respondOrRedirect(
      c,
      { status: 'APPROVED', ticket_id: ticketId, ttl_minutes: ttlMinutes, max_reads: maxReads },
      `票据 ${ticketId} 已批准（${ttlMinutes} 分钟 / ${maxReads} 次）`,
    );
  });

  app.post('/tickets/:id/deny', (c) => {
    const sessionUser = authTools.getSessionUser(c);
    if (!sessionUser) {
      return respondError(c, { code: 'ERR_UNAUTHORIZED', error: 'Authentication required' }, '请先登录管理员账号', 401);
    }
    if (sessionUser.role !== 'admin') {
      return respondError(c, { error: 'Admin role required' }, '仅管理员可拒绝访问票据', 403);
    }
    const ticketId = c.req.param('id');
    const ticket = engine.controlDb.getAccessTicket(ticketId);
    if (!ticket) {
      return respondError(c, { code: 'ERR_NOT_FOUND', error: 'Ticket not found' }, '票据不存在', 404);
    }
    if (ticket.arbiter_user_id !== sessionUser.user_id) {
      return respondError(
        c,
        { code: 'ERR_SPACE_FORBIDDEN', error: 'Ticket does not belong to current arbiter' },
        '该票据归属其他管理员裁决，当前账号无权拒绝',
        403,
      );
    }
    const denyTargetAccessErr = checkAdminTicketTargets(c, engine, sessionUser, ticket.target_ids_json, true);
    if (denyTargetAccessErr) return denyTargetAccessErr;
    if (ticket.status !== 'PENDING') {
      return respondError(
        c,
        { code: 'ERR_OPTIMISTIC_LOCK_CONFLICT', error: 'Ticket is no longer pending' },
        '票据已被处理，无法重复拒绝',
        409,
      );
    }
    const updated = engine.controlDb.denyAccessTicketIfPending(ticketId);
    if (!updated) {
      return respondError(
        c,
        { code: 'ERR_OPTIMISTIC_LOCK_CONFLICT', error: 'Ticket already resolved concurrently' },
        '票据已被其他端抢先处理',
        409,
      );
    }
    engine.auditStore.append({
      timestamp: engine.currentTime().toISOString(),
      actor_user_id: sessionUser.user_id,
      actor_client_id: 'admin-console',
      action: 'TICKET_DENIED',
      target_ids: parseTicketTargetIds(ticket.target_ids_json, ticketId),
      result: `DENIED:${ticketId}`,
    });
    return respondOrRedirect(
      c,
      { status: 'DENIED', ticket_id: ticketId },
      `票据 ${ticketId} 已拒绝`,
    );
  });
}
