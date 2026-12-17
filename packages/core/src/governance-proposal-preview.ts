import type { VaultKeyring } from '@fkb/crypto';
import {
  FkbError,
  ProposeActionEnum,
  type Audience,
  type EntryFrontmatter,
  type GetProposalEntrySnapshot,
  type GetProposalItem,
  type ProposedAction,
} from '@fkb/schema';
import {
  type AuditStreamStore,
  type ControlDatabase,
  type EntryMetaRow,
  type IndexDatabase,
  type SealedArchivedL2Payload,
  type UserRow,
  type VaultL2Store,
} from '@fkb/storage';
import {
  assertNotManagementRestricted,
  canAccessRowSpace,
  canArbitrateProposalSpace,
  canResidentReadL2Space,
  canUserArbitrateSpace,
  type AuthContext,
} from './authz.js';
import { rowToFrontmatterFromIndex } from './frontmatter-mapper.js';
import {
  buildProposalFrontmatterView,
  computeProposalReviewDigest,
} from './governance-proposal-sanitize.js';
import {
  canReadProposalContent,
  isProposalCaptureFuseMeta,
  isProposalL2Meta,
  resolveTrustedProposalSpace,
} from './governance-queue-reader.js';
import { getCachedEntryMeta, type TimelineCache } from './temporal.js';
import { projectTodoFrontmatterForRead } from './todo-governance.js';
import { wrapAuthoredData, wrapUntrustedData } from './untrusted.js';

export * from './governance-proposal-sanitize.js';

export interface ProposalPreviewStores {
  controlDb: ControlDatabase;
  indexDb: IndexDatabase;
  vaultStore: VaultL2Store;
  auditStore: AuditStreamStore;
  keyring: VaultKeyring;
}

