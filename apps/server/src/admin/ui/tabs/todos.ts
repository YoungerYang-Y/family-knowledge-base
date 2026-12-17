import { escapeHtml } from '../../helpers.js';
import type { TodoBoardState } from '../../todos.js';
import type { AdminDashboardViewModel } from '../../types.js';
import {
  BTN_DARK,
  BTN_GHOST,
  CARD,
  ICON,
  INPUT_SM,
  PILL,
  renderKpiCard,
  renderPageHeader,
  SELECT,
} from '../tokens.js';
import {
  priorityBadge,
  QUADRANT_CELLS,
  quadrantBadge,
  renderTodoCard,
  renderTodoOverlaysHtml,
  STATUS_COLUMNS,
  todoStatusLabel,
} from './todo-cards.js';

export { priorityBadge, quadrantBadge, todoStatusLabel };

function renderGroupPager(
  groupKey: 'main' | 'canceled' | 'frozen',
  meta: TodoBoardState['mainMeta'],
): string {
  if (meta.totalPages <= 1 && meta.matchedCount === 0) return '';
  const info = `当前匹配 ${meta.matchedCount} 条 · 第 ${meta.page} / ${meta.totalPages} 页`;
  const prevBtn =
    meta.page > 1
      ? `<button type="button" onclick="goTodoGroupPage('${groupKey}', ${meta.page - 1})" class="${BTN_GHOST} h-7 px-2.5 text-xs">上一页</button>`
      : '';
  const nextBtn =
    meta.page < meta.totalPages
      ? `<button type="button" onclick="goTodoGroupPage('${groupKey}', ${meta.page + 1})" class="${BTN_GHOST} h-7 px-2.5 text-xs">下一页</button>`
      : '';
  return `<div class="${CARD} flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs text-ink-secondary tabular-nums" data-todo-pager="${groupKey}" data-page="${meta.page}" data-total-pages="${meta.totalPages}" data-matched="${meta.matchedCount}">
    <span>${escapeHtml(info)}</span>
    <div class="flex items-center gap-1.5">${prevBtn}${nextBtn}</div>
  </div>`;
}

