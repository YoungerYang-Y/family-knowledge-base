import type { TodoQuadrant, TodoStatus } from '@fkb/schema';
import { escapeHtml, formatTime, shortId } from '../../helpers.js';
import type { TodoBoardState, TodoCardView } from '../../todos.js';
import type { AdminDashboardViewModel } from '../../types.js';
import {
  audienceLabel,
  avatarToneFor,
  BTN_DARK,
  BTN_GHOST,
  BTN_SOFT_DANGER,
  BTN_SOFT_SUCCESS,
  CARD,
  ICON,
  INPUT,
  INPUT_SM,
  PILL,
  renderKpiCard,
  renderPageHeader,
  SELECT,
  SELECT_MD,
  TEXTAREA,
} from '../tokens.js';

const STATUS_COLUMNS: Array<{
  key: Exclude<TodoStatus, 'canceled'>;
  label: string;
  en: string;
  dot: string;
  bar: string;
  badge: string;
}> = [
  {
    key: 'backlog',
    label: '待规划',
    en: 'Backlog',
    dot: 'bg-ink-muted',
    bar: 'bg-line-strong',
    badge: 'fkb-badge-neutral',
  },
  {
    key: 'todo',
    label: '待办',
    en: 'Todo',
    dot: 'bg-brand',
    bar: 'bg-brand',
    badge: 'fkb-badge-brand',
  },
  {
    key: 'doing',
    label: '进行中',
    en: 'Doing',
    dot: 'bg-warn-dot',
    bar: 'bg-warn-dot',
    badge: 'fkb-badge-warn',
  },
  {
    key: 'done',
    label: '已完成',
    en: 'Done',
    dot: 'bg-ok-dot',
    bar: 'bg-ok-dot',
    badge: 'fkb-badge-ok',
  },
];

const QUADRANT_CELLS: Array<{
  key: TodoQuadrant;
  code: string;
  label: string;
  sub: string;
  shell: string;
  headerBg: string;
  dot: string;
  badge: string;
}> = [
  {
    key: 'q1',
    code: 'Q1',
    label: '重要且紧急',
    sub: '马上推进',
    shell: 'fkb-quad-q1',
    headerBg: 'fkb-quad-q1-head',
    dot: 'bg-danger-dot',
    badge: 'fkb-badge-danger',
  },
  {
    key: 'q2',
    code: 'Q2',
    label: '重要不紧急',
    sub: '排期深耕',
    shell: 'fkb-quad-q2',
    headerBg: 'fkb-quad-q2-head',
    dot: 'bg-brand',
    badge: 'fkb-badge-brand',
  },
  {
    key: 'q3',
    code: 'Q3',
    label: '紧急不重要',
    sub: '顺手或委派',
    shell: 'fkb-quad-q3',
    headerBg: 'fkb-quad-q3-head',
    dot: 'bg-warn-dot',
    badge: 'fkb-badge-warn',
  },
  {
    key: 'q4',
    code: 'Q4',
    label: '不重要不紧急',
    sub: '低优备选',
    shell: 'fkb-quad-q4',
    headerBg: 'fkb-quad-q4-head',
    dot: 'bg-ink-muted',
    badge: 'fkb-badge-neutral',
  },
];

const SHANGHAI_PARTS_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function toShanghaiDatetimeLocal(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const parts = Object.fromEntries(
    SHANGHAI_PARTS_FMT.formatToParts(d).map((p) => [p.type, p.value]),
  );
  const hour = parts['hour'] === '24' ? '00' : (parts['hour'] ?? '00');
  return `${parts['year']}-${parts['month']}-${parts['day']}T${hour}:${parts['minute']}`;
}

function formatShortMonthDay(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const parts = Object.fromEntries(
    SHANGHAI_PARTS_FMT.formatToParts(d).map((p) => [p.type, p.value]),
  );
  return `${parts['month']}-${parts['day']}`;
}

