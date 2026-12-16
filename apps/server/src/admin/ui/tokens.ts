import type { EntryMetaRow } from '@fkb/storage';
import { escapeHtml, formatTime } from '../helpers.js';
import type { DailyActivityPoint, ServerPageMeta } from '../types.js';

/** 公共样式常量（全部基于 CSS 变量语义 Token，自动适配三套主题色与亮/暗模式） */
export const PILL =
  'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium leading-4';
export const CARD = 'fkb-card rounded-2xl';
export const INPUT =
  'h-9 w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink placeholder:text-ink-muted transition-colors hover:border-line-strong focus-visible:border-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/20';
export const INPUT_SM =
  'h-8 rounded-lg border border-line bg-surface px-2.5 text-xs text-ink placeholder:text-ink-muted transition-colors hover:border-line-strong focus-visible:border-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/20';
export const TEXTAREA =
  'w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted transition-colors hover:border-line-strong focus-visible:border-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/20';
export const SELECT =
  'h-8 rounded-lg border border-line bg-surface px-2.5 text-xs text-ink-secondary transition-colors hover:border-line-strong focus-visible:border-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/20';
export const SELECT_MD =
  'h-9 w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink transition-colors hover:border-line-strong focus-visible:border-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/20';
export const BTN_DARK =
  'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-brand px-3.5 py-2 text-sm font-medium text-brand-fg shadow-2xs transition-colors hover:bg-brand-hover active:bg-brand-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/30 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50';
export const BTN_GHOST =
  'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink-secondary transition-colors hover:bg-surface-subtle hover:border-line-strong hover:text-ink active:bg-surface-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/20 disabled:cursor-not-allowed disabled:opacity-50';
export const BTN_SOFT_SUCCESS =
  'fkb-btn-ok inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25 disabled:cursor-not-allowed disabled:opacity-50';
export const BTN_SOFT_DANGER =
  'fkb-btn-danger inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-[filter,background-color] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/20 disabled:cursor-not-allowed disabled:opacity-50';
export const NAV_ITEM =
  'group flex w-full cursor-pointer items-center justify-between rounded-xl px-3 py-2 text-[13px] font-medium text-ink-secondary transition-colors hover:bg-surface-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25 data-[active=true]:bg-brand data-[active=true]:text-brand-fg data-[active=true]:shadow-xs';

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
  kanban:
    '<svg class="h-4 w-4 shrink-0 opacity-75 group-data-[active=true]:opacity-100" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/><path d="M15 3v18"/></svg>',
  users:
    '<svg class="h-4 w-4 shrink-0 opacity-75 group-data-[active=true]:opacity-100" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  shield:
    '<svg class="h-4 w-4 shrink-0 opacity-75 group-data-[active=true]:opacity-100" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
  plus: '<svg class="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>',
  lock: '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
  unlock:
    '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>',
  chevron:
    '<svg class="h-3.5 w-3.5 shrink-0 text-ink-muted transition-transform group-open:rotate-90" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
  check:
    '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  clock:
    '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  alert:
    '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
  calendar:
    '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/></svg>',
  folder:
    '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>',
  close:
    '<svg class="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>',
  columns4:
    '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/><path d="M15 3v18"/></svg>',
  grid2x2:
    '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5"/></svg>',
  arrowRight:
    '<svg class="h-3 w-3 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>',
  rotateCcw:
    '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>',
  snowflake:
    '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v20"/><path d="m17 7-5 5-5-5"/><path d="m17 17-5-5-5 5"/><path d="M2 12h20"/></svg>',
  listChecks:
    '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m3 17 2 2 4-4"/><path d="m3 7 2 2 4-4"/><path d="M13 6h8"/><path d="M13 12h8"/><path d="M13 18h8"/></svg>',
  search:
    '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>',
  activity:
    '<svg class="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/></svg>',
  sliders:
    '<svg class="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/></svg>',
  layers:
    '<svg class="h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/></svg>',
  grip:
    '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="18" r="1"/></svg>',
  sun: '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>',
  moon: '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>',
  monitor:
    '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>',
};

