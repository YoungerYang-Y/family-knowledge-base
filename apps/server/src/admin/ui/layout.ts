import { escapeHtml } from '../helpers.js';
import type { AdminDashboardViewModel } from '../types.js';
import {
  renderDashboardClientScript,
  renderLoginClientScript,
  renderThemeBootScript,
} from './client-scripts.js';
import { renderAccessTab } from './tabs/access.js';
import { renderCapturesTab } from './tabs/captures.js';
import { renderEntriesTab } from './tabs/entries.js';
import { renderGovernanceTab } from './tabs/governance.js';
import { renderOverviewTab } from './tabs/overview.js';
import { renderProposalsTab } from './tabs/proposals.js';
import { renderTicketsTab } from './tabs/tickets.js';
import { renderTodosTab } from './tabs/todos.js';
import { BTN_DARK, BTN_GHOST, ICON, INPUT, NAV_ITEM, renderAvatarMonogram } from './tokens.js';

/** 渲染顶栏/登录页通用的主题色圆点与亮暗模式切换器 */
function renderThemeControlsHtml(): string {
  return `<div class="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-1.5 py-1" role="group" aria-label="主题色与明暗模式切换">
    <button type="button" data-palette-btn="pine" onclick="setFkbPalette('pine')" title="松石暖纸（默认）" aria-label="切换松石暖纸主题" class="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/35 data-[active=true]:ring-2 data-[active=true]:ring-brand data-[active=true]:ring-offset-1 data-[active=true]:ring-offset-surface">
      <span class="h-3 w-3 rounded-full" style="background-color:#0f5c52"></span>
    </button>
    <button type="button" data-palette-btn="indigo" onclick="setFkbPalette('indigo')" title="墨靛清透" aria-label="切换墨靛清透主题" class="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/35 data-[active=true]:ring-2 data-[active=true]:ring-brand data-[active=true]:ring-offset-1 data-[active=true]:ring-offset-surface">
      <span class="h-3 w-3 rounded-full" style="background-color:#3346a8"></span>
    </button>
    <button type="button" data-palette-btn="terracotta" onclick="setFkbPalette('terracotta')" title="赤陶暖砂" aria-label="切换赤陶暖砂主题" class="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/35 data-[active=true]:ring-2 data-[active=true]:ring-brand data-[active=true]:ring-offset-1 data-[active=true]:ring-offset-surface">
      <span class="h-3 w-3 rounded-full" style="background-color:#a64621"></span>
    </button>
    <span class="mx-0.5 h-3.5 w-px bg-line-subtle" aria-hidden="true"></span>
    <button type="button" id="fkb-theme-mode-btn" onclick="cycleFkbThemeMode()" title="切换亮色 / 暗色 / 跟随系统" aria-label="切换亮色、暗色或跟随系统模式" class="inline-flex h-5 cursor-pointer items-center gap-1 rounded-full px-1.5 text-[11px] font-medium text-ink-secondary transition-colors hover:bg-surface-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/30">
      <span id="fkb-theme-mode-icon">${ICON.sun}</span>
      <span id="fkb-theme-mode-label" class="hidden sm:inline">亮色</span>
    </button>
  </div>`;
}