export function quadrantBadge(q: TodoQuadrant): string {
  const cell = QUADRANT_CELLS.find((c) => c.key === q) ?? QUADRANT_CELLS[1]!;
  return `<span class="${PILL} ${cell.badge} font-semibold tracking-tight">${cell.code}</span>`;
}

export function priorityBadge(p: string): string {
  if (p === 'high') {
    return `<span class="${PILL} fkb-badge-danger">高优</span>`;
  }
  if (p === 'low') {
    return `<span class="${PILL} fkb-badge-neutral">低优</span>`;
  }
  return `<span class="${PILL} fkb-badge-neutral">中优</span>`;
}

export function todoStatusLabel(s: string): string {
  const map: Record<string, string> = {
    backlog: '待规划',
    todo: '待办',
    doing: '进行中',
    done: '已完成',
    canceled: '已取消',
  };
  return map[s] ?? s;
}

function statusPill(status: TodoStatus): string {
  const styles: Record<TodoStatus, string> = {
    backlog: 'fkb-badge-neutral',
    todo: 'fkb-badge-brand',
    doing: 'fkb-badge-warn',
    done: 'fkb-badge-ok',
    canceled: 'fkb-badge-neutral',
  };
  const dots: Record<TodoStatus, string> = {
    backlog: 'bg-ink-muted',
    todo: 'bg-brand',
    doing: 'bg-warn-dot',
    done: 'bg-ok-dot',
    canceled: 'bg-ink-muted',
  };
  return `<span class="${PILL} ${styles[status]}"><span class="h-1.5 w-1.5 rounded-full ${dots[status]}"></span>${todoStatusLabel(status)}</span>`;
}

function parseChecklistStats(body: string): {
  done: number;
  total: number;
  lines: Array<
    | { kind: 'check'; checked: boolean; text: string; rawLineIndex: number }
    | { kind: 'text'; text: string; rawLineIndex: number }
  >;
} {
  let done = 0;
  let total = 0;
  const lines: Array<
    | { kind: 'check'; checked: boolean; text: string; rawLineIndex: number }
    | { kind: 'text'; text: string; rawLineIndex: number }
  > = [];
  const rawLines = body.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^[-*]\s+\[([ xX])\]\s*(.*)$/);
    if (match) {
      const checked = match[1]!.toLowerCase() === 'x';
      total += 1;
      if (checked) done += 1;
      lines.push({ kind: 'check', checked, text: match[2] ?? '', rawLineIndex: i });
    } else {
      lines.push({ kind: 'text', text: trimmed, rawLineIndex: i });
    }
  }
  return { done, total, lines };
}

function renderDueChip(card: TodoCardView): string {
  if (card.due_badge) {
    if (card.due_badge.kind === 'overdue') {
      return `<span class="${PILL} fkb-badge-danger shrink-0 tabular-nums">${ICON.clock}${escapeHtml(card.due_badge.label)}</span>`;
    }
    if (card.due_badge.kind === 'today') {
      return `<span class="${PILL} fkb-badge-warn shrink-0 tabular-nums">${ICON.clock}${escapeHtml(card.due_badge.label)}</span>`;
    }
    return `<span class="${PILL} fkb-badge-info shrink-0 tabular-nums">${ICON.clock}${escapeHtml(card.due_badge.label)}</span>`;
  }
  if (card.status === 'done' && card.completed_at) {
    return `<span class="fkb-text-ok inline-flex shrink-0 items-center gap-1 text-[11px] font-medium tabular-nums">${ICON.check}${escapeHtml(formatShortMonthDay(card.completed_at))}</span>`;
  }
  if (card.due_at && card.status !== 'canceled') {
    return `<span class="inline-flex shrink-0 items-center gap-1 text-[11px] text-ink-muted tabular-nums" title="截止时间 ${escapeHtml(formatTime(card.due_at))}">${ICON.calendar}${escapeHtml(formatShortMonthDay(card.due_at))}</span>`;
  }
  return '';
}