const AVATAR_TONES = [
  'fkb-avatar-0',
  'fkb-avatar-1',
  'fkb-avatar-2',
  'fkb-avatar-3',
  'fkb-avatar-4',
];

/** 按稳定标识派生柔和头像色阶 */
export function avatarToneFor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length]!;
}

/** 渲染柔和首字母头像徽章 */
export function renderAvatarMonogram(
  label: string,
  seed: string,
  sizeCls = 'h-6 w-6 text-[11px]',
): string {
  const initial = Array.from((label || seed || '?').trim())[0]?.toUpperCase() ?? '?';
  const tone = avatarToneFor(seed || label);
  return `<span class="flex shrink-0 items-center justify-center rounded-full font-semibold ${sizeCls} ${tone}">${escapeHtml(initial)}</span>`;
}

/** 渲染统一页面头部（全站 8 个页签对齐） */
export function renderPageHeader(opts: {
  title: string;
  subtitle: string;
  actionsHtml?: string;
}): string {
  return `<header class="flex flex-wrap items-center justify-between gap-3">
    <div class="min-w-0">
      <h1 class="text-xl font-semibold tracking-tight text-ink sm:text-2xl">${escapeHtml(opts.title)}</h1>
      <p class="mt-0.5 text-sm text-ink-secondary">${escapeHtml(opts.subtitle)}</p>
    </div>
    ${opts.actionsHtml ? `<div class="flex flex-wrap items-center gap-2">${opts.actionsHtml}</div>` : ''}
  </header>`;
}

/** 渲染统一水平 KPI 脉冲卡 */
export function renderKpiCard(opts: {
  label: string;
  value: string | number;
  valueId?: string;
  subtext?: string;
  iconHtml: string;
  iconToneCls: string;
  hoverBorderCls?: string;
  valueToneCls?: string;
  onClick?: string;
}): string {
  const valIdAttr = opts.valueId ? ` id="${escapeHtml(opts.valueId)}"` : '';
  const valTone = opts.valueToneCls ?? 'text-ink';
  const hoverCls = opts.hoverBorderCls ?? 'hover:border-line-strong';
  const inner = `<div class="min-w-0">
    <div class="truncate text-xs font-medium text-ink-secondary">${escapeHtml(opts.label)}</div>
    <div${valIdAttr} class="mt-0.5 text-2xl font-semibold tracking-tight tabular-nums ${valTone}">${escapeHtml(String(opts.value))}</div>
    ${opts.subtext ? `<div class="mt-0.5 truncate text-[11px] text-ink-muted tabular-nums">${escapeHtml(opts.subtext)}</div>` : ''}
  </div>
  <span class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${opts.iconToneCls}">${opts.iconHtml}</span>`;

  if (opts.onClick) {
    return `<button type="button" onclick="${opts.onClick}" class="${CARD} fkb-card-hover group flex cursor-pointer items-center justify-between gap-3 px-4 py-3.5 text-left ${hoverCls} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25">${inner}</button>`;
  }
  return `<div class="${CARD} flex items-center justify-between gap-3 px-4 py-3.5">${inner}</div>`;
}

