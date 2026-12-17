import {
  type Audience,
  type EntryFrontmatter,
  type EntryType,
  type GetTicketItem,
  type TicketTargetSummary,
} from '@fkb/schema';
import {
  isEffectiveAdminRow,
  type AccessTicketRow,
  type ControlDatabase,
  type IndexDatabase,
  type ProposalQueueRow,
  type UserRow,
} from '@fkb/storage';
import {
  canAccessRowSpace,
  canAccessSpace,
  canUserArbitrateSpace,
  type AuthContext,
} from './authz.js';
import { rowToFrontmatterFromIndex } from './frontmatter-mapper.js';
import { evaluateObservationAtRead } from './observations.js';
import { getCachedEntryMeta, type TimelineCache } from './temporal.js';
import { wrapAuthoredData, wrapUntrustedData } from './untrusted.js';

export const PRIVATE_L2_MASKED_TITLE = '[成员私有 L2 条目]';
export const UNAUTHORIZED_SPACE_MASKED_TITLE = '[无权访问空间条目]';

/**
 * 仅从脱敏服务端元数据（或历史未密封 JSON / 目标索引行）解析提案目标空间；
 * 无法核验时返回 null（fail-closed，P0-02）。
 */
export function resolveTrustedProposalSpace(
  indexDb: IndexDatabase,
  prop: ProposalQueueRow,
): { audience: Audience; owner_id?: string | null; domain: string } | null {
  if (prop.target_audience && prop.target_domain) {
    if (prop.target_audience === 'private' && !prop.target_owner_id) {
      return null;
    }
    return {
      audience: prop.target_audience,
      owner_id: prop.target_owner_id ?? null,
      domain: prop.target_domain,
    };
  }
  if (!prop.payload_ref.endsWith('.sealed')) {
    try {
      const parsed = JSON.parse(prop.payload_ref) as {
        frontmatter?: { audience?: Audience; owner_id?: string; domain?: string };
      };
      const fm = parsed.frontmatter;
      if (fm?.audience && fm.domain) {
        if (fm.audience === 'private' && !fm.owner_id) return null;
        return { audience: fm.audience, owner_id: fm.owner_id ?? null, domain: fm.domain };
      }
    } catch {
      return null;
    }
  }
  if (prop.target_entry_id) {
    const existing = indexDb.getEntryMeta(prop.target_entry_id);
    if (existing) {
      if (existing.audience === 'private' && !existing.owner_id) return null;
      return {
        audience: existing.audience as Audience,
        owner_id: existing.owner_id,
        domain: existing.domain,
      };
    }
  }
  return null;
}

/**
 * 共享提案内容可读性判定（v1.8 §1.2.4）：
 * 校验 resolveTrustedProposalSpace（null fail-closed）+ canAccessSpace + 观察读取阻断。
 * 裁决过滤或自提匹配由各调用方按职责叠加。
 */
export function canReadProposalContent(
  indexDb: IndexDatabase,
  ctx: AuthContext,
  prop: ProposalQueueRow,
  nowMs: number,
  timelineCache?: TimelineCache,
): boolean {
  const space = resolveTrustedProposalSpace(indexDb, prop);
  if (!space) return false;
  if (
    !canAccessSpace(ctx, {
      audience: space.audience,
      owner_id: space.owner_id ?? undefined,
      domain: space.domain,
    })
  ) {
    return false;
  }

  if (prop.target_entry_id) {
    const target = getCachedEntryMeta(indexDb, prop.target_entry_id, timelineCache);
    if (target) {
      if (
        !canAccessSpace(ctx, {
          audience: target.audience as Audience,
          owner_id: target.owner_id ?? undefined,
          domain: target.domain,
        })
      ) {
        return false;
      }
      if (target.knowledge_kind === 'observation') {
        const obsEval = evaluateObservationAtRead(
          indexDb,
          ctx,
          rowToFrontmatterFromIndex(target),
          nowMs,
          timelineCache,
        );
        if (obsEval.blocked) return false;
      }
    }
  }

  if (!prop.payload_ref.endsWith('.sealed')) {
    try {
      const parsed = JSON.parse(prop.payload_ref) as { frontmatter?: EntryFrontmatter };
      const fm = parsed.frontmatter;
      if (fm?.knowledge_kind === 'observation') {
        const obsEval = evaluateObservationAtRead(indexDb, ctx, fm, nowMs, timelineCache);
        if (obsEval.blocked) return false;
      }
    } catch {
      // Unparseable payload falls through to metadata checks
    }
  }

  return true;
}

