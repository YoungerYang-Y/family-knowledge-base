import { escapeHtml } from '../../helpers.js';
import type { TodoBoardState, TodoCardView } from '../../todos.js';
import { ICON, PILL } from '../tokens.js';
import { renderDrawerTemplateHtml } from './todo-modals.js';
import {
  parseChecklistStats,
  quadrantBadge,
  renderAjaxActionForm,
  renderAssigneeChip,
  renderDueChip,
  statusPill,
} from './todo-primitives.js';

export * from './todo-primitives.js';
export { renderTodoOverlaysHtml } from './todo-modals.js';

/** 渲染单张待办看板卡片（含内嵌详情抽屉 `<template>`） */
export function renderTodoCard(
  card: TodoCardView,
  board: TodoBoardState,
  context: 'status' | 'quadrant' | 'history',
): string {
  const checklist = parseChecklistStats(card.body_plain);
  const isTerminal = card.status === 'done' || card.status === 'canceled';

  const visibleTags = card.tags.slice(0, 3);
  const extraTagsCount = Math.max(0, card.tags.length - visibleTags.length);
  const tagsHtml = visibleTags
    .map(
      (t) =>
        `<button type="button" onclick="applyTodoTagFilter('${escapeHtml(t)}')" class="inline-flex cursor-pointer items-center rounded-md bg-surface-subtle px-1.5 py-0.5 text-[11px] font-medium text-ink-secondary transition-colors hover:bg-brand-soft hover:text-brand-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25">#${escapeHtml(t)}</button>`,
    )
    .join('');

  const projectHtml =
    card.project_id && card.project_title
      ? `<button type="button" onclick="applyTodoProjectFilter('${escapeHtml(card.project_id)}')" class="inline-flex max-w-[185px] cursor-pointer items-center gap-1 rounded-md bg-surface-subtle px-1.5 py-0.5 text-[11px] font-medium text-ink-secondary transition-colors hover:bg-brand-soft hover:text-brand-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25" title="按项目筛选：${escapeHtml(card.project_title)}">${ICON.folder}<span class="truncate">${escapeHtml(card.project_title.replace(/^项目：/, ''))}</span></button>`
      : '';

  let primaryAction = '';
  if (card.stage === 'frozen') {
    primaryAction = renderAjaxActionForm(
      card,
      '解冻',
      { action: 'unfreeze' },
      'fkb-btn-info inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition-[filter] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25',
      ICON.rotateCcw,
    );
  } else if (card.status === 'backlog') {
    primaryAction = renderAjaxActionForm(
      card,
      '移入待办',
      { status: 'todo' },
      'inline-flex cursor-pointer items-center gap-1 rounded-lg border border-line bg-surface px-2 py-1 text-[11px] font-medium text-ink-secondary transition-colors hover:border-brand-line hover:bg-brand-soft hover:text-brand-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25',
      ICON.arrowRight,
    );
  } else if (card.status === 'todo') {
    primaryAction = renderAjaxActionForm(
      card,
      '开始',
      { status: 'doing' },
      'inline-flex cursor-pointer items-center gap-1 rounded-lg border border-line bg-surface px-2 py-1 text-[11px] font-medium text-ink-secondary transition-colors hover:border-brand-line hover:bg-brand-soft hover:text-brand-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25',
      ICON.arrowRight,
    );
  } else if (card.status === 'doing') {
    primaryAction = renderAjaxActionForm(
      card,
      '完成',
      { status: 'done' },
      'fkb-btn-ok-soft inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25',
      ICON.check,
    );
  } else {
    primaryAction = renderAjaxActionForm(
      card,
      '重开',
      { status: 'todo' },
      'inline-flex cursor-pointer items-center gap-1 rounded-lg border border-line bg-surface px-2 py-1 text-[11px] font-medium text-ink-secondary transition-colors hover:bg-surface-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25',
      ICON.rotateCcw,
    );
  }

  const priorityAccent =
    !isTerminal && card.priority === 'high'
      ? 'border-l-[3px] border-l-danger-dot'
      : !isTerminal && card.status === 'doing'
        ? 'border-l-[3px] border-l-warn-dot'
        : '';

  const contextPrimaryPill =
    context === 'status'
      ? quadrantBadge(card.quadrant)
      : context === 'quadrant'
        ? statusPill(card.status)
        : `${quadrantBadge(card.quadrant)}${statusPill(card.status)}`;

  const checklistPct = checklist.total > 0 ? Math.round((checklist.done / checklist.total) * 100) : 0;
  const canDrag = card.stage === 'archived' && context !== 'history';

  return `<article class="todo-card fkb-card fkb-card-hover group relative rounded-xl p-3.5 ${canDrag ? 'cursor-grab active:cursor-grabbing' : ''} ${priorityAccent} space-y-2.5" ${canDrag ? 'draggable="true" ' : ''}data-todo-id="${escapeHtml(card.id)}" data-base-version="${card.version}" data-status="${escapeHtml(card.status)}" data-quadrant="${escapeHtml(card.quadrant)}" data-stage="${escapeHtml(card.stage)}">
    <div class="flex items-center justify-between gap-2">
      <div class="flex min-w-0 flex-wrap items-center gap-1.5">
        ${canDrag ? `<span class="-ml-1 text-ink-muted opacity-0 transition-opacity group-hover:opacity-100" aria-hidden="true" title="可拖拽至其他列或象限">${ICON.grip}</span>` : ''}
        ${contextPrimaryPill}
        ${card.priority === 'high' ? `<span class="${PILL} fkb-badge-danger">高优</span>` : ''}
        ${card.stage === 'frozen' ? `<span class="${PILL} fkb-badge-info">${ICON.snowflake}冷冻</span>` : ''}
        ${card.audience === 'private' ? `<span class="${PILL} fkb-badge-vault">私有</span>` : card.audience === 'workspace' ? `<span class="${PILL} fkb-badge-neutral">工作区</span>` : ''}
      </div>
      ${renderDueChip(card)}
    </div>

    <div class="min-w-0">
      <button type="button" onclick="openTodoDrawer('${escapeHtml(card.id)}')" class="w-full cursor-pointer rounded text-left text-[13.5px] font-medium leading-snug transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25 ${isTerminal ? 'text-ink-muted line-through hover:text-ink-secondary' : 'text-ink hover:text-brand-ink'} break-words">${escapeHtml(card.stub_title)}</button>
    </div>

    ${
      card.blocked_reason
        ? `<div class="fkb-callout-warn flex items-start gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] leading-relaxed">
            <span class="mt-0.5 shrink-0">${ICON.alert}</span>
            <span class="min-w-0 flex-1 break-words line-clamp-2">${escapeHtml(card.blocked_reason)}</span>
          </div>`
        : ''
    }

    ${
      checklist.total > 0 || card.schedule_conflict
        ? `<div class="flex flex-wrap items-center gap-2 text-[11px]">
            ${
              checklist.total > 0
                ? `<span class="inline-flex items-center gap-1.5 text-ink-secondary tabular-nums" title="步骤完成进度">
                    ${ICON.listChecks}
                    <span>${checklist.done}/${checklist.total}</span>
                    <span class="h-1.5 w-10 overflow-hidden rounded-full bg-surface-muted">
                      <span class="block h-full rounded-full ${checklist.done === checklist.total ? 'bg-ok-dot' : 'bg-brand'}" style="width:${checklistPct}%"></span>
                    </span>
                  </span>`
                : ''
            }
            ${card.schedule_conflict ? `<span class="${PILL} fkb-badge-warn">计划晚于截止</span>` : ''}
          </div>`
        : ''
    }

    ${
      projectHtml || tagsHtml
        ? `<div class="flex flex-wrap items-center gap-1.5">
            ${projectHtml}
            ${tagsHtml}
            ${extraTagsCount > 0 ? `<span class="text-[11px] text-ink-muted">+${extraTagsCount}</span>` : ''}
          </div>`
        : ''
    }

    <div class="flex items-center justify-between gap-2 border-t border-line-subtle pt-2.5">
      <div class="flex min-w-0 items-center gap-2">
        ${renderAssigneeChip(card)}
        <span class="hidden truncate text-[11px] text-ink-muted sm:inline">${escapeHtml(card.domain)}</span>
      </div>
      <div class="flex shrink-0 items-center gap-1">
        ${primaryAction}
        <button type="button" onclick="openTodoDrawer('${escapeHtml(card.id)}')" class="inline-flex cursor-pointer items-center rounded-lg px-2 py-1 text-[11px] font-medium text-ink-secondary transition-colors hover:bg-surface-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25">详情</button>
      </div>
    </div>

    <template data-todo-drawer-tpl="${escapeHtml(card.id)}">${renderDrawerTemplateHtml(card, board, checklist)}</template>
  </article>`;
}