/** 渲染统一居中模态弹窗壳层（配合 openPanel / closePanel 与 Escape 关闭） */
export function renderModalShell(opts: {
  id: string;
  title: string;
  subtitle?: string;
  maxWidthCls?: string;
  bodyHtml: string;
}): string {
  const safeId = escapeHtml(opts.id);
  const widthCls = opts.maxWidthCls ?? 'max-w-2xl';
  return `<div id="${safeId}" data-fkb-modal="1" class="fixed inset-0 z-50 hidden items-center justify-center bg-black/45 p-4" style="overscroll-behavior: contain" onclick="if(event.target===this)closePanel('${safeId}')">
    <div class="fkb-modal-card w-full ${widthCls} overflow-hidden rounded-2xl border border-line bg-surface-elevated shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="${safeId}-title">
      <div class="flex items-center justify-between gap-3 border-b border-line-subtle px-6 py-4">
        <div class="min-w-0">
          <h2 id="${safeId}-title" class="text-base font-semibold text-ink">${escapeHtml(opts.title)}</h2>
          ${opts.subtitle ? `<p class="mt-0.5 text-xs text-ink-secondary">${escapeHtml(opts.subtitle)}</p>` : ''}
        </div>
        <button type="button" onclick="closePanel('${safeId}')" aria-label="关闭弹窗" class="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-surface-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25">${ICON.close}</button>
      </div>
      <div class="fkb-scroll-thin max-h-[80vh] overflow-y-auto px-6 py-5">
        ${opts.bodyHtml}
      </div>
    </div>
  </div>`;
}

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
    todo: '待办',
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
    PROPOSAL_APPROVED: { text: '批准提案', cls: 'fkb-badge-ok' },
    PROPOSAL_REJECTED: { text: '拒绝提案', cls: 'fkb-badge-danger' },
    PROPOSAL_AUTO_COMMITTED: { text: '自动归档', cls: 'fkb-badge-neutral' },
    PROPOSAL_QUEUED: { text: '提案入队', cls: 'fkb-badge-warn' },
    DECISION_EXECUTION_UPDATED: { text: '更新决定执行状态', cls: 'fkb-badge-info' },
    ADMIN_L2_DECRYPT: { text: '管理员解密 L2', cls: 'fkb-badge-vault' },
    VAULT_UNLOCKED: { text: '解锁 L2 密钥环', cls: 'fkb-badge-vault' },
    VAULT_UNLOCK_FAILED: { text: 'L2 解锁失败', cls: 'fkb-badge-danger' },
    VAULT_LOCKED: { text: '锁定 L2 密钥环', cls: 'fkb-badge-neutral' },
    L2_READ_ALLOWED: { text: '票据读取 L2', cls: 'fkb-badge-vault' },
    L2_READ_DENIED: { text: 'L2 越权拦截', cls: 'fkb-badge-danger' },
    L2_FUSE_QUARANTINED: { text: 'L2 敏感熔断', cls: 'fkb-badge-vault' },
    L3_BLOCKED: { text: 'L3 强特征拦截', cls: 'fkb-badge-danger' },
    TICKET_REQUEST: { text: '申领 L2 票据', cls: 'fkb-badge-warn' },
    TICKET_REQUESTED: { text: '申领 L2 票据', cls: 'fkb-badge-warn' },
    TICKET_APPROVED: { text: '批准 L2 票据', cls: 'fkb-badge-ok' },
    TICKET_DENIED: { text: '拒绝 L2 票据', cls: 'fkb-badge-danger' },
    TICKET_CONSUME: { text: '票据读取 L2', cls: 'fkb-badge-vault' },
    TICKET_SCOPE_VIOLATION: { text: 'L2 票据越权拦截', cls: 'fkb-badge-danger' },
    BATCH_ROLLBACK: { text: '批次逆序回滚', cls: 'fkb-badge-warn' },
    CAPTURES_COMPACTED: { text: '流水压实归档', cls: 'fkb-badge-neutral' },
    CAPTURE_COMPACTION_BLOCKED: { text: '流水压实阻断', cls: 'fkb-badge-danger' },
    PATROL: { text: '系统巡检', cls: 'fkb-badge-neutral' },
    ADMIN_LOGIN_SUCCESS: { text: '管理面登录', cls: 'fkb-badge-ok' },
    ADMIN_LOGIN_FAILED: { text: '登录验证失败', cls: 'fkb-badge-warn' },
    ADMIN_LOGOUT: { text: '退出登录', cls: 'fkb-badge-neutral' },
    AUTH_CODE_ISSUED: { text: '签发验证码', cls: 'fkb-badge-brand' },
    ACCOUNT_ACTIVATED: { text: '账号完成激活', cls: 'fkb-badge-ok' },
    MFA_BOUND: { text: '绑定个人 MFA', cls: 'fkb-badge-ok' },
    MFA_REBOUND: { text: '更换验证器', cls: 'fkb-badge-brand' },
    MFA_RECOVERED_BY_CODE: { text: '恢复码重绑 MFA', cls: 'fkb-badge-warn' },
    PASSWORD_CHANGED: { text: '修改个人密码', cls: 'fkb-badge-brand' },
    PASSWORD_RESET_COMPLETED: { text: '重置个人密码', cls: 'fkb-badge-warn' },
    EMERGENCY_CODE_ISSUED: { text: '签发应急恢复码', cls: 'fkb-badge-danger' },
    EMERGENCY_RECOVERY_COMPLETED: { text: '应急恢复完成', cls: 'fkb-badge-warn' },
    SESSION_REVOKED: { text: '撤销会话', cls: 'fkb-badge-neutral' },
    TRUSTED_DEVICE_REVOKED: { text: '取消设备信任', cls: 'fkb-badge-neutral' },
    USER_SAVED: { text: '维护成员账号', cls: 'fkb-badge-brand' },
    USER_STATUS_CHANGED: { text: '变更成员状态', cls: 'fkb-badge-warn' },
    ADMIN_BOOTSTRAP_CREATED: { text: '离线创建管理员', cls: 'fkb-badge-danger' },
    DR_CONTROL_CLEANUP: { text: '快照回退清理', cls: 'fkb-badge-danger' },
    DR_ACCOUNT_RECONFIRMED: { text: '回退账号重验', cls: 'fkb-badge-ok' },
  };
  return map[action] ?? { text: action, cls: 'fkb-badge-neutral' };
}

