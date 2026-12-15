import type { CaptureRecentRow } from '@fkb/storage';
import { escapeHtml, formatTime } from '../../helpers.js';
import type { AdminDashboardViewModel } from '../../types.js';
import {
  audienceLabel,
  BTN_DARK,
  BTN_GHOST,
  CARD,
  ICON,
  INPUT,
  PILL,
  renderClientBadge,
  renderPaginationBar,
  SELECT,
} from '../tokens.js';

/** 渲染单页日常流水列表项 HTML（供首屏 SSR 与 /partials/captures 局部刷新共用） */
export function renderCaptureItemsHtml(
  captures: readonly CaptureRecentRow[],
  clientLabels: Map<string, string>,
): string {
  return captures
    .map(
      (cap) => `<div class="capture-item px-5 py-4 transition hover:bg-slate-50/60" data-state="${cap.consolidated ? 'done' : 'pending'}" data-aud="${escapeHtml(cap.audience)}" data-dom="${escapeHtml(cap.domain)}" data-client="${escapeHtml(cap.client_id)}">
        <div class="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <div class="min-w-0 flex-1 space-y-1.5">
            <p class="text-sm leading-relaxed text-slate-800 break-words">${escapeHtml(cap.content_l1)}</p>
            <div class="flex flex-wrap items-center gap-2 text-xs text-slate-400">
              ${renderClientBadge(cap.client_id, clientLabels)}
              <span>${escapeHtml(audienceLabel(cap.audience))} · ${escapeHtml(cap.domain)}</span>
              <span>·</span>
              <span>${cap.kind === 'event' ? '事件' : '笔记'}</span>
              <span>·</span>
              <span class="font-mono" title="${escapeHtml(cap.id)}">${escapeHtml(formatTime(cap.recorded_at))}</span>
            </div>
          </div>
          <div class="shrink-0">
            ${
              cap.consolidated
                ? `<span class="${PILL} bg-emerald-50 text-emerald-700">已整理</span>`
                : `<button type="button" onclick="togglePanel('promote-box-${escapeHtml(cap.id)}')" class="${BTN_GHOST} py-1 text-xs">转归档</button>`
            }
          </div>
        </div>
        ${
          !cap.consolidated
            ? `<form id="promote-box-${escapeHtml(cap.id)}" method="post" action="/captures/${encodeURIComponent(cap.id)}/promote?tab=captures" class="mt-3 hidden flex-wrap items-center gap-2 rounded-xl border border-slate-200/80 bg-slate-50 p-3">
                <input name="stub_title" placeholder="归档标题（可选，默认截断正文）" class="${INPUT} !w-52 flex-1 py-1.5 text-xs" />
                <select name="type" class="${SELECT}">
                  <option value="fact">事实</option>
                  <option value="preference">偏好</option>
                  <option value="decision">决策</option>
                  <option value="procedure">流程</option>
                  <option value="ledger">台账</option>
                  <option value="entity">实体</option>
                </select>
                <input name="tags" placeholder="主题标签，逗号分隔" class="${INPUT} !w-40 py-1.5 text-xs" />
                <button type="submit" class="${BTN_DARK} py-1.5 text-xs">提交归档</button>
                <button type="button" onclick="togglePanel('promote-box-${escapeHtml(cap.id)}')" class="${BTN_GHOST} py-1 text-xs">取消</button>
              </form>`
            : ''
        }
      </div>`,
    )
    .join('');
}

