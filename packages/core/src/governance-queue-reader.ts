import { createHash } from 'node:crypto';
import {
  ApprovalQueueSchema,
  FkbError,
  MAX_APPROVAL_QUEUE_CHARS,
  MAX_APPROVAL_QUEUE_ITEMS,
  type ApprovalQueue,
  type ApprovalQueueProposalItem,
  type ApprovalQueueTicketItem,
  type ExceptionType,
  type ProposedAction,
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
import { canUserArbitrateSpace, type AuthContext } from './authz.js';
import {
  buildTicketTargetSummaries,
  canArbitrateTicket,
  canReadProposalContent,
  isProposalCaptureFuseMeta,
  isProposalL2Meta,
  resolveTrustedProposalSpace,
} from './governance-ticket-authz.js';
import type { TimelineCache } from './temporal.js';
import { wrapUntrustedData } from './untrusted.js';

export * from './governance-ticket-authz.js';

const EXCEPTION_PRIORITY: Record<ExceptionType, number> = {
  SENSITIVITY_FUSE: 0,
  DESTRUCTIVE: 1,
  DECISION_CONFIRM: 2,
  CONFLICT: 3,
  HIGH_IMPORTANCE: 4,
  QUOTA_CIRCUIT_BREAK: 5,
  DRY_RUN_AUTO: 6,
};

function sha256Short(raw: string, len = 24): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, len);
}

interface ApprovalQueueCursorPayload {
  v: 1;
  s: string;
  q: string;
  lt: [string, string] | null;
  lp: [number, string, string] | null;
}

function encodeCursor(payload: ApprovalQueueCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): ApprovalQueueCursorPayload {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<ApprovalQueueCursorPayload>;
    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.s !== 'string' ||
      typeof parsed.q !== 'string' ||
      (parsed.lt !== null &&
        (!Array.isArray(parsed.lt) ||
          parsed.lt.length !== 2 ||
          typeof parsed.lt[0] !== 'string' ||
          typeof parsed.lt[1] !== 'string')) ||
      (parsed.lp !== null &&
        (!Array.isArray(parsed.lp) ||
          parsed.lp.length !== 3 ||
          typeof parsed.lp[0] !== 'number' ||
          typeof parsed.lp[1] !== 'string' ||
          typeof parsed.lp[2] !== 'string'))
    ) {
      throw new Error('bad_cursor');
    }
    return parsed as ApprovalQueueCursorPayload;
  } catch {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'Invalid approval_cursor format');
  }
}

export function listVisiblePendingProposalsForQueue(
  indexDb: IndexDatabase,
  controlDb: ControlDatabase,
  ctx: AuthContext,
  userRow: UserRow | null,
  nowMs: number,
  domainFilter?: string,
  timelineCache?: TimelineCache,
): ProposalQueueRow[] {
  if (!userRow || (!ctx.client.can_curate && !ctx.client.can_arbitrate)) return [];
  const rows = controlDb.listPendingProposals();
  const visible: ProposalQueueRow[] = [];
  for (const prop of rows) {
    if (!canReadProposalContent(indexDb, ctx, prop, nowMs, timelineCache)) continue;
    const space = resolveTrustedProposalSpace(indexDb, prop);
    if (!space || !canUserArbitrateSpace(userRow, space)) continue;
    if (domainFilter && space.domain !== domainFilter) continue;
    visible.push(prop);
  }
  visible.sort(
    (a, b) =>
      EXCEPTION_PRIORITY[a.exception_type] - EXCEPTION_PRIORITY[b.exception_type] ||
      a.created_at.localeCompare(b.created_at) ||
      a.proposal_id.localeCompare(b.proposal_id),
  );
  return visible;
}

