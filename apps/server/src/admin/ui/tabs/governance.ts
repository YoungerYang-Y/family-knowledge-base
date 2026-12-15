import { escapeHtml, formatShortTime } from '../../helpers.js';
import type { AdminDashboardViewModel } from '../../types.js';
import {
  auditActionLabel,
  BTN_DARK,
  BTN_GHOST,
  BTN_SOFT_DANGER,
  CARD,
  ICON,
  INPUT,
  PILL,
  renderClientBadge,
  renderPaginationBar,
} from '../tokens.js';

/** 渲染「安全与运维」页签 */
export function renderGovernanceTab(
  vm: AdminDashboardViewModel,
  clientLabels: Map<string, string>,
): string {
  return `<section class="panel space-y-6 ${vm.activeTab === 'governance' ? '' : 'hidden'}" data-panel="governance">
    <header>
      <h1 class="text-xl font-semibold tracking-tight text-slate-900">安全与运维</h1>
      <p class="mt-1 text-sm text-slate-500">管理 L2 加密密钥环、自动归档总闸、索引重建与不可篡改审计日志。</p>
    </header>

    <div class="grid gap-5 lg:grid-cols-2">
      <div class="${CARD} flex flex-col justify-between p-5">
        <div>
          <div class="flex items-center justify-between">
            <h2 class="text-sm font-semibold text-slate-900">L2 密钥环</h2>
            <span class="${PILL} ${vm.unlocked ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-800'}">
              ${vm.unlocked ? ICON.unlock : ICON.lock} ${vm.unlocked ? 'UNLOCKED' : 'LOCKED'}
            </span>
          </div>
          <p class="mt-2 text-xs leading-relaxed text-slate-500">
            ${vm.unlocked ? '私钥当前驻留内存，可预览 L2 审批载荷、临时解密归档 L2 以及放行已批准票据。用完建议及时锁定清零内存。' : '锁定状态下仍支持公钥加密写入，但无法解密已有 L2 内容。'}
          </p>
        </div>
        <div class="mt-4 border-t border-slate-100 pt-4">
          ${
            vm.unlocked
              ? `<form method="post" action="/vault/lock?tab=governance">
                  <button type="submit" class="${BTN_GHOST}">${ICON.lock} 立即锁定并清零内存</button>
                </form>`
              : `<form method="post" action="/vault/unlock?tab=governance" class="flex items-center gap-2">
                  <input type="password" name="passphrase" placeholder="输入主口令解锁..." required class="${INPUT} flex-1" />
                  <button type="submit" class="${BTN_DARK} shrink-0">解锁密钥环</button>
                </form>`
          }
        </div>
      </div>

      <div class="${CARD} flex flex-col justify-between p-5">
        <div>
          <div class="flex items-center justify-between">
            <h2 class="text-sm font-semibold text-slate-900">自动归档开关（Dry-Run）</h2>
            <span class="${PILL} ${vm.dryRun ? 'bg-slate-100 text-slate-700' : 'bg-emerald-50 text-emerald-700'}">${vm.dryRun ? '观察模式 ON' : '正式模式'}</span>
          </div>
          <p class="mt-2 text-xs leading-relaxed text-slate-500">
            观察模式下，常态提案会先进入审批队列供人工确认；满 14 天观察期且各项指标达标后可切为正式模式。
          </p>
        </div>
        <div class="mt-4 border-t border-slate-100 pt-4">
          <form method="post" action="/dry-run?tab=governance">
            <input type="hidden" name="enabled" value="${vm.dryRun ? 'false' : 'true'}" />
            <button type="submit" class="${vm.dryRun ? BTN_DARK : BTN_GHOST}">${vm.dryRun ? '切为正式自动归档' : '切回 Dry-Run 观察模式'}</button>
          </form>
        </div>
      </div>
    </div>

    <div class="${CARD} flex flex-wrap items-center justify-between gap-4 p-5">
      <div>
        <h2 class="text-sm font-semibold text-slate-900">运维工具箱</h2>
        <p class="mt-0.5 text-xs text-slate-500">可随时从 Git 与 JSONL 无损重建搜索索引，或手动触发一次系统巡检。</p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <form method="post" action="/ops/reconcile?tab=governance">
          <button type="submit" class="${BTN_GHOST}">重建索引 (Reconcile)</button>
        </form>
        <form method="post" action="/ops/patrol?tab=governance">
          <button type="submit" class="${BTN_GHOST}">立即巡检 (Patrol)</button>
        </form>
      </div>
    </div>

    ${
      vm.recentBatches.length > 0
        ? `<div class="${CARD} overflow-hidden">
            <div class="border-b border-slate-100 px-5 py-4">
              <h2 class="text-sm font-semibold text-slate-900">自动合入批次（支持整批逆序回滚）</h2>
            </div>
            <div class="overflow-x-auto">
              <table class="w-full border-collapse text-left text-xs">
                <thead>
                  <tr class="border-b border-slate-100 text-slate-400">
                    <th class="px-5 py-2.5 font-medium">批次 ID</th>
                    <th class="px-4 py-2.5 font-medium">来源终端</th>
                    <th class="px-4 py-2.5 font-medium">提交数</th>
                    <th class="px-4 py-2.5 font-medium">最后提交</th>
                    <th class="px-5 py-2.5 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody id="batches-tbody" class="divide-y divide-slate-100">
                  ${vm.recentBatches
                    .map(
                      (b) => `<tr>
                        <td class="px-5 py-3 font-mono text-slate-700">${escapeHtml(b.batch_id)}</td>
                        <td class="px-4 py-3">${renderClientBadge(b.client_id, clientLabels)}</td>
                        <td class="px-4 py-3 text-slate-700">${b.cnt}</td>
                        <td class="px-4 py-3 font-mono text-slate-400 whitespace-nowrap">${escapeHtml(formatShortTime(b.last_at))}</td>
                        <td class="px-5 py-3 text-right">
                          <form method="post" action="/batches/${encodeURIComponent(b.batch_id)}/rollback?tab=governance" onsubmit="return confirm('确认逆序回滚批次 ${escapeHtml(b.batch_id)}？')">
                            <button type="submit" class="${BTN_SOFT_DANGER} py-1 text-xs">整批回滚</button>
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
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
        <div class="flex items-center gap-2.5">
          <h2 class="text-sm font-semibold text-slate-900">审计日志（${escapeHtml(vm.stats.auditMonth)}）</h2>
          <span class="${PILL} ${vm.stats.auditChainValid ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}">${vm.stats.auditChainValid ? '哈希链校验通过' : `哈希链断裂 #${vm.stats.auditBrokenAtSeq ?? '?'}`}</span>
        </div>
        <input id="audit-filter" placeholder="筛选动作、来源或结果..." oninput="filterAudits(this.value)" class="${INPUT} !w-52 py-1.5 text-xs" />
      </div>
      ${
        vm.recentAudits.length === 0
          ? `<div class="py-10 text-center text-xs text-slate-400">本月尚无审计记录。</div>`
          : `<div class="overflow-x-auto">
              <table id="audits-table" class="w-full border-collapse text-left text-xs">
                <thead>
                  <tr class="border-b border-slate-100 text-slate-400">
                    <th class="px-5 py-2.5 font-medium">#</th>
                    <th class="px-4 py-2.5 font-medium">时间</th>
                    <th class="px-4 py-2.5 font-medium">来源</th>
                    <th class="px-4 py-2.5 font-medium">动作</th>
                    <th class="px-5 py-2.5 font-medium">结果 / 目标</th>
                  </tr>
                </thead>
                <tbody id="audits-tbody" class="divide-y divide-slate-100">
                  ${vm.recentAudits
                    .map((a) => {
                      const act = auditActionLabel(a.action);
                      return `<tr class="hover:bg-slate-50/50">
                        <td class="px-5 py-2.5 font-mono text-slate-400">${a.seq}</td>
                        <td class="px-4 py-2.5 font-mono text-slate-500 whitespace-nowrap">${escapeHtml(formatShortTime(a.timestamp))}</td>
                        <td class="px-4 py-2.5">${renderClientBadge(a.actor_client_id, clientLabels)}</td>
                        <td class="px-4 py-2.5"><span class="${PILL} ${act.cls}" title="${escapeHtml(a.action)}">${escapeHtml(act.text)}</span></td>
                        <td class="px-5 py-2.5 font-mono text-slate-500">${escapeHtml(a.result)}</td>
                      </tr>`;
                    })
                    .join('')}
                </tbody>
              </table>
            </div>
            <div id="audits-empty-filter" class="hidden py-10 text-center text-xs text-slate-400">没有匹配的审计记录。</div>
            ${renderPaginationBar({ key: 'audits', defaultSize: 15, sizeOptions: [15, 30, 50] })}`
      }
    </div>
  </section>`;
}