function renderAjaxActionForm(
  card: TodoCardView,
  label: string,
  payload: Record<string, string>,
  btnClass: string,
  iconHtml = '',
  confirmMsg?: string,
): string {
  const hiddenInputs = Object.entries(payload)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}" />`)
    .join('');
  const confirmAttr = confirmMsg ? ` data-confirm="${escapeHtml(confirmMsg)}"` : '';
  return `<form method="post" action="/todos/${encodeURIComponent(card.id)}/transition?tab=todos" data-todo-ajax="1"${confirmAttr} class="inline-flex">
    <input type="hidden" name="base_version" value="${card.version}" />
    ${hiddenInputs}
    <button type="submit" class="${btnClass}">${iconHtml}<span>${escapeHtml(label)}</span></button>
  </form>`;
}

function renderAssigneeChip(card: TodoCardView): string {
  if (!card.assignee_id) {
    return `<span class="inline-flex items-center gap-1.5 text-[11px] text-ink-muted"><span class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-dashed border-line-strong text-[10px] text-ink-muted">-</span><span>未指派</span></span>`;
  }
  if (card.assignee_invalid) {
    return `<span class="${PILL} fkb-badge-warn" title="负责人账号已停用或无权访问当前空间">${ICON.alert}需重指派</span>`;
  }
  const name = card.assignee_name ?? card.assignee_id;
  const initial = Array.from(name.trim())[0]?.toUpperCase() ?? '?';
  const tone = avatarToneFor(card.assignee_id);
  return `<button type="button" onclick="applyTodoAssigneeFilter('${escapeHtml(card.assignee_id)}')" class="inline-flex cursor-pointer items-center gap-1.5 rounded-full pr-1.5 text-[11px] font-medium text-ink-secondary transition-colors hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25" title="仅看 ${escapeHtml(name)} 负责的待办">
    <span class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold ${tone}">${escapeHtml(initial)}</span>
    <span class="max-w-[72px] truncate">${escapeHtml(name)}</span>
  </button>`;
}