/** 审批异常类型徽章 */
export function exceptionLabel(type: string): { text: string; cls: string } {
  switch (type) {
    case 'SENSITIVITY_FUSE':
      return { text: 'L2 敏感熔断', cls: `${PILL} fkb-badge-vault` };
    case 'CONFLICT':
      return { text: '跨成员冲突', cls: `${PILL} fkb-badge-danger` };
    case 'DESTRUCTIVE':
      return { text: '破坏性变更', cls: `${PILL} fkb-badge-danger` };
    case 'HIGH_IMPORTANCE':
      return { text: '高重要度变更', cls: `${PILL} fkb-badge-warn` };
    case 'DECISION_CONFIRM':
      return { text: '决定待确认', cls: `${PILL} fkb-badge-brand` };
    case 'QUOTA_CIRCUIT_BREAK':
      return { text: '配额熔断', cls: `${PILL} fkb-badge-warn` };
    default:
      return { text: 'Dry-Run 观察', cls: `${PILL} fkb-badge-neutral` };
  }
}

/** 敏感度徽章 */
export function sensitivityBadge(sens: string): string {
  if (sens === 'L2') {
    return `<span class="${PILL} fkb-badge-vault">L2 加密</span>`;
  }
  if (sens === 'L3_POINTER') {
    return `<span class="${PILL} fkb-badge-warn">L3 指针</span>`;
  }
  return `<span class="${PILL} fkb-badge-neutral">L1</span>`;
}

/** 阶段状态徽章 */
export function stageBadge(stage: string): string {
  if (stage === 'archived') {
    return `<span class="${PILL} fkb-badge-ok"><span class="h-1.5 w-1.5 rounded-full bg-ok-dot"></span>${stageLabel(stage)}</span>`;
  }
  if (stage === 'frozen') {
    return `<span class="${PILL} fkb-badge-info"><span class="h-1.5 w-1.5 rounded-full bg-info-dot"></span>${stageLabel(stage)}</span>`;
  }
  return `<span class="${PILL} fkb-badge-neutral">${stageLabel(stage)}</span>`;
}

/** L2 票据状态徽章 */
export function ticketStatusBadge(status: string): string {
  if (status === 'APPROVED') return `<span class="${PILL} fkb-badge-ok">已批准</span>`;
  if (status === 'CONSUMED') return `<span class="${PILL} fkb-badge-neutral">已用尽</span>`;
  if (status === 'DENIED') return `<span class="${PILL} fkb-badge-danger">已拒绝</span>`;
  if (status === 'EXPIRED') return `<span class="${PILL} fkb-badge-neutral">已过期</span>`;
  return `<span class="${PILL} fkb-badge-warn">待审批</span>`;
}

