import { escapeHtml, formatShortTime, formatTime, parseJsonArray, shortId } from '../../helpers.js';
import type { AdminDashboardViewModel } from '../../types.js';
import {
  BTN_SOFT_DANGER,
  BTN_SOFT_SUCCESS,
  CARD,
  ICON,
  INPUT,
  PILL,
  renderClientBadge,
  renderEmptyState,
  renderPaginationBar,
  ticketStatusBadge,
} from '../tokens.js';

/** 渲染「L2 访问票据放行台」页签 */
export function renderTicketsTab(
  vm: AdminDashboardViewModel,
  clientLabels: Map<string, string>,
): string {
  const entryTitleById = new Map<string, string>(vm.entries.map((e) => [e.id, e.stub_title]));

  return `<section class="panel space-y-5 ${vm.activeTab === 'tickets' ? '' : 'hidden'}" data-panel="tickets">
    <header>
      <h1 class="text-xl font-semibold tracking-tight text-slate-900">L2 访问票据放行台</h1>
      <p class="mt-1 text-sm text-slate-500">当 Agent 申请查阅加密（L2）条目时，可在此授予限时、限次的临时读取票据。</p>
    </header>

    ${
      vm.pendingTickets.length === 0
        ? renderEmptyState('当前没有待审批的访问票据', 'AI 客户端发起 L2 读取申请后会出现在这里。')
        : `<div id="pending-tickets-list" class="space-y-4">
            ${vm.pendingTickets
              .map((t) => {
                const targetIds = parseJsonArray(t.target_ids_json);
                const targetChips = targetIds
                  .map((id) => {
                    const title = entryTitleById.get(id);
                    return title
                      ? `<span class="inline-flex items-center gap-1 rounded-md bg-white px-2 py-0.5 text-xs font-medium text-slate-800 ring-1 ring-inset ring-slate-200">${escapeHtml(title)} <span class="font-mono text-[11px] text-slate-400">${escapeHtml(shortId(id))}</span></span>`
                      : `<code class="rounded bg-white px-1.5 py-0.5 font-mono text-xs text-slate-600 ring-1 ring-inset ring-slate-200">${escapeHtml(shortId(id))}</code>`;
                  })
                  .join(' ');
                return `<article class="pending-ticket-card ${CARD} p-5">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex items-center gap-2">
                      <span class="${PILL} ${t.mode === 'curate' ? 'bg-violet-50 text-violet-700' : 'bg-slate-100 text-slate-700'}">${t.mode === 'curate' ? '管家整理' : '单次查阅'}</span>
                      ${renderClientBadge(t.client_id, clientLabels)}
                      <span class="font-mono text-xs text-slate-400" title="${escapeHtml(t.ticket_id)}">${escapeHtml(shortId(t.ticket_id))}</span>
                    </div>
                    <span class="font-mono text-xs text-slate-400">${escapeHtml(formatTime(t.created_at))}</span>
                  </div>
                  <div class="mt-3.5 space-y-2 rounded-xl bg-slate-50/80 p-4 text-sm">
                    <div class="flex gap-4"><span class="w-16 shrink-0 text-xs text-slate-400">申请意图</span><span class="font-medium text-slate-900">${escapeHtml(t.intent)}</span></div>
                    <div class="flex items-start gap-4"><span class="w-16 shrink-0 pt-0.5 text-xs text-slate-400">目标条目</span><div class="flex flex-wrap gap-1.5">${targetChips}</div></div>
                  </div>
                  <div class="mt-4 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-4">
                    <form method="post" action="/tickets/${encodeURIComponent(t.ticket_id)}/approve?tab=tickets" class="flex flex-wrap items-center gap-2">
                      ${vm.totpRequired ? `<input name="totp" placeholder="TOTP 6位码" required class="${INPUT} !w-32" />` : ''}
                      <input name="ttl_minutes" type="number" min="1" max="120" value="15" class="${INPUT} !w-16 text-center" />
                      <span class="text-xs text-slate-400">分钟</span>
                      <input name="max_reads" type="number" min="1" max="20" value="3" class="${INPUT} !w-14 text-center" />
                      <span class="text-xs text-slate-400">次</span>
                      <button type="submit" class="${BTN_SOFT_SUCCESS}">批准放行</button>
                    </form>
                    <form method="post" action="/tickets/${encodeURIComponent(t.ticket_id)}/deny?tab=tickets">
                      <button type="submit" class="${BTN_SOFT_DANGER}">拒绝</button>
                    </form>
                  </div>
                </article>`;
              })
              .join('')}
          </div>
          ${renderPaginationBar({ key: 'pendingTickets', defaultSize: 5, sizeOptions: [5, 10, 20], cardWrap: true })}`
    }

    <details class="group ${CARD} p-5" ${vm.pendingTickets.length === 0 && vm.recentTickets.length > 0 ? 'open' : ''}>
      <summary class="flex cursor-pointer items-center justify-between text-sm font-medium text-slate-700">
        <span class="inline-flex items-center gap-2">${ICON.chevron}<span>历史票据与用量</span></span>
        <span class="font-mono text-xs text-slate-400">${vm.recentTickets.length} 条</span>
      </summary>
      <div class="mt-4 border-t border-slate-100 pt-4">
        ${
          vm.recentTickets.length === 0
            ? `<div class="py-4 text-center text-xs text-slate-400">暂无历史票据。</div>`
            : `<div class="overflow-x-auto">
                <table class="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr class="border-b border-slate-100 text-slate-400">
                      <th class="pb-2 font-medium">申请方</th>
                      <th class="pb-2 font-medium">意图</th>
                      <th class="pb-2 font-medium">读取用量</th>
                      <th class="pb-2 font-medium">状态</th>
                      <th class="pb-2 text-right font-medium">过期时间</th>
                    </tr>
                  </thead>
                  <tbody id="recent-tickets-tbody" class="divide-y divide-slate-100">
                    ${vm.recentTickets
                      .map((t) => {
                        const pct = t.max_reads > 0 ? Math.min(100, Math.round((t.used_reads / t.max_reads) * 100)) : 0;
                        return `<tr>
                          <td class="py-2.5 pr-3">${renderClientBadge(t.client_id, clientLabels)}</td>
                          <td class="py-2.5 pr-3 text-slate-800">${escapeHtml(t.intent)}</td>
                          <td class="py-2.5 pr-3">
                            <div class="flex items-center gap-2">
                              <div class="h-1.5 w-14 overflow-hidden rounded-full bg-slate-100"><div class="h-full bg-slate-700" style="width:${pct}%"></div></div>
                              <span class="font-mono text-slate-500">${t.used_reads}/${t.max_reads}</span>
                            </div>
                          </td>
                          <td class="py-2.5 pr-3">${ticketStatusBadge(t.status)}</td>
                          <td class="py-2.5 text-right font-mono text-slate-400 whitespace-nowrap">${escapeHtml(formatShortTime(t.expires_at))}</td>
                        </tr>`;
                      })
                      .join('')}
                  </tbody>
                </table>
              </div>
              <div class="-mx-5 -mb-5 mt-4 overflow-hidden rounded-b-2xl">
                ${renderPaginationBar({ key: 'recentTickets', defaultSize: 5, sizeOptions: [5, 10, 20] })}
              </div>`
        }
      </div>
    </details>
  </section>`;
}