/** 读取 `get(proposal_ids)` 详情（支持 summary / full 视图、L2 常驻预览审计、防注入清洗与 review_digest 签发）。 */
export async function readProposalsForGet(opts: {
  stores: ProposalPreviewStores;
  ctx: AuthContext;
  userRow: UserRow | null;
  proposalIds: string[];
  proposalView: 'summary' | 'full';
  nowDate: Date;
  timelineCache: TimelineCache;
}): Promise<{ proposals: GetProposalItem[]; missingProposalIds: string[] }> {
  const { stores, ctx, userRow, proposalIds, proposalView, nowDate, timelineCache } = opts;
  const nowIso = nowDate.toISOString();
  const asOfMs = nowDate.getTime();
  const readIndex = stores.indexDb;
  const proposals: GetProposalItem[] = [];
  const missingProposalIds: string[] = [];

  const isRestricted =
    !userRow ||
    userRow.status !== 'ACTIVE' ||
    userRow.web_state === 'DR_UNVERIFIED' ||
    stores.controlDb.auth.isManagementRestricted();

  const buildEntrySnapshot = async (
    row: EntryMetaRow,
    allowUnsealL2: boolean,
    unsealedIds: string[],
  ): Promise<GetProposalEntrySnapshot> => {
    const fm = rowToFrontmatterFromIndex(row);
    if (row.sensitivity !== 'L2') {
      return {
        id: row.id,
        version: row.version,
        frontmatter: projectTodoFrontmatterForRead(readIndex, fm, ctx, asOfMs, timelineCache),
        body: wrapAuthoredData(ctx.user.user_id, row, row.body_plain ?? ''),
        locked_l2: false,
      };
    }
    if (!allowUnsealL2 || !stores.keyring.isUnlocked) {
      return {
        id: row.id,
        version: row.version,
        frontmatter: fm,
        body: null,
        locked_l2: true,
      };
    }
    const dec: SealedArchivedL2Payload = await stores.vaultStore.unsealArchived(row.id);
    if (!readIndex.db.open) {
      throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', '读取期间索引已停用或重建，请重试');
    }
    if (!stores.keyring.isUnlocked) {
      throw new FkbError('ERR_VAULT_LOCKED', 'ERR_VAULT_LOCKED: Vault keyring is locked');
    }
    unsealedIds.push(row.id);
    const restoredFm: EntryFrontmatter = {
      ...fm,
      ...(dec.stub_title !== undefined ? { stub_title: dec.stub_title } : {}),
      ...(dec.tags !== undefined ? { tags: dec.tags } : {}),
      ...(dec.ext !== undefined ? { ext: dec.ext } : {}),
    };
    return {
      id: row.id,
      version: row.version,
      frontmatter: projectTodoFrontmatterForRead(readIndex, restoredFm, ctx, asOfMs, timelineCache),
      body: wrapAuthoredData(ctx.user.user_id, row, dec.body),
      locked_l2: false,
    };
  };

  for (const pid of proposalIds) {
    const prop = stores.controlDb.getProposal(pid);
    if (!prop) {
      missingProposalIds.push(pid);
      continue;
    }
    const space = resolveTrustedProposalSpace(readIndex, prop);
    if (!space || !canReadProposalContent(readIndex, ctx, prop, asOfMs, timelineCache)) {
      missingProposalIds.push(pid);
      continue;
    }
    const isSelfSameClient =
      prop.proposer_user_id === ctx.user.user_id && prop.proposer_client_id === ctx.client.client_id;
    const isStewardOrArbiterInSpace =
      Boolean(userRow) &&
      Boolean(ctx.client.can_curate || ctx.client.can_arbitrate) &&
      canUserArbitrateSpace(userRow!, space);

    if (!isSelfSameClient && !isStewardOrArbiterInSpace) {
      missingProposalIds.push(pid);
      continue;
    }

    const isSealed = prop.payload_ref.endsWith('.sealed');
    const targetRow = prop.target_entry_id
      ? getCachedEntryMeta(readIndex, prop.target_entry_id, timelineCache)
      : null;
    const isL2 = isProposalL2Meta(readIndex, prop, timelineCache);
    const wrappedOldSummary =
      prop.old_summary_line !== null
        ? wrapUntrustedData(prop.proposer_user_id, prop.old_summary_line)
        : null;
    const wrappedNewSummary = wrapUntrustedData(prop.proposer_user_id, prop.new_summary_line);

    // 已终结提案：仅返回脱敏队列元数据与 review_digest: null
    if (prop.status !== 'PENDING') {
      const action: ProposedAction =
        prop.proposed_action ?? (isProposalCaptureFuseMeta(prop) ? 'capture_fuse' : 'unknown');
      proposals.push({
        proposal_id: prop.proposal_id,
        status: prop.status,
        exception_type: prop.exception_type,
        proposed_action: action,
        is_l2: isL2,
        locked_l2: isL2,
        preview_complete: false,
        truncated_fields: [],
        review_digest: null,
        proposer_user_id: prop.proposer_user_id,
        proposer_client_id: prop.proposer_client_id,
        target_entry_id: prop.target_entry_id,
        target_audience: space.audience,
        target_domain: space.domain,
        old_summary_line: wrappedOldSummary,
        new_summary_line: wrappedNewSummary,
        created_at: prop.created_at,
        resolved_at: prop.resolved_at,
        proposed_change: null,
        capture_payload: null,
        current_target: null,
      });
      continue;
    }

    // 待审 L2 提案：若凭证开了 can_read_l2，受限态直接抛 ERR_UNAUTHORIZED
    if (isL2 && ctx.client.can_read_l2 === true) {
      assertNotManagementRestricted(stores.controlDb, userRow);
    }

    const canResidentReadThisSpace = canResidentReadL2Space(ctx, userRow, space);
    const canUnsealL2 = !isRestricted && canResidentReadThisSpace && stores.keyring.isUnlocked;

    if (isL2 && !canUnsealL2) {
      const action: ProposedAction =
        prop.proposed_action ?? (isProposalCaptureFuseMeta(prop) ? 'capture_fuse' : 'unknown');
      proposals.push({
        proposal_id: prop.proposal_id,
        status: prop.status,
        exception_type: prop.exception_type,
        proposed_action: action,
        is_l2: true,
        locked_l2: true,
        preview_complete: false,
        truncated_fields: ['/proposed_change'],
        review_digest: null,
        proposer_user_id: prop.proposer_user_id,
        proposer_client_id: prop.proposer_client_id,
        target_entry_id: prop.target_entry_id,
        target_audience: space.audience,
        target_domain: space.domain,
        old_summary_line: wrappedOldSummary,
        new_summary_line: wrappedNewSummary,
        created_at: prop.created_at,
        resolved_at: prop.resolved_at,
        proposed_change: null,
        capture_payload: null,
        current_target: null,
      });
      continue;
    }

    const auditL2Ids: string[] = [];
    let rawPayloadUtf8 = prop.payload_ref;
    let parsedPayload: Record<string, unknown> | null = null;
    let payloadUnreadable = false;
    let l2AuditOutcome = 'OK';

    try {
      if (isSealed) {
        rawPayloadUtf8 = await stores.vaultStore.unsealQuarantineRaw(prop.proposal_id);
        if (!readIndex.db.open) {
          l2AuditOutcome = 'INDEX_INVALIDATED';
          throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', '读取期间索引已停用或重建，请重试');
        }
        if (!stores.keyring.isUnlocked) {
          l2AuditOutcome = 'VAULT_LOCKED';
          throw new FkbError('ERR_VAULT_LOCKED', 'ERR_VAULT_LOCKED: Vault keyring is locked');
        }
        auditL2Ids.push(prop.proposal_id);
      }

      try {
        parsedPayload = JSON.parse(rawPayloadUtf8) as Record<string, unknown>;
      } catch {
        payloadUnreadable = true;
      }

      const isCaptureFuse =
        isProposalCaptureFuseMeta(prop) ||
        (parsedPayload !== null &&
          !parsedPayload['frontmatter'] &&
          typeof parsedPayload['capture_id'] === 'string');

      let resolvedAction: ProposedAction = prop.proposed_action ?? 'unknown';
      if (isCaptureFuse) {
        resolvedAction = 'capture_fuse';
      } else if (parsedPayload && typeof parsedPayload['action'] === 'string') {
        const parsedAct = ProposeActionEnum.safeParse(parsedPayload['action']);
        if (parsedAct.success) resolvedAction = parsedAct.data;
      }

      const currentTarget =
        targetRow && targetRow.stage !== 'deleted'
          ? await buildEntrySnapshot(targetRow, canUnsealL2, auditL2Ids)
          : null;

      if (isCaptureFuse && parsedPayload) {
        proposals.push({
          proposal_id: prop.proposal_id,
          status: prop.status,
          exception_type: prop.exception_type,
          proposed_action: 'capture_fuse',
          is_l2: isL2,
          locked_l2: false,
          preview_complete: false,
          truncated_fields: [],
          review_digest: null,
          proposer_user_id: prop.proposer_user_id,
          proposer_client_id: prop.proposer_client_id,
          target_entry_id: prop.target_entry_id,
          target_audience: space.audience,
          target_domain: space.domain,
          old_summary_line: wrappedOldSummary,
          new_summary_line: wrappedNewSummary,
          created_at: prop.created_at,
          resolved_at: prop.resolved_at,
          proposed_change: null,
          capture_payload: {
            capture_id: String(parsedPayload['capture_id'] ?? prop.target_entry_id ?? prop.proposal_id),
            domain: String(parsedPayload['domain'] ?? space.domain),
            audience: (parsedPayload['audience'] as Audience) ?? space.audience,
            kind: parsedPayload['kind'] === 'event' ? 'event' : 'note',
            content: wrapUntrustedData(prop.proposer_user_id, String(parsedPayload['content'] ?? '')),
            recorded_at: String(parsedPayload['recorded_at'] ?? prop.created_at),
            ...(typeof parsedPayload['occurred_at'] === 'string'
              ? { occurred_at: parsedPayload['occurred_at'] }
              : {}),
          },
          current_target: currentTarget,
        });
        continue;
      }

      if (payloadUnreadable || !parsedPayload || !parsedPayload['frontmatter']) {
        proposals.push({
          proposal_id: prop.proposal_id,
          status: prop.status,
          exception_type: prop.exception_type,
          proposed_action: resolvedAction,
          is_l2: isL2,
          locked_l2: false,
          preview_complete: false,
          truncated_fields: ['/proposed_change'],
          review_digest: null,
          proposer_user_id: prop.proposer_user_id,
          proposer_client_id: prop.proposer_client_id,
          target_entry_id: prop.target_entry_id,
          target_audience: space.audience,
          target_domain: space.domain,
          old_summary_line: wrappedOldSummary,
          new_summary_line: wrappedNewSummary,
          created_at: prop.created_at,
          resolved_at: prop.resolved_at,
          proposed_change: null,
          capture_payload: null,
          current_target: currentTarget,
        });
        continue;
      }

      const rawFm = parsedPayload['frontmatter'] as EntryFrontmatter;
      const rawAction = ProposeActionEnum.safeParse(parsedPayload['action']);
      const rawBody = typeof parsedPayload['body'] === 'string' ? parsedPayload['body'] : '';
      const rawChangeSummary =
        typeof parsedPayload['change_summary'] === 'string' &&
        parsedPayload['change_summary'].trim().length > 0
          ? parsedPayload['change_summary']
          : prop.new_summary_line;
      const rawSourceCaptureIds = Array.isArray(parsedPayload['source_capture_ids'])
        ? parsedPayload['source_capture_ids'].map(String)
        : [];
      const mergeSourceId =
        typeof parsedPayload['merge_source_id'] === 'string'
          ? parsedPayload['merge_source_id']
          : undefined;
      const mergeSourceVersion =
        typeof parsedPayload['merge_source_version'] === 'number'
          ? parsedPayload['merge_source_version']
          : undefined;

      let mergeSourceSnap: GetProposalEntrySnapshot | undefined;
      let mergeSourceMissingOrLocked = false;
      if (rawAction.success && rawAction.data === 'merge_entity') {
        if (!mergeSourceId || mergeSourceVersion === undefined) {
          mergeSourceMissingOrLocked = true;
        } else {
          const srcRow = getCachedEntryMeta(readIndex, mergeSourceId, timelineCache);
          if (!srcRow || srcRow.stage === 'deleted' || !canAccessRowSpace(ctx, srcRow)) {
            mergeSourceMissingOrLocked = true;
          } else {
            const srcSpace = {
              audience: srcRow.audience as Audience,
              owner_id: srcRow.owner_id,
              domain: srcRow.domain,
            };
            const canUnsealSrc =
              !isRestricted &&
              canResidentReadL2Space(ctx, userRow, srcSpace) &&
              stores.keyring.isUnlocked;
            mergeSourceSnap = await buildEntrySnapshot(srcRow, canUnsealSrc, auditL2Ids);
            if (mergeSourceSnap.locked_l2) {
              mergeSourceMissingOrLocked = true;
            }
          }
        }
        if (!currentTarget || currentTarget.locked_l2) {
          mergeSourceMissingOrLocked = true;
        }
      }

      const { viewFm, truncatedFields, fullFields } = buildProposalFrontmatterView(
        rawFm,
        prop.proposer_user_id,
        proposalView,
      );
      if (mergeSourceMissingOrLocked) {
        truncatedFields.push('/merge_source');
      }

      const previewComplete =
        rawAction.success &&
        truncatedFields.length === 0 &&
        !mergeSourceMissingOrLocked &&
        !(currentTarget?.locked_l2 === true);

      const canIssueDigest =
        !isRestricted &&
        previewComplete &&
        canArbitrateProposalSpace(ctx, userRow, space) &&
        (!isL2 || canResidentReadThisSpace);

      const reviewDigest = canIssueDigest
        ? computeProposalReviewDigest(prop.proposal_id, prop.status, prop.base_version, rawPayloadUtf8)
        : null;

      proposals.push({
        proposal_id: prop.proposal_id,
        status: prop.status,
        exception_type: prop.exception_type,
        proposed_action: resolvedAction,
        is_l2: isL2,
        locked_l2: false,
        preview_complete: previewComplete,
        truncated_fields: truncatedFields,
        ...(proposalView === 'full' && fullFields.length > 0 ? { full_fields: fullFields } : {}),
        review_digest: reviewDigest,
        proposer_user_id: prop.proposer_user_id,
        proposer_client_id: prop.proposer_client_id,
        target_entry_id: prop.target_entry_id,
        target_audience: space.audience,
        target_domain: space.domain,
        old_summary_line: wrappedOldSummary,
        new_summary_line: wrappedNewSummary,
        created_at: prop.created_at,
        resolved_at: prop.resolved_at,
        proposed_change: rawAction.success
          ? {
              action: rawAction.data,
              ...(typeof parsedPayload['target_id'] === 'string'
                ? { target_id: parsedPayload['target_id'] }
                : {}),
              ...(typeof parsedPayload['base_version'] === 'number'
                ? { base_version: parsedPayload['base_version'] }
                : {}),
              ...(mergeSourceId !== undefined ? { merge_source_id: mergeSourceId } : {}),
              ...(mergeSourceVersion !== undefined
                ? { merge_source_version: mergeSourceVersion }
                : {}),
              frontmatter: viewFm,
              body: wrapUntrustedData(prop.proposer_user_id, rawBody),
              change_summary: wrapUntrustedData(prop.proposer_user_id, rawChangeSummary),
              source_capture_ids: rawSourceCaptureIds,
            }
          : null,
        capture_payload: null,
        ...(mergeSourceSnap ? { merge_source: mergeSourceSnap } : {}),
        current_target: currentTarget,
      });
    } catch (err) {
      if (l2AuditOutcome === 'OK') l2AuditOutcome = 'DECRYPT_FAILED';
      throw err;
    } finally {
      if (isL2 && (auditL2Ids.length > 0 || l2AuditOutcome !== 'OK')) {
        const targetIds = Array.from(
          new Set([
            prop.proposal_id,
            ...(prop.target_entry_id && targetRow?.sensitivity === 'L2' ? [prop.target_entry_id] : []),
            ...auditL2Ids,
          ]),
        );
        stores.auditStore.append({
          timestamp: nowIso,
          actor_user_id: ctx.user.user_id,
          actor_client_id: ctx.client.client_id,
          action: 'PROPOSAL_L2_PREVIEWED',
          target_ids: targetIds,
          result: `${l2AuditOutcome}:${prop.proposal_id}`,
        });
      }
    }
  }

  return { proposals, missingProposalIds };
}
