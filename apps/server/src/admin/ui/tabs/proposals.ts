import { escapeHtml, formatShortTime, formatTime, shortId } from '../../helpers.js';
import type { AdminDashboardViewModel } from '../../types.js';
import {
  BTN_SOFT_DANGER,
  BTN_SOFT_SUCCESS,
  CARD,
  exceptionLabel,
  ICON,
  INPUT_SM,
  PILL,
  renderClientBadge,
  renderEmptyState,
  renderPageHeader,
  renderPaginationBar,
} from '../tokens.js';

function exceptionAccentCls(type: string): string {
  switch (type) {
    case 'SENSITIVITY_FUSE':
      return 'border-l-[3px] border-l-vault-dot';
    case 'CONFLICT':
    case 'DESTRUCTIVE':
      return 'border-l-[3px] border-l-danger-dot';
    case 'HIGH_IMPORTANCE':
    case 'QUOTA_CIRCUIT_BREAK':
      return 'border-l-[3px] border-l-warn-dot';
    case 'DECISION_CONFIRM':
      return 'border-l-[3px] border-l-brand';
    default:
      return 'border-l-[3px] border-l-line-strong';
  }
}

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
    'prop-filter inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 text-xs font-medium text-ink-secondary transition-colors hover:border-line-strong hover:bg-surface-subtle hover:text-ink data-[active=true]:border-brand data-[active=true]:bg-brand data-[active=true]:text-brand-fg';

  return `<section class="panel fkb-panel-enter space-y-6 ${vm.activeTab === 'proposals' ? '' : 'hidden'}" data-panel="proposals">
    ${renderPageHeader({
      title: '例外审批队列',
      subtitle: '高重要度变更、决定确认、冲突、L2 熔断或 Dry-Run 期间的入库提案都在这里裁决。',
      actionsHtml: `<span class="${PILL} fkb-badge-neutral px-2.5 py-1 text-xs tabular-nums">待裁决 ${vm.proposals.length} 条 · 历史 ${vm.resolvedProposals.length} 条</span>`,
    })}

    ${
      vm.proposals.length > 0
        ? `<div class="${CARD} flex flex-wrap items-center justify-between gap-2 px-4 py-3">
            <div id="proposal-type-filters" class="flex flex-wrap items-center gap-1.5">
              <button type="button" data-ex-filter="" onclick="filterProposals('')" data-active="true" class="${filterBtnCls}">全部 (${vm.proposals.length})</button>
              ${filterDefs
                .map(({ code, label }) => {
                  const cnt = countsByEx.get(code) ?? 0;
                  return `<button type="button" data-ex-filter="${code}" onclick="filterProposals('${code}')" data-active="false" class="${filterBtnCls}">${label}${cnt > 0 ? ` (${cnt})` : ''}</button>`;
                })
                .join('')}
            </div>
          </div>`
        : ''
    }

    ${
      vm.proposals.length === 0
        ? renderEmptyState('当前没有待裁决提案', '所有入库队列已清空。', ICON.inbox)
        : `<div id="proposals-list" class="space-y-4">
            ${vm.proposals
              .map(({ row: p, previewHtml, requiresTotp }) => {
                const badge = exceptionLabel(p.exception_type);
                return `<article class="proposal-card ${CARD} fkb-card-hover ${exceptionAccentCls(p.exception_type)} p-5 sm:p-6" data-ex="${escapeHtml(p.exception_type)}">
                  <div class="flex flex-wrap items-center justify-between gap-3">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="${badge.cls}">${badge.text}</span>
                      ${p.proposed_action ? `<span class="${PILL} fkb-badge-neutral font-mono">${escapeHtml(p.proposed_action)}</span>` : ''}
                      ${requiresTotp ? `<span class="${PILL} fkb-badge-warn">模式 B</span>` : ''}
                      ${renderClientBadge(p.proposer_client_id, clientLabels)}
                    </div>
                    <div class="flex flex-wrap items-center gap-3 text-xs text-ink-muted">
                      <span class="font-mono" title="${escapeHtml(p.proposal_id)}">${escapeHtml(shortId(p.proposal_id))}</span>
                      <span class="font-mono tabular-nums">${escapeHtml(formatTime(p.created_at))}</span>
                    </div>
                  </div>
                  <div class="mt-4 grid grid-cols-1 gap-4 rounded-xl border border-line-subtle bg-surface-subtle/70 p-4 text-sm md:grid-cols-2">
                    <div class="space-y-1.5">
                      <div class="text-[11px] font-medium text-ink-muted">旧内容</div>
                      <div class="text-xs leading-relaxed text-ink-secondary break-words">${escapeHtml(p.old_summary_line ?? '新建条目 / 熔断捕获')}</div>
                    </div>
                    <div class="space-y-1.5 md:border-l md:border-line-subtle md:pl-4">
                      <div class="text-[11px] font-medium text-ink-muted">建议修改</div>
                      <div class="text-xs font-medium leading-relaxed text-ink break-words">${escapeHtml(p.new_summary_line)}</div>
                    </div>
                    <div class="border-t border-line-subtle pt-2.5 text-xs text-ink-secondary md:col-span-2">
                      <span class="text-ink-muted">来源：</span>${escapeHtml(p.source_line)}
                    </div>
                  </div>
                  <details class="group mt-3.5">
                    <summary class="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-ink-secondary transition-colors hover:text-ink">
                      ${ICON.chevron}<span>查看完整载荷与 Diff</span>
                    </summary>
                    <div class="mt-3 rounded-xl border border-line-subtle bg-surface-subtle/40 p-4">${previewHtml}</div>
                  </details>
                  <div class="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line-subtle pt-4">
                    <span class="text-xs ${requiresTotp ? 'fkb-text-warn font-medium' : 'text-ink-muted'}">
                      ${requiresTotp ? '高危变更：须输入本人 6 位个人 TOTP 动态码方可批准落库。' : '确认摘要与 Diff 无误后可批准入库。'}
                    </span>
                    <div class="flex flex-wrap items-center gap-2 sm:ml-auto">
                      <form method="post" action="/proposals/${encodeURIComponent(p.proposal_id)}/reject?tab=proposals" data-confirm="确认拒绝并清理该提案？" onsubmit="return confirm(this.dataset.confirm)">
                        <button type="submit" class="${BTN_SOFT_DANGER} h-8 px-3.5 py-0 text-xs">拒绝</button>
                      </form>
                      <form method="post" action="/proposals/${encodeURIComponent(p.proposal_id)}/approve?tab=proposals" class="inline-flex flex-wrap items-center gap-2">
                        ${
                          requiresTotp
                            ? `<input name="totp" placeholder="个人 6 位动态码" inputmode="numeric" maxlength="6" required title="模式 B：批准既有 L2 档案作废或合并须提交本人 6 位个人 TOTP 动态码" class="${INPUT_SM} w-36 font-mono tracking-wider" />`
                            : ''
                        }
                        <button type="submit" class="${BTN_SOFT_SUCCESS} h-8 px-4 py-0 text-xs">${requiresTotp ? '验码同意入库' : '同意入库'}</button>
                      </form>
                    </div>
                  </div>
                </article>`;
              })
              .join('')}
          </div>
          <div id="proposals-empty-filter" class="${CARD} hidden py-10 text-center text-xs text-ink-muted">没有符合当前筛选类型的待裁决提案。</div>
          ${renderPaginationBar({ key: 'proposals', defaultSize: 5, sizeOptions: [5, 10, 20], cardWrap: true })}`
    }

    <details class="group ${CARD} overflow-hidden" ${vm.resolvedProposals.length > 0 ? 'open' : ''}>
      <summary class="flex cursor-pointer items-center justify-between px-5 py-4 text-sm font-semibold text-ink transition-colors hover:bg-surface-subtle/60">
        <span class="inline-flex items-center gap-2">${ICON.chevron}<span>历史裁决记录</span></span>
        <span class="${PILL} fkb-badge-neutral font-mono tabular-nums">${vm.resolvedProposals.length} 条</span>
      </summary>
      <div class="border-t border-line-subtle">
        ${
          vm.resolvedProposals.length === 0
            ? `<div class="py-8 text-center text-xs text-ink-muted">暂无历史裁决记录。</div>`
            : `<div class="overflow-x-auto">
                <table class="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr class="border-b border-line-subtle bg-surface-subtle/65 text-ink-muted">
                      <th class="px-5 py-2.5 font-medium">类型</th>
                      <th class="px-4 py-2.5 font-medium">来源</th>
                      <th class="px-4 py-2.5 font-medium">摘要</th>
                      <th class="px-4 py-2.5 font-medium">结果</th>
                      <th class="px-5 py-2.5 text-right font-medium">时间</th>
                    </tr>
                  </thead>
                  <tbody id="resolved-proposals-tbody" class="divide-y divide-line-subtle">
                    ${vm.resolvedProposals
                      .map((p) => {
                        const badge = exceptionLabel(p.exception_type);
                        return `<tr class="hover:bg-surface-subtle/50">
                          <td class="px-5 py-3"><span class="${badge.cls}">${badge.text}</span></td>
                          <td class="px-4 py-3">${renderClientBadge(p.proposer_client_id, clientLabels)}</td>
                          <td class="px-4 py-3 text-ink-secondary max-w-md break-words">${escapeHtml(p.new_summary_line)}</td>
                          <td class="px-4 py-3"><span class="${PILL} ${p.status === 'APPROVED' ? 'fkb-badge-ok' : 'fkb-badge-danger'}">${p.status === 'APPROVED' ? '已批准' : '已拒绝'}</span></td>
                          <td class="px-5 py-3 text-right font-mono text-ink-muted whitespace-nowrap tabular-nums">${escapeHtml(formatShortTime(p.resolved_at ?? p.created_at))}</td>
                        </tr>`;
                      })
                      .join('')}
                  </tbody>
                </table>
              </div>
              ${renderPaginationBar({ key: 'resolvedProposals', defaultSize: 10, sizeOptions: [10, 20, 50] })}`
        }
      </div>
    </details>
  </section>`;
}