export type TicketArbitrationCheckResult =
  | { allowed: true }
  | { allowed: false; errorCode: 'ERR_SPACE_FORBIDDEN' | 'ERR_NOT_FOUND'; reason: string };

/**
 * MCP 共享票据可见/可裁决谓词（v1.8 §1.2.3）：
 * 统一用于 context、get(ticket_ids)、request_access(approve/deny)，杜绝收窄凭证越界探针。
 */
export function canArbitrateTicket(
  indexDb: IndexDatabase,
  ctx: AuthContext,
  userRow: UserRow | null | undefined,
  ticket: AccessTicketRow,
  mode: 'read_or_deny' | 'approve',
  timelineCache?: TimelineCache,
): TicketArbitrationCheckResult {
  if (!userRow || ctx.client.can_arbitrate !== true) {
    return { allowed: false, errorCode: 'ERR_SPACE_FORBIDDEN', reason: 'client_cannot_arbitrate' };
  }
  if (mode === 'read_or_deny') {
    if (!isEffectiveAdminRow(userRow)) {
      return { allowed: false, errorCode: 'ERR_SPACE_FORBIDDEN', reason: 'not_effective_admin' };
    }
  } else {
    if (userRow.role !== 'admin' || userRow.status !== 'ACTIVE' || userRow.web_state !== 'ACTIVE') {
      return { allowed: false, errorCode: 'ERR_SPACE_FORBIDDEN', reason: 'not_active_admin' };
    }
  }
  if (ticket.arbiter_user_id !== userRow.user_id) {
    return { allowed: false, errorCode: 'ERR_SPACE_FORBIDDEN', reason: 'not_ticket_arbiter' };
  }

  let targetIds: string[];
  try {
    const parsed = JSON.parse(ticket.target_ids_json);
    targetIds = Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    targetIds = [];
  }

  const hasFamily = ctx.client.allowed_audiences.includes('family');
  const hasPrivate = ctx.client.allowed_audiences.includes('private');

  for (const tid of targetIds) {
    const row = getCachedEntryMeta(indexDb, tid, timelineCache);
    if (!row || row.stage === 'deleted') {
      // 无论 read_or_deny 还是 approve，均先校验同时具备 family 与 private 受众防窄权探测
      if (!hasFamily || !hasPrivate) {
        return {
          allowed: false,
          errorCode: 'ERR_SPACE_FORBIDDEN',
          reason: 'narrow_credential_orphan_target',
        };
      }
      if (mode === 'approve') {
        return { allowed: false, errorCode: 'ERR_NOT_FOUND', reason: `target_deleted:${tid}` };
      }
      continue;
    }

    const isForeignPrivate = row.audience === 'private' && row.owner_id !== userRow.user_id;
    if (isForeignPrivate) {
      if (!hasFamily) {
        return {
          allowed: false,
          errorCode: 'ERR_SPACE_FORBIDDEN',
          reason: 'workspace_only_cannot_arbitrate_member_private',
        };
      }
      continue;
    }

    const spaceTarget = {
      audience: row.audience as Audience,
      owner_id: row.owner_id,
      domain: row.domain,
    };
    if (
      !canAccessSpace(ctx, {
        audience: spaceTarget.audience,
        owner_id: spaceTarget.owner_id ?? undefined,
        domain: spaceTarget.domain,
      }) ||
      !canUserArbitrateSpace(userRow, spaceTarget)
    ) {
      return { allowed: false, errorCode: 'ERR_SPACE_FORBIDDEN', reason: `target_space_forbidden:${tid}` };
    }
  }

  return { allowed: true };
}

/**
 * 构建票据目标脱敏摘要列表（INV-04）：
 * - 他人 private 强制脱敏为 [成员私有 L2 条目]；
 * - 其余对当前 viewerCtx 无空间访问权的目标（如自提票据后权限被收窄）脱敏为 [无权访问空间条目]。
 */
