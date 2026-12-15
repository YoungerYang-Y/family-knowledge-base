import type { EntryMetaRow } from '@fkb/storage';
import { escapeHtml, formatTime } from '../helpers.js';
import type { DailyActivityPoint, ServerPageMeta } from '../types.js';

/** 公共样式常量 */
export const PILL =
  'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium leading-4';
export const CARD =
  'rounded-2xl border border-slate-200/80 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.03)]';
export const INPUT =
  'w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 transition focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/5';
export const SELECT =
  'rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 transition focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/5';
export const BTN_DARK =
  'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-sm font-medium text-white transition hover:bg-slate-800';
export const BTN_GHOST =
  'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50 hover:border-slate-300';
export const BTN_SOFT_SUCCESS =
  'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-sm font-medium text-white transition hover:bg-emerald-700';
export const BTN_SOFT_DANGER =
  'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-sm font-medium text-rose-700 transition hover:bg-rose-100';
export const NAV_ITEM =
  'group flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-2 text-[13px] font-medium text-slate-600 transition hover:bg-slate-100/80 hover:text-slate-900 data-[active=true]:bg-slate-900 data-[active=true]:text-white';

/** 线性内联 SVG 图标集（零外部依赖） */
export const ICON = {
  overview:
    '<svg class="h-4 w-4 shrink-0 opacity-75 group-data-[active=true]:opacity-100" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/></svg>',
  inbox:
    '<svg class="h-4 w-4 shrink-0 opacity-75 group-data-[active=true]:opacity-100" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>',
  key: '<svg class="h-4 w-4 shrink-0 opacity-75 group-data-[active=true]:opacity-100" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4"/><path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/></svg>',
  stream:
    '<svg class="h-4 w-4 shrink-0 opacity-75 group-data-[active=true]:opacity-100" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  book: '<svg class="h-4 w-4 shrink-0 opacity-75 group-data-[active=true]:opacity-100" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/></svg>',
  users:
    '<svg class="h-4 w-4 shrink-0 opacity-75 group-data-[active=true]:opacity-100" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  shield:
    '<svg class="h-4 w-4 shrink-0 opacity-75 group-data-[active=true]:opacity-100" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
  plus: '<svg class="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>',
  lock: '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
  unlock:
    '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>',
  chevron:
    '<svg class="h-3.5 w-3.5 shrink-0 text-slate-400 transition group-open:rotate-90" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
};

/** 空间枚举中文名 */
export function audienceLabel(aud: string): string {
  if (aud === 'family') return '家庭共享';
  if (aud === 'private') return '个人私有';
  if (aud === 'workspace') return '工作区';
  return aud;
}

/** 条目类型中文名 */
export function typeLabel(t: string): string {
  const map: Record<string, string> = {
    fact: '事实',
    preference: '偏好',
    decision: '决策',
    ledger: '台账',
    goal: '目标',
    project: '项目',
    entity: '实体',
    procedure: '流程',
  };
  return map[t] ?? t;
}

/** 生命周期阶段中文名 */
export function stageLabel(stage: string): string {
  const map: Record<string, string> = {
    archived: '已归档',
    frozen: '已冷冻',
    superseded: '已被取代',
    deprecated: '已作废',
  };
  return map[stage] ?? stage;
}

/** 审计动作中文说明与状态色 */
export function auditActionLabel(action: string): { text: string; cls: string } {
  const map: Record<string, { text: string; cls: string }> = {
    PROPOSAL_APPROVED: { text: '批准提案', cls: 'bg-emerald-50 text-emerald-700' },
    PROPOSAL_REJECTED: { text: '拒绝提案', cls: 'bg-rose-50 text-rose-700' },
    PROPOSAL_AUTO_COMMITTED: { text: '自动归档', cls: 'bg-slate-100 text-slate-700' },
    PROPOSAL_QUEUED: { text: '提案入队', cls: 'bg-amber-50 text-amber-800' },
    ADMIN_L2_DECRYPT: { text: '管理员解密 L2', cls: 'bg-violet-50 text-violet-700' },
    L2_READ_ALLOWED: { text: '票据读取 L2', cls: 'bg-violet-50 text-violet-700' },
    L2_READ_DENIED: { text: 'L2 越权拦截', cls: 'bg-rose-50 text-rose-700' },
    L2_FUSE_QUARANTINED: { text: 'L2 敏感熔断', cls: 'bg-violet-50 text-violet-700' },
    L3_BLOCKED: { text: 'L3 强特征拦截', cls: 'bg-rose-50 text-rose-700' },
    TICKET_REQUESTED: { text: '申领 L2 票据', cls: 'bg-amber-50 text-amber-800' },
    TICKET_APPROVED: { text: '批准 L2 票据', cls: 'bg-emerald-50 text-emerald-700' },
    TICKET_DENIED: { text: '拒绝 L2 票据', cls: 'bg-rose-50 text-rose-700' },
    BATCH_ROLLBACK: { text: '批次逆序回滚', cls: 'bg-amber-50 text-amber-800' },
  };
  return map[action] ?? { text: action, cls: 'bg-slate-100 text-slate-600' };
}

