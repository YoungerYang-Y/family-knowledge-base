import { escapeHtml, formatShortTime, formatTime, parseJsonArray, shortId } from '../../helpers.js';
import type { AdminDashboardViewModel } from '../../types.js';
import {
  BTN_SOFT_DANGER,
  BTN_SOFT_SUCCESS,
  CARD,
  ICON,
  INPUT_SM,
  PILL,
  renderClientBadge,
  renderEmptyState,
  renderKpiCard,
  renderPageHeader,
  renderPaginationBar,
  ticketStatusBadge,
} from '../tokens.js';

/** 渲染「L2 访问票据放行台」页签 */
export function renderTicketsTab(
  vm: AdminDashboardViewModel,
  clientLabels: Map<string, string>,
): string {
  const entryTitleById = new Map<string, string>(vm.entries.map((e) => [e.id, e.stub_title]));
  const approvedCount = vm.recentTickets.filter((t) => t.status === 'APPROVED').length;

  return `<section class="panel fkb-panel-enter space-y-6 ${vm.activeTab === 'tickets' ? '' : 'hidden'}" data-panel="tickets">
    ${renderPageHeader({
      title: 'L2 访问票据放行台',
      subtitle: '当 Agent 申请查阅加密（L2）条目时，可在此授予限时、限次的临时读取票据。',
    })}

    <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
      ${renderKpiCard({
        label: '待审批票据',
        value: vm.pendingTickets.length,
        subtext: vm.pendingTickets.length > 0 ? '需人工核对意图后放行' : '暂无待放行申请',
        iconHtml: ICON.key,
        iconToneCls: vm.pendingTickets.length > 0 ? 'fkb-badge-warn' : 'fkb-badge-neutral',
        valueToneCls: vm.pendingTickets.length > 0 ? 'fkb-text-warn' : 'text-ink',
      })}
      ${renderKpiCard({
        label: '历史票据记录',
        value: vm.recentTickets.length,
        subtext: `当前有效已批准 ${approvedCount} 张`,
        iconHtml: ICON.clock,
        iconToneCls: 'fkb-badge-brand',
      })}
      ${renderKpiCard({
        label: 'L2 密钥环状态',
        value: vm.unlocked ? '已解锁' : '已锁定',
        subtext: vm.unlocked ? '允许票据核验与临时解密' : '点击前往「安全与运维」解锁',
        iconHtml: vm.unlocked ? ICON.unlock : ICON.lock,
        iconToneCls: vm.unlocked ? 'fkb-badge-ok' : 'fkb-badge-warn',
        valueToneCls: vm.unlocked ? 'fkb-text-ok' : 'fkb-text-warn',
        onClick: "switchTab('governance')",
      })}
    </div>

    ${
      vm.pendingTickets.length === 0
        ? renderEmptyState('当前没有待审批的访问票据', 'AI 客户端发起 L2 读取申请后会出现在这里。', ICON.key)
        : `<div id="pending-tickets-list" class="space-y-4">
            ${vm.pendingTickets
              .map((t) => {
                const targetIds = parseJsonArray(t.target_ids_json);
                const targetChips = targetIds
                  .map((id) => {
                    const summary = vm.ticketTargetSummaries?.[id];
                    if (summary) {
                      const cls = summary.private_masked
                        ? 'inline-flex items-center gap-1 rounded-md border border-line bg-surface-subtle px-2 py-0.5 text-xs font-medium text-ink-secondary'
                        : 'inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2 py-0.5 text-xs font-medium text-ink';
                      return `<span class="${cls}">${escapeHtml(summary.stub_title)} <span class="font-mono text-[11px] text-ink-muted">${escapeHtml(shortId(id))}</span></span>`;
                    }
                    const title = entryTitleById.get(id);
                    return title
                      ? `<span class="inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2 py-0.5 text-xs font-medium text-ink">${escapeHtml(title)} <span class="font-mono text-[11px] text-ink-muted">${escapeHtml(shortId(id))}</span></span>`
                      : `<code class="rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-xs text-ink-secondary">${escapeHtml(shortId(id))}</code>`;
                  })
                  .join(' ');
                return `<article class="pending-ticket-card ${CARD} fkb-card-hover border-l-[3px] border-l-vault-dot p-5 sm:p-6">
                  <div class="flex flex-wrap items-center justify-between gap-3">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="${PILL} ${t.mode === 'curate' ? 'fkb-badge-vault' : 'fkb-badge-neutral'}">${t.mode === 'curate' ? '管家整理' : '单次查阅'}</span>
                      ${renderClientBadge(t.client_id, clientLabels)}
                    </div>
                    <div class="flex flex-wrap items-center gap-3 text-xs text-ink-muted">
                      <span class="font-mono" title="${escapeHtml(t.ticket_id)}">${escapeHtml(shortId(t.ticket_id))}</span>
                      <span class="font-mono tabular-nums">${escapeHtml(formatTime(t.created_at))}</span>
                    </div>
                  </div>
                  <div class="mt-4 space-y-3 rounded-xl border border-line-subtle bg-surface-subtle/70 p-4 text-sm">
                    <div class="flex flex-col gap-1 sm:flex-row sm:gap-3">
                      <span class="w-20 shrink-0 text-xs font-medium text-ink-muted">申请意图</span>
                      <span class="min-w-0 flex-1 text-xs font-medium leading-relaxed text-ink break-words">${escapeHtml(t.intent)}</span>
                    </div>
                    <div class="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:gap-3">
                      <span class="w-20 shrink-0 pt-0.5 text-xs font-medium text-ink-muted">目标条目</span>
                      <div class="flex flex-wrap gap-1.5">${targetChips}</div>
                    </div>
                  </div>
                  <div class="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line-subtle pt-4">
                    <form id="ticket-approve-${escapeHtml(t.ticket_id)}" method="post" action="/tickets/${encodeURIComponent(t.ticket_id)}/approve?tab=tickets" class="flex flex-1 flex-wrap items-center gap-3">
                      <label class="inline-flex items-center gap-2 text-xs text-ink-secondary">
                        <span class="shrink-0 text-ink-muted">动态码</span>
                        <input name="totp" placeholder="个人 6 位码" inputmode="numeric" maxlength="6" required title="须提交新的个人 TOTP 动态码，刚登录用过的动态码请等待下一枚" class="${INPUT_SM} w-32 font-mono tracking-wider" />
                      </label>
                      <label class="inline-flex items-center gap-1.5 text-xs text-ink-secondary">
                        <span class="shrink-0 text-ink-muted">有效期</span>
                        <input name="ttl_minutes" type="number" min="1" max="1440" value="15" class="${INPUT_SM} w-16 text-center tabular-nums" />
                        <span>分钟</span>
                      </label>
                      <label class="inline-flex items-center gap-1.5 text-xs text-ink-secondary">
                        <span class="shrink-0 text-ink-muted">限读</span>
                        <input name="max_reads" type="number" min="1" max="50" value="3" class="${INPUT_SM} w-14 text-center tabular-nums" />
                        <span>次</span>
                      </label>
                    </form>
                    <div class="flex items-center gap-2 sm:ml-auto">
                      <form method="post" action="/tickets/${encodeURIComponent(t.ticket_id)}/deny?tab=tickets">
                        <button type="submit" class="${BTN_SOFT_DANGER} h-8 px-3.5 py-0 text-xs">拒绝</button>
                      </form>
                      <button type="submit" form="ticket-approve-${escapeHtml(t.ticket_id)}" class="${BTN_SOFT_SUCCESS} h-8 px-4 py-0 text-xs">批准放行</button>
                    </div>
                  </div>
                </article>`;
              })
              .join('')}
          </div>
          ${renderPaginationBar({ key: 'pendingTickets', defaultSize: 5, sizeOptions: [5, 10, 20], cardWrap: true })}`
    }

    <details class="group ${CARD} overflow-hidden" ${vm.recentTickets.length > 0 ? 'open' : ''}>
      <summary class="flex cursor-pointer items-center justify-between px-5 py-4 text-sm font-semibold text-ink transition-colors hover:bg-surface-subtle/60">
        <span class="inline-flex items-center gap-2">${ICON.chevron}<span>历史票据与用量</span></span>
        <span class="${PILL} fkb-badge-neutral font-mono tabular-nums">${vm.recentTickets.length} 条</span>
      </summary>
      <div class="border-t border-line-subtle">
        ${
          vm.recentTickets.length === 0
            ? `<div class="py-8 text-center text-xs text-ink-muted">暂无历史票据。</div>`
            : `<div class="overflow-x-auto">
                <table class="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr class="border-b border-line-subtle bg-surface-subtle/65 text-ink-muted">
                      <th class="px-5 py-2.5 font-medium">申请方</th>
                      <th class="px-4 py-2.5 font-medium">意图</th>
                      <th class="px-4 py-2.5 font-medium">读取用量</th>
                      <th class="px-4 py-2.5 font-medium">状态</th>
                      <th class="px-5 py-2.5 text-right font-medium">过期时间</th>
                    </tr>
                  </thead>
                  <tbody id="recent-tickets-tbody" class="divide-y divide-line-subtle">
                    ${vm.recentTickets
                      .map((t) => {
                        const pct = t.max_reads > 0 ? Math.min(100, Math.round((t.used_reads / t.max_reads) * 100)) : 0;
                        return `<tr class="hover:bg-surface-subtle/50">
                          <td class="px-5 py-3">${renderClientBadge(t.client_id, clientLabels)}</td>
                          <td class="px-4 py-3 text-ink max-w-md break-words">${escapeHtml(t.intent)}</td>
                          <td class="px-4 py-3">
                            <div class="flex items-center gap-2">
                              <div class="h-1.5 w-16 overflow-hidden rounded-full bg-surface-muted"><div class="h-full bg-brand" style="width:${pct}%"></div></div>
                              <span class="font-mono text-ink-secondary tabular-nums">${t.used_reads}/${t.max_reads}</span>
                            </div>
                          </td>
                          <td class="px-4 py-3">${ticketStatusBadge(t.status)}</td>
                          <td class="px-5 py-3 text-right font-mono text-ink-muted whitespace-nowrap tabular-nums">${escapeHtml(formatShortTime(t.expires_at))}</td>
                        </tr>`;
                      })
                      .join('')}
                  </tbody>
                </table>
              </div>
              ${renderPaginationBar({ key: 'recentTickets', defaultSize: 5, sizeOptions: [5, 10, 20] })}`
        }
      </div>
    </details>
  </section>`;
}
