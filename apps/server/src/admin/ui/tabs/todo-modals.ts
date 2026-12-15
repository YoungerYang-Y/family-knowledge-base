import { escapeHtml, formatTime, shortId } from '../../helpers.js';
import type { TodoBoardState, TodoCardView } from '../../todos.js';
import {
  audienceLabel,
  BTN_DARK,
  BTN_GHOST,
  BTN_SOFT_DANGER,
  BTN_SOFT_SUCCESS,
  ICON,
  INPUT,
  PILL,
  SELECT_MD,
  TEXTAREA,
} from '../tokens.js';
import {
  priorityBadge,
  QUADRANT_CELLS,
  quadrantBadge,
  renderAjaxActionForm,
  renderDueChip,
  statusPill,
  todoStatusLabel,
  toShanghaiDatetimeLocal,
  type ChecklistStats,
} from './todo-primitives.js';

export function renderDrawerTemplateHtml(
  card: TodoCardView,
  board: TodoBoardState,
  checklist: ChecklistStats,
): string {
  const formattedBody = checklist.lines.length
    ? `<div class="space-y-1.5 rounded-xl border border-line-subtle bg-surface-subtle/75 p-3">
        ${checklist.lines
          .map((line) => {
            if (line.kind !== 'check') {
              return `<p class="px-1.5 py-0.5 text-xs leading-relaxed text-ink-secondary break-words">${escapeHtml(line.text)}</p>`;
            }
            if (card.stage === 'archived') {
              return `<button type="button" data-drawer-check-btn="1" data-checked="${line.checked ? '1' : '0'}" onclick="toggleTodoDrawerChecklistItem('${escapeHtml(card.id)}', ${line.rawLineIndex}, this)" class="flex w-full cursor-pointer items-start gap-2 rounded-lg px-1.5 py-1 text-left text-xs leading-relaxed transition-colors hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25 disabled:cursor-wait disabled:opacity-60 ${line.checked ? 'text-ink-muted line-through' : 'text-ink-secondary'}">
                <span data-check-box class="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded transition-colors ${line.checked ? 'bg-ok-dot text-white' : 'border border-line-strong bg-surface'}">${line.checked ? '<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>' : ''}</span>
                <span class="min-w-0 flex-1 break-words">${escapeHtml(line.text)}</span>
              </button>`;
            }
            return `<div class="flex items-start gap-2 px-1.5 py-1 text-xs leading-relaxed ${line.checked ? 'text-ink-muted line-through' : 'text-ink-secondary'}">
              <span class="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded ${line.checked ? 'bg-ok-dot text-white' : 'border border-line-strong bg-surface'}">${line.checked ? '<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>' : ''}</span>
              <span class="min-w-0 flex-1 break-words">${escapeHtml(line.text)}</span>
            </div>`;
          })
          .join('')}
      </div>`
    : `<div class="rounded-xl border border-dashed border-line bg-surface-subtle/40 px-4 py-3 text-xs text-ink-muted">暂无备注或步骤清单，可在下方补充。</div>`;

  const secondaryBtns: string[] = [];
  if (card.stage === 'frozen') {
    secondaryBtns.push(
      renderAjaxActionForm(
        card,
        '解冻恢复',
        { action: 'unfreeze' },
        `${BTN_SOFT_SUCCESS} py-1.5 text-xs`,
        ICON.rotateCcw,
      ),
    );
  } else {
    if (card.status === 'doing') {
      secondaryBtns.push(
        renderAjaxActionForm(card, '退回待办', { status: 'todo' }, `${BTN_GHOST} py-1.5 text-xs`),
      );
    } else if (card.status === 'todo') {
      secondaryBtns.push(
        renderAjaxActionForm(card, '移回待规划', { status: 'backlog' }, `${BTN_GHOST} py-1.5 text-xs`),
      );
    }
    if (card.can_freeze) {
      secondaryBtns.push(
        renderAjaxActionForm(
          card,
          '冷冻归档',
          { action: 'freeze' },
          `${BTN_GHOST} py-1.5 text-xs`,
          ICON.snowflake,
        ),
      );
    }
    if (card.status !== 'canceled' && card.status !== 'done') {
      secondaryBtns.push(
        renderAjaxActionForm(
          card,
          '取消待办',
          { status: 'canceled' },
          `${BTN_SOFT_DANGER} py-1.5 text-xs`,
          '',
          `确认取消待办「${card.stub_title}」？`,
        ),
      );
    }
  }

  const dueLocalVal = toShanghaiDatetimeLocal(card.due_at);
  const schedLocalVal = toShanghaiDatetimeLocal(card.scheduled_at);

  return `<div class="flex h-full flex-col">
    <div class="flex items-start justify-between gap-3 border-b border-line-subtle px-6 py-4">
      <div class="min-w-0 flex-1 space-y-1.5">
        <div class="flex flex-wrap items-center gap-1.5">
          ${quadrantBadge(card.quadrant)}
          ${statusPill(card.status)}
          ${priorityBadge(card.priority)}
          ${card.stage === 'frozen' ? `<span class="${PILL} fkb-badge-info">${ICON.snowflake}已冷冻</span>` : ''}
          ${renderDueChip(card)}
        </div>
        <h2 class="text-base font-semibold leading-snug text-ink break-words">${escapeHtml(card.stub_title)}</h2>
        <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-ink-muted tabular-nums">
          <span>${escapeHtml(audienceLabel(card.audience))} · ${escapeHtml(card.domain)}</span>
          <span data-drawer-version>v${card.version}</span>
          <span class="font-mono" title="${escapeHtml(card.id)}">#${escapeHtml(shortId(card.id))}</span>
          <span>更新于 ${escapeHtml(formatTime(card.recorded_at))}</span>
        </div>
      </div>
      <button type="button" onclick="closeTodoDrawer()" aria-label="关闭抽屉" class="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-surface-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25">${ICON.close}</button>
    </div>

    <div class="fkb-scroll-thin flex-1 space-y-5 overflow-y-auto px-6 py-5">
      ${
        card.blocked_reason
          ? `<div class="fkb-callout-warn flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-xs leading-relaxed">
              <span class="mt-0.5 shrink-0">${ICON.alert}</span>
              <div class="min-w-0 flex-1 break-words"><span class="font-semibold">当前阻塞：</span>${escapeHtml(card.blocked_reason)}</div>
            </div>`
          : ''
      }
      ${
        card.schedule_conflict
          ? `<div class="fkb-callout-warn flex items-center gap-2 rounded-xl px-3.5 py-2 text-xs">${ICON.clock}<span>计划开始时间晚于截止时间，建议调整排期。</span></div>`
          : ''
      }
      ${
        card.due_at || card.scheduled_at || card.completed_at
          ? `<div class="grid grid-cols-1 gap-2 rounded-xl border border-line-subtle bg-surface-subtle/60 p-3 text-xs sm:grid-cols-2 tabular-nums">
              ${card.scheduled_at ? `<div><span class="text-ink-muted">计划时间</span><div class="mt-0.5 font-mono text-ink">${escapeHtml(formatTime(card.scheduled_at))}</div></div>` : ''}
              ${card.due_at ? `<div><span class="text-ink-muted">截止时间</span><div class="mt-0.5 font-mono text-ink">${escapeHtml(formatTime(card.due_at))}</div></div>` : ''}
              ${card.completed_at ? `<div><span class="text-ink-muted">完成时间（服务端托管）</span><div class="fkb-text-ok mt-0.5 font-mono">${escapeHtml(formatTime(card.completed_at))}</div></div>` : ''}
            </div>`
          : ''
      }

      <div class="space-y-2">
        <div class="flex items-center justify-between">
          <h3 class="text-xs font-semibold tracking-wide text-ink-secondary">备注与步骤清单${card.stage === 'archived' && checklist.total > 0 ? ' <span class="font-normal text-ink-muted">（点击可勾选）</span>' : ''}</h3>
          ${checklist.total > 0 ? `<span data-drawer-check-progress class="text-[11px] font-medium text-ink-secondary tabular-nums">已完成 ${checklist.done} / ${checklist.total}</span>` : ''}
        </div>
        ${formattedBody}
      </div>

      ${
        card.stage === 'archived'
          ? `<form method="post" action="/todos/${encodeURIComponent(card.id)}/transition?tab=todos" data-todo-ajax="1" class="space-y-4 border-t border-line-subtle pt-5">
              <input type="hidden" name="base_version" value="${card.version}" />
              <div class="text-xs font-semibold tracking-wide text-ink-secondary">编辑属性与内容</div>

              <div class="space-y-1.5">
                <label class="block text-xs font-medium text-ink-secondary">标题</label>
                <input name="stub_title" value="${escapeHtml(card.stub_title)}" required class="${INPUT} py-1.5 text-sm" />
              </div>

              <div class="grid grid-cols-2 gap-3">
                <div class="space-y-1.5">
                  <label class="block text-xs font-medium text-ink-secondary">状态</label>
                  <select name="status" class="${SELECT_MD}">
                    ${(['backlog', 'todo', 'doing', 'done', 'canceled'] as const)
                      .map((s) => `<option value="${s}"${card.status === s ? ' selected' : ''}>${todoStatusLabel(s)}</option>`)
                      .join('')}
                  </select>
                </div>
                <div class="space-y-1.5">
                  <label class="block text-xs font-medium text-ink-secondary">四象限</label>
                  <select name="quadrant" class="${SELECT_MD}">
                    ${QUADRANT_CELLS.map(
                      (q) =>
                        `<option value="${q.key}"${card.quadrant === q.key ? ' selected' : ''}>${q.code} · ${q.label}</option>`,
                    ).join('')}
                  </select>
                </div>
                <div class="space-y-1.5">
                  <label class="block text-xs font-medium text-ink-secondary">优先级</label>
                  <select name="priority" class="${SELECT_MD}">
                    <option value="high"${card.priority === 'high' ? ' selected' : ''}>高优 (high)</option>
                    <option value="medium"${card.priority === 'medium' ? ' selected' : ''}>中优 (medium)</option>
                    <option value="low"${card.priority === 'low' ? ' selected' : ''}>低优 (low)</option>
                  </select>
                </div>
                <div class="space-y-1.5">
                  <label class="block text-xs font-medium text-ink-secondary">负责人</label>
                  <select name="assignee_id" class="${SELECT_MD}">
                    <option value="">未指派</option>
                    ${board.assignees
                      .map(
                        (u) =>
                          `<option value="${escapeHtml(u.user_id)}"${card.assignee_id === u.user_id ? ' selected' : ''}>${escapeHtml(u.display_name)} (${escapeHtml(u.user_id)})</option>`,
                      )
                      .join('')}
                  </select>
                </div>
              </div>

              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div class="space-y-1.5">
                  <label class="block text-xs font-medium text-ink-secondary">主项目（同空间同领域）</label>
                  <select name="project_id" class="${SELECT_MD}">
                    <option value="">未归项目</option>
                    ${board.projects
                      .filter((p) => p.domain === card.domain && p.audience === card.audience)
                      .map(
                        (p) =>
                          `<option value="${escapeHtml(p.id)}"${card.project_id === p.id ? ' selected' : ''}>${escapeHtml(p.title)}</option>`,
                      )
                      .join('')}
                  </select>
                </div>
                <div class="space-y-1.5">
                  <label class="block text-xs font-medium text-ink-secondary">主题标签（逗号分隔，最多 5 个）</label>
                  <input name="tags" value="${escapeHtml(card.tags.join(', '))}" placeholder="例如：春节, 采购" class="${INPUT}" />
                </div>
              </div>

              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div class="space-y-1.5">
                  <label class="block text-xs font-medium text-ink-secondary">截止时间（上海时间）</label>
                  <input type="datetime-local" value="${escapeHtml(dueLocalVal)}" oninput="syncTodoLocalDatetime(this)" data-iso-target="due_at" class="${INPUT} text-xs tabular-nums" />
                  <input type="hidden" name="due_at" value="${escapeHtml(card.due_at ?? '')}" />
                </div>
                <div class="space-y-1.5">
                  <label class="block text-xs font-medium text-ink-secondary">计划时间（上海时间）</label>
                  <input type="datetime-local" value="${escapeHtml(schedLocalVal)}" oninput="syncTodoLocalDatetime(this)" data-iso-target="scheduled_at" class="${INPUT} text-xs tabular-nums" />
                  <input type="hidden" name="scheduled_at" value="${escapeHtml(card.scheduled_at ?? '')}" />
                </div>
              </div>

              <div class="space-y-1.5">
                <label class="block text-xs font-medium text-ink-secondary">阻塞原因（留空清除）</label>
                <input name="blocked_reason" value="${escapeHtml(card.blocked_reason ?? '')}" placeholder="如有外部等待或前置依赖可记录于此…" class="${INPUT}" />
              </div>

              <div class="space-y-1.5">
                <label class="block text-xs font-medium text-ink-secondary">备注与 Markdown 清单</label>
                <textarea name="body" rows="4" placeholder="- [ ] 步骤一&#10;- [ ] 步骤二…" class="${TEXTAREA} font-mono text-xs leading-relaxed">
${escapeHtml(card.body_plain)}</textarea>
              </div>

              <div class="flex items-center justify-end gap-2 pt-1">
                <button type="button" onclick="closeTodoDrawer()" class="${BTN_GHOST} text-xs">关闭</button>
                <button type="submit" class="${BTN_DARK} py-1.5 text-xs">保存变更</button>
              </div>
            </form>`
          : `<div class="fkb-callout-info rounded-xl px-4 py-3 text-xs">该待办已冷冻归档，如需编辑或重开请先点击下方「解冻恢复」。</div>`
      }
    </div>

    ${
      secondaryBtns.length
        ? `<div class="flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle bg-surface-subtle/75 px-6 py-3">
            <span class="text-[11px] text-ink-muted">快捷生命周期操作</span>
            <div class="flex flex-wrap items-center gap-2">${secondaryBtns.join('')}</div>
          </div>`
        : ''
    }
  </div>`;
}

