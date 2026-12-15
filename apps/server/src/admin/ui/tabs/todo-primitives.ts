import type { TodoQuadrant, TodoStatus } from '@fkb/schema';
import { escapeHtml, formatTime } from '../../helpers.js';
import type { TodoCardView } from '../../todos.js';
import { avatarToneFor, ICON, PILL } from '../tokens.js';

export const STATUS_COLUMNS: Array<{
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

export const QUADRANT_CELLS: Array<{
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

export function toShanghaiDatetimeLocal(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const parts = Object.fromEntries(
    SHANGHAI_PARTS_FMT.formatToParts(d).map((p) => [p.type, p.value]),
  );
  const hour = parts['hour'] === '24' ? '00' : (parts['hour'] ?? '00');
  return `${parts['year']}-${parts['month']}-${parts['day']}T${hour}:${parts['minute']}`;
}

export function formatShortMonthDay(iso?: string): string {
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

export function statusPill(status: TodoStatus): string {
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

export type ChecklistLine =
  | { kind: 'check'; checked: boolean; text: string; rawLineIndex: number }
  | { kind: 'text'; text: string; rawLineIndex: number };

export interface ChecklistStats {
  done: number;
  total: number;
  lines: ChecklistLine[];
}

export function parseChecklistStats(body: string): ChecklistStats {
  let done = 0;
  let total = 0;
  const lines: ChecklistLine[] = [];
  const rawLines = body.split(/\r\n?|\n/);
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

export function renderDueChip(card: TodoCardView): string {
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

export function renderAjaxActionForm(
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

export function renderAssigneeChip(card: TodoCardView): string {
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