export function buildTicketTargetSummaries(
  indexDb: IndexDatabase,
  viewerCtx: AuthContext,
  targetIds: string[],
  opts?: { maxItems?: number; maxTitleLen?: number; timelineCache?: TimelineCache },
): TicketTargetSummary[] {
  const limit = opts?.maxItems ?? targetIds.length;
  const maxTitleLen = opts?.maxTitleLen;
  const viewerUserId = viewerCtx.user.user_id;
  const out: TicketTargetSummary[] = [];

  for (const tid of targetIds.slice(0, limit)) {
    const row = getCachedEntryMeta(indexDb, tid, opts?.timelineCache);
    if (!row || row.stage === 'deleted') {
      out.push({
        id: tid,
        stub_title: '[已删除条目]',
        type: null,
        domain: null,
        audience: null,
        deleted: true,
      });
      continue;
    }
    if (row.audience === 'private' && row.owner_id !== viewerUserId) {
      out.push({
        id: tid,
        stub_title: PRIVATE_L2_MASKED_TITLE,
        type: row.type as EntryType,
        domain: row.domain,
        audience: 'private',
        private_masked: true,
      });
      continue;
    }
    if (!canAccessRowSpace(viewerCtx, row)) {
      out.push({
        id: tid,
        stub_title: UNAUTHORIZED_SPACE_MASKED_TITLE,
        type: null,
        domain: null,
        audience: null,
        private_masked: true,
      });
      continue;
    }
    out.push({
      id: tid,
      stub_title: wrapAuthoredData(viewerUserId, row, row.stub_title, maxTitleLen),
      type: row.type as EntryType,
      domain: row.domain,
      audience: row.audience as Audience,
    });
  }
  return out;
}

export function isProposalL2Meta(
  indexDb: IndexDatabase,
  prop: ProposalQueueRow,
  timelineCache?: TimelineCache,
): boolean {
  if (prop.payload_ref.endsWith('.sealed')) return true;
  if (!prop.target_entry_id) return false;
  const target = getCachedEntryMeta(indexDb, prop.target_entry_id, timelineCache);
  return target?.sensitivity === 'L2';
}

export function isProposalCaptureFuseMeta(prop: ProposalQueueRow): boolean {
  if (prop.proposed_action === 'capture_fuse') return true;
  return (
    prop.proposed_action === null &&
    prop.payload_ref.endsWith('.sealed') &&
    prop.new_summary_line.startsWith('[L2 熔断捕获]')
  );
}

/** 读取 `get(ticket_ids)` 票据详情（同端自查或有效管理员裁决查看，完整目标不限 5 条）。 */
export function readTicketsForGet(opts: {
  indexDb: IndexDatabase;
  controlDb: ControlDatabase;
  ctx: AuthContext;
  userRow: UserRow | null;
  ticketIds: string[];
  timelineCache?: TimelineCache;
}): { tickets: GetTicketItem[]; missingTicketIds: string[] } {
  const { indexDb, controlDb, ctx, userRow, ticketIds, timelineCache } = opts;
  const tickets: GetTicketItem[] = [];
  const missingTicketIds: string[] = [];

  for (const tid of ticketIds) {
    const ticket = controlDb.getAccessTicket(tid);
    if (!ticket) {
      missingTicketIds.push(tid);
      continue;
    }
    const isSelfSameClient =
      ticket.user_id === ctx.user.user_id && ticket.client_id === ctx.client.client_id;
    const canArb = isSelfSameClient
      ? true
      : canArbitrateTicket(indexDb, ctx, userRow, ticket, 'read_or_deny', timelineCache).allowed;
    if (!canArb) {
      missingTicketIds.push(tid);
      continue;
    }
    const targetIds = JSON.parse(ticket.target_ids_json) as string[];
    const clientLabel = controlDb.getClientCredential(ticket.client_id)?.label ?? ticket.client_id;
    tickets.push({
      ticket_id: ticket.ticket_id,
      user_id: ticket.user_id,
      client_id: ticket.client_id,
      client_label: clientLabel,
      mode: ticket.mode,
      status: ticket.status,
      intent: wrapUntrustedData(ticket.user_id, ticket.intent),
      max_reads: ticket.max_reads,
      used_reads: ticket.used_reads,
      created_at: ticket.created_at,
      expires_at: ticket.expires_at,
      target_entries: buildTicketTargetSummaries(indexDb, ctx, targetIds, {
        timelineCache,
      }),
    });
  }

  return { tickets, missingTicketIds };
}