/** 渲染管理员登录页 */
export function renderLoginPage(opts: { error?: string; requireTotp: boolean; showTotp?: boolean }): string {
  const showTotpInput = opts.showTotp ?? opts.requireTotp;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>FKB · 管理员登录</title>
  ${renderThemeBootScript()}
  <link rel="stylesheet" href="/assets/admin.css" />
</head>
<body class="fkb-login-bg relative flex min-h-screen items-center justify-center p-4 text-ink">
  <div class="fixed top-4 right-4 z-20">${renderThemeControlsHtml()}</div>
  <div class="fkb-modal-card w-full max-w-sm rounded-2xl border border-line bg-surface-elevated p-7 shadow-[0_12px_36px_-12px_rgba(15,23,42,0.16)]">
    <div class="mb-6 flex items-center gap-3">
      <div class="flex h-10 w-10 items-center justify-center rounded-xl bg-brand text-xs font-bold tracking-tight text-brand-fg shadow-xs">FKB</div>
      <div>
        <div class="text-base font-semibold tracking-tight text-ink">FKB 家庭知识库</div>
        <div class="text-xs text-ink-secondary">本地管理控制台 · 会话空间隔离</div>
      </div>
    </div>
    ${
      opts.error
        ? `<div class="fkb-callout-danger mb-4 flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-xs font-medium">
            <span class="mt-0.5 shrink-0">${ICON.alert}</span>
            <span>${escapeHtml(opts.error)}</span>
          </div>`
        : ''
    }
    <form method="post" action="/login" class="space-y-4">
      <div class="space-y-1.5">
        <label class="block text-xs font-medium text-ink-secondary">用户 ID（可选，默认主管理员）</label>
        <input name="user_id" placeholder="例如 u_admin 或 u_member_01" class="${INPUT}" />
      </div>
      <div class="space-y-1.5">
        <label class="block text-xs font-medium text-ink-secondary">登录口令</label>
        <input type="password" name="passphrase" placeholder="输入个人或主口令" required autofocus class="${INPUT}" />
      </div>
      ${
        showTotpInput
          ? `<div class="space-y-1.5">
              <label class="block text-xs font-medium text-ink-secondary">TOTP 6 位动态码${opts.requireTotp ? '' : '（账户要求时必填，管理员可能使用全局动态码）'}</label>
              <input name="totp" placeholder="000000" inputmode="numeric" ${opts.requireTotp ? 'required ' : ''}class="${INPUT} font-mono tracking-widest" />
            </div>`
          : ''
      }
      <button type="submit" class="${BTN_DARK} w-full py-2.5">进入控制台</button>
    </form>
    <div class="mt-5 flex items-center justify-center gap-1.5 border-t border-line-subtle pt-4 text-[11px] text-ink-muted">
      ${ICON.lock}
      <span>仅限本机回环监听 · 纯常量时间鉴权</span>
    </div>
  </div>
  ${renderLoginClientScript()}
</body>
</html>`;
}

/** 渲染一次性签发 Token 提示条与接入命令片段 */
function renderMintedBanner(vm: AdminDashboardViewModel): string {
  if (!vm.mintedToken) return '';
  const agyCmd = `agy mcp add --header "Authorization: Bearer ${vm.mintedToken}" fkb http://127.0.0.1:8787/mcp`;
  const codexToml = `[mcp_servers.fkb]\nurl = "http://127.0.0.1:8787/mcp"\nhttp_headers = { "Authorization" = "Bearer ${vm.mintedToken}" }\ntool_timeout_sec = 5`;
  return `<div id="minted-banner" class="fkb-callout-ok rounded-2xl p-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="text-sm font-medium">新凭证${vm.mintedClientId ? ` (${escapeHtml(vm.mintedClientId)})` : ''} 已签发 — Token 仅展示一次，请立即保存</div>
      <div class="flex items-center gap-1.5">
        <button type="button" class="${BTN_DARK} py-1 text-xs" onclick="copyTextById('minted-token', 'Token 已复制')">复制 Token</button>
        <button type="button" class="${BTN_GHOST} py-1 text-xs" onclick="copyTextById('minted-agy-cmd', 'agy 接入命令已复制')">复制 agy 命令</button>
        <button type="button" class="${BTN_GHOST} py-1 text-xs" onclick="copyTextById('minted-codex-toml', 'Codex 配置片段已复制')">复制 Codex 配置</button>
        <button type="button" onclick="dismissBanner('minted-banner')" class="cursor-pointer rounded-md px-1.5 py-0.5 text-xs opacity-75 hover:opacity-100">✕</button>
      </div>
    </div>
    <code id="minted-token" class="mt-2.5 block break-all rounded-xl border border-line bg-surface px-3.5 py-2.5 font-mono text-xs text-ink">${escapeHtml(vm.mintedToken)}</code>
    <pre id="minted-agy-cmd" class="hidden">${escapeHtml(agyCmd)}</pre>
    <pre id="minted-codex-toml" class="hidden">${escapeHtml(codexToml)}</pre>
  </div>`;
}