/** 渲染「新建待办」弹窗与详情右侧滑出抽屉容器 */
export function renderTodoOverlaysHtml(board: TodoBoardState): string {
  if (!board.sessionBound) return '';
  return `<div id="quick-todo-modal" class="fixed inset-0 z-50 hidden items-center justify-center bg-black/45 p-4" style="overscroll-behavior: contain" onclick="if(event.target===this)closeQuickTodoModal()">
      <div class="fkb-modal-card w-full max-w-2xl overflow-hidden rounded-2xl border border-line bg-surface-elevated shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="quick-todo-modal-title">
        <div class="flex items-center justify-between border-b border-line-subtle px-6 py-4">
          <div>
            <h2 id="quick-todo-modal-title" class="text-base font-semibold text-ink">新建待办</h2>
            <p class="mt-0.5 text-xs text-ink-secondary">常规 L1 待办即时落盘；若命中金融/医疗敏感词将自动加密进入审批队列。</p>
          </div>
          <button type="button" onclick="closeQuickTodoModal()" aria-label="关闭弹窗" class="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-surface-subtle hover:text-ink">${ICON.close}</button>
        </div>
        <form id="quick-todo-form" method="post" action="/todos?tab=todos" data-todo-ajax="1" class="fkb-scroll-thin max-h-[78vh] space-y-4 overflow-y-auto px-6 py-5">
          <div class="grid gap-3 sm:grid-cols-3">
            <div class="space-y-1 sm:col-span-2">
              <label class="block text-xs font-medium text-ink-secondary">待办标题 *</label>
              <input name="stub_title" placeholder="例如：确认书房升降桌走线尺寸…" required class="${INPUT}" />
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">领域 *</label>
              <input name="domain" list="fkb-domains-list" value="home" placeholder="home / travel / coding" required class="${INPUT}" />
            </div>
          </div>

          <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">空间</label>
              <select name="audience" class="${SELECT_MD}">
                <option value="family" selected>家庭共享</option>
                <option value="private">个人私有</option>
                <option value="workspace">工作区</option>
              </select>
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">状态</label>
              <select id="quick-todo-status" name="status" class="${SELECT_MD}">
                <option value="todo" selected>待办 (Todo)</option>
                <option value="backlog">待规划 (Backlog)</option>
                <option value="doing">进行中 (Doing)</option>
                <option value="done">已完成 (Done)</option>
              </select>
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">四象限</label>
              <select id="quick-todo-quadrant" name="quadrant" class="${SELECT_MD}">
                <option value="q1">Q1 重要紧急</option>
                <option value="q2" selected>Q2 重要不紧急</option>
                <option value="q3">Q3 紧急不重要</option>
                <option value="q4">Q4 不重要不紧急</option>
              </select>
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">优先级</label>
              <select name="priority" class="${SELECT_MD}">
                <option value="high">高优</option>
                <option value="medium" selected>中优</option>
                <option value="low">低优</option>
              </select>
            </div>
          </div>

          <div class="grid gap-3 sm:grid-cols-3">
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">负责人</label>
              <select name="assignee_id" class="${SELECT_MD}">
                <option value="">未指派</option>
                ${board.assignees
                  .map(
                    (u) =>
                      `<option value="${escapeHtml(u.user_id)}">${escapeHtml(u.display_name)} (${escapeHtml(u.user_id)})</option>`,
                  )
                  .join('')}
              </select>
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">主项目（可选）</label>
              <select name="project_id" class="${SELECT_MD}">
                <option value="">未归项目</option>
                ${board.projects
                  .map(
                    (p) =>
                      `<option value="${escapeHtml(p.id)}">${escapeHtml(p.title)} (${escapeHtml(p.domain)})</option>`,
                  )
                  .join('')}
              </select>
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">主题标签（最多 5 个）</label>
              <input name="tags" placeholder="逗号分隔，如：书房, 采购" class="${INPUT}" />
            </div>
          </div>

          <div class="grid gap-3 sm:grid-cols-2">
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">截止时间（上海时间）</label>
              <input type="datetime-local" oninput="syncTodoLocalDatetime(this)" data-iso-target="due_at" class="${INPUT} text-xs tabular-nums" />
              <input type="hidden" name="due_at" value="" />
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">计划时间（上海时间）</label>
              <input type="datetime-local" oninput="syncTodoLocalDatetime(this)" data-iso-target="scheduled_at" class="${INPUT} text-xs tabular-nums" />
              <input type="hidden" name="scheduled_at" value="" />
            </div>
          </div>

          <div class="space-y-1">
            <label class="block text-xs font-medium text-ink-secondary">详细备注或子步骤清单</label>
            <textarea name="body" rows="3" placeholder="- [ ] 第一步&#10;- [ ] 第二步（切勿输入银行卡号、密码等 L3 信息）…" class="${TEXTAREA} font-mono text-xs leading-relaxed"></textarea>
          </div>

          <div class="flex justify-end gap-2 border-t border-line-subtle pt-4">
            <button type="button" onclick="closeQuickTodoModal()" class="${BTN_GHOST}">取消</button>
            <button type="submit" class="${BTN_DARK}">创建待办</button>
          </div>
        </form>
      </div>
    </div>

    <div id="todo-drawer-root" class="fixed inset-0 z-50 hidden justify-end bg-black/45" style="overscroll-behavior: contain" onclick="if(event.target===this)closeTodoDrawer()">
      <aside id="todo-drawer-panel" class="fkb-drawer-slide h-full w-full max-w-lg border-l border-line bg-surface-elevated shadow-2xl" role="dialog" aria-modal="true" aria-label="待办详情与编辑"></aside>
    </div>`;
}