function renderDrawerTemplateHtml(
  card: TodoCardView,
  board: TodoBoardState,
  checklist: ReturnType<typeof parseChecklistStats>,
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
                <textarea name="body" rows="4" placeholder="- [ ] 步骤一&#10;- [ ] 步骤二…" class="${TEXTAREA} font-mono text-xs leading-relaxed">${escapeHtml(card.body_plain)}</textarea>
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

function renderTodoCard(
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
          <div class="grid flex-1 grid-cols-1 gap-3 p-3.5 xl:grid-cols-2 content-start">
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
    mainHtml = `<div class="grid grid-cols-1 items-start gap-4 md:grid-cols-2 xl:grid-cols-4" data-todo-view="status">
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

  return `<section class="panel fkb-panel-enter space-y-5 ${vm.activeTab === 'todos' ? '' : 'hidden'}" data-panel="todos">
    ${renderPageHeader({
      title: '待办看板',
      subtitle: '常规 L1 待办免审批直通，支持拖拽跨列/跨象限流转与抽屉内直接勾选步骤；L2 敏感内容自动密封隔离。',
      actionsHtml: headerActions,
    })}

    ${
      board.sessionBound
        ? `<div class="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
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

    <div class="${CARD} p-3.5 space-y-2.5">
      <div class="flex flex-wrap items-center gap-2">
        <div class="relative min-w-[200px] flex-1">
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
        <select id="todo-dom-filter" onchange="filterTodos()" aria-label="按领域筛选" class="${SELECT}">
          <option value="">全部领域</option>
          ${board.domains
            .map(
              (d) => `<option value="${escapeHtml(d)}"${f.domain === d ? ' selected' : ''}>${escapeHtml(d)}</option>`,
            )
            .join('')}
        </select>
        <select id="todo-proj-filter" onchange="filterTodos()" aria-label="按主项目筛选" class="${SELECT} max-w-[200px]">
          <option value="">全部项目</option>
          <option value="__none__"${f.project === '__none__' ? ' selected' : ''}>未归项目</option>
          ${board.projects
            .map(
              (p) =>
                `<option value="${escapeHtml(p.id)}"${f.project === p.id ? ' selected' : ''}>${escapeHtml(p.title)}</option>`,
            )
            .join('')}
        </select>
        <select id="todo-tag-filter" onchange="filterTodos()" aria-label="按标签筛选" class="${SELECT}">
          <option value="">全部标签</option>
          ${board.tags
            .map(
              (t) => `<option value="${escapeHtml(t)}"${f.tag === t ? ' selected' : ''}>#${escapeHtml(t)}</option>`,
            )
            .join('')}
        </select>
        <select id="todo-ass-filter" onchange="filterTodos()" aria-label="按负责人筛选" class="${SELECT}">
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
        <select id="todo-quad-filter" onchange="filterTodos()" aria-label="按象限筛选" class="${SELECT}">
          <option value="">全部象限</option>
          ${(['q1', 'q2', 'q3', 'q4'] as const)
            .map(
              (q) => `<option value="${q}"${f.quadrants.includes(q) ? ' selected' : ''}>${q.toUpperCase()}</option>`,
            )
            .join('')}
        </select>
        <select id="todo-status-filter" onchange="filterTodos()" aria-label="按状态筛选" class="${SELECT}">
          <option value="">全部状态</option>
          ${(['backlog', 'todo', 'doing', 'done', 'canceled'] as const)
            .map(
              (s) =>
                `<option value="${s}"${f.statuses.includes(s) ? ' selected' : ''}>${todoStatusLabel(s)}</option>`,
            )
            .join('')}
        </select>
        <select id="todo-size-filter" onchange="filterTodos()" aria-label="每页显示条数" class="${SELECT}">
          <option value="20"${f.size === 20 ? ' selected' : ''}>每页 20 条</option>
          <option value="50"${f.size === 50 ? ' selected' : ''}>每页 50 条</option>
          <option value="12"${f.size === 12 ? ' selected' : ''}>每页 12 条</option>
        </select>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle pt-2.5">
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" id="todo-mine-toggle-btn" onclick="toggleTodoMineFilter()" data-active="${f.assignee === '__me__'}" class="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 text-xs font-medium text-ink-secondary transition-colors hover:border-line-strong hover:bg-surface-subtle hover:text-ink data-[active=true]:border-brand data-[active=true]:bg-brand data-[active=true]:text-brand-fg">
            <span class="h-1.5 w-1.5 rounded-full bg-current opacity-70"></span>
            <span>只看我的</span>
          </button>
          ${renderPillToggle('todo-older-done', '更早完成', f.includeOlderDone, 'todo-older-done-wrap', f.view === 'quadrant')}
          ${renderPillToggle('todo-quad-done', '含已完成', f.includeDoneInQuadrant, 'todo-quad-done-wrap', f.view === 'status')}
          ${renderPillToggle('todo-show-canceled', '已取消', f.showCanceled)}
          ${renderPillToggle('todo-show-frozen', '已冷冻', f.showFrozen)}
        </div>
        <div class="flex items-center gap-3 text-xs text-ink-muted tabular-nums">
          <span id="todo-matched-label">当前视图匹配 ${board.mainMeta.matchedCount} 条 · 活跃总计 ${board.activeTotalCount} 条</span>
          <button type="button" onclick="resetTodoFilters()" class="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25">${ICON.rotateCcw}<span>重置筛选</span></button>
        </div>
      </div>
    </div>

    <div id="todo-board-body">${renderTodoBoardBodyHtml(board)}</div>

    ${
      board.sessionBound
        ? `<div id="quick-todo-modal" class="fixed inset-0 z-50 hidden items-center justify-center bg-black/45 p-4" style="overscroll-behavior: contain" onclick="if(event.target===this)closeQuickTodoModal()">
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
          </div>`
        : ''
    }
  </section>`;
}
