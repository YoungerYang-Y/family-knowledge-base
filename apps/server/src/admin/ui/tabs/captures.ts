import type { CaptureRecentRow } from '@fkb/storage';
import { escapeHtml, formatTime, shortId } from '../../helpers.js';
import type { AdminDashboardViewModel } from '../../types.js';
import {
  audienceLabel,
  BTN_DARK,
  BTN_GHOST,
  CARD,
  ICON,
  INPUT,
  INPUT_SM,
  PILL,
  renderClientBadge,
  renderEmptyState,
  renderModalShell,
  renderPageHeader,
  renderPaginationBar,
  SELECT,
  SELECT_MD,
  TEXTAREA,
} from '../tokens.js';

/** 渲染单页日常流水列表项 HTML（供首屏 SSR 与 /partials/captures 局部刷新共用） */
export function renderCaptureItemsHtml(
  captures: readonly CaptureRecentRow[],
  clientLabels: Map<string, string>,
  visibleProjects: ReadonlyArray<{ id: string; title: string; domain: string; audience: string }> = [],
): string {
  return captures
    .map((cap) => {
      const accentCls = cap.consolidated ? '' : 'border-l-[3px] border-l-brand';
      const scopedProjects = visibleProjects.filter(
        (p) => p.domain === cap.domain && p.audience === cap.audience,
      );
      return `<div class="capture-item fkb-card fkb-card-hover group rounded-xl p-4 sm:p-5 ${accentCls}" data-state="${cap.consolidated ? 'done' : 'pending'}" data-aud="${escapeHtml(cap.audience)}" data-dom="${escapeHtml(cap.domain)}" data-client="${escapeHtml(cap.client_id)}">
        <div class="flex items-start justify-between gap-2.5">
          <div class="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
            ${renderClientBadge(cap.client_id, clientLabels)}
            <span class="${PILL} fkb-badge-neutral">${escapeHtml(audienceLabel(cap.audience))} · ${escapeHtml(cap.domain)}</span>
            <span class="${PILL} fkb-badge-neutral">${cap.kind === 'event' ? '事件' : '笔记'}</span>
          </div>
          <div class="shrink-0">
            ${
              cap.consolidated
                ? `<span class="${PILL} fkb-badge-ok"><span class="h-1.5 w-1.5 rounded-full bg-ok-dot"></span>已整理</span>`
                : `<button type="button" onclick="togglePanel('promote-box-${escapeHtml(cap.id)}')" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">转归档</button>`
            }
          </div>
        </div>

        <p class="mt-2.5 text-sm leading-relaxed text-ink break-words">${escapeHtml(cap.content_l1)}</p>

        <div class="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle pt-2.5 text-[11px] text-ink-muted tabular-nums">
          <span class="font-mono" title="${escapeHtml(cap.id)}">#${escapeHtml(shortId(cap.id))}</span>
          <span class="font-mono">${escapeHtml(formatTime(cap.recorded_at))}</span>
        </div>

        ${
          !cap.consolidated
            ? `<form id="promote-box-${escapeHtml(cap.id)}" method="post" action="/captures/${encodeURIComponent(cap.id)}/promote?tab=captures" data-knowledge-ajax="captures" class="mt-3 hidden space-y-2.5 rounded-xl border border-line-subtle bg-surface-subtle p-3.5">
                <div class="text-xs font-semibold text-ink">整理并归档为正式条目</div>
                <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <input name="stub_title" placeholder="归档标题（可选，默认截断正文）" class="${INPUT_SM} w-full sm:col-span-2" />
                  <select name="type" onchange="toggleCapturePromoteType(this)" class="${SELECT} w-full">
                    <option value="fact">事实 (fact)</option>
                    <option value="todo">待办 (todo)</option>
                    <option value="preference">偏好 (preference)</option>
                    <option value="decision">决策 (decision)</option>
                    <option value="procedure">流程 (procedure)</option>
                    <option value="ledger">台账 (ledger)</option>
                    <option value="entity">实体 (entity)</option>
                  </select>
                  <input name="tags" placeholder="主题标签，逗号分隔" class="${INPUT_SM} w-full" />
                  <div data-promote-todo-fields class="hidden grid grid-cols-1 gap-2 sm:col-span-2 sm:grid-cols-3">
                    <select name="todo_status" class="${SELECT} w-full" title="转为待办时的初始状态">
                      <option value="todo">状态：待办 (Todo)</option>
                      <option value="backlog">状态：待规划 (Backlog)</option>
                      <option value="doing">状态：进行中 (Doing)</option>
                    </select>
                    <select name="todo_quadrant" class="${SELECT} w-full" title="转为待办时的四象限">
                      <option value="q2">Q2 重要不紧急</option>
                      <option value="q1">Q1 重要紧急</option>
                      <option value="q3">Q3 紧急不重要</option>
                      <option value="q4">Q4 不重要不紧急</option>
                    </select>
                    <select name="project_id" class="${SELECT} w-full" title="关联同空间同领域主项目">
                      <option value="">不关联主项目</option>
                      ${scopedProjects
                        .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.title)}</option>`)
                        .join('')}
                    </select>
                  </div>
                </div>
                <div class="flex justify-end gap-2 pt-1">
                  <button type="button" onclick="togglePanel('promote-box-${escapeHtml(cap.id)}')" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">取消</button>
                  <button type="submit" class="${BTN_DARK} h-7 px-3 py-0 text-xs">提交归档</button>
                </div>
              </form>`
            : ''
        }
      </div>`;
    })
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

  const quickCaptureFormHtml = `<form method="post" action="/captures?tab=captures" data-knowledge-ajax="captures" class="space-y-4">
    <div class="space-y-1.5">
      <label class="block text-xs font-medium text-ink-secondary">流水内容 *</label>
      <textarea name="content" rows="4" placeholder="用 1-3 句客观记录事实、物品位置或偏好微调（切勿输入密码、银行卡或证件全号）…" required class="${TEXTAREA}"></textarea>
    </div>
    <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <div class="space-y-1.5">
        <label class="block text-xs font-medium text-ink-secondary">空间</label>
        <select name="audience" class="${SELECT_MD}">
          <option value="family">家庭共享 (family)</option>
          <option value="private">个人私有 (private)</option>
          <option value="workspace">工作区 (workspace)</option>
        </select>
      </div>
      <div class="space-y-1.5">
        <label class="block text-xs font-medium text-ink-secondary">领域 *</label>
        <input name="domain" list="fkb-domains-list" value="home" placeholder="如 home / coding" required class="${INPUT}" />
      </div>
      <div class="space-y-1.5">
        <label class="block text-xs font-medium text-ink-secondary">记录类型</label>
        <select name="kind" class="${SELECT_MD}">
          <option value="note">笔记 / 偏好 (note)</option>
          <option value="event">动作事件 (event)</option>
        </select>
      </div>
    </div>
    <div class="flex justify-end gap-2 border-t border-line-subtle pt-4">
      <button type="button" onclick="closePanel('quick-capture-box')" class="${BTN_GHOST}">取消</button>
      <button type="submit" class="${BTN_DARK}">保存流水</button>
    </div>
  </form>`;

  return `<section class="panel fkb-panel-enter space-y-6 ${vm.activeTab === 'captures' ? '' : 'hidden'}" data-panel="captures">
    ${renderPageHeader({
      title: '日常流水',
      subtitle: '来自各 AI 客户端与手动记下的碎片事实，可随时整理为正式条目或待办卡片。',
      actionsHtml: `<button type="button" onclick="openPanel('quick-capture-box')" class="${BTN_DARK} py-2 text-xs sm:text-sm">${ICON.plus}<span>记录流水</span></button>`,
    })}

    <div class="${CARD} p-4 space-y-3">
      <div class="flex flex-wrap items-center gap-2.5">
        <div class="relative min-w-[220px] flex-1">
          <span class="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-muted">${ICON.search}</span>
          <input id="capture-kw-filter" value="${escapeHtml(f.q)}" placeholder="搜索流水正文、领域或来源…" oninput="scheduleFilterCaptures()" class="${INPUT_SM} w-full pl-8" />
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <select id="capture-client-filter" onchange="filterCaptures()" aria-label="按来源筛选" class="${SELECT}">
            <option value="">全部来源</option>
            ${captureClients
              .map(
                (cid) =>
                  `<option value="${escapeHtml(cid)}"${f.client === cid ? ' selected' : ''}>${escapeHtml(clientLabels.get(cid) ?? cid)}</option>`,
              )
              .join('')}
          </select>
          <select id="capture-dom-filter" onchange="filterCaptures()" aria-label="按领域筛选" class="${SELECT}">
            <option value="">全部领域</option>
            ${captureDomains.map((d) => `<option value="${escapeHtml(d)}"${f.domain === d ? ' selected' : ''}>${escapeHtml(d)}</option>`).join('')}
          </select>
          <select id="capture-aud-filter" onchange="filterCaptures()" aria-label="按空间筛选" class="${SELECT}">
            <option value="">全部空间</option>
            <option value="family"${f.audience === 'family' ? ' selected' : ''}>家庭共享</option>
            <option value="private"${f.audience === 'private' ? ' selected' : ''}>个人私有</option>
            <option value="workspace"${f.audience === 'workspace' ? ' selected' : ''}>工作区</option>
          </select>
          <select id="capture-state-filter" onchange="filterCaptures()" aria-label="按整理状态筛选" class="${SELECT}">
            <option value="">全部状态</option>
            <option value="pending"${f.state === 'pending' ? ' selected' : ''}>待整理 (${vm.stats.unconsolidatedCaptures})</option>
            <option value="done"${f.state === 'done' ? ' selected' : ''}>已整理 (${vm.stats.consolidatedCaptures})</option>
          </select>
        </div>
      </div>
      <div class="flex items-center justify-between border-t border-line-subtle pt-2.5 text-xs text-ink-muted tabular-nums">
        <span id="capture-count-label">${escapeHtml(initialCountLabel)}</span>
        <button type="button" id="capture-reset-btn" onclick="resetCaptureFilters()" class="${filterDirty ? '' : 'hidden '}h-7 cursor-pointer rounded-lg px-2 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-subtle hover:text-ink"><span class="inline-flex items-center gap-1">${ICON.rotateCcw}<span>重置筛选</span></span></button>
      </div>
    </div>

    ${
      vm.stats.totalCaptures === 0
        ? renderEmptyState('还没有任何日常流水记录', '点击右上角「记录流水」或通过 AI 客户端快速记下碎片事实。', ICON.stream)
        : `<div id="captures-list" class="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
            ${renderCaptureItemsHtml(vm.captures, clientLabels, vm.todoBoard.projects)}
          </div>
          <div id="captures-empty-filter" class="${vm.captures.length === 0 ? '' : 'hidden '}${CARD} py-12 text-center text-xs text-ink-muted">没有符合筛选条件的日常流水。</div>
          ${renderPaginationBar({ key: 'captures', defaultSize: 12, sizeOptions: [12, 25, 50, 100], cardWrap: true, serverMeta: vm.capturesPageMeta })}`
    }

    ${renderModalShell({
      id: 'quick-capture-box',
      title: '新增一条流水',
      subtitle: '自动受 L3 硬拦截与 L2 熔断保护。',
      maxWidthCls: 'max-w-xl',
      bodyHtml: quickCaptureFormHtml,
    })}
  </section>`;
}
