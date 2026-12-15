import { escapeHtml, formatBytes, formatShortTime, parseSourceClientId } from '../../helpers.js';
import type { AdminDashboardViewModel } from '../../types.js';
import {
  audienceLabel,
  BTN_DARK,
  BTN_GHOST,
  CARD,
  ICON,
  PILL,
  render7DayChart,
  renderClientBadge,
  renderSegmentedBar,
  typeLabel,
} from '../tokens.js';

/** 渲染「总览」页签 */
export function renderOverviewTab(
  vm: AdminDashboardViewModel,
  clientLabels: Map<string, string>,
): string {
  const activeCredsCount = vm.credentials.filter((c) => !c.revoked_at).length;
  const totalEntries = vm.totalEntries;
  const pendingActionCount = vm.proposals.length + vm.pendingTickets.length;
  const consolidationPct =
    vm.stats.totalCaptures > 0
      ? Math.round((vm.stats.consolidatedCaptures / vm.stats.totalCaptures) * 100)
      : 100;

  const audienceItems = [
    { label: '家庭共享', count: vm.stats.byAudience['family'] ?? 0, barColor: 'bg-slate-900', dotColor: 'bg-slate-900' },
    { label: '个人私有', count: vm.stats.byAudience['private'] ?? 0, barColor: 'bg-indigo-500', dotColor: 'bg-indigo-500' },
    { label: '工作区', count: vm.stats.byAudience['workspace'] ?? 0, barColor: 'bg-emerald-500', dotColor: 'bg-emerald-500' },
  ];

  const sensitivityItems = [
    { label: 'L1 常规', count: vm.stats.bySensitivity['L1'] ?? 0, barColor: 'bg-slate-700', dotColor: 'bg-slate-700' },
    { label: 'L2 加密', count: vm.stats.bySensitivity['L2'] ?? 0, barColor: 'bg-violet-500', dotColor: 'bg-violet-500' },
    { label: 'L3 指针', count: vm.stats.bySensitivity['L3_POINTER'] ?? 0, barColor: 'bg-amber-500', dotColor: 'bg-amber-500' },
  ];

  const topDomains = Object.entries(vm.stats.byDomain).sort((a, b) => b[1] - a[1]);
  const topTags = Object.entries(vm.stats.byTag).sort((a, b) => b[1] - a[1]);

  const recentFeed = [
    ...vm.recentCaptures.slice(0, 8).map((c) => ({
      title: c.content_l1,
      audience: c.audience,
      domain: c.domain,
      clientId: c.client_id,
      recordedAt: c.recorded_at,
      badge: c.consolidated
        ? `<span class="${PILL} bg-emerald-50 text-emerald-700">已整理</span>`
        : `<span class="${PILL} bg-slate-100 text-slate-600">流水</span>`,
    })),
    ...vm.recentEntries.slice(0, 8).map((e) => ({
      title: e.stub_title,
      audience: e.audience,
      domain: e.domain,
      clientId: parseSourceClientId(e.source_json),
      recordedAt: e.recorded_at,
      badge: `<span class="${PILL} bg-slate-900/5 text-slate-700">归档 · ${escapeHtml(typeLabel(e.type))}</span>`,
    })),
  ]
    .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))
    .slice(0, 6);

  return `<section class="panel space-y-6 ${vm.activeTab === 'overview' ? '' : 'hidden'}" data-panel="overview">
    <header class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 class="text-xl font-semibold tracking-tight text-slate-900">总览</h1>
        <p class="mt-1 text-sm text-slate-500">待处理事项、近期知识沉淀与主题导航。</p>
      </div>
      <div class="flex items-center gap-2">
        <button type="button" class="${BTN_GHOST}" onclick="switchTab('captures'); openPanel('quick-capture-box')">${ICON.plus} 记录流水</button>
        <button type="button" class="${BTN_DARK}" onclick="switchTab('entries'); openPanel('new-entry-box')">${ICON.plus} 新建条目</button>
      </div>
    </header>

    ${
      pendingActionCount > 0
        ? `<div class="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-200/90 bg-amber-50/70 px-5 py-3.5">
            <div class="text-sm text-amber-950">
              当前有 <span class="font-semibold">${vm.proposals.length}</span> 条待审批提案和 <span class="font-semibold">${vm.pendingTickets.length}</span> 张待放行 L2 票据需要处理。
            </div>
            <div class="flex items-center gap-2">
              ${vm.proposals.length > 0 ? `<button type="button" onclick="switchTab('proposals')" class="${BTN_DARK} py-1.5 text-xs">去处理审批</button>` : ''}
              ${vm.pendingTickets.length > 0 ? `<button type="button" onclick="switchTab('tickets')" class="${BTN_GHOST} py-1.5 text-xs">去放行票据</button>` : ''}
            </div>
          </div>`
        : ''
    }

    <div class="grid grid-cols-2 gap-4 lg:grid-cols-4">
      <button type="button" onclick="switchTab('proposals')" class="${CARD} cursor-pointer p-5 text-left transition hover:border-slate-300">
        <div class="text-xs font-medium text-slate-500">待处理事项</div>
        <div class="mt-2 flex items-baseline gap-2">
          <span class="text-2xl font-semibold tracking-tight ${pendingActionCount > 0 ? 'text-amber-600' : 'text-slate-900'}">${pendingActionCount}</span>
          <span class="text-xs text-slate-400">提案 ${vm.proposals.length} · 票据 ${vm.pendingTickets.length}</span>
        </div>
      </button>
      <button type="button" onclick="switchTab('captures')" class="${CARD} cursor-pointer p-5 text-left transition hover:border-slate-300">
        <div class="text-xs font-medium text-slate-500">待整理流水</div>
        <div class="mt-2 flex items-baseline gap-2">
          <span class="text-2xl font-semibold tracking-tight text-slate-900">${vm.stats.unconsolidatedCaptures}</span>
          <span class="text-xs text-slate-400">共 ${vm.stats.totalCaptures} 条</span>
        </div>
      </button>
      <button type="button" onclick="switchTab('entries')" class="${CARD} cursor-pointer p-5 text-left transition hover:border-slate-300">
        <div class="text-xs font-medium text-slate-500">正式知识条目</div>
        <div class="mt-2 flex items-baseline gap-2">
          <span class="text-2xl font-semibold tracking-tight text-slate-900">${totalEntries}</span>
          <span class="text-xs text-slate-400">${vm.stats.redlinesCount} 条红线</span>
        </div>
      </button>
      <button type="button" onclick="switchTab('access')" class="${CARD} cursor-pointer p-5 text-left transition hover:border-slate-300">
        <div class="text-xs font-medium text-slate-500">活跃接入凭证</div>
        <div class="mt-2 flex items-baseline gap-2">
          <span class="text-2xl font-semibold tracking-tight text-slate-900">${activeCredsCount}</span>
          <span class="text-xs text-slate-400">${vm.users.length} 位成员</span>
        </div>
      </button>
    </div>

    <div class="grid gap-5 lg:grid-cols-5">
      <div class="${CARD} p-5 lg:col-span-3">
        <div class="flex items-center justify-between">
          <h2 class="text-sm font-semibold text-slate-900">近 7 日知识写入趋势</h2>
          <span class="text-xs text-slate-400">本地时间（+08:00）</span>
        </div>
        ${render7DayChart(vm.stats.activity7d)}
      </div>

      <div class="${CARD} flex flex-col justify-between gap-5 p-5 lg:col-span-2">
        <div>
          <div class="flex items-center justify-between">
            <h2 class="text-sm font-semibold text-slate-900">流水整理进度</h2>
            <span class="font-mono text-xs font-medium text-slate-600">${consolidationPct}%</span>
          </div>
          <div class="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-slate-100">
            <div class="h-full rounded-full bg-slate-900" style="width:${consolidationPct}%"></div>
          </div>
          <div class="mt-1.5 text-xs text-slate-400">已整理 ${vm.stats.consolidatedCaptures} 条 · 待整理 ${vm.stats.unconsolidatedCaptures} 条</div>
        </div>

        <div class="space-y-4 border-t border-slate-100 pt-4">
          <div>
            <div class="mb-2 text-xs font-medium text-slate-500">按空间分布</div>
            ${renderSegmentedBar(audienceItems, totalEntries)}
          </div>
          <div>
            <div class="mb-2 text-xs font-medium text-slate-500">按敏感度分布</div>
            ${renderSegmentedBar(sensitivityItems, totalEntries)}
          </div>
        </div>
      </div>
    </div>

    <div class="grid gap-5 lg:grid-cols-5">
      <div class="${CARD} p-5 lg:col-span-3">
        <div class="mb-3 flex items-center justify-between">
          <h2 class="text-sm font-semibold text-slate-900">最近动态（流水与归档）</h2>
          <div class="flex items-center gap-3 text-xs">
            <button type="button" onclick="switchTab('captures')" class="cursor-pointer font-medium text-slate-500 hover:text-slate-900">流水</button>
            <button type="button" onclick="switchTab('entries')" class="cursor-pointer font-medium text-slate-500 hover:text-slate-900">条目 →</button>
          </div>
        </div>
        ${
          recentFeed.length === 0
            ? `<div class="py-8 text-center text-xs text-slate-400">还没有知识记录，点右上角开始记录。</div>`
            : `<ul class="divide-y divide-slate-100">
                ${recentFeed
                  .map(
                    (item) => `<li class="flex items-start justify-between gap-3 py-3 first:pt-1 last:pb-0">
                      <div class="min-w-0 flex-1">
                        <p class="truncate text-sm text-slate-800">${escapeHtml(item.title)}</p>
                        <div class="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-400">
                          ${renderClientBadge(item.clientId, clientLabels)}
                          <span>${escapeHtml(audienceLabel(item.audience))} · ${escapeHtml(item.domain)}</span>
                          <span class="font-mono">${escapeHtml(formatShortTime(item.recordedAt))}</span>
                        </div>
                      </div>
                      <div class="shrink-0">${item.badge}</div>
                    </li>`,
                  )
                  .join('')}
              </ul>`
        }
      </div>

      <div class="${CARD} flex flex-col justify-between gap-5 p-5 lg:col-span-2">
        <div>
          <h2 class="mb-3 text-sm font-semibold text-slate-900">主题标签导航</h2>
          ${
            topTags.length === 0
              ? `<div class="rounded-lg bg-slate-50 py-5 text-center text-xs text-slate-400">暂无主题标签，新建或编辑条目时可添加 #标签。</div>`
              : `<div class="flex flex-wrap gap-1.5">
                  ${topTags
                    .slice(0, 14)
                    .map(
                      ([tag, cnt]) =>
                        `<button type="button" onclick="jumpToTag('${escapeHtml(tag)}')" class="cursor-pointer rounded-full border border-indigo-200/70 bg-indigo-50/70 px-2.5 py-1 text-xs font-medium text-indigo-700 transition hover:bg-indigo-100">#${escapeHtml(tag)} <span class="font-mono text-[11px] text-indigo-400">${cnt}</span></button>`,
                    )
                    .join('')}
                </div>`
          }
        </div>
        <div class="border-t border-slate-100 pt-4">
          <div class="mb-2.5 text-xs font-medium text-slate-500">按领域快速进入</div>
          ${
            topDomains.length === 0
              ? `<div class="text-xs text-slate-400">暂无领域数据。</div>`
              : `<div class="flex flex-wrap gap-1.5">
                  ${topDomains
                    .slice(0, 10)
                    .map(
                      ([dom, cnt]) =>
                        `<button type="button" onclick="jumpToDomain('${escapeHtml(dom)}')" class="cursor-pointer rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-700 transition hover:border-slate-300 hover:bg-slate-100">${escapeHtml(dom)} <span class="font-mono text-[11px] text-slate-400">${cnt}</span></button>`,
                    )
                    .join('')}
                </div>`
          }
        </div>
      </div>
    </div>

    <div class="${CARD} flex flex-wrap items-center justify-between gap-4 px-5 py-3.5 text-xs text-slate-500">
      <div class="flex flex-wrap items-center gap-x-5 gap-y-2">
        <span>Git HEAD <code class="ml-1 font-mono text-slate-700">${escapeHtml(vm.stats.gitHead ? vm.stats.gitHead.slice(0, 8) : '未提交')}</code></span>
        <span>附件库 <strong class="ml-1 font-medium text-slate-700">${vm.stats.casCount} 文件 · ${formatBytes(vm.stats.casTotalBytes)}</strong></span>
        <span>审计哈希链 <strong class="ml-1 font-medium ${vm.stats.auditChainValid ? 'text-emerald-700' : 'text-rose-700'}">${vm.stats.auditChainValid ? `完整 (${vm.stats.auditChainCount} 条)` : `异常 #${vm.stats.auditBrokenAtSeq ?? '?'}`}</strong></span>
        <span>管家心跳 <code class="ml-1 font-mono text-slate-700">${escapeHtml(formatShortTime(vm.stats.lastStewardSyncAt))}</code></span>
      </div>
      <button type="button" onclick="switchTab('governance')" class="cursor-pointer font-medium text-slate-600 hover:text-slate-900">安全与运维 →</button>
    </div>
  </section>`;
}