/** 渲染完整管理控制台页面 */
export function renderAdminDashboard(vm: AdminDashboardViewModel): string {
  const activeCredsCount = vm.credentials.filter((c) => !c.revoked_at).length;
  const clientLabels = new Map<string, string>(
    vm.credentials.map((c) => [c.client_id, c.label]),
  );
  const currentSessionUser = vm.users.find((u) => u.user_id === vm.todoBoard.currentUserId);
  const sessionDisplayName = currentSessionUser?.display_name ?? vm.todoBoard.currentUserId;
  const allDomainsForDatalist = Array.from(
    new Set([
      'home',
      'health',
      'travel',
      'finance',
      'parenting',
      'coding',
      'productivity',
      ...Object.keys(vm.stats.byDomain),
      ...vm.todoBoard.domains,
    ]),
  ).sort();

  const navBadge = (n: number, highlight = false) =>
    n > 0
      ? `<span class="rounded-full px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums ${
          highlight
            ? 'fkb-badge-warn group-data-[active=true]:bg-white/20 group-data-[active=true]:text-brand-fg group-data-[active=true]:shadow-none'
            : 'bg-surface-muted text-ink-secondary group-data-[active=true]:bg-white/20 group-data-[active=true]:text-brand-fg'
        }">${n}</span>`
      : '';

  const tabTitleMap: Record<string, { group: string; title: string }> = {
    overview: { group: '工作台', title: '总览' },
    todos: { group: '工作台', title: '待办看板' },
    proposals: { group: '工作台', title: '审批队列' },
    tickets: { group: '工作台', title: 'L2 票据' },
    captures: { group: '知识资产', title: '日常流水' },
    entries: { group: '知识资产', title: '知识条目' },
    access: { group: '权限与系统', title: '成员与凭证' },
    governance: { group: '权限与系统', title: '安全与运维' },
  };
  const activeTabMeta = tabTitleMap[vm.activeTab] ?? tabTitleMap['overview']!;

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>FKB · 家庭知识库控制台</title>
  ${renderThemeBootScript()}
  <link rel="stylesheet" href="/assets/admin.css" />
</head>
<body class="bg-canvas text-ink">
<div class="flex min-h-screen flex-col lg:flex-row">
  <aside class="flex w-full shrink-0 flex-col border-b border-line bg-surface px-4 py-4 lg:sticky lg:top-0 lg:h-screen lg:w-64 lg:overflow-y-auto lg:border-r lg:border-b-0 lg:px-4 lg:py-6 fkb-scroll-thin">
    <div class="flex items-center justify-between px-2 lg:mb-6">
      <div class="flex items-center gap-2.5">
        <div class="flex h-9 w-9 items-center justify-center rounded-xl bg-brand text-xs font-bold tracking-tight text-brand-fg shadow-2xs">FKB</div>
        <div>
          <div class="text-sm font-semibold tracking-tight text-ink">家庭知识库</div>
          <div class="text-[11px] text-ink-muted">本地管理控制台</div>
        </div>
      </div>
    </div>

    <nav id="sidebar-nav" class="mt-3 flex gap-1 overflow-x-auto lg:mt-0 lg:flex-col lg:gap-5">
      <div class="flex shrink-0 gap-1 lg:flex-col lg:gap-0.5">
        <div class="hidden px-2.5 pb-1.5 text-[11px] font-medium tracking-wider text-ink-muted lg:block">工作台</div>
        <button type="button" data-tab="overview" data-active="${vm.activeTab === 'overview'}" class="${NAV_ITEM} shrink-0">
          <span class="flex items-center gap-2.5">${ICON.overview}<span>总览</span></span>
        </button>
        <button type="button" data-tab="todos" data-active="${vm.activeTab === 'todos'}" class="${NAV_ITEM} shrink-0">
          <span class="flex items-center gap-2.5">${ICON.kanban}<span>待办看板</span></span>
          ${navBadge(vm.todoBoard.activeTotalCount)}
        </button>
        <button type="button" data-tab="proposals" data-active="${vm.activeTab === 'proposals'}" class="${NAV_ITEM} shrink-0">
          <span class="flex items-center gap-2.5">${ICON.inbox}<span>审批队列</span></span>
          ${navBadge(vm.proposals.length, true)}
        </button>
        <button type="button" data-tab="tickets" data-active="${vm.activeTab === 'tickets'}" class="${NAV_ITEM} shrink-0">
          <span class="flex items-center gap-2.5">${ICON.key}<span>L2 票据</span></span>
          ${navBadge(vm.pendingTickets.length, true)}
        </button>
      </div>

      <div class="flex shrink-0 gap-1 lg:flex-col lg:gap-0.5">
        <div class="hidden px-2.5 pb-1.5 text-[11px] font-medium tracking-wider text-ink-muted lg:block">知识资产</div>
        <button type="button" data-tab="captures" data-active="${vm.activeTab === 'captures'}" class="${NAV_ITEM} shrink-0">
          <span class="flex items-center gap-2.5">${ICON.stream}<span>日常流水</span></span>
          ${navBadge(vm.stats.unconsolidatedCaptures)}
        </button>
        <button type="button" data-tab="entries" data-active="${vm.activeTab === 'entries'}" class="${NAV_ITEM} shrink-0">
          <span class="flex items-center gap-2.5">${ICON.book}<span>知识条目</span></span>
          ${navBadge(vm.totalEntries)}
        </button>
      </div>

      <div class="flex shrink-0 gap-1 lg:flex-col lg:gap-0.5">
        <div class="hidden px-2.5 pb-1.5 text-[11px] font-medium tracking-wider text-ink-muted lg:block">权限与系统</div>
        <button type="button" data-tab="access" data-active="${vm.activeTab === 'access'}" class="${NAV_ITEM} shrink-0">
          <span class="flex items-center gap-2.5">${ICON.users}<span>成员与凭证</span></span>
          ${navBadge(activeCredsCount)}
        </button>
        <button type="button" data-tab="governance" data-active="${vm.activeTab === 'governance'}" class="${NAV_ITEM} shrink-0">
          <span class="flex items-center gap-2.5">${ICON.shield}<span>安全与运维</span></span>
        </button>
      </div>
    </nav>

    <div class="mt-auto hidden pt-5 lg:block">
      <div class="space-y-1.5 rounded-xl border border-line-subtle bg-surface-subtle p-2.5 text-xs">
        <button type="button" onclick="switchTab('governance')" class="flex w-full cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-surface">
          <span class="text-ink-secondary">L2 密钥环</span>
          <span class="inline-flex items-center gap-1 font-mono text-[11px] font-medium ${vm.unlocked ? 'fkb-text-ok' : 'fkb-text-warn'}">
            <span class="h-1.5 w-1.5 rounded-full ${vm.unlocked ? 'bg-ok-dot' : 'bg-warn-dot'}"></span>
            ${vm.unlocked ? 'UNLOCKED' : 'LOCKED'}
          </span>
        </button>
        <button type="button" onclick="switchTab('governance')" class="flex w-full cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-surface">
          <span class="text-ink-secondary">自动归档</span>
          <span class="text-[11px] font-medium ${vm.dryRun ? 'text-ink-secondary' : 'fkb-text-ok'}">${vm.dryRun ? 'Dry-Run 观察' : '已开启'}</span>
        </button>
        <div class="border-t border-line-subtle pt-2">
          ${
            vm.todoBoard.sessionBound
              ? `<div class="space-y-2">
                  <div class="flex items-center gap-2 px-1">
                    ${renderAvatarMonogram(sessionDisplayName, vm.todoBoard.currentUserId, 'h-7 w-7 text-[11px]')}
                    <div class="min-w-0 flex-1">
                      <div class="truncate text-xs font-medium text-ink">${escapeHtml(sessionDisplayName)}</div>
                      <div class="truncate font-mono text-[10px] text-ink-muted">${escapeHtml(vm.todoBoard.currentUserId)}</div>
                    </div>
                  </div>
                  <form method="post" action="/logout">
                    <button type="submit" class="${BTN_GHOST} h-8 w-full py-1 text-xs">切换 / 退出会话</button>
                  </form>
                </div>`
              : `<a href="/login" class="${BTN_GHOST} block h-8 w-full py-1.5 text-center text-xs">登录用户会话</a>`
          }
        </div>
      </div>
    </div>
  </aside>

  <main class="flex min-w-0 flex-1 flex-col">
    <div class="sticky top-0 z-30 border-b border-line bg-surface/90 px-4 py-2.5 backdrop-blur-md sm:px-6 lg:px-8">
      <div class="mx-auto flex w-full max-w-[1680px] flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2 text-xs text-ink-muted">
          <span id="topbar-active-group" class="font-medium text-ink-secondary">${escapeHtml(activeTabMeta.group)}</span>
          <span>/</span>
          <span id="topbar-active-title" class="font-semibold text-ink">${escapeHtml(activeTabMeta.title)}</span>
        </div>
        <div class="flex flex-wrap items-center gap-2 text-xs">
          <span class="hidden items-center gap-1 text-[11px] text-ink-muted xl:inline-flex">
            <kbd class="rounded border border-line bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px] text-ink-secondary">/</kbd>
            <span>搜索</span>
            <kbd class="ml-1.5 rounded border border-line bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px] text-ink-secondary">Alt+N</kbd>
            <span>新建</span>
          </span>
          ${renderThemeControlsHtml()}
          <button type="button" onclick="switchTab('governance')" class="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 py-1 text-[11px] font-medium transition-colors hover:border-line-strong hover:bg-surface-subtle ${vm.unlocked ? 'fkb-text-ok' : 'fkb-text-warn'}">
            <span class="h-1.5 w-1.5 rounded-full ${vm.unlocked ? 'bg-ok-dot' : 'bg-warn-dot'}"></span>
            <span class="font-mono">${vm.unlocked ? 'L2 UNLOCKED' : 'L2 LOCKED'}</span>
          </button>
          <button type="button" onclick="switchTab('governance')" class="hidden cursor-pointer items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 py-1 text-[11px] font-medium transition-colors hover:border-line-strong hover:bg-surface-subtle sm:inline-flex ${vm.dryRun ? 'text-ink-secondary' : 'fkb-text-ok'}">
            <span>${vm.dryRun ? 'Dry-Run 观察' : '自动归档 ON'}</span>
          </button>
          ${
            vm.todoBoard.sessionBound
              ? `<div class="inline-flex items-center gap-1.5 lg:hidden">
                  ${renderAvatarMonogram(sessionDisplayName, vm.todoBoard.currentUserId, 'h-6 w-6 text-[10px]')}
                  <span class="max-w-[80px] truncate text-[11px] font-medium text-ink">${escapeHtml(sessionDisplayName)}</span>
                  <form method="post" action="/logout" class="inline">
                    <button type="submit" class="${BTN_GHOST} h-6 px-2 py-0 text-[11px]">退出</button>
                  </form>
                </div>`
              : `<a href="/login" class="${BTN_GHOST} h-6 px-2 py-0 text-[11px] lg:hidden">登录</a>`
          }
        </div>
      </div>
    </div>

    <div class="flex-1 px-4 py-5 sm:px-6 lg:px-8 lg:py-6">
      <div id="main-content-shell" class="mx-auto w-full max-w-[1680px] space-y-5">
      <datalist id="fkb-domains-list">
        ${allDomainsForDatalist.map((d) => `<option value="${escapeHtml(d)}"></option>`).join('')}
      </datalist>
      ${renderMintedBanner(vm)}
      ${
        vm.flash
          ? `<div id="flash-banner" class="fkb-card flex items-center justify-between gap-3 rounded-xl px-4 py-3 text-sm text-ink transition-opacity duration-300">
              <span>${escapeHtml(vm.flash)}</span>
              <button type="button" onclick="dismissBanner('flash-banner')" aria-label="关闭" class="cursor-pointer rounded-md px-1.5 py-0.5 text-xs text-ink-muted hover:bg-surface-subtle hover:text-ink">✕</button>
            </div>`
          : ''
      }
      ${
        vm.errorFlash
          ? `<div id="error-banner" class="fkb-callout-danger flex items-center justify-between gap-3 rounded-xl px-4 py-3 text-sm font-medium transition-opacity duration-300">
              <span>${escapeHtml(vm.errorFlash)}</span>
              <button type="button" onclick="dismissBanner('error-banner')" aria-label="关闭" class="cursor-pointer rounded-md px-1.5 py-0.5 text-xs opacity-75 hover:opacity-100">✕</button>
            </div>`
          : ''
      }
      ${renderOverviewTab(vm, clientLabels)}
      ${renderTodosTab(vm)}
      ${renderProposalsTab(vm, clientLabels)}
      ${renderTicketsTab(vm, clientLabels)}
      ${renderCapturesTab(vm, clientLabels)}
      ${renderEntriesTab(vm, clientLabels)}
      ${renderAccessTab(vm)}
      ${renderGovernanceTab(vm, clientLabels)}
      </div>
    </div>
  </main>
</div>
${renderDashboardClientScript()}
</body>
</html>`;
}