/** 渲染「日常流水」页签 */
export function renderCapturesTab(
  vm: AdminDashboardViewModel,
  clientLabels: Map<string, string>,
): string {
  const captureDomains = vm.captureDomains;
  const captureClients = vm.captureClients;
  const f = vm.captureFilters;
  const filterDirty = Boolean(f.q || f.client || f.domain || f.audience || f.state);
  const initialCountLabel = `显示 ${vm.captures.length} / ${vm.stats.totalCaptures} 条`;

  return `<section class="panel space-y-5 ${vm.activeTab === 'captures' ? '' : 'hidden'}" data-panel="captures">
    <header class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 class="text-xl font-semibold tracking-tight text-slate-900">日常流水</h1>
        <p class="mt-1 text-sm text-slate-500">来自各 AI 客户端与手动记下的碎片事实，可随时整理为正式条目。</p>
      </div>
      <button type="button" onclick="togglePanel('quick-capture-box')" class="${BTN_DARK}">${ICON.plus} 记录流水</button>
    </header>

    <div id="quick-capture-box" class="${CARD} hidden p-5">
      <div class="mb-3 flex items-center justify-between">
        <h2 class="text-sm font-semibold text-slate-900">新增一条流水</h2>
        <span class="text-xs text-slate-400">自动受 L3 硬拦截与 L2 熔断保护</span>
      </div>
      <form method="post" action="/captures?tab=captures" class="space-y-3">
        <textarea name="content" rows="2" placeholder="用 1-3 句客观记录事实、物品位置或偏好微调（切勿输入密码、银行卡或证件全号）..." required class="${INPUT}"></textarea>
        <div class="flex flex-wrap items-center gap-2.5">
          <select name="audience" class="${SELECT} py-2 text-sm">
            <option value="family">家庭共享 (family)</option>
            <option value="private">个人私有 (private)</option>
            <option value="workspace">工作区 (workspace)</option>
          </select>
          <input name="domain" list="fkb-domains-list" value="home" placeholder="领域，如 home / coding" required class="${INPUT} !w-36" />
          <select name="kind" class="${SELECT} py-2 text-sm">
            <option value="note">笔记 / 偏好 (note)</option>
            <option value="event">动作事件 (event)</option>
          </select>
          <div class="ml-auto flex items-center gap-2">
            <button type="button" onclick="togglePanel('quick-capture-box')" class="${BTN_GHOST}">取消</button>
            <button type="submit" class="${BTN_DARK}">保存流水</button>
          </div>
        </div>
      </form>
    </div>

    <div class="${CARD} overflow-hidden">
      <div class="space-y-2.5 border-b border-slate-100 px-5 py-3.5">
        <div class="flex flex-wrap items-center gap-2">
          <input id="capture-kw-filter" value="${escapeHtml(f.q)}" placeholder="搜索流水正文、领域或来源..." oninput="scheduleFilterCaptures()" class="${INPUT} !w-56 flex-1 py-1.5 text-xs" />
          <select id="capture-client-filter" onchange="filterCaptures()" class="${SELECT}">
            <option value="">全部来源</option>
            ${captureClients
              .map(
                (cid) =>
                  `<option value="${escapeHtml(cid)}"${f.client === cid ? ' selected' : ''}>${escapeHtml(clientLabels.get(cid) ?? cid)}</option>`,
              )
              .join('')}
          </select>
          <select id="capture-dom-filter" onchange="filterCaptures()" class="${SELECT}">
            <option value="">全部领域</option>
            ${captureDomains.map((d) => `<option value="${escapeHtml(d)}"${f.domain === d ? ' selected' : ''}>${escapeHtml(d)}</option>`).join('')}
          </select>
          <select id="capture-aud-filter" onchange="filterCaptures()" class="${SELECT}">
            <option value="">全部空间</option>
            <option value="family"${f.audience === 'family' ? ' selected' : ''}>家庭共享</option>
            <option value="private"${f.audience === 'private' ? ' selected' : ''}>个人私有</option>
            <option value="workspace"${f.audience === 'workspace' ? ' selected' : ''}>工作区</option>
          </select>
          <select id="capture-state-filter" onchange="filterCaptures()" class="${SELECT}">
            <option value="">全部状态</option>
            <option value="pending"${f.state === 'pending' ? ' selected' : ''}>待整理 (${vm.stats.unconsolidatedCaptures})</option>
            <option value="done"${f.state === 'done' ? ' selected' : ''}>已整理 (${vm.stats.consolidatedCaptures})</option>
          </select>
        </div>
        <div class="flex items-center justify-between text-[11px] text-slate-400">
          <span id="capture-count-label">${escapeHtml(initialCountLabel)}</span>
          <button type="button" id="capture-reset-btn" onclick="resetCaptureFilters()" class="${filterDirty ? '' : 'hidden '}cursor-pointer font-medium text-indigo-600 hover:text-indigo-800">清空筛选</button>
        </div>
      </div>
      ${
        vm.stats.totalCaptures === 0
          ? `<div class="py-14 text-center text-sm text-slate-400">还没有任何日常流水记录。</div>`
          : `<div id="captures-list" class="divide-y divide-slate-100">
              ${renderCaptureItemsHtml(vm.captures, clientLabels)}
            </div>
            <div id="captures-empty-filter" class="${vm.captures.length === 0 ? '' : 'hidden '}py-12 text-center text-xs text-slate-400">没有符合筛选条件的日常流水。</div>
            ${renderPaginationBar({ key: 'captures', defaultSize: 12, sizeOptions: [12, 25, 50, 100], serverMeta: vm.capturesPageMeta })}`
      }
    </div>
  </section>`;
}