/** 渲染待办主视图 + 历史分组主体 HTML（供首屏 SSR 与 GET /partials/todos 局部刷新共用） */
export function renderTodoBoardBodyHtml(board: TodoBoardState): string {
  if (!board.sessionBound) {
    return `<div class="${CARD} px-6 py-12 text-center">
      <div class="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-surface-subtle text-ink-muted">${ICON.kanban}</div>
      <div class="mt-3 text-sm font-semibold text-ink">请先登录用户会话</div>
      <p class="mt-1 text-xs text-ink-secondary">待办看板严格绑定登录身份执行空间隔离，登录后即可查看、新建与流转待办。</p>
      <a href="/login" class="${BTN_DARK} mt-4 inline-flex">前往登录会话</a>
    </div>`;
  }

  let mainHtml: string;
  if (board.filters.view === 'quadrant') {
    mainHtml = `<div class="grid grid-cols-1 gap-5 lg:grid-cols-2" data-todo-view="quadrant">
      ${QUADRANT_CELLS.map((cell) => {
        const items = board.mainItems.filter((c) => c.quadrant === cell.key);
        return `<section class="flex flex-col overflow-hidden rounded-2xl ${cell.shell}" data-quadrant-cell="${cell.key}">
          <div class="flex items-center justify-between gap-2 px-4 py-3 ${cell.headerBg}">
            <div class="flex items-center gap-2.5">
              <span class="h-2.5 w-2.5 rounded-full ${cell.dot}"></span>
              <div>
                <h3 class="text-[13px] font-semibold text-ink">${cell.code} · ${cell.label}</h3>
                <p class="text-[11px] text-ink-secondary">${cell.sub}</p>
              </div>
            </div>
            <div class="flex items-center gap-1.5">
              <span class="${PILL} bg-surface text-ink ring-1 ring-inset ring-line tabular-nums">${items.length}</span>
              <button type="button" onclick="openQuickTodoModal({ quadrant: '${cell.key}' })" aria-label="在 ${cell.code} 新建待办" title="在 ${cell.code} 新建待办" class="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-ink-secondary transition-colors hover:bg-surface hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25">${ICON.plus}</button>
            </div>
          </div>
          <div class="grid flex-1 grid-cols-1 gap-3.5 p-4 2xl:grid-cols-2 content-start">
            ${
              items.length
                ? items.map((c) => renderTodoCard(c, board, 'quadrant')).join('')
                : '<div class="col-span-full flex flex-col items-center justify-center rounded-xl border border-dashed border-line bg-surface/50 py-8 text-center text-xs text-ink-muted">当前象限暂无待办</div>'
            }
          </div>
        </section>`;
      }).join('')}
    </div>`;
  } else {
    mainHtml = `<div class="grid grid-cols-1 items-start gap-4 md:grid-cols-2 2xl:grid-cols-4" data-todo-view="status">
      ${STATUS_COLUMNS.map((col) => {
        const items = board.mainItems.filter((c) => c.status === col.key);
        return `<section class="flex flex-col overflow-hidden rounded-2xl border border-line bg-surface-subtle" data-status-col="${col.key}">
          <div class="h-1 w-full ${col.bar}"></div>
          <div class="flex items-center justify-between gap-2 px-3.5 pt-3 pb-2.5">
            <div class="flex items-center gap-2">
              <span class="h-2 w-2 rounded-full ${col.dot}"></span>
              <h3 class="text-[13px] font-semibold text-ink">${col.label}</h3>
              <span class="text-[11px] font-medium text-ink-muted">${col.en}</span>
            </div>
            <div class="flex items-center gap-1">
              <span class="${PILL} ${col.badge} tabular-nums">${items.length}</span>
              <button type="button" onclick="openQuickTodoModal({ status: '${col.key}' })" aria-label="在 ${col.label} 新建待办" title="在 ${col.label} 新建待办" class="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-ink-muted transition-colors hover:bg-surface hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25">${ICON.plus}</button>
            </div>
          </div>
          <div class="space-y-2.5 px-2.5 pb-3">
            ${
              items.length
                ? items.map((c) => renderTodoCard(c, board, 'status')).join('')
                : '<div class="rounded-xl border border-dashed border-line bg-surface/40 py-8 text-center text-xs text-ink-muted">暂无卡片</div>'
            }
          </div>
        </section>`;
      }).join('')}
    </div>`;
  }

  const canceledSection = board.filters.showCanceled
    ? `<section class="${CARD} p-4 space-y-3" data-todo-history-group="canceled">
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-2">
            <span class="h-2 w-2 rounded-full bg-ink-muted"></span>
            <h3 class="text-sm font-semibold text-ink">已取消（未冷冻）</h3>
          </div>
          <span class="${PILL} fkb-badge-neutral tabular-nums">${board.canceledMeta.matchedCount}</span>
        </div>
        <div class="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          ${board.canceledItems.length ? board.canceledItems.map((c) => renderTodoCard(c, board, 'history')).join('') : '<div class="col-span-full py-6 text-center text-xs text-ink-muted">暂无符合条件的已取消待办</div>'}
        </div>
        ${renderGroupPager('canceled', board.canceledMeta)}
      </section>`
    : '';

  const frozenSection = board.filters.showFrozen
    ? `<section class="${CARD} p-4 space-y-3" data-todo-history-group="frozen">
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-2">
            <span class="fkb-text-info">${ICON.snowflake}</span>
            <h3 class="text-sm font-semibold text-ink">已冷冻（含冷冻的完成项与取消项）</h3>
          </div>
          <span class="${PILL} fkb-badge-info tabular-nums">${board.frozenMeta.matchedCount}</span>
        </div>
        <div class="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          ${board.frozenItems.length ? board.frozenItems.map((c) => renderTodoCard(c, board, 'history')).join('') : '<div class="col-span-full py-6 text-center text-xs text-ink-muted">暂无符合条件的已冷冻待办</div>'}
        </div>
        ${renderGroupPager('frozen', board.frozenMeta)}
      </section>`
    : '';

  return `<div class="space-y-4">
    ${mainHtml}
    ${renderGroupPager('main', board.mainMeta)}
    ${canceledSection}
    ${frozenSection}
  </div>`;
}

