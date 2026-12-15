import { existsSync } from 'node:fs';
import type { AuthContext, FkbCoreEngine } from '@fkb/core';
import {
  FkbError,
  type ExecutionStatus,
  type RevisionRef,
  type ValidationScope,
} from '@fkb/schema';
import type { ProposalQueueRow } from '@fkb/storage';
import type { Hono } from 'hono';
import {
  clampInt,
  canReadAdminProposalContent,
  escapeHtml,
  getClientIp,
  respondError,
  respondOrRedirect,
} from '../helpers.js';
import type { QueuedProposalPayload } from '../types.js';
import type { AdminAuthTools } from './auth.js';

/** 渲染待审批提案的结构化预览与正文对比 */
export async function renderProposalPreview(
  engine: FkbCoreEngine,
  p: ProposalQueueRow,
  viewerCtx: AuthContext,
): Promise<string> {
  if (!canReadAdminProposalContent(engine, viewerCtx, p)) return '';
  const preClass =
    'mt-2 overflow-x-auto whitespace-pre-wrap rounded-lg bg-slate-900 p-3 font-mono text-xs leading-relaxed text-slate-100';
  const isSealed = p.payload_ref.endsWith('.sealed') && existsSync(p.payload_ref);
  if (isSealed) {
    if (!engine.keyring.isUnlocked) {
      return '<p class="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">密钥环已锁定，请先在「安全与运维」解锁后查看 L2 密文预览。</p>';
    }
    try {
      const decrypted = await engine.vaultStore.unsealQuarantine<QueuedProposalPayload>(p.proposal_id);
      const text = decrypted.body ?? decrypted.content ?? JSON.stringify(decrypted, null, 2);
      return `<pre class="${preClass}">${escapeHtml(text)}</pre>`;
    } catch {
      return '<p class="mt-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">无法解密隔离区载荷。</p>';
    }
  }

  try {
    const parsed = JSON.parse(p.payload_ref) as QueuedProposalPayload;
    const newBody = parsed.body ?? parsed.content ?? '';
    const fm = parsed.frontmatter;
    const metaBar = fm
      ? `<div class="mb-2 flex flex-wrap items-center gap-2 text-xs text-slate-500">${fm.stub_title ? `<span class="font-medium text-slate-800">${escapeHtml(fm.stub_title)}</span>` : ''}${fm.audience ? `<span class="rounded bg-slate-100 px-1.5 py-0.5">${escapeHtml(fm.audience)}</span>` : ''}${fm.domain ? `<span>${escapeHtml(fm.domain)}</span>` : ''}${fm.type ? `<span>· ${escapeHtml(fm.type)}</span>` : ''}${Array.isArray(fm.tags) && fm.tags.length ? fm.tags.map((t) => `<span class="rounded-full bg-indigo-50 px-2 py-0.5 text-indigo-700">#${escapeHtml(t)}</span>`).join('') : ''}</div>`
      : '';
    const oldMeta = p.target_entry_id ? engine.indexDb.getEntryMeta(p.target_entry_id) : null;
    if (oldMeta?.body_plain) {
      return `${metaBar}<div class="mt-2 grid gap-3 md:grid-cols-2"><div><div class="text-xs font-semibold text-slate-500">旧正文</div><pre class="${preClass}">${escapeHtml(oldMeta.body_plain)}</pre></div><div><div class="text-xs font-semibold text-emerald-700">新正文</div><pre class="${preClass}">${escapeHtml(newBody)}</pre></div></div>`;
    }
    return `${metaBar}<pre class="${preClass}">${escapeHtml(newBody || p.payload_ref)}</pre>`;
  } catch {
    return `<pre class="${preClass}">${escapeHtml(p.payload_ref)}</pre>`;
  }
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
    const actor = sessionUser
      ? { userId: sessionUser.user_id, verifiedSession: true }
      : undefined;
    let archivedEntryId: string;
    try {
      archivedEntryId = await engine.approveProposal(proposalId, actor);
    } catch (err) {
      if (!(err instanceof FkbError)) throw err;
      const status =
        err.code === 'ERR_UNAUTHORIZED'
          ? 401
          : err.code === 'ERR_SPACE_FORBIDDEN'
            ? 403
            : err.code === 'ERR_VAULT_LOCKED'
              ? 423
              : err.code === 'ERR_NOT_FOUND'
                ? 404
                : err.code === 'ERR_OPTIMISTIC_LOCK_CONFLICT'
                  ? 409
                  : 400;
      return respondError(c, err.toPayload(), `${err.code}: ${err.message}`, status);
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
    const actor = sessionUser ? { userId: sessionUser.user_id, verifiedSession: true } : undefined;
    try {
      engine.rejectProposal(proposalId, actor);
    } catch (err) {
      if (!(err instanceof FkbError)) throw err;
      const status =
        err.code === 'ERR_UNAUTHORIZED'
          ? 401
          : err.code === 'ERR_SPACE_FORBIDDEN'
            ? 403
            : err.code === 'ERR_NOT_FOUND'
              ? 404
              : err.code === 'ERR_OPTIMISTIC_LOCK_CONFLICT'
                ? 409
                : 400;
      return respondError(c, err.toPayload(), `${err.code}: ${err.message}`, status);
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

    if (isJson) {
      const b = await c.req.json<{
        execution_status: ExecutionStatus;
        implementation_evidence?: RevisionRef[];
        validation_evidence?: RevisionRef[];
        validation_scope?: ValidationScope;
      }>();
      executionStatus = b.execution_status;
      implementationEvidence = b.implementation_evidence;
      validationEvidence = b.validation_evidence;
      validationScope = b.validation_scope;
    } else {
      const b = await c.req.parseBody();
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

    try {
      const updated = engine.updateDecisionExecution(
        { userId: sessionUser.user_id, verifiedSession: true },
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
      const status =
        err.code === 'ERR_UNAUTHORIZED'
          ? 401
          : err.code === 'ERR_SPACE_FORBIDDEN' || err.code === 'ERR_L3_RAW_FORBIDDEN'
            ? 403
            : err.code === 'ERR_NOT_FOUND'
              ? 404
              : err.code === 'ERR_OPTIMISTIC_LOCK_CONFLICT'
                ? 409
                : 400;
      return respondError(c, err.toPayload(), `${err.code}: ${err.message}`, status);
    }
  });

  app.post('/tickets/:id/approve', async (c) => {
    const sessionUser = authTools.getSessionUser(c);
    if (sessionUser && sessionUser.role !== 'admin') {
      return respondError(c, { error: 'Admin role required' }, '仅管理员可批准访问票据', 403);
    }
    const ticketId = c.req.param('id');
    const ticket = engine.controlDb.getAccessTicket(ticketId);
    if (!ticket || ticket.status !== 'PENDING') {
      return respondError(c, { error: 'Ticket not found or not pending' }, '票据不存在或非待审批状态', 404);
    }
    const body = await c.req.parseBody();
    const totp = typeof body['totp'] === 'string' ? body['totp'] : undefined;
    const ttlMinutes = clampInt(body['ttl_minutes'], 15, 1, 120);
    const maxReads = clampInt(body['max_reads'], 3, 1, 20);
    const check = authTools.checkTotpIfConfigured(getClientIp(c.req.raw), totp, sessionUser);
    if (!check.ok) {
      return respondError(c, { error: check.error }, check.error, check.status);
    }
    engine.approveTicket(ticketId, ttlMinutes, maxReads);
    return respondOrRedirect(
      c,
      { status: 'APPROVED', ticket_id: ticketId, ttl_minutes: ttlMinutes, max_reads: maxReads },
      `票据 ${ticketId} 已批准（${ttlMinutes} 分钟 / ${maxReads} 次）`,
    );
  });

  app.post('/tickets/:id/deny', (c) => {
    const sessionUser = authTools.getSessionUser(c);
    if (sessionUser && sessionUser.role !== 'admin') {
      return respondError(c, { error: 'Admin role required' }, '仅管理员可拒绝访问票据', 403);
    }
    const ticketId = c.req.param('id');
    const ticket = engine.controlDb.getAccessTicket(ticketId);
    if (!ticket || ticket.status !== 'PENDING') {
      return respondError(c, { error: 'Ticket not found or not pending' }, '票据不存在或非待审批状态', 404);
    }
    engine.controlDb.denyAccessTicket(ticketId);
    return respondOrRedirect(
      c,
      { status: 'DENIED', ticket_id: ticketId },
      `票据 ${ticketId} 已拒绝`,
    );
  });
}