/** 审批异常类型徽章 */
export function exceptionLabel(type: string): { text: string; cls: string } {
  switch (type) {
    case 'SENSITIVITY_FUSE':
      return { text: 'L2 敏感熔断', cls: `${PILL} bg-violet-50 text-violet-700 ring-1 ring-inset ring-violet-200` };
    case 'CONFLICT':
      return { text: '跨成员冲突', cls: `${PILL} bg-rose-50 text-rose-700 ring-1 ring-inset ring-rose-200` };
    case 'DESTRUCTIVE':
      return { text: '破坏性变更', cls: `${PILL} bg-rose-50 text-rose-700 ring-1 ring-inset ring-rose-200` };
    case 'HIGH_IMPORTANCE':
      return { text: '高重要度变更', cls: `${PILL} bg-amber-50 text-amber-800 ring-1 ring-inset ring-amber-200` };
    case 'DECISION_CONFIRM':
      return { text: '决定待确认', cls: `${PILL} bg-indigo-50 text-indigo-700 ring-1 ring-inset ring-indigo-200` };
    case 'QUOTA_CIRCUIT_BREAK':
      return { text: '配额熔断', cls: `${PILL} bg-amber-50 text-amber-800 ring-1 ring-inset ring-amber-200` };
    default:
      return { text: 'Dry-Run 观察', cls: `${PILL} bg-slate-100 text-slate-700` };
  }
}

/** 敏感度徽章 */
export function sensitivityBadge(sens: string): string {
  if (sens === 'L2') {
    return `<span class="${PILL} bg-violet-50 text-violet-700 ring-1 ring-inset ring-violet-200">L2 加密</span>`;
  }
  if (sens === 'L3_POINTER') {
    return `<span class="${PILL} bg-amber-50 text-amber-800 ring-1 ring-inset ring-amber-200">L3 指针</span>`;
  }
  return `<span class="${PILL} bg-slate-100 text-slate-600">L1</span>`;
}

/** 阶段状态徽章 */
export function stageBadge(stage: string): string {
  if (stage === 'archived') {
    return `<span class="${PILL} bg-emerald-50 text-emerald-700"><span class="h-1.5 w-1.5 rounded-full bg-emerald-500"></span>${stageLabel(stage)}</span>`;
  }
  if (stage === 'frozen') {
    return `<span class="${PILL} bg-sky-50 text-sky-700"><span class="h-1.5 w-1.5 rounded-full bg-sky-500"></span>${stageLabel(stage)}</span>`;
  }
  return `<span class="${PILL} bg-slate-100 text-slate-500">${stageLabel(stage)}</span>`;
}

/** L2 票据状态徽章 */
export function ticketStatusBadge(status: string): string {
  if (status === 'APPROVED') return `<span class="${PILL} bg-emerald-50 text-emerald-700">已批准</span>`;
  if (status === 'CONSUMED') return `<span class="${PILL} bg-slate-100 text-slate-600">已用尽</span>`;
  if (status === 'DENIED') return `<span class="${PILL} bg-rose-50 text-rose-700">已拒绝</span>`;
  if (status === 'EXPIRED') return `<span class="${PILL} bg-slate-100 text-slate-500">已过期</span>`;
  return `<span class="${PILL} bg-amber-50 text-amber-800">待审批</span>`;
}

/** 渲染来源客户端徽章（自动识别 agy / codex / 管理台） */
export function renderClientBadge(clientId: string, clientLabels: Map<string, string>): string {
  const label = clientLabels.get(clientId) ?? (clientId === 'admin-ui' ? '管理控制台' : clientId);
  const lower = `${clientId} ${label}`.toLowerCase();
  let cls = 'bg-slate-100 text-slate-600';
  if (lower.includes('agy') || lower.includes('antigravity')) {
    cls = 'bg-indigo-50 text-indigo-700 ring-1 ring-inset ring-indigo-200/80';
  } else if (lower.includes('codex')) {
    cls = 'bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-200/80';
  } else if (lower.includes('admin-ui') || lower.includes('管理')) {
    cls = 'bg-slate-900/5 text-slate-700';
  }
  return `<span class="${PILL} ${cls}" title="${escapeHtml(clientId)}">${escapeHtml(label)}</span>`;
}