export function listVisiblePendingTicketsForQueue(
  indexDb: IndexDatabase,
  controlDb: ControlDatabase,
  ctx: AuthContext,
  userRow: UserRow | null,
  timelineCache?: TimelineCache,
): AccessTicketRow[] {
  if (!userRow || !isEffectiveAdminRow(userRow) || ctx.client.can_arbitrate !== true) return [];
  const rows = controlDb.listAccessTickets({ pending: true, arbiterUserId: userRow.user_id });
  const visible = rows.filter(
    (t) => canArbitrateTicket(indexDb, ctx, userRow, t, 'read_or_deny', timelineCache).allowed,
  );
  visible.sort(
    (a, b) => a.created_at.localeCompare(b.created_at) || a.ticket_id.localeCompare(b.ticket_id),
  );
  return visible;
}

/**
 * 构建 `context.approval_queue`（v1.8 §3.1）：
 * 票据前 5 张优先、有提案时至少保底 1 个提案位、单条超预算支持 summary_omitted 简版，
 * 先确定双队列前缀再逐票回填最多 5 个 target_entries，计入 next_cursor 后严格 <= 20 条且 <= 3000 字。
 */
export function buildApprovalQueuePage(opts: {
  indexDb: IndexDatabase;
  controlDb: ControlDatabase;
  ctx: AuthContext;
  userRow: UserRow | null;
  nowMs: number;
  domainFilter?: string;
  cursor?: string;
  timelineCache?: TimelineCache;
}): ApprovalQueue {
  const { indexDb, controlDb, ctx, userRow, nowMs, domainFilter, cursor, timelineCache } = opts;

  const allTickets = listVisiblePendingTicketsForQueue(indexDb, controlDb, ctx, userRow, timelineCache);
  const allProposals = listVisiblePendingProposalsForQueue(
    indexDb,
    controlDb,
    ctx,
    userRow,
    nowMs,
    domainFilter,
    timelineCache,
  );

  const scopeDigest = sha256Short(
    JSON.stringify({
      user_id: ctx.user.user_id,
      client_id: ctx.client.client_id,
      domain: domainFilter ?? null,
      audiences: ctx.client.allowed_audiences,
      workspaces: ctx.client.workspace_whitelist,
      user_workspaces: ctx.user.allowed_workspaces,
      can_curate: Boolean(ctx.client.can_curate),
      can_arbitrate: Boolean(ctx.client.can_arbitrate),
    }),
    16,
  );
  const queueDigest = sha256Short(
    JSON.stringify({
      t: allTickets.map((t) => [t.ticket_id, t.created_at]),
      p: allProposals.map((p) => [p.proposal_id, p.exception_type, p.created_at]),
    }),
    24,
  );

  let ticketStartIdx = 0;
  let proposalStartIdx = 0;
  let prevLastTicket: [string, string] | null = null;
  let prevLastProposal: [number, string, string] | null = null;

  if (cursor !== undefined) {
    const decoded = decodeCursor(cursor);
    if (decoded.s !== scopeDigest || decoded.q !== queueDigest) {
      throw new FkbError(
        'ERR_OPTIMISTIC_LOCK_CONFLICT',
        'Approval queue or caller scope changed; restart pagination from page 1',
      );
    }
    prevLastTicket = decoded.lt;
    prevLastProposal = decoded.lp;
    if (decoded.lt) {
      const idx = allTickets.findIndex(
        (t) => t.created_at === decoded.lt![0] && t.ticket_id === decoded.lt![1],
      );
      if (idx === -1) {
        throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', 'Approval cursor ticket anchor no longer valid');
      }
      ticketStartIdx = idx + 1;
    }
    if (decoded.lp) {
      const idx = allProposals.findIndex(
        (p) =>
          EXCEPTION_PRIORITY[p.exception_type] === decoded.lp![0] &&
          p.created_at === decoded.lp![1] &&
          p.proposal_id === decoded.lp![2],
      );
      if (idx === -1) {
        throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', 'Approval cursor proposal anchor no longer valid');
      }
      proposalStartIdx = idx + 1;
    }
  }

  const remTickets = allTickets.slice(ticketStartIdx);
  const remProposals = allProposals.slice(proposalStartIdx);

  const clientLabelCache = new Map<string, string>();
  const getClientLabel = (clientId: string): string => {
    let label = clientLabelCache.get(clientId);
    if (label === undefined) {
      label = controlDb.getClientCredential(clientId)?.label ?? clientId;
      clientLabelCache.set(clientId, label);
    }
    return label;
  };

  const makeFullProposalItem = (prop: ProposalQueueRow): ApprovalQueueProposalItem => {
    const space = resolveTrustedProposalSpace(indexDb, prop);
    const isL2 = isProposalL2Meta(indexDb, prop, timelineCache);
    const isFuse = isProposalCaptureFuseMeta(prop);
    const action: ProposedAction = prop.proposed_action ?? (isFuse ? 'capture_fuse' : 'unknown');
    return {
      proposal_id: prop.proposal_id,
      exception_type: prop.exception_type,
      proposed_action: action,
      is_l2: isL2,
      is_l2_capture_fuse: isFuse,
      target_entry_id: prop.target_entry_id,
      target_audience: space?.audience ?? prop.target_audience ?? null,
      target_domain: space?.domain ?? prop.target_domain ?? null,
      proposer_user_id: prop.proposer_user_id,
      proposer_client_id: prop.proposer_client_id,
      old_summary_line:
        prop.old_summary_line !== null
          ? wrapUntrustedData(prop.proposer_user_id, prop.old_summary_line.slice(0, 120))
          : null,
      new_summary_line: wrapUntrustedData(prop.proposer_user_id, prop.new_summary_line.slice(0, 120)),
      created_at: prop.created_at,
    };
  };

  const makeSkeletonTicketItem = (ticket: AccessTicketRow): {
    item: Extract<ApprovalQueueTicketItem, { target_entries: TicketTargetSummary[] }>;
    allTargets: TicketTargetSummary[];
  } => {
    const targetIds = JSON.parse(ticket.target_ids_json) as string[];
    const allTargets = buildTicketTargetSummaries(indexDb, ctx, targetIds, {
      maxItems: 5,
      maxTitleLen: 60,
      timelineCache,
    });
    return {
      allTargets,
      item: {
        ticket_id: ticket.ticket_id,
        user_id: ticket.user_id,
        client_id: ticket.client_id,
        client_label: getClientLabel(ticket.client_id),
        mode: ticket.mode,
        intent: wrapUntrustedData(ticket.user_id, ticket.intent.slice(0, 120)),
        target_count: targetIds.length,
        targets_truncated: targetIds.length > 0,
        target_entries: [],
        created_at: ticket.created_at,
      },
    };
  };

  const chosenTickets: ApprovalQueueTicketItem[] = [];
  const chosenTicketTargets: Array<TicketTargetSummary[] | null> = [];
  const chosenProposals: ApprovalQueueProposalItem[] = [];

  const assembleCandidate = (
    tItems: ApprovalQueueTicketItem[],
    pItems: ApprovalQueueProposalItem[],
  ): ApprovalQueue => {
    const omittedTickets = remTickets.length - tItems.length;
    const omittedProposals = remProposals.length - pItems.length;
    const truncated = omittedTickets > 0 || omittedProposals > 0;
    const lastTicketRow = tItems.length > 0 ? remTickets[tItems.length - 1]! : null;
    const lastProposalRow = pItems.length > 0 ? remProposals[pItems.length - 1]! : null;
    const lt: [string, string] | null = lastTicketRow
      ? [lastTicketRow.created_at, lastTicketRow.ticket_id]
      : prevLastTicket;
    const lp: [number, string, string] | null = lastProposalRow
      ? [
          EXCEPTION_PRIORITY[lastProposalRow.exception_type],
          lastProposalRow.created_at,
          lastProposalRow.proposal_id,
        ]
      : prevLastProposal;
    return {
      proposals: pItems,
      tickets: tItems,
      omitted_proposals: omittedProposals,
      omitted_tickets: omittedTickets,
      truncated,
      ...(truncated
        ? { next_cursor: encodeCursor({ v: 1, s: scopeDigest, q: queueDigest, lt, lp }) }
        : {}),
    };
  };

  const fitsBudget = (
    tItems: ApprovalQueueTicketItem[],
    pItems: ApprovalQueueProposalItem[],
    extraReservedProposalItem?: ApprovalQueueProposalItem,
  ): boolean => {
    const pTest = extraReservedProposalItem ? [...pItems, extraReservedProposalItem] : pItems;
    if (tItems.length + pTest.length > MAX_APPROVAL_QUEUE_ITEMS) return false;
    return JSON.stringify(assembleCandidate(tItems, pTest)).length <= MAX_APPROVAL_QUEUE_CHARS;
  };

  // 若存在待处理提案，阶段 1 放票据时预留至少 1 个简版提案槽位
  const reservedCompactProposal: ApprovalQueueProposalItem | undefined =
    remProposals.length > 0
      ? { proposal_id: remProposals[0]!.proposal_id, summary_omitted: true }
      : undefined;

  // Step 1: 优先尝试前 5 张票据（空 target_entries 骨架；队首超预算退化为简版）
  let ticketIdx = 0;
  while (ticketIdx < Math.min(5, remTickets.length)) {
    const row = remTickets[ticketIdx]!;
    const { item: fullSkeleton, allTargets } = makeSkeletonTicketItem(row);
    if (fitsBudget([...chosenTickets, fullSkeleton], chosenProposals, reservedCompactProposal)) {
      chosenTickets.push(fullSkeleton);
      chosenTicketTargets.push(allTargets);
      ticketIdx++;
    } else if (chosenTickets.length === 0) {
      const compact: ApprovalQueueTicketItem = { ticket_id: row.ticket_id, summary_omitted: true };
      if (fitsBudget([compact], chosenProposals, reservedCompactProposal)) {
        chosenTickets.push(compact);
        chosenTicketTargets.push(null);
        ticketIdx++;
      }
      break;
    } else {
      break;
    }
  }

  // Step 2: 放提案（连续前缀；首条或单条超预算退化为简版）
  let proposalIdx = 0;
  while (proposalIdx < remProposals.length) {
    const row = remProposals[proposalIdx]!;
    const fullProp = makeFullProposalItem(row);
    if (fitsBudget(chosenTickets, [...chosenProposals, fullProp])) {
      chosenProposals.push(fullProp);
      proposalIdx++;
    } else if (chosenProposals.length === 0) {
      const compact: ApprovalQueueProposalItem = {
        proposal_id: row.proposal_id,
        summary_omitted: true,
      };
      if (fitsBudget(chosenTickets, [compact])) {
        chosenProposals.push(compact);
        proposalIdx++;
      }
      break;
    } else {
      break;
    }
  }

  // Step 3: 剩余空间回补更多票据（仅当此前未在票据前缀中途受阻时延续连续前缀）
  while (ticketIdx < remTickets.length) {
    const row = remTickets[ticketIdx]!;
    const { item: fullSkeleton, allTargets } = makeSkeletonTicketItem(row);
    if (fitsBudget([...chosenTickets, fullSkeleton], chosenProposals)) {
      chosenTickets.push(fullSkeleton);
      chosenTicketTargets.push(allTargets);
      ticketIdx++;
    } else {
      break;
    }
  }

  // Step 4: 按顺序逐个回填每票最多 5 条 target_entries（不改变已选双队列前缀与 next_cursor）
  for (let i = 0; i < chosenTickets.length; i++) {
    const tItem = chosenTickets[i]!;
    const pool = chosenTicketTargets[i];
    if (!pool || 'summary_omitted' in tItem) continue;
    for (const targetSummary of pool) {
      tItem.target_entries.push(targetSummary);
      tItem.targets_truncated = tItem.target_entries.length < tItem.target_count;
      if (JSON.stringify(assembleCandidate(chosenTickets, chosenProposals)).length > MAX_APPROVAL_QUEUE_CHARS) {
        tItem.target_entries.pop();
        tItem.targets_truncated = tItem.target_entries.length < tItem.target_count;
        break;
      }
    }
  }

  const finalQueue = assembleCandidate(chosenTickets, chosenProposals);
  return ApprovalQueueSchema.parse(finalQueue);
}
