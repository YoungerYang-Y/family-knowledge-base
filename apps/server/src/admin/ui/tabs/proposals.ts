import { escapeHtml, formatShortTime, formatTime, shortId } from '../../helpers.js';
import type { AdminDashboardViewModel } from '../../types.js';
import {
  BTN_SOFT_DANGER,
  BTN_SOFT_SUCCESS,
  CARD,
  exceptionLabel,
  ICON,
  PILL,
  renderClientBadge,
  renderEmptyState,
  renderPaginationBar,
} from '../tokens.js';

/** 渲染「例外审批队列」页签 */
export function renderProposalsTab(
  vm: AdminDashboardViewModel,
  clientLabels: Map<string, string>,
): string {
  const countsByEx = new Map<string, number>();
  for (const { row } of vm.proposals) {
    countsByEx.set(row.exception_type, (countsByEx.get(row.exception_type) ?? 0) + 1);
  }
  const filterDefs: Array<{ code: string; label: string }> = [
    { code: 'DECISION_CONFIRM', label: '决定待确认' },
    { code: 'SENSITIVITY_FUSE', label: 'L2 熔断' },
    { code: 'HIGH_IMPORTANCE', label: '高重要度' },
    { code: 'CONFLICT', label: '冲突/争议' },
    { code: 'DESTRUCTIVE', label: '破坏性' },
    { code: 'QUOTA_CIRCUIT_BREAK', label: '配额熔断' },
    { code: 'DRY_RUN_AUTO', label: 'Dry-Run' },
  ];
  const filterBtnCls =
    'prop-filter cursor-pointer rounded-full border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 data-[active=true]:border-slate-900 data-[active=true]:bg-slate-900 data-[active=true]:text-white';

  return `<section class="panel space-y-5 ${vm.activeTab === 'proposals' ? '' : 'hidden'}" data-panel="proposals">
    <header class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 class="text-xl font-semibold tracking-tight text-slate-900">例外审批队列</h1>
        <p class="mt-1 text-sm text-slate-500">高重要度变更、决定确认、冲突、L2 熔断或 Dry-Run 期间的入库提案都在这里裁决。</p>
      </div>
      ${
        vm.proposals.length > 0
          ? `<div id="proposal-type-filters" class="flex flex-wrap items-center gap-1.5">
              <button type="button" data-ex-filter="" onclick="filterProposals('')" data-active="true" class="${filterBtnCls}">全部 (${vm.proposals.length})</button>
              ${filterDefs
                .map(({ code, label }) => {
                  const cnt = countsByEx.get(code) ?? 0;
                  return `<button type="button" data-ex-filter="${code}" onclick="filterProposals('${code}')" data-active="false" class="${filterBtnCls}">${label}${cnt > 0 ? ` (${cnt})` : ''}</button>`;
                })
                .join('')}
            </div>`
          : ''
      }
    </header>

    ${
      vm.proposals.length === 0
        ? renderEmptyState('当前没有待裁决提案', '所有入库队列已清空。')
        : `<div id="proposals-list" class="space-y-4">
            ${vm.proposals
              .map(({ row: p, previewHtml }) => {
                const badge = exceptionLabel(p.exception_type);
                return `<article class="proposal-card ${CARD} p-5" data-ex="${escapeHtml(p.exception_type)}">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="${badge.cls}">${badge.text}</span>
                      ${renderClientBadge(p.proposer_client_id, clientLabels)}
                      <span class="font-mono text-xs text-slate-400" title="${escapeHtml(p.proposal_id)}">${escapeHtml(shortId(p.proposal_id))}</span>
                    </div>
                    <span class="font-mono text-xs text-slate-400">${escapeHtml(formatTime(p.created_at))}</span>
                  </div>
                  <div class="mt-3.5 space-y-2 rounded-xl bg-slate-50/80 p-4 text-sm">
                    <div class="flex gap-4"><span class="w-16 shrink-0 text-xs text-slate-400">旧内容</span><span class="text-slate-600">${escapeHtml(p.old_summary_line ?? '新建条目 / 熔断捕获')}</span></div>
                    <div class="flex gap-4"><span class="w-16 shrink-0 text-xs text-slate-400">建议修改</span><span class="font-medium text-slate-900">${escapeHtml(p.new_summary_line)}</span></div>
                    <div class="flex gap-4"><span class="w-16 shrink-0 text-xs text-slate-400">来源</span><span class="text-slate-500">${escapeHtml(p.source_line)}</span></div>
                  </div>
                  <details class="group mt-3">
                    <summary class="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-slate-500 hover:text-slate-900">
                      ${ICON.chevron}<span>查看完整载荷与 Diff</span>
                    </summary>
                    <div class="mt-2">${previewHtml}</div>
                  </details>
                  <div class="mt-4 flex items-center gap-2 border-t border-slate-100 pt-4">
                    <form method="post" action="/proposals/${encodeURIComponent(p.proposal_id)}/approve?tab=proposals">
                      <button type="submit" class="${BTN_SOFT_SUCCESS}">同意入库</button>
                    </form>
                    <form method="post" action="/proposals/${encodeURIComponent(p.proposal_id)}/reject?tab=proposals" onsubmit="return confirm('确认拒绝并清理该提案？')">
                      <button type="submit" class="${BTN_SOFT_DANGER}">拒绝</button>
                    </form>
                  </div>
                </article>`;
              })
              .join('')}
          </div>
          <div id="proposals-empty-filter" class="${CARD} hidden py-10 text-center text-xs text-slate-400">没有符合当前筛选类型的待裁决提案。</div>
          ${renderPaginationBar({ key: 'proposals', defaultSize: 5, sizeOptions: [5, 10, 20], cardWrap: true })}`
    }

    <details class="group ${CARD} p-5" ${vm.proposals.length === 0 && vm.resolvedProposals.length > 0 ? 'open' : ''}>
      <summary class="flex cursor-pointer items-center justify-between text-sm font-medium text-slate-700">
        <span class="inline-flex items-center gap-2">${ICON.chevron}<span>历史裁决记录</span></span>
        <span class="font-mono text-xs text-slate-400">${vm.resolvedProposals.length} 条</span>
      </summary>
      <div class="mt-4 border-t border-slate-100 pt-4">
        ${
          vm.resolvedProposals.length === 0
            ? `<div class="py-4 text-center text-xs text-slate-400">暂无历史裁决记录。</div>`
            : `<div class="overflow-x-auto">
                <table class="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr class="border-b border-slate-100 text-slate-400">
                      <th class="pb-2 font-medium">类型</th>
                      <th class="pb-2 font-medium">来源</th>
                      <th class="pb-2 font-medium">摘要</th>
                      <th class="pb-2 font-medium">结果</th>
                      <th class="pb-2 text-right font-medium">时间</th>
                    </tr>
                  </thead>
                  <tbody id="resolved-proposals-tbody" class="divide-y divide-slate-100">
                    ${vm.resolvedProposals
                      .map((p) => {
                        const badge = exceptionLabel(p.exception_type);
                        return `<tr>
                          <td class="py-2.5 pr-3"><span class="${badge.cls}">${badge.text}</span></td>
                          <td class="py-2.5 pr-3">${renderClientBadge(p.proposer_client_id, clientLabels)}</td>
                          <td class="py-2.5 pr-3 text-slate-700">${escapeHtml(p.new_summary_line)}</td>
                          <td class="py-2.5 pr-3"><span class="${PILL} ${p.status === 'APPROVED' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}">${p.status === 'APPROVED' ? '已批准' : '已拒绝'}</span></td>
                          <td class="py-2.5 text-right font-mono text-slate-400 whitespace-nowrap">${escapeHtml(formatShortTime(p.resolved_at ?? p.created_at))}</td>
                        </tr>`;
                      })
                      .join('')}
                  </tbody>
                </table>
              </div>
              <div class="-mx-5 -mb-5 mt-4 overflow-hidden rounded-b-2xl">
                ${renderPaginationBar({ key: 'resolvedProposals', defaultSize: 10, sizeOptions: [10, 20, 50] })}
              </div>`
        }
      </div>
    </details>
  </section>`;
}