/** 渲染通用分页底栏（支持客户端筛选联动分页与服务端真分页局部刷新） */
export function renderPaginationBar(opts: {
  key: string;
  defaultSize: number;
  sizeOptions: number[];
  cardWrap?: boolean;
  serverMeta?: ServerPageMeta;
}): string {
  const { key, defaultSize, sizeOptions, cardWrap = false, serverMeta } = opts;
  const selectedSize = serverMeta?.size ?? defaultSize;
  const serverAttrs = serverMeta
    ? ` data-server-mode="1" data-total-items="${serverMeta.totalItems}" data-matched-count="${serverMeta.matchedCount}" data-page="${serverMeta.page}" data-size="${serverMeta.size}" data-total-pages="${serverMeta.totalPages}"`
    : '';
  const wrapperClass = cardWrap
    ? `${CARD} flex flex-wrap items-center justify-between gap-3 px-5 py-3`
    : 'flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 bg-slate-50/40 px-5 py-3';
  return `<div id="pager-${escapeHtml(key)}" data-pager-key="${escapeHtml(key)}" data-default-size="${defaultSize}"${serverAttrs} class="${wrapperClass}">
    <div class="flex flex-wrap items-center gap-2.5 text-xs text-slate-500">
      <span id="pager-info-${escapeHtml(key)}"></span>
      <label class="inline-flex items-center gap-1.5 text-slate-400">
        <span>每页</span>
        <select id="pager-size-${escapeHtml(key)}" onchange="changePageSize('${escapeHtml(key)}', this.value)" class="${SELECT} py-1 text-xs">
          ${sizeOptions
            .map(
              (s) =>
                `<option value="${s}"${s === selectedSize ? ' selected' : ''}>${s} 条</option>`,
            )
            .join('')}
        </select>
      </label>
    </div>
    <div id="pager-btns-${escapeHtml(key)}" class="flex flex-wrap items-center gap-1"></div>
  </div>`;
}

/** 渲染通用空状态卡片 */
export function renderEmptyState(title: string, subtitle?: string): string {
  return `<div class="${CARD} py-12 text-center">
    <div class="text-sm font-medium text-slate-700">${escapeHtml(title)}</div>
    ${subtitle ? `<p class="mt-1 text-xs text-slate-400">${escapeHtml(subtitle)}</p>` : ''}
  </div>`;
}

/** 渲染分段占比条 */
export function renderSegmentedBar(
  items: Array<{ label: string; count: number; barColor: string; dotColor: string }>,
  total: number,
): string {
  if (total === 0) {
    return `<div class="rounded-lg bg-slate-50 py-3 text-center text-xs text-slate-400">暂无归档数据</div>`;
  }
  return `<div>
    <div class="flex h-2 w-full overflow-hidden rounded-full bg-slate-100">
      ${items
        .filter((i) => i.count > 0)
        .map((i) => {
          const pct = (i.count / total) * 100;
          return `<div class="${i.barColor} h-full" style="width:${pct.toFixed(1)}%" title="${escapeHtml(i.label)}: ${i.count}"></div>`;
        })
        .join('')}
    </div>
    <div class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
      ${items
        .map(
          (i) =>
            `<span class="inline-flex items-center gap-1.5"><span class="h-2 w-2 rounded-full ${i.dotColor}"></span>${escapeHtml(i.label)} <span class="font-mono text-slate-400">${i.count}</span></span>`,
        )
        .join('')}
    </div>
  </div>`;
}

