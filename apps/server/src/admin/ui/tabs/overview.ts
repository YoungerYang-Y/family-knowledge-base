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
  renderKpiCard,
  renderPageHeader,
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
  const todoSummary = vm.todoBoard.summary;
  const consolidationPct =
    vm.stats.totalCaptures > 0
      ? Math.round((vm.stats.consolidatedCaptures / vm.stats.totalCaptures) * 100)
      : 100;

  const audienceItems = [
    { label: '家庭共享', count: vm.stats.byAudience['family'] ?? 0, barColor: 'bg-brand', dotColor: 'bg-brand' },
    { label: '个人私有', count: vm.stats.byAudience['private'] ?? 0, barColor: 'bg-vault-dot', dotColor: 'bg-vault-dot' },
    { label: '工作区', count: vm.stats.byAudience['workspace'] ?? 0, barColor: 'bg-chart-secondary', dotColor: 'bg-chart-secondary' },
  ];

  const sensitivityItems = [
    { label: 'L1 常规', count: vm.stats.bySensitivity['L1'] ?? 0, barColor: 'bg-brand', dotColor: 'bg-brand' },
    { label: 'L2 加密', count: vm.stats.bySensitivity['L2'] ?? 0, barColor: 'bg-vault-dot', dotColor: 'bg-vault-dot' },
    { label: 'L3 指针', count: vm.stats.bySensitivity['L3_POINTER'] ?? 0, barColor: 'bg-warn-dot', dotColor: 'bg-warn-dot' },
  ];

  const topDomains = Object.entries(vm.stats.byDomain).sort((a, b) => b[1] - a[1]);
  const topTags = Object.entries(vm.stats.byTag).sort((a, b) => b[1] - a[1]);

  const recentFeed = [
    ...vm.recentCaptures.slice(0, 10).map((c) => ({
      title: c.content_l1,
      audience: c.audience,
      domain: c.domain,
      clientId: c.client_id,
      recordedAt: c.recorded_at,
      accent: c.consolidated ? 'border-l-ok-dot' : 'border-l-brand',
      badge: c.consolidated
        ? `<span class="${PILL} fkb-badge-ok">已整理</span>`
        : `<span class="${PILL} fkb-badge-neutral">流水</span>`,
    })),
    ...vm.recentEntries.slice(0, 10).map((e) => ({
      title: e.stub_title,
      audience: e.audience,
      domain: e.domain,
      clientId: parseSourceClientId(e.source_json),
      recordedAt: e.recorded_at,
      accent: e.type === 'todo' ? 'border-l-warn-dot' : 'border-l-line-strong',
      badge: `<span class="${PILL} fkb-badge-neutral">归档 · ${escapeHtml(typeLabel(e.type))}</span>`,
    })),
  ]
    .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))
    .slice(0, 8);

  const headerActions = `
    <button type="button" class="${BTN_GHOST} text-xs sm:text-sm" onclick="switchTab('captures'); openPanel('quick-capture-box')">${ICON.plus}<span>记录流水</span></button>
    ${
      vm.todoBoard.sessionBound
        ? `<button type="button" class="${BTN_GHOST} text-xs sm:text-sm" onclick="switchTab('todos'); openQuickTodoModal()">${ICON.plus}<span>新建待办</span></button>`
        : ''
    }
    <button type="button" class="${BTN_DARK} text-xs sm:text-sm" onclick="switchTab('entries'); openPanel('new-entry-box')">${ICON.plus}<span>新建条目</span></button>
  `;

  return `<section class="panel fkb-panel-enter space-y-6 ${vm.activeTab === 'overview' ? '' : 'hidden'}" data-panel="overview">
    ${renderPageHeader({
      title: '总览',
      subtitle: '待办执行脉冲、待裁决事项、近期知识沉淀与主题导航。',
      actionsHtml: headerActions,
    })}

    ${
      pendingActionCount > 0
        ? `<div class="fkb-callout-warn flex flex-wrap items-center justify-between gap-3 rounded-2xl px-5 py-3.5">
            <div class="flex items-center gap-2.5 text-sm">
              <span class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-surface/70">${ICON.alert}</span>
              <span>当前有 <strong class="font-semibold tabular-nums">${vm.proposals.length}</strong> 条待审批提案和 <strong class="font-semibold tabular-nums">${vm.pendingTickets.length}</strong> 张待放行 L2 票据需要处理。</span>
            </div>
            <div class="flex items-center gap-2">
              ${vm.proposals.length > 0 ? `<button type="button" onclick="switchTab('proposals')" class="${BTN_DARK} py-1.5 text-xs">去处理审批</button>` : ''}
              ${vm.pendingTickets.length > 0 ? `<button type="button" onclick="switchTab('tickets')" class="${BTN_GHOST} py-1.5 text-xs">去放行票据</button>` : ''}
            </div>
          </div>`
        : ''
    }

    <div class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-5">
      ${renderKpiCard({
        label: '活跃待办',
        value: vm.todoBoard.activeTotalCount,
        subtext: `进行中 ${todoSummary.doingCount} · Q1 ${todoSummary.q1ActiveCount}`,
        iconHtml: ICON.kanban,
        iconToneCls: 'fkb-badge-brand',
        hoverBorderCls: 'hover:border-brand-line',
        onClick: "switchTab('todos')",
      })}
      ${renderKpiCard({
        label: '待处理事项',
        value: pendingActionCount,
        subtext: `提案 ${vm.proposals.length} · 票据 ${vm.pendingTickets.length}`,
        iconHtml: ICON.inbox,
        iconToneCls: pendingActionCount > 0 ? 'fkb-badge-warn' : 'fkb-badge-neutral',
        valueToneCls: pendingActionCount > 0 ? 'fkb-text-warn' : 'text-ink',
        onClick: "switchTab('proposals')",
      })}
      ${renderKpiCard({
        label: '待整理流水',
        value: vm.stats.unconsolidatedCaptures,
        subtext: `共 ${vm.stats.totalCaptures} 条`,
        iconHtml: ICON.stream,
        iconToneCls: 'fkb-badge-info',
        onClick: "switchTab('captures')",
      })}
      ${renderKpiCard({
        label: '正式知识条目',
        value: totalEntries,
        subtext: `${vm.stats.redlinesCount} 条红线`,
        iconHtml: ICON.book,
        iconToneCls: 'fkb-badge-ok',
        onClick: "switchTab('entries')",
      })}
      ${renderKpiCard({
        label: '活跃接入凭证',
        value: activeCredsCount,
        subtext: `${vm.users.length} 位成员`,
        iconHtml: ICON.users,
        iconToneCls: 'fkb-badge-vault',
        onClick: "switchTab('access')",
      })}
    </div>

    <div class="grid grid-cols-1 gap-5 xl:grid-cols-12">
      <div class="${CARD} p-5 xl:col-span-7">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span class="flex h-7 w-7 items-center justify-center rounded-lg bg-brand-soft text-brand-ink">${ICON.activity}</span>
            <h2 class="text-sm font-semibold text-ink">近 7 日知识写入趋势</h2>
          </div>
          <span class="text-xs text-ink-muted">本地时间（+08:00）</span>
        </div>
        ${render7DayChart(vm.stats.activity7d)}
      </div>

      <div class="${CARD} flex flex-col justify-between gap-5 p-5 xl:col-span-5">
        <div>
          <div class="flex items-center justify-between">
            <h2 class="text-sm font-semibold text-ink">流水整理进度</h2>
            <span class="font-mono text-xs font-semibold text-ink tabular-nums">${consolidationPct}%</span>
          </div>
          <div class="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-surface-muted">
            <div class="h-full rounded-full bg-brand" style="width:${consolidationPct}%"></div>
          </div>
          <div class="mt-1.5 text-xs text-ink-muted tabular-nums">已整理 ${vm.stats.consolidatedCaptures} 条 · 待整理 ${vm.stats.unconsolidatedCaptures} 条</div>
        </div>

        <div class="grid grid-cols-1 gap-4 border-t border-line-subtle pt-4 sm:grid-cols-2 xl:grid-cols-1">
          <div>
            <div class="mb-2 text-xs font-medium text-ink-secondary">按空间分布</div>
            ${renderSegmentedBar(audienceItems, totalEntries)}
          </div>
          <div>
            <div class="mb-2 text-xs font-medium text-ink-secondary">按敏感度分布</div>
            ${renderSegmentedBar(sensitivityItems, totalEntries)}
          </div>
        </div>
      </div>
    </div>

    <div class="grid grid-cols-1 gap-5 xl:grid-cols-12">
      <div class="${CARD} p-5 xl:col-span-7">
        <div class="mb-3.5 flex items-center justify-between gap-2">
          <h2 class="text-sm font-semibold text-ink">最近动态（流水与归档）</h2>
          <div class="flex items-center gap-3 text-xs">
            <button type="button" onclick="switchTab('todos')" class="cursor-pointer font-medium text-ink-secondary transition-colors hover:text-brand-ink">待办</button>
            <button type="button" onclick="switchTab('captures')" class="cursor-pointer font-medium text-ink-secondary transition-colors hover:text-brand-ink">流水</button>
            <button type="button" onclick="switchTab('entries')" class="cursor-pointer font-medium text-brand-ink transition-colors hover:underline">条目 →</button>
          </div>
        </div>
        ${
          recentFeed.length === 0
            ? `<div class="rounded-xl border border-dashed border-line py-10 text-center text-xs text-ink-muted">还没有知识记录，点右上角开始记录。</div>`
            : `<div class="divide-y divide-line-subtle rounded-xl border border-line-subtle bg-surface-subtle/40">
                ${recentFeed
                  .map(
                    (item) => `<div class="flex items-start justify-between gap-4 border-l-[3px] ${item.accent} px-4 py-3 transition-colors first:rounded-t-xl last:rounded-b-xl hover:bg-surface">
                      <div class="min-w-0 flex-1 space-y-1.5">
                        <div class="flex flex-wrap items-center gap-2">
                          <div class="shrink-0">${item.badge}</div>
                          <p class="min-w-0 flex-1 text-[13px] font-medium leading-snug text-ink break-words">${escapeHtml(item.title)}</p>
                        </div>
                        <div class="flex flex-wrap items-center gap-2 text-[11px] text-ink-muted">
                          ${renderClientBadge(item.clientId, clientLabels)}
                          <span>${escapeHtml(audienceLabel(item.audience))} · ${escapeHtml(item.domain)}</span>
                        </div>
                      </div>
                      <span class="shrink-0 pt-0.5 font-mono text-[11px] text-ink-muted tabular-nums">${escapeHtml(formatShortTime(item.recordedAt))}</span>
                    </div>`,
                  )
                  .join('')}
              </div>`
        }
      </div>

      <div class="${CARD} flex flex-col justify-between gap-5 p-5 xl:col-span-5">
        ${
          vm.todoBoard.sessionBound
            ? `<div class="rounded-xl border border-line-subtle bg-surface-subtle/75 p-3.5">
                <div class="flex items-center justify-between">
                  <span class="text-xs font-semibold text-ink">待办快览</span>
                  <button type="button" onclick="switchTab('todos')" class="cursor-pointer text-xs font-medium text-brand-ink hover:underline">进入看板 →</button>
                </div>
                <div class="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
                  <button type="button" onclick="switchTab('todos'); applyTodoQuickPreset('doing')" class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink tabular-nums">
                    <span class="h-1.5 w-1.5 rounded-full bg-warn-dot"></span>进行中 <strong class="text-ink">${todoSummary.doingCount}</strong>
                  </button>
                  <button type="button" onclick="switchTab('todos'); applyTodoQuickPreset('q1')" class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink tabular-nums">
                    <span class="h-1.5 w-1.5 rounded-full bg-danger-dot"></span>Q1 重要紧急 <strong class="text-ink">${todoSummary.q1ActiveCount}</strong>
                  </button>
                  <button type="button" onclick="switchTab('todos'); applyTodoQuickPreset('urgent')" class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink tabular-nums">
                    <span class="h-1.5 w-1.5 rounded-full ${todoSummary.urgentDueCount > 0 ? 'bg-danger-dot' : 'bg-ink-muted'}"></span>今日/逾期 <strong class="text-ink">${todoSummary.urgentDueCount}</strong>
                  </button>
                  <button type="button" onclick="switchTab('todos'); applyTodoQuickPreset('done')" class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink tabular-nums">
                    <span class="h-1.5 w-1.5 rounded-full bg-ok-dot"></span>近14天完成 <strong class="text-ink">${todoSummary.recentDoneCount}</strong>
                  </button>
                </div>
              </div>`
            : ''
        }

        <div>
          <h2 class="mb-2.5 text-sm font-semibold text-ink">主题标签导航</h2>
          ${
            topTags.length === 0
              ? `<div class="rounded-lg bg-surface-subtle py-5 text-center text-xs text-ink-muted">暂无主题标签，新建或编辑条目时可添加 #标签。</div>`
              : `<div class="flex flex-wrap gap-1.5">
                  ${topTags
                    .slice(0, 18)
                    .map(
                      ([tag, cnt]) =>
                        `<button type="button" onclick="jumpToTag('${escapeHtml(tag)}')" class="cursor-pointer rounded-full border border-line bg-surface-subtle px-2.5 py-1 text-xs font-medium text-ink-secondary transition-colors hover:border-brand-line hover:bg-brand-soft hover:text-brand-ink">#${escapeHtml(tag)} <span class="font-mono text-[11px] text-ink-muted tabular-nums">${cnt}</span></button>`,
                    )
                    .join('')}
                </div>`
          }
        </div>
        <div class="border-t border-line-subtle pt-4">
          <div class="mb-2.5 text-xs font-medium text-ink-secondary">按领域快速进入</div>
          ${
            topDomains.length === 0
              ? `<div class="text-xs text-ink-muted">暂无领域数据。</div>`
              : `<div class="flex flex-wrap gap-1.5">
                  ${topDomains
                    .slice(0, 14)
                    .map(
                      ([dom, cnt]) =>
                        `<button type="button" onclick="jumpToDomain('${escapeHtml(dom)}')" class="cursor-pointer rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-ink-secondary transition-colors hover:border-brand-line hover:bg-brand-soft hover:text-brand-ink">${escapeHtml(dom)} <span class="font-mono text-[11px] text-ink-muted tabular-nums">${cnt}</span></button>`,
                    )
                    .join('')}
                </div>`
          }
        </div>
      </div>
    </div>

    <div class="${CARD} flex flex-wrap items-center justify-between gap-4 px-5 py-3.5 text-xs text-ink-secondary">
      <div class="grid flex-1 grid-cols-2 gap-x-6 gap-y-2 lg:grid-cols-4">
        <div class="flex items-center gap-2">
          <span class="h-1.5 w-1.5 rounded-full bg-ink-muted"></span>
          <span>Git HEAD <code class="ml-1 font-mono text-ink">${escapeHtml(vm.stats.gitHead ? vm.stats.gitHead.slice(0, 8) : '未提交')}</code></span>
        </div>
        <div class="flex items-center gap-2">
          <span class="h-1.5 w-1.5 rounded-full bg-brand"></span>
          <span>附件库 <strong class="ml-1 font-medium text-ink tabular-nums">${vm.stats.casCount} 文件 · ${formatBytes(vm.stats.casTotalBytes)}</strong></span>
        </div>
        <div class="flex items-center gap-2">
          <span class="h-1.5 w-1.5 rounded-full ${vm.stats.auditChainValid ? 'bg-ok-dot' : 'bg-danger-dot'}"></span>
          <span>审计哈希链 <strong class="ml-1 font-medium ${vm.stats.auditChainValid ? 'fkb-text-ok' : 'fkb-text-danger'}">${vm.stats.auditChainValid ? `完整 (${vm.stats.auditChainCount} 条)` : `异常 #${vm.stats.auditBrokenAtSeq ?? '?'}`}</strong></span>
        </div>
        <div class="flex items-center gap-2">
          <span class="h-1.5 w-1.5 rounded-full bg-info-dot"></span>
          <span>管家心跳 <code class="ml-1 font-mono text-ink tabular-nums">${escapeHtml(formatShortTime(vm.stats.lastStewardSyncAt))}</code></span>
        </div>
      </div>
      <button type="button" onclick="switchTab('governance')" class="shrink-0 cursor-pointer font-medium text-brand-ink transition-colors hover:underline">安全与运维 →</button>
    </div>
  </section>`;
}
