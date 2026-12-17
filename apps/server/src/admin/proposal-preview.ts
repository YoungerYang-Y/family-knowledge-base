import { existsSync } from 'node:fs';
import {
  getCachedEntryMeta,
  isModeBProposalAction,
  rowToFrontmatterFromIndex,
  type AuthContext,
  type FkbCoreEngine,
  type TimelineCache,
} from '@fkb/core';
import type { EntryFrontmatter, ProposeInput } from '@fkb/schema';
import type { ProposalQueueRow } from '@fkb/storage';
import { canReadAdminEntry, canReadAdminProposalContent, escapeHtml } from './helpers.js';

interface ParsedQueuedProposal {
  action?: string;
  target_id?: string;
  base_version?: number;
  merge_source_id?: string;
  merge_source_version?: number;
  body?: string;
  content?: string;
  change_summary?: string;
  source_capture_ids?: string[];
  frontmatter?: Record<string, unknown>;
}

const PRE_CLASS =
  'fkb-code-block mt-1.5 max-h-72 overflow-auto whitespace-pre-wrap rounded-lg p-3 font-mono text-xs leading-relaxed fkb-scroll-thin';

function renderJsonBlock(label: string, obj: unknown, accentCls = 'text-ink-secondary'): string {
  return `<div><div class="text-xs font-semibold ${accentCls}">${escapeHtml(label)}</div><pre class="${PRE_CLASS}">${escapeHtml(JSON.stringify(obj, null, 2))}</pre></div>`;
}

async function loadExistingSnapshot(
  engine: FkbCoreEngine,
  viewerCtx: AuthContext,
  entryId: string,
  canUnsealL2: boolean,
  unsealedAuditIds: string[],
  timelineCache?: TimelineCache,
): Promise<{
  id: string;
  version: number;
  sensitivity: string;
  frontmatter: Record<string, unknown>;
  body: string | null;
} | null> {
  const meta = getCachedEntryMeta(engine.indexDb, entryId, timelineCache);
  if (!meta || !canReadAdminEntry(engine, viewerCtx, meta, timelineCache)) return null;
  const fm = rowToFrontmatterFromIndex(meta) as unknown as Record<string, unknown>;
  if (meta.sensitivity === 'L2') {
    if (!canUnsealL2 || !engine.keyring.isUnlocked || !engine.vaultStore.hasArchived(entryId)) {
      return {
        id: meta.id,
        version: meta.version,
        sensitivity: meta.sensitivity,
        frontmatter: fm,
        body: '[L2 密文锁定、受限或未启用管理员预览]',
      };
    }
    try {
      const unsealed = await engine.vaultStore.unsealArchived(entryId);
      unsealedAuditIds.push(entryId);
      const mergedFm: Record<string, unknown> = {
        ...fm,
        ...(unsealed.stub_title !== undefined ? { stub_title: unsealed.stub_title } : {}),
        ...(unsealed.tags !== undefined ? { tags: unsealed.tags } : {}),
        ...(unsealed.ext !== undefined ? { ext: unsealed.ext } : {}),
      };
      return {
        id: meta.id,
        version: meta.version,
        sensitivity: meta.sensitivity,
        frontmatter: mergedFm,
        body: unsealed.body,
      };
    } catch {
      unsealedAuditIds.push(entryId);
      return {
        id: meta.id,
        version: meta.version,
        sensitivity: meta.sensitivity,
        frontmatter: fm,
        body: '[无法解密既有 L2 归档密文]',
      };
    }
  }
  return {
    id: meta.id,
    version: meta.version,
    sensitivity: meta.sensitivity,
    frontmatter: fm,
    body: meta.body_plain ?? '',
  };
}

