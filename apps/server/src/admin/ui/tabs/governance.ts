import { escapeHtml, formatBytes, formatShortTime } from '../../helpers.js';
import type { AdminDashboardViewModel } from '../../types.js';
import {
  auditActionLabel,
  BTN_DARK,
  BTN_GHOST,
  BTN_SOFT_DANGER,
  CARD,
  ICON,
  INPUT,
  INPUT_SM,
  PILL,
  renderClientBadge,
  renderPageHeader,
  renderPaginationBar,
} from '../tokens.js';

/** 渲染「安全与运维」页签 */
export function renderGovernanceTab(
  vm: AdminDashboardViewModel,
  clientLabels: Map<string, string>,
): string {
  const hasBatches = vm.recentBatches.length > 0;

  return `<section class="panel fkb-panel-enter space-y-6 ${vm.activeTab === 'governance' ? '' : 'hidden'}" data-panel="governance">
    ${renderPageHeader({
      title: '安全与运维',
      subtitle: '管理 L2 加密密钥环、自动归档总闸、索引重建、批次回滚与不可篡改审计日志。',
    })}

    <div class="grid grid-cols-1 gap-5 lg:grid-cols-3">
      <div class="${CARD} flex flex-col justify-between p-5">
        <div>
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span class="flex h-8 w-8 items-center justify-center rounded-xl ${vm.unlocked ? 'fkb-badge-ok' : 'fkb-badge-warn'}">${vm.unlocked ? ICON.unlock : ICON.lock}</span>
              <h2 class="text-sm font-semibold text-ink">L2 密钥环</h2>
            </div>
            <span class="${PILL} ${vm.unlocked ? 'fkb-badge-ok' : 'fkb-badge-warn'} font-mono">
              ${vm.unlocked ? 'UNLOCKED' : 'LOCKED'}
            </span>
          </div>
          <p class="mt-3 text-xs leading-relaxed text-ink-secondary">
            ${vm.unlocked ? '私钥当前驻留内存，可预览 L2 审批载荷、临时解密归档 L2 以及放行已批准票据。用完建议及时锁定清零内存。' : '锁定状态下仍支持公钥加密写入，但无法解密已有 L2 内容。'}
          </p>
        </div>
        <div class="mt-4 border-t border-line-subtle pt-4">
          ${
            vm.unlocked
              ? `<form method="post" action="/vault/lock?tab=governance">
                  <button type="submit" class="${BTN_GHOST} w-full">${ICON.lock}<span>立即锁定并清零内存</span></button>
                </form>`
              : `<form method="post" action="/vault/unlock?tab=governance" class="flex items-center gap-2">
                  <input type="password" name="passphrase" placeholder="输入主口令解锁…" required class="${INPUT} flex-1" />
                  <button type="submit" class="${BTN_DARK} shrink-0">解锁</button>
                </form>`
          }
        </div>
      </div>

      <div class="${CARD} flex flex-col justify-between p-5">
        <div>
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span class="flex h-8 w-8 items-center justify-center rounded-xl ${vm.dryRun ? 'fkb-badge-neutral' : 'fkb-badge-ok'}">${ICON.sliders}</span>
              <h2 class="text-sm font-semibold text-ink">自动归档开关（Dry-Run）</h2>
            </div>
            <span class="${PILL} ${vm.dryRun ? 'fkb-badge-neutral' : 'fkb-badge-ok'}">${vm.dryRun ? '观察模式 ON' : '正式模式'}</span>
          </div>
          <p class="mt-3 text-xs leading-relaxed text-ink-secondary">
            观察模式下，常态提案会先进入审批队列供人工确认；满 14 天观察期且各项指标达标后可切为正式模式。
          </p>
        </div>
        <div class="mt-4 border-t border-line-subtle pt-4">
          <form method="post" action="/dry-run?tab=governance">
            <input type="hidden" name="enabled" value="${vm.dryRun ? 'false' : 'true'}" />
            <button type="submit" class="${vm.dryRun ? BTN_DARK : BTN_GHOST} w-full">${vm.dryRun ? '切为正式自动归档' : '切回 Dry-Run 观察模式'}</button>
          </form>
        </div>
      </div>

      <div class="${CARD} flex flex-col justify-between p-5">
        <div>
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span class="flex h-8 w-8 items-center justify-center rounded-xl fkb-badge-brand">${ICON.layers}</span>
              <h2 class="text-sm font-semibold text-ink">运维工具箱</h2>
            </div>
            <span class="font-mono text-[11px] text-ink-muted">${escapeHtml(vm.stats.gitHead ? vm.stats.gitHead.slice(0, 8) : 'HEAD —')}</span>
          </div>
          <p class="mt-3 text-xs leading-relaxed text-ink-secondary">
            可随时从 Git 与 JSONL 无损重建搜索索引，或手动触发一次系统巡检（当前附件库 ${vm.stats.casCount} 文件 · ${formatBytes(vm.stats.casTotalBytes)}）。
          </p>
        </div>
        <div class="mt-4 flex flex-wrap items-center gap-2 border-t border-line-subtle pt-4">
          <form method="post" action="/ops/reconcile?tab=governance" class="flex-1">
            <button type="submit" class="${BTN_GHOST} w-full text-xs">重建索引 (Reconcile)</button>
          </form>
          <form method="post" action="/ops/patrol?tab=governance" class="flex-1">
            <button type="submit" class="${BTN_GHOST} w-full text-xs">立即巡检 (Patrol)</button>
          </form>
        </div>
      </div>
    </div>

    <div class="space-y-6">
      ${
        hasBatches
          ? `<div class="${CARD} overflow-hidden">
              <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-5 py-4">
                <h2 class="text-sm font-semibold text-ink">自动合入批次（支持整批逆序回滚）</h2>
                <span class="${PILL} fkb-badge-neutral font-mono tabular-nums">${vm.recentBatches.length} 批</span>
              </div>
              <div class="overflow-x-auto">
                <table class="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr class="border-b border-line-subtle bg-surface-subtle/65 text-ink-muted">
                      <th class="px-5 py-3 font-medium">批次 ID</th>
                      <th class="px-4 py-3 font-medium">来源终端</th>
                      <th class="px-4 py-3 font-medium">提交数</th>
                      <th class="px-4 py-3 font-medium">最后提交</th>
                      <th class="px-5 py-3 text-right font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody id="batches-tbody" class="divide-y divide-line-subtle">
                    ${vm.recentBatches
                      .map(
                        (b) => `<tr class="hover:bg-surface-subtle/50">
                          <td class="px-5 py-3 font-mono text-ink whitespace-nowrap">${escapeHtml(b.batch_id)}</td>
                          <td class="px-4 py-3 whitespace-nowrap">${renderClientBadge(b.client_id, clientLabels)}</td>
                          <td class="px-4 py-3 text-ink tabular-nums">${b.cnt}</td>
                          <td class="px-4 py-3 font-mono text-ink-muted whitespace-nowrap tabular-nums">${escapeHtml(formatShortTime(b.last_at))}</td>
                          <td class="px-5 py-3 text-right whitespace-nowrap">
                            <form method="post" action="/batches/${encodeURIComponent(b.batch_id)}/rollback?tab=governance" data-confirm="确认逆序回滚批次 ${escapeHtml(b.batch_id)}？" onsubmit="return confirm(this.dataset.confirm)">
                              <button type="submit" class="${BTN_SOFT_DANGER} h-7 px-2.5 py-0 text-xs">整批回滚</button>
                            </form>
                          </td>
                        </tr>`,
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>
              ${renderPaginationBar({ key: 'batches', defaultSize: 5, sizeOptions: [5, 10, 20] })}
            </div>`
          : ''
      }

      <div class="${CARD} overflow-hidden">
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle px-5 py-4">
          <div class="flex flex-wrap items-center gap-2.5">
            <h2 class="text-sm font-semibold text-ink">审计日志（${escapeHtml(vm.stats.auditMonth)}）</h2>
            <span class="${PILL} ${vm.stats.auditChainValid ? 'fkb-badge-ok' : 'fkb-badge-danger'}">${vm.stats.auditChainValid ? '哈希链校验通过' : `哈希链断裂 #${vm.stats.auditBrokenAtSeq ?? '?'}`}</span>
          </div>
          <div class="relative w-full sm:w-64">
            <span class="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-muted">${ICON.search}</span>
            <input id="audit-filter" placeholder="筛选动作、来源或结果…" oninput="filterAudits(this.value)" class="${INPUT_SM} w-full pl-8" />
          </div>
        </div>
        ${
          vm.recentAudits.length === 0
            ? `<div class="py-10 text-center text-xs text-ink-muted">本月尚无审计记录。</div>`
            : `<div class="overflow-x-auto">
                <table id="audits-table" class="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr class="border-b border-line-subtle bg-surface-subtle/65 text-ink-muted">
                      <th class="px-5 py-3 font-medium">#</th>
                      <th class="px-4 py-3 font-medium">时间</th>
                      <th class="px-4 py-3 font-medium">来源</th>
                      <th class="px-4 py-3 font-medium">动作</th>
                      <th class="px-5 py-3 font-medium">结果 / 目标</th>
                    </tr>
                  </thead>
                  <tbody id="audits-tbody" class="divide-y divide-line-subtle">
                    ${vm.recentAudits
                      .map((a) => {
                        const act = auditActionLabel(a.action);
                        return `<tr class="hover:bg-surface-subtle/50">
                          <td class="px-5 py-3 font-mono text-ink-muted tabular-nums">${a.seq}</td>
                          <td class="px-4 py-3 font-mono text-ink-secondary whitespace-nowrap tabular-nums">${escapeHtml(formatShortTime(a.timestamp))}</td>
                          <td class="px-4 py-3 whitespace-nowrap">${renderClientBadge(a.actor_client_id, clientLabels)}</td>
                          <td class="px-4 py-3 whitespace-nowrap"><span class="${PILL} ${act.cls}" title="${escapeHtml(a.action)}">${escapeHtml(act.text)}</span></td>
                          <td class="px-5 py-3 font-mono text-ink-secondary max-w-xl break-words">${escapeHtml(a.result)}</td>
                        </tr>`;
                      })
                      .join('')}
                  </tbody>
                </table>
              </div>
              <div id="audits-empty-filter" class="hidden py-10 text-center text-xs text-ink-muted">没有匹配的审计记录。</div>
              ${renderPaginationBar({ key: 'audits', defaultSize: 15, sizeOptions: [15, 30, 50] })}`
        }
      </div>
    </div>
  </section>`;
}