/** 渲染近 7 日写入趋势柱状图 */
export function render7DayChart(points: DailyActivityPoint[]): string {
  const maxTotal = Math.max(1, ...points.map((p) => p.captures + p.entries));
  return `<div class="relative mt-4">
    <div class="pointer-events-none absolute inset-x-0 top-5 bottom-6 flex flex-col justify-between">
      <div class="border-t border-dashed border-slate-100"></div>
      <div class="border-t border-dashed border-slate-100"></div>
      <div class="border-t border-slate-100"></div>
    </div>
    <div class="relative flex h-36 items-end justify-between gap-2 sm:gap-4">
      ${points
        .map((p) => {
          const total = p.captures + p.entries;
          const capH = p.captures > 0 ? Math.max(10, Math.round((p.captures / maxTotal) * 100)) : 0;
          const entH = p.entries > 0 ? Math.max(10, Math.round((p.entries / maxTotal) * 100)) : 0;
          const isToday = p.label === '今日';
          return `<div class="flex flex-1 flex-col items-center gap-1.5" title="${escapeHtml(p.date)} · 流水 ${p.captures} 条 · 归档 ${p.entries} 条">
            <span class="h-4 font-mono text-[11px] ${isToday && total > 0 ? 'font-semibold text-slate-700' : 'text-slate-400'}">${total > 0 ? total : ''}</span>
            <div class="flex h-24 w-full max-w-10 flex-col justify-end gap-0.5 rounded-lg ${isToday ? 'bg-slate-100/80' : 'bg-slate-50/70'} p-0.5">
              ${entH > 0 ? `<div class="w-full rounded-sm bg-slate-900" style="height:${entH}%"></div>` : ''}
              ${capH > 0 ? `<div class="w-full rounded-sm bg-indigo-400" style="height:${capH}%"></div>` : ''}
            </div>
            <span class="text-[11px] ${isToday ? 'font-semibold text-slate-800' : 'font-mono text-slate-400'}">${escapeHtml(p.label)}</span>
          </div>`;
        })
        .join('')}
    </div>
  </div>
  <div class="mt-3 flex items-center justify-end gap-4 text-[11px] text-slate-400">
    <span class="inline-flex items-center gap-1.5"><span class="h-2 w-2 rounded-xs bg-indigo-400"></span>日常流水</span>
    <span class="inline-flex items-center gap-1.5"><span class="h-2 w-2 rounded-xs bg-slate-900"></span>正式归档</span>
  </div>`;
}

/** 渲染 L3 指针卡与目标条目的结构化扩展信息 */
export function renderEntryExtCard(e: EntryMetaRow): string {
  if (!e.ext_json) return '';
  let ext: Record<string, unknown>;
  try {
    ext = JSON.parse(e.ext_json) as Record<string, unknown>;
  } catch {
    return '';
  }

  if (e.sensitivity === 'L3_POINTER') {
    const assetName = typeof ext['asset_name'] === 'string' ? ext['asset_name'] : '';
    const holder = typeof ext['holder_label'] === 'string' ? ext['holder_label'] : '';
    const hint = typeof ext['masked_hint'] === 'string' ? ext['masked_hint'] : '';
    const pointer = typeof ext['vault_pointer'] === 'string' ? ext['vault_pointer'] : '';
    const expiresAt = typeof ext['expires_at'] === 'string' ? ext['expires_at'] : '';
    return `<div class="rounded-xl border border-amber-200/80 bg-amber-50/70 p-3.5 text-xs">
      <div class="mb-2 flex items-center justify-between">
        <span class="font-semibold text-amber-900">L3 高危指针卡（原文仅存外部密码库）</span>
        ${expiresAt ? `<span class="font-mono text-amber-700">到期日：${escapeHtml(expiresAt)}</span>` : ''}
      </div>
      <dl class="grid gap-1.5 sm:grid-cols-2">
        ${assetName ? `<div><dt class="inline text-amber-700/80">资产名称：</dt><dd class="inline font-medium text-amber-950">${escapeHtml(assetName)}</dd></div>` : ''}
        ${holder ? `<div><dt class="inline text-amber-700/80">持有人：</dt><dd class="inline text-amber-950">${escapeHtml(holder)}</dd></div>` : ''}
        ${hint ? `<div class="sm:col-span-2"><dt class="inline text-amber-700/80">脱敏提示：</dt><dd class="inline font-mono text-amber-950">${escapeHtml(hint)}</dd></div>` : ''}
        ${pointer ? `<div class="sm:col-span-2"><dt class="inline text-amber-700/80">存放路径：</dt><dd class="inline font-medium text-amber-950">${escapeHtml(pointer)}</dd></div>` : ''}
      </dl>
    </div>`;
  }

  if (e.type === 'goal') {
    const status = typeof ext['status'] === 'string' ? ext['status'] : '';
    const horizon = typeof ext['horizon'] === 'string' ? ext['horizon'] : '';
    const reviewAt = typeof ext['review_at'] === 'string' ? ext['review_at'] : '';
    const progress = typeof ext['progress_summary'] === 'string' ? ext['progress_summary'] : '';
    return `<div class="rounded-xl border border-slate-200/80 bg-slate-50/80 p-3.5 text-xs">
      <div class="flex flex-wrap items-center gap-3 text-slate-600">
        ${status ? `<span>状态：<strong class="text-slate-900">${escapeHtml(status)}</strong></span>` : ''}
        ${horizon ? `<span>周期：<strong class="text-slate-900">${escapeHtml(horizon)}</strong></span>` : ''}
        ${reviewAt ? `<span>复盘时间：<span class="font-mono">${escapeHtml(formatTime(reviewAt))}</span></span>` : ''}
      </div>
      ${progress ? `<p class="mt-1.5 text-slate-700">进展：${escapeHtml(progress)}</p>` : ''}
    </div>`;
  }

  return '';
}