/** 渲染待审批提案的无损完整差异（涵盖 frontmatter/ext/正文、管理员审计 L2 解密对比与 merge_entity 三栏对照） */
export async function renderProposalPreviewWithMeta(
  engine: FkbCoreEngine,
  p: ProposalQueueRow,
  viewerCtx: AuthContext,
  timelineCache?: TimelineCache,
  opts?: { allowL2Decrypt?: boolean },
): Promise<{ previewHtml: string; requiresTotp: boolean }> {
  if (!canReadAdminProposalContent(engine, viewerCtx, p, timelineCache)) {
    return { previewHtml: '', requiresTotp: false };
  }

  const targetMeta = p.target_entry_id
    ? getCachedEntryMeta(engine.indexDb, p.target_entry_id, timelineCache)
    : null;
  const isExistingL2 = targetMeta?.sensitivity === 'L2';
  const defaultRequiresTotp =
    isExistingL2 &&
    Boolean(
      p.proposed_action &&
        (p.proposed_action === 'deprecate' || p.proposed_action === 'merge_entity'),
    );

  const isSealed = p.payload_ref.endsWith('.sealed') && existsSync(p.payload_ref);
  const involvesL2 = isSealed || isExistingL2;
  const allowL2Decrypt = opts?.allowL2Decrypt ?? true;
  const viewerUser = engine.controlDb.getUser(viewerCtx.user.user_id);
  const isAdminViewer = viewerCtx.user.role === 'admin';
  const isRestricted =
    !viewerUser ||
    viewerUser.status !== 'ACTIVE' ||
    viewerUser.web_state !== 'ACTIVE' ||
    engine.controlDb.auth.isManagementRestricted();
  const canUnsealL2 = isAdminViewer && !isRestricted && allowL2Decrypt && engine.keyring.isUnlocked;

  if (involvesL2) {
    if (!isAdminViewer) {
      return {
        previewHtml:
          '<p class="fkb-callout-warn mt-2 rounded-lg px-3 py-2 text-xs">L2 密文完整差异仅限管理员在解锁态审计预览；普通成员请通过客户端获批访问票据核对。</p>',
        requiresTotp: defaultRequiresTotp,
      };
    }
    if (isRestricted) {
      return {
        previewHtml:
          '<p class="fkb-callout-warn mt-2 rounded-lg px-3 py-2 text-xs">当前处于灾备受限态，完成恢复前暂停 L2 密文差异预览。</p>',
        requiresTotp: defaultRequiresTotp,
      };
    }
    if (!allowL2Decrypt) {
      return {
        previewHtml:
          '<p class="fkb-l2-deferred-preview fkb-callout-warn mt-2 rounded-lg px-3 py-2 text-xs">为避免非审批页签误触发 L2 解密审计，请<a href="/?tab=proposals" class="underline font-medium">进入「审批队列」页签</a>查看完整 L2 密文差异。</p>',
        requiresTotp: defaultRequiresTotp,
      };
    }
    if (!engine.keyring.isUnlocked) {
      return {
        previewHtml:
          '<p class="fkb-callout-warn mt-2 rounded-lg px-3 py-2 text-xs">密钥环已锁定，请先在「安全与运维」解锁后查看 L2 密文完整差异。</p>',
        requiresTotp: defaultRequiresTotp,
      };
    }
  }

  let parsed: ParsedQueuedProposal | null = null;
  let rawFallback: string | null = null;
  const unsealedAuditIds: string[] = [];
  let auditOutcome = 'OK';

  try {
    if (isSealed) {
      try {
        parsed = await engine.vaultStore.unsealQuarantine<ParsedQueuedProposal>(p.proposal_id);
        unsealedAuditIds.push(p.proposal_id);
      } catch {
        auditOutcome = 'DECRYPT_FAILED';
        unsealedAuditIds.push(p.proposal_id);
        return {
          previewHtml:
            '<p class="fkb-callout-danger mt-2 rounded-lg px-3 py-2 text-xs">无法解密隔离区载荷。</p>',
          requiresTotp: defaultRequiresTotp,
        };
      }
    } else {
      try {
        parsed = JSON.parse(p.payload_ref) as ParsedQueuedProposal;
      } catch {
        rawFallback = p.payload_ref;
      }
    }

    if (!parsed) {
      return {
        previewHtml: `<pre class="${PRE_CLASS}">${escapeHtml(rawFallback ?? p.payload_ref)}</pre>`,
        requiresTotp: defaultRequiresTotp,
      };
    }

    const action = parsed.action ?? p.proposed_action ?? 'unknown';
    const fm = parsed.frontmatter;
    const effectiveStage = (typeof fm?.['stage'] === 'string'
      ? fm['stage']
      : 'archived') as EntryFrontmatter['stage'];
    const requiresTotp = isModeBProposalAction(
      targetMeta?.sensitivity,
      action as ProposeInput['action'],
      effectiveStage,
    );

    const headerParts: string[] = [];
    if (action) headerParts.push(`<span class="rounded bg-surface-subtle px-1.5 py-0.5 font-mono">${escapeHtml(action)}</span>`);
    if (typeof fm?.['stub_title'] === 'string') {
      headerParts.push(`<span class="font-medium text-ink">${escapeHtml(fm['stub_title'])}</span>`);
    }
    if (typeof fm?.['audience'] === 'string') {
      headerParts.push(`<span class="rounded bg-surface-subtle px-1.5 py-0.5">${escapeHtml(fm['audience'])}</span>`);
    }
    if (typeof fm?.['domain'] === 'string') headerParts.push(`<span>${escapeHtml(fm['domain'])}</span>`);
    if (typeof fm?.['type'] === 'string') headerParts.push(`<span>· ${escapeHtml(fm['type'])}</span>`);
    if (typeof fm?.['sensitivity'] === 'string') {
      headerParts.push(`<span class="rounded bg-surface-subtle px-1.5 py-0.5">${escapeHtml(fm['sensitivity'])}</span>`);
    }
    if (Array.isArray(fm?.['tags'])) {
      for (const t of fm['tags']) {
        headerParts.push(
          `<span class="rounded-full bg-brand-soft px-2 py-0.5 text-brand-ink">#${escapeHtml(String(t))}</span>`,
        );
      }
    }
    const metaBar = headerParts.length
      ? `<div class="mb-2 flex flex-wrap items-center gap-1.5 text-xs text-ink-secondary">${headerParts.join('')}</div>`
      : '';

    const newBody = parsed.body ?? parsed.content ?? '';
    const sections: string[] = [];

    if (metaBar) sections.push(metaBar);
    if (requiresTotp) {
      sections.push(
        '<p class="fkb-callout-warn mb-2 rounded-lg px-3 py-1.5 text-xs font-medium">模式 B 高危审批：批准既有 L2 档案作废或合并须提交本人 6 位个人 TOTP 动态码。</p>',
      );
    }

    const oldTarget = p.target_entry_id
      ? await loadExistingSnapshot(
          engine,
          viewerCtx,
          p.target_entry_id,
          canUnsealL2,
          unsealedAuditIds,
          timelineCache,
        )
      : null;
    const mergeSource =
      action === 'merge_entity' && typeof parsed.merge_source_id === 'string'
        ? await loadExistingSnapshot(
            engine,
            viewerCtx,
            parsed.merge_source_id,
            canUnsealL2,
            unsealedAuditIds,
            timelineCache,
          )
        : null;

    if (mergeSource && oldTarget) {
      sections.push(
        `<div class="mt-2 grid gap-4 xl:grid-cols-3">
          <div><div class="text-xs font-semibold text-ink-secondary">目标当前正文 (v${oldTarget.version})</div><pre class="${PRE_CLASS}">${escapeHtml(oldTarget.body ?? '')}</pre></div>
          <div><div class="fkb-text-warn text-xs font-semibold">合并源正文 (${escapeHtml(mergeSource.id)} v${mergeSource.version})</div><pre class="${PRE_CLASS}">${escapeHtml(mergeSource.body ?? '')}</pre></div>
          <div><div class="fkb-text-ok text-xs font-semibold">合并后保留正文</div><pre class="${PRE_CLASS}">${escapeHtml(newBody)}</pre></div>
        </div>`,
      );
      sections.push(
        `<div class="mt-3 grid gap-4 xl:grid-cols-3">
          ${renderJsonBlock('目标当前元数据', oldTarget.frontmatter)}
          ${renderJsonBlock('合并源元数据', mergeSource.frontmatter, 'fkb-text-warn')}
          ${renderJsonBlock('合并后保留元数据', fm ?? {}, 'fkb-text-ok')}
        </div>`,
      );
    } else if (oldTarget) {
      sections.push(
        `<div class="mt-2 grid gap-4 lg:grid-cols-2">
          <div><div class="text-xs font-semibold text-ink-secondary">旧正文 (v${oldTarget.version})</div><pre class="${PRE_CLASS}">${escapeHtml(oldTarget.body ?? '')}</pre></div>
          <div><div class="fkb-text-ok text-xs font-semibold">新正文</div><pre class="${PRE_CLASS}">${escapeHtml(newBody)}</pre></div>
        </div>`,
      );
      if (fm) {
        sections.push(
          `<div class="mt-3 grid gap-4 lg:grid-cols-2">
            ${renderJsonBlock('旧元数据 (完整)', oldTarget.frontmatter)}
            ${renderJsonBlock('新元数据 (完整)', fm, 'fkb-text-ok')}
          </div>`,
        );
      }
    } else {
      sections.push(
        `<div><div class="fkb-text-ok text-xs font-semibold">建议正文 / 载荷</div><pre class="${PRE_CLASS}">${escapeHtml(newBody || JSON.stringify(parsed, null, 2))}</pre></div>`,
      );
      if (fm) {
        sections.push(`<div class="mt-2">${renderJsonBlock('完整元数据 (frontmatter)', fm)}</div>`);
      }
    }

    return { previewHtml: sections.join(''), requiresTotp };
  } finally {
    if (unsealedAuditIds.length > 0) {
      engine.auditStore.append({
        timestamp: engine.currentTime().toISOString(),
        actor_user_id: viewerCtx.user.user_id,
        actor_client_id: 'admin-ui',
        action: 'PROPOSAL_L2_PREVIEWED',
        target_ids: Array.from(new Set([p.proposal_id, ...unsealedAuditIds])),
        result: `${auditOutcome}:${p.proposal_id}`,
      });
    }
  }
}

export async function renderProposalPreview(
  engine: FkbCoreEngine,
  p: ProposalQueueRow,
  viewerCtx: AuthContext,
  timelineCache?: TimelineCache,
): Promise<string> {
  const { previewHtml } = await renderProposalPreviewWithMeta(engine, p, viewerCtx, timelineCache);
  return previewHtml;
}