/** 渲染来源客户端徽章（克制配色：常规终端统一静谧中性灰，仅主力/特殊终端微弱区分） */
export function renderClientBadge(clientId: string, clientLabels: Map<string, string>): string {
  const label = clientLabels.get(clientId) ?? (clientId === 'admin-ui' ? '管理控制台' : clientId);
  const lower = `${clientId} ${label}`.toLowerCase();
  let cls = 'fkb-badge-neutral';
  if (lower.includes('agy') || lower.includes('antigravity')) {
    cls = 'fkb-badge-brand';
  } else if (lower.includes('steward') || lower.includes('muse') || lower.includes('管家')) {
    cls = 'fkb-badge-vault';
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
    ? `${CARD} flex flex-wrap items-center justify-between gap-3 px-4 py-2.5`
    : 'flex flex-wrap items-center justify-between gap-3 border-t border-line-subtle bg-surface-subtle/60 px-5 py-2.5';
  return `<div id="pager-${escapeHtml(key)}" data-pager-key="${escapeHtml(key)}" data-default-size="${defaultSize}"${serverAttrs} class="${wrapperClass} tabular-nums">
    <div class="flex flex-wrap items-center gap-2.5 text-xs text-ink-secondary">
      <span id="pager-info-${escapeHtml(key)}"></span>
      <label class="inline-flex items-center gap-1.5 text-ink-muted">
        <span>每页</span>
        <select id="pager-size-${escapeHtml(key)}" onchange="changePageSize('${escapeHtml(key)}', this.value)" class="${SELECT} h-7 py-0 text-xs">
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
export function renderEmptyState(title: string, subtitle?: string, iconHtml?: string): string {
  return `<div class="${CARD} px-6 py-12 text-center">
    ${iconHtml ? `<div class="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-2xl bg-surface-subtle text-ink-muted">${iconHtml}</div>` : ''}
    <div class="text-sm font-medium text-ink">${escapeHtml(title)}</div>
    ${subtitle ? `<p class="mt-1 text-xs text-ink-muted">${escapeHtml(subtitle)}</p>` : ''}
  </div>`;
}

/** 渲染分段占比条 */
export function renderSegmentedBar(
  items: Array<{ label: string; count: number; barColor: string; dotColor: string }>,
  total: number,
): string {
  if (total === 0) {
    return `<div class="rounded-lg bg-surface-subtle py-3 text-center text-xs text-ink-muted">暂无归档数据</div>`;
  }
  return `<div>
    <div class="flex h-2 w-full overflow-hidden rounded-full bg-surface-muted">
      ${items
        .filter((i) => i.count > 0)
        .map((i) => {
          const pct = (i.count / total) * 100;
          return `<div class="${i.barColor} h-full" style="width:${pct.toFixed(1)}%" title="${escapeHtml(i.label)}: ${i.count}"></div>`;
        })
        .join('')}
    </div>
    <div class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-secondary">
      ${items
        .map(
          (i) =>
            `<span class="inline-flex items-center gap-1.5"><span class="h-2 w-2 rounded-full ${i.dotColor}"></span>${escapeHtml(i.label)} <span class="font-mono text-ink-muted tabular-nums">${i.count}</span></span>`,
        )
        .join('')}
    </div>
  </div>`;
}

/** 渲染近 7 日写入趋势柱状图（随当前主题主色与辅助色同步联动） */
export function render7DayChart(points: DailyActivityPoint[]): string {
  const maxTotal = Math.max(1, ...points.map((p) => p.captures + p.entries));
  const midTick = Math.ceil(maxTotal / 2);
  const sumCaptures = points.reduce((acc, p) => acc + p.captures, 0);
  const sumEntries = points.reduce((acc, p) => acc + p.entries, 0);
  return `<div class="relative mt-4 pl-7">
    <div class="pointer-events-none absolute inset-y-5 left-0 flex flex-col justify-between text-[10px] font-mono text-ink-muted tabular-nums">
      <span>${maxTotal}</span>
      <span>${midTick}</span>
      <span>0</span>
    </div>
    <div class="pointer-events-none absolute right-0 top-5 bottom-6 left-7 flex flex-col justify-between">
      <div class="border-t border-dashed border-line-subtle"></div>
      <div class="border-t border-dashed border-line-subtle"></div>
      <div class="border-t border-line"></div>
    </div>
    <div class="relative flex h-36 items-end justify-between gap-2 sm:gap-4">
      ${points
        .map((p) => {
          const total = p.captures + p.entries;
          const capH = p.captures > 0 ? Math.max(10, Math.round((p.captures / maxTotal) * 100)) : 0;
          const entH = p.entries > 0 ? Math.max(10, Math.round((p.entries / maxTotal) * 100)) : 0;
          const isToday = p.label === '今日';
          return `<div class="group flex flex-1 flex-col items-center gap-1.5" title="${escapeHtml(p.date)} · 流水 ${p.captures} 条 · 归档 ${p.entries} 条">
            <span class="h-4 font-mono text-[11px] tabular-nums ${isToday && total > 0 ? 'font-semibold text-ink' : 'text-ink-muted group-hover:text-ink'}">${total > 0 ? total : ''}</span>
            <div class="flex h-24 w-full max-w-11 flex-col justify-end gap-0.5 rounded-lg ${isToday ? 'bg-surface-muted ring-1 ring-inset ring-line' : 'bg-surface-subtle'} p-0.5 transition-colors group-hover:bg-surface-muted">
              ${entH > 0 ? `<div class="w-full rounded-sm bg-brand transition-opacity group-hover:opacity-90" style="height:${entH}%"></div>` : ''}
              ${capH > 0 ? `<div class="w-full rounded-sm bg-chart-secondary transition-opacity group-hover:opacity-90" style="height:${capH}%"></div>` : ''}
            </div>
            <span class="text-[11px] ${isToday ? 'font-semibold text-ink' : 'font-mono text-ink-muted'}">${escapeHtml(p.label)}</span>
          </div>`;
        })
        .join('')}
    </div>
  </div>
  <div class="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle pt-2.5 text-[11px] text-ink-secondary tabular-nums">
    <span class="text-ink-muted">近 7 日合计 <strong class="font-medium text-ink">${sumCaptures + sumEntries}</strong> 条写入</span>
    <div class="flex items-center gap-4">
      <span class="inline-flex items-center gap-1.5"><span class="h-2 w-2 rounded-xs bg-chart-secondary"></span>日常流水 <strong class="font-mono font-medium text-ink">${sumCaptures}</strong></span>
      <span class="inline-flex items-center gap-1.5"><span class="h-2 w-2 rounded-xs bg-brand"></span>正式归档 <strong class="font-mono font-medium text-ink">${sumEntries}</strong></span>
    </div>
  </div>`;
}

/** 对已转义的单行文本应用安全行内排版（仅行内代码与加粗） */
function formatInlineEscapedMarkdown(escapedText: string): string {
  return escapedText
    .replace(
      /`([^`]+)`/g,
      '<code class="rounded bg-surface-muted px-1 py-0.5 font-mono text-[11px] text-ink">$1</code>',
    )
    .replace(/\*\*([^*]+)\*\*/g, '<strong class="font-semibold text-ink">$1</strong>');
}

/** 确定性、XSS 安全的轻量 Markdown 渲染器（供知识条目正文阅读区使用） */
export function renderFormattedMarkdown(raw: string): string {
  const normalized = (raw || '').replace(/\r\n/g, '\n');
  if (!normalized.trim()) {
    return '<p class="text-xs text-ink-muted">（无正文）</p>';
  }
  const lines = normalized.split('\n');
  const blocks: string[] = [];
  let inCode = false;
  let codeLines: string[] = [];

  const flushCode = () => {
    if (!codeLines.length && !inCode) return;
    blocks.push(
      `<pre class="fkb-code-block overflow-x-auto rounded-lg p-3 font-mono text-[11.5px] leading-relaxed fkb-scroll-thin">${escapeHtml(codeLines.join('\n'))}</pre>`,
    );
    codeLines = [];
  };

  for (const rawLine of lines) {
    if (rawLine.trim().startsWith('```')) {
      if (inCode) {
        flushCode();
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(rawLine);
      continue;
    }

    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const cls =
        level === 1
          ? 'text-sm font-semibold text-ink pt-1'
          : level === 2
            ? 'text-[13px] font-semibold text-ink pt-0.5'
            : 'text-xs font-semibold text-ink';
      blocks.push(`<h4 class="${cls}">${formatInlineEscapedMarkdown(escapeHtml(headingMatch[2]!))}</h4>`);
      continue;
    }

    const checkMatch = trimmed.match(/^[-*]\s+\[([ xX])\]\s*(.*)$/);
    if (checkMatch) {
      const checked = checkMatch[1]!.toLowerCase() === 'x';
      blocks.push(
        `<div class="flex items-start gap-2 text-xs leading-relaxed ${checked ? 'text-ink-muted line-through' : 'text-ink-secondary'}">
          <span class="mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded ${checked ? 'bg-ok-dot text-white' : 'border border-line-strong bg-surface'}">${checked ? '<svg class="h-2.5 w-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>' : ''}</span>
          <span class="min-w-0 flex-1 break-words">${formatInlineEscapedMarkdown(escapeHtml(checkMatch[2] ?? ''))}</span>
        </div>`,
      );
      continue;
    }

    const quoteMatch = trimmed.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      blocks.push(
        `<blockquote class="border-l-2 border-line-strong pl-3 text-xs leading-relaxed text-ink-secondary break-words">${formatInlineEscapedMarkdown(escapeHtml(quoteMatch[1]!))}</blockquote>`,
      );
      continue;
    }

    const ulMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (ulMatch) {
      blocks.push(
        `<div class="flex items-start gap-2 text-xs leading-relaxed text-ink-secondary">
          <span class="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-ink-muted"></span>
          <span class="min-w-0 flex-1 break-words">${formatInlineEscapedMarkdown(escapeHtml(ulMatch[1]!))}</span>
        </div>`,
      );
      continue;
    }

    const olMatch = trimmed.match(/^(\d+)\.\s+(.+)$/);
    if (olMatch) {
      blocks.push(
        `<div class="flex items-start gap-2 text-xs leading-relaxed text-ink-secondary">
          <span class="shrink-0 font-mono text-[11px] font-medium text-ink-muted tabular-nums">${escapeHtml(olMatch[1]!)}.</span>
          <span class="min-w-0 flex-1 break-words">${formatInlineEscapedMarkdown(escapeHtml(olMatch[2]!))}</span>
        </div>`,
      );
      continue;
    }

    blocks.push(
      `<p class="text-xs leading-relaxed text-ink-secondary break-words">${formatInlineEscapedMarkdown(escapeHtml(trimmed))}</p>`,
    );
  }

  if (inCode) flushCode();
  return `<div class="space-y-1.5">${blocks.join('')}</div>`;
}

/** 渲染 L3 指针卡、目标与待办条目的结构化扩展信息 */
export function renderEntryExtCard(
  e: EntryMetaRow,
  visibleProjectTitles?: Record<string, string>,
): string {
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
    return `<div class="fkb-callout-warn rounded-xl p-3.5 text-xs">
      <div class="mb-2 flex items-center justify-between gap-2">
        <span class="font-semibold">L3 高危指针卡（原文仅存外部密码库）</span>
        ${expiresAt ? `<span class="font-mono opacity-85">到期日：${escapeHtml(expiresAt)}</span>` : ''}
      </div>
      <dl class="grid gap-1.5 sm:grid-cols-2">
        ${assetName ? `<div><dt class="inline opacity-75">资产名称：</dt><dd class="inline font-medium">${escapeHtml(assetName)}</dd></div>` : ''}
        ${holder ? `<div><dt class="inline opacity-75">持有人：</dt><dd class="inline">${escapeHtml(holder)}</dd></div>` : ''}
        ${hint ? `<div class="sm:col-span-2"><dt class="inline opacity-75">脱敏提示：</dt><dd class="inline font-mono">${escapeHtml(hint)}</dd></div>` : ''}
        ${pointer ? `<div class="sm:col-span-2"><dt class="inline opacity-75">存放路径：</dt><dd class="inline font-medium">${escapeHtml(pointer)}</dd></div>` : ''}
      </dl>
    </div>`;
  }

  if (e.type === 'goal') {
    const status = typeof ext['status'] === 'string' ? ext['status'] : '';
    const horizon = typeof ext['horizon'] === 'string' ? ext['horizon'] : '';
    const reviewAt = typeof ext['review_at'] === 'string' ? ext['review_at'] : '';
    const progress = typeof ext['progress_summary'] === 'string' ? ext['progress_summary'] : '';
    return `<div class="rounded-xl border border-line-subtle bg-surface-subtle p-3.5 text-xs">
      <div class="flex flex-wrap items-center gap-3 text-ink-secondary">
        ${status ? `<span>状态：<strong class="text-ink">${escapeHtml(status)}</strong></span>` : ''}
        ${horizon ? `<span>周期：<strong class="text-ink">${escapeHtml(horizon)}</strong></span>` : ''}
        ${reviewAt ? `<span>复盘时间：<span class="font-mono">${escapeHtml(formatTime(reviewAt))}</span></span>` : ''}
      </div>
      ${progress ? `<p class="mt-1.5 text-ink-secondary">进展：${escapeHtml(progress)}</p>` : ''}
    </div>`;
  }

  if (e.type === 'todo' && e.sensitivity === 'L1') {
    const status = typeof ext['status'] === 'string' ? ext['status'] : '';
    const quadrant = typeof ext['quadrant'] === 'string' ? ext['quadrant'] : '';
    const priority = typeof ext['priority'] === 'string' ? ext['priority'] : 'medium';
    const rawProjectId = typeof ext['project_id'] === 'string' ? ext['project_id'] : '';
    const projectTitle =
      rawProjectId && visibleProjectTitles ? visibleProjectTitles[rawProjectId] : undefined;
    const assignee = typeof ext['assignee_id'] === 'string' ? ext['assignee_id'] : '';
    const dueAt = typeof ext['due_at'] === 'string' ? ext['due_at'] : '';
    const scheduledAt = typeof ext['scheduled_at'] === 'string' ? ext['scheduled_at'] : '';
    const completedAt = typeof ext['completed_at'] === 'string' ? ext['completed_at'] : '';
    const blockedReason = typeof ext['blocked_reason'] === 'string' ? ext['blocked_reason'] : '';
    return `<div class="rounded-xl border border-brand-line bg-brand-soft/60 p-3.5 text-xs">
      <div class="flex flex-wrap items-center gap-3 text-ink-secondary">
        ${status ? `<span>状态：<strong class="text-ink">${escapeHtml(status)}</strong></span>` : ''}
        ${quadrant ? `<span>象限：<strong class="text-ink">${escapeHtml(quadrant.toUpperCase())}</strong></span>` : ''}
        <span>优先级：<strong class="text-ink">${escapeHtml(priority)}</strong></span>
        ${projectTitle ? `<span>主项目：<strong class="text-ink">${escapeHtml(projectTitle)}</strong></span>` : ''}
        ${assignee ? `<span>负责人：<span class="font-mono text-ink">${escapeHtml(assignee)}</span></span>` : ''}
        ${scheduledAt ? `<span>计划：<span class="font-mono">${escapeHtml(formatTime(scheduledAt))}</span></span>` : ''}
        ${dueAt ? `<span>截止：<span class="font-mono">${escapeHtml(formatTime(dueAt))}</span></span>` : ''}
        ${completedAt ? `<span>完成：<span class="font-mono">${escapeHtml(formatTime(completedAt))}</span></span>` : ''}
      </div>
      ${blockedReason ? `<p class="fkb-text-warn mt-1.5">阻塞：${escapeHtml(blockedReason)}</p>` : ''}
    </div>`;
  }

  return '';
}