function renderPillToggle(id: string, label: string, checked: boolean, wrapId?: string, hidden = false): string {
  const wrapAttr = wrapId ? ` id="${wrapId}"` : '';
  return `<label${wrapAttr} class="${hidden ? 'hidden ' : ''}inline-flex cursor-pointer select-none items-center">
    <input id="${id}" type="checkbox"${checked ? ' checked' : ''} onchange="filterTodos()" class="peer sr-only" />
    <span class="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 text-xs font-medium text-ink-secondary transition-colors hover:border-line-strong hover:bg-surface-subtle hover:text-ink peer-checked:border-brand peer-checked:bg-brand peer-checked:text-brand-fg peer-focus-visible:ring-2 peer-focus-visible:ring-brand/25">
      <span class="h-1.5 w-1.5 rounded-full bg-current opacity-60 transition-colors"></span>
      <span>${label}</span>
    </span>
  </label>`;
}

/** 渲染「待办看板」完整页签 */
export function renderTodosTab(vm: AdminDashboardViewModel): string {
  const board = vm.todoBoard;
  const f = board.filters;
  const s = board.summary;

  const headerActions = `<div class="inline-flex rounded-xl border border-line bg-surface-subtle p-1 text-xs" role="tablist" aria-label="看板视图切换">
      <button type="button" id="todo-view-status-btn" onclick="setTodoView('status')" class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25 ${f.view === 'status' ? 'bg-surface text-ink shadow-2xs' : 'text-ink-secondary hover:text-ink'}">${ICON.columns4}<span>状态四列</span></button>
      <button type="button" id="todo-view-quadrant-btn" onclick="setTodoView('quadrant')" class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25 ${f.view === 'quadrant' ? 'bg-surface text-ink shadow-2xs' : 'text-ink-secondary hover:text-ink'}">${ICON.grid2x2}<span>四象限</span></button>
    </div>
    ${
      board.sessionBound
        ? `<button type="button" onclick="openQuickTodoModal()" class="${BTN_DARK} py-2 text-xs sm:text-sm">${ICON.plus}<span>新建待办</span></button>`
        : `<a href="/login" class="${BTN_DARK}">登录用户会话</a>`
    }`;

  const hasSecondaryFilters = Boolean(
    f.domain ||
      f.project ||
      f.tag ||
      (f.assignee && f.assignee !== '__me__') ||
      f.statuses.length > 0 ||
      f.includeOlderDone ||
      f.includeDoneInQuadrant ||
      f.showCanceled ||
      f.showFrozen ||
      f.size !== 20,
  );

  return `<section class="panel fkb-panel-enter space-y-6 ${vm.activeTab === 'todos' ? '' : 'hidden'}" data-panel="todos">
    ${renderPageHeader({
      title: '待办看板',
      subtitle: '常规 L1 待办免审批直通，支持拖拽跨列/跨象限流转与抽屉内直接勾选步骤；L2 敏感内容自动密封隔离。',
      actionsHtml: headerActions,
    })}

    ${
      board.sessionBound
        ? `<div class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            ${renderKpiCard({
              label: '进行中',
              value: s.doingCount,
              valueId: 'todo-kpi-doing',
              iconHtml: ICON.clock,
              iconToneCls: 'fkb-badge-warn',
              onClick: "applyTodoQuickPreset('doing')",
            })}
            ${renderKpiCard({
              label: 'Q1 重要紧急',
              value: s.q1ActiveCount,
              valueId: 'todo-kpi-q1',
              iconHtml: ICON.alert,
              iconToneCls: 'fkb-badge-danger',
              onClick: "applyTodoQuickPreset('q1')",
            })}
            ${renderKpiCard({
              label: '今日 / 已逾期',
              value: s.urgentDueCount,
              valueId: 'todo-kpi-urgent',
              iconHtml: ICON.calendar,
              iconToneCls: s.urgentDueCount > 0 ? 'fkb-badge-danger' : 'fkb-badge-neutral',
              valueToneCls: s.urgentDueCount > 0 ? 'fkb-text-danger' : 'text-ink',
              onClick: "applyTodoQuickPreset('urgent')",
            })}
            ${renderKpiCard({
              label: '近 14 天完成',
              value: s.recentDoneCount,
              valueId: 'todo-kpi-done',
              iconHtml: ICON.check,
              iconToneCls: 'fkb-badge-ok',
              valueToneCls: 'fkb-text-ok',
              onClick: "applyTodoQuickPreset('done')",
            })}
          </div>`
        : ''
    }

    <div class="${CARD} p-4 space-y-3">
      <div class="flex flex-wrap items-center gap-2.5">
        <div class="relative min-w-[220px] flex-1">
          <span class="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-muted">${ICON.search}</span>
          <input id="todo-kw-filter" value="${escapeHtml(f.q)}" placeholder="搜索待办标题、备注、阻塞原因或标签…" oninput="scheduleFilterTodos()" class="${INPUT_SM} w-full pl-8" />
        </div>
        <select id="todo-due-filter" onchange="filterTodos()" aria-label="按期限筛选" class="${SELECT}">
          <option value="">全部期限</option>
          <option value="urgent"${f.duePreset === 'urgent' ? ' selected' : ''}>今日 / 已逾期</option>
          <option value="soon"${f.duePreset === 'soon' ? ' selected' : ''}>72h 内临期（含逾期）</option>
          <option value="has_due"${f.duePreset === 'has_due' ? ' selected' : ''}>已设截止时间</option>
        </select>
        <select id="todo-aud-filter" onchange="filterTodos()" aria-label="按空间筛选" class="${SELECT}">
          <option value="">全部空间</option>
          <option value="private"${f.audience === 'private' ? ' selected' : ''}>个人私有</option>
          <option value="family"${f.audience === 'family' ? ' selected' : ''}>家庭共享</option>
          <option value="workspace"${f.audience === 'workspace' ? ' selected' : ''}>工作区</option>
        </select>
        <select id="todo-quad-filter" onchange="filterTodos()" aria-label="按象限筛选" class="${SELECT}">
          <option value="">全部象限</option>
          ${(['q1', 'q2', 'q3', 'q4'] as const)
            .map(
              (q) => `<option value="${q}"${f.quadrants.includes(q) ? ' selected' : ''}>${q.toUpperCase()}</option>`,
            )
            .join('')}
        </select>
        <button type="button" id="todo-mine-toggle-btn" onclick="toggleTodoMineFilter()" data-active="${f.assignee === '__me__'}" class="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 text-xs font-medium text-ink-secondary transition-colors hover:border-line-strong hover:bg-surface-subtle hover:text-ink data-[active=true]:border-brand data-[active=true]:bg-brand data-[active=true]:text-brand-fg">
          <span class="h-1.5 w-1.5 rounded-full bg-current opacity-70"></span>
          <span>只看我的</span>
        </button>
        <button type="button" onclick="resetTodoFilters()" class="inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25">${ICON.rotateCcw}<span>重置</span></button>
      </div>

      <details class="group border-t border-line-subtle pt-2.5"${hasSecondaryFilters ? ' open' : ''}>
        <summary class="flex cursor-pointer flex-wrap items-center justify-between gap-2 text-xs text-ink-secondary transition-colors hover:text-ink">
          <span class="inline-flex items-center gap-1.5 font-medium">${ICON.chevron}<span>更多筛选与显示项</span></span>
          <span id="todo-matched-label" class="text-ink-muted tabular-nums">当前视图匹配 ${board.mainMeta.matchedCount} 条 · 活跃总计 ${board.activeTotalCount} 条</span>
        </summary>
        <div class="mt-3 space-y-3">
          <div class="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
            <select id="todo-dom-filter" onchange="filterTodos()" aria-label="按领域筛选" class="${SELECT} w-full">
              <option value="">全部领域</option>
              ${board.domains
                .map(
                  (d) => `<option value="${escapeHtml(d)}"${f.domain === d ? ' selected' : ''}>${escapeHtml(d)}</option>`,
                )
                .join('')}
            </select>
            <select id="todo-proj-filter" onchange="filterTodos()" aria-label="按主项目筛选" class="${SELECT} w-full">
              <option value="">全部项目</option>
              <option value="__none__"${f.project === '__none__' ? ' selected' : ''}>未归项目</option>
              ${board.projects
                .map(
                  (p) =>
                    `<option value="${escapeHtml(p.id)}"${f.project === p.id ? ' selected' : ''}>${escapeHtml(p.title)}</option>`,
                )
                .join('')}
            </select>
            <select id="todo-tag-filter" onchange="filterTodos()" aria-label="按标签筛选" class="${SELECT} w-full">
              <option value="">全部标签</option>
              ${board.tags
                .map(
                  (t) => `<option value="${escapeHtml(t)}"${f.tag === t ? ' selected' : ''}>#${escapeHtml(t)}</option>`,
                )
                .join('')}
            </select>
            <select id="todo-ass-filter" onchange="filterTodos()" aria-label="按负责人筛选" class="${SELECT} w-full">
              <option value="">全部负责人</option>
              <option value="__me__"${f.assignee === '__me__' ? ' selected' : ''}>指派给我</option>
              <option value="__unassigned__"${f.assignee === '__unassigned__' ? ' selected' : ''}>未指派</option>
              ${board.assignees
                .map(
                  (u) =>
                    `<option value="${escapeHtml(u.user_id)}"${f.assignee === u.user_id ? ' selected' : ''}>${escapeHtml(u.display_name)}</option>`,
                )
                .join('')}
            </select>
            <select id="todo-status-filter" onchange="filterTodos()" aria-label="按状态筛选" class="${SELECT} w-full">
              <option value="">全部状态</option>
              ${(['backlog', 'todo', 'doing', 'done', 'canceled'] as const)
                .map(
                  (s) =>
                    `<option value="${s}"${f.statuses.includes(s) ? ' selected' : ''}>${todoStatusLabel(s)}</option>`,
                )
                .join('')}
            </select>
            <select id="todo-size-filter" onchange="filterTodos()" aria-label="每页显示条数" class="${SELECT} w-full">
              <option value="20"${f.size === 20 ? ' selected' : ''}>每页 20 条</option>
              <option value="50"${f.size === 50 ? ' selected' : ''}>每页 50 条</option>
              <option value="12"${f.size === 12 ? ' selected' : ''}>每页 12 条</option>
            </select>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            ${renderPillToggle('todo-older-done', '更早完成', f.includeOlderDone, 'todo-older-done-wrap', f.view === 'quadrant')}
            ${renderPillToggle('todo-quad-done', '含已完成', f.includeDoneInQuadrant, 'todo-quad-done-wrap', f.view === 'status')}
            ${renderPillToggle('todo-show-canceled', '已取消', f.showCanceled)}
            ${renderPillToggle('todo-show-frozen', '已冷冻', f.showFrozen)}
          </div>
        </div>
      </details>
    </div>

    <div id="todo-board-body">${renderTodoBoardBodyHtml(board)}</div>
    ${renderTodoOverlaysHtml(board)}
  </section>`;
}
