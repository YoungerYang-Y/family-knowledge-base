import { escapeHtml } from '../helpers.js';
import type { AdminDashboardViewModel } from '../types.js';
import { renderAccessTab } from './tabs/access.js';
import { renderCapturesTab } from './tabs/captures.js';
import { renderEntriesTab } from './tabs/entries.js';
import { renderGovernanceTab } from './tabs/governance.js';
import { renderOverviewTab } from './tabs/overview.js';
import { renderProposalsTab } from './tabs/proposals.js';
import { renderTicketsTab } from './tabs/tickets.js';
import { BTN_DARK, BTN_GHOST, ICON, INPUT, NAV_ITEM } from './tokens.js';

/** 渲染管理员登录页 */
export function renderLoginPage(opts: { error?: string; requireTotp: boolean }): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>FKB · 管理员登录</title>
  <link rel="stylesheet" href="/assets/admin.css" />
</head>
<body class="flex min-h-screen items-center justify-center bg-slate-50 p-4 text-slate-900">
  <div class="w-full max-w-sm rounded-2xl border border-slate-200/80 bg-white p-7 shadow-xs">
    <div class="mb-6 flex items-center gap-2.5">
      <div class="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-900 text-sm font-bold text-white">F</div>
      <div>
        <div class="text-base font-semibold tracking-tight text-slate-900">FKB 家庭知识库</div>
        <div class="text-xs text-slate-500">管理员控制台登录</div>
      </div>
    </div>
    ${
      opts.error
        ? `<div class="mb-4 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700">${escapeHtml(opts.error)}</div>`
        : ''
    }
    <form method="post" action="/login" class="space-y-4">
      <div class="space-y-1.5">
        <label class="block text-xs font-medium text-slate-600">管理员主口令</label>
        <input type="password" name="passphrase" placeholder="输入主口令" required autofocus class="${INPUT}" />
      </div>
      ${
        opts.requireTotp
          ? `<div class="space-y-1.5">
              <label class="block text-xs font-medium text-slate-600">TOTP 6 位动态码</label>
              <input name="totp" placeholder="000000" inputmode="numeric" required class="${INPUT}" />
            </div>`
          : ''
      }
      <button type="submit" class="${BTN_DARK} w-full py-2.5">进入控制台</button>
    </form>
  </div>
</body>
</html>`;
}

/** 渲染一次性签发 Token 提示条与接入命令片段 */
function renderMintedBanner(vm: AdminDashboardViewModel): string {
  if (!vm.mintedToken) return '';
  const agyCmd = `agy mcp add --header "Authorization: Bearer ${vm.mintedToken}" fkb http://127.0.0.1:8787/mcp`;
  const codexToml = `[mcp_servers.fkb]\nurl = "http://127.0.0.1:8787/mcp"\nhttp_headers = { "Authorization" = "Bearer ${vm.mintedToken}" }\ntool_timeout_sec = 5`;
  return `<div id="minted-banner" class="rounded-2xl border border-emerald-200 bg-emerald-50/80 p-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="text-sm font-medium text-emerald-900">新凭证${vm.mintedClientId ? ` (${escapeHtml(vm.mintedClientId)})` : ''} 已签发 — Token 仅展示一次，请立即保存</div>
      <div class="flex items-center gap-1.5">
        <button type="button" class="${BTN_DARK} py-1 text-xs" onclick="copyTextById('minted-token', 'Token 已复制')">复制 Token</button>
        <button type="button" class="${BTN_GHOST} py-1 text-xs" onclick="copyTextById('minted-agy-cmd', 'agy 接入命令已复制')">复制 agy 命令</button>
        <button type="button" class="${BTN_GHOST} py-1 text-xs" onclick="copyTextById('minted-codex-toml', 'Codex 配置片段已复制')">复制 Codex 配置</button>
        <button type="button" onclick="dismissBanner('minted-banner')" class="cursor-pointer rounded-md px-1.5 py-0.5 text-xs text-emerald-700 hover:bg-emerald-100">✕</button>
      </div>
    </div>
    <code id="minted-token" class="mt-2.5 block break-all rounded-xl border border-emerald-200/80 bg-white px-3.5 py-2.5 font-mono text-xs text-slate-800">${escapeHtml(vm.mintedToken)}</code>
    <pre id="minted-agy-cmd" class="hidden">${escapeHtml(agyCmd)}</pre>
    <pre id="minted-codex-toml" class="hidden">${escapeHtml(codexToml)}</pre>
  </div>`;
}

/** 渲染前端交互脚本（Tab 切换、筛选、提示条自动消失、L2 临时解密） */
function renderClientScript(): string {
  return `<script>
function dismissBanner(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.style.opacity = '0';
  setTimeout(() => el.remove(), 250);
}
(function cleanTransientParams() {
  const url = new URL(window.location.href);
  let changed = false;
  for (const k of ['msg', 'err', 'minted', 'minted_client']) {
    if (url.searchParams.has(k)) {
      url.searchParams.delete(k);
      changed = true;
    }
  }
  if (changed) history.replaceState(null, '', url.toString());
  if (document.getElementById('flash-banner')) {
    setTimeout(() => dismissBanner('flash-banner'), 5000);
  }
})();
function switchTab(name) {
  dismissBanner('flash-banner');
  document.querySelectorAll('#sidebar-nav button').forEach(b => {
    b.dataset.active = String(b.dataset.tab === name);
  });
  document.querySelectorAll('.panel').forEach(p => {
    p.classList.toggle('hidden', p.dataset.panel !== name);
  });
  const url = new URL(window.location.href);
  url.searchParams.set('tab', name);
  history.replaceState(null, '', url.toString());
}
document.querySelectorAll('#sidebar-nav button').forEach(btn => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});
function togglePanel(id) {
  const el = document.getElementById(id);
  if (el) el.classList.toggle('hidden');
}
function openPanel(id) {
  const el = document.getElementById(id);
  if (el) el.classList.remove('hidden');
}
function jumpToTag(tag) {
  switchTab('entries');
  resetEntryFilters(true);
  const sel = document.getElementById('entry-tag-filter');
  if (sel) {
    sel.value = tag;
    filterEntries();
  }
}
function jumpToDomain(dom) {
  switchTab('entries');
  resetEntryFilters(true);
  const sel = document.getElementById('entry-dom-filter');
  if (sel) {
    sel.value = dom;
    filterEntries();
  }
}
function filterProposals(exType) {
  document.querySelectorAll('.prop-filter').forEach(b => {
    b.dataset.active = String(b.getAttribute('onclick')?.includes("'" + exType + "'") || false);
  });
  document.querySelectorAll('#proposals-list .proposal-card').forEach(el => {
    el.style.display = !exType || el.dataset.ex === exType ? '' : 'none';
  });
}
function filterEntries() {
  const kw = (document.getElementById('entry-filter')?.value || '').trim().toLowerCase();
  const client = document.getElementById('entry-client-filter')?.value || '';
  const dom = document.getElementById('entry-dom-filter')?.value || '';
  const aud = document.getElementById('entry-aud-filter')?.value || '';
  const stage = document.getElementById('entry-stage-filter')?.value || '';
  const sens = document.getElementById('entry-sens-filter')?.value || '';
  const tag = document.getElementById('entry-tag-filter')?.value || '';
  const items = document.querySelectorAll('#entries-list .entry-item');
  let shown = 0;
  items.forEach(el => {
    const ok =
      (!kw || el.textContent.toLowerCase().includes(kw)) &&
      (!client || el.dataset.client === client) &&
      (!dom || el.dataset.dom === dom) &&
      (!aud || el.dataset.aud === aud) &&
      (!stage || el.dataset.stage === stage) &&
      (!sens || el.dataset.sens === sens) &&
      (!tag || (el.dataset.tags || '').includes(',' + tag + ','));
    el.style.display = ok ? '' : 'none';
    if (ok) shown++;
  });
  const lbl = document.getElementById('entry-count-label');
  if (lbl) lbl.textContent = '显示 ' + shown + ' / ' + items.length + ' 条';
  const reset = document.getElementById('entry-reset-btn');
  const dirty = Boolean(kw || client || dom || aud || stage || sens || tag);
  if (reset) reset.classList.toggle('hidden', !dirty);
}
function resetEntryFilters(silent) {
  for (const id of ['entry-filter', 'entry-client-filter', 'entry-dom-filter', 'entry-aud-filter', 'entry-stage-filter', 'entry-sens-filter', 'entry-tag-filter']) {
    const el = document.getElementById(id);
    if (el) el.value = '';
  }
  if (!silent) filterEntries();
}
function filterCaptures() {
  const kw = (document.getElementById('capture-kw-filter')?.value || '').trim().toLowerCase();
  const client = document.getElementById('capture-client-filter')?.value || '';
  const dom = document.getElementById('capture-dom-filter')?.value || '';
  const state = document.getElementById('capture-state-filter')?.value || '';
  const aud = document.getElementById('capture-aud-filter')?.value || '';
  const items = document.querySelectorAll('#captures-list .capture-item');
  let shown = 0;
  items.forEach(el => {
    const ok =
      (!kw || el.textContent.toLowerCase().includes(kw)) &&
      (!client || el.dataset.client === client) &&
      (!dom || el.dataset.dom === dom) &&
      (!state || el.dataset.state === state) &&
      (!aud || el.dataset.aud === aud);
    el.style.display = ok ? '' : 'none';
    if (ok) shown++;
  });
  const lbl = document.getElementById('capture-count-label');
  if (lbl) lbl.textContent = '显示 ' + shown + ' / ' + items.length + ' 条';
  const reset = document.getElementById('capture-reset-btn');
  const dirty = Boolean(kw || client || dom || state || aud);
  if (reset) reset.classList.toggle('hidden', !dirty);
}
function resetCaptureFilters() {
  for (const id of ['capture-kw-filter', 'capture-client-filter', 'capture-dom-filter', 'capture-state-filter', 'capture-aud-filter']) {
    const el = document.getElementById(id);
    if (el) el.value = '';
  }
  filterCaptures();
}
function filterAudits(q) {
  const kw = q.trim().toLowerCase();
  document.querySelectorAll('#audits-table tbody tr').forEach(tr => {
    tr.style.display = !kw || tr.textContent.toLowerCase().includes(kw) ? '' : 'none';
  });
}
function applyCredPreset(preset) {
  const form = document.getElementById('new-cred-form');
  if (!form) return;
  const presets = {
    daily: { client_id: 'c_admin_daily_new', label: 'Antigravity 日常', audiences: ['private', 'family', 'workspace'], ws: '', curate: 'false', rpm: 60, quota: 300 },
    coding: { client_id: 'c_admin_coding', label: 'Codex 编码收窄', audiences: ['workspace'], ws: 'coding', curate: 'false', rpm: 60, quota: 300 },
    member: { client_id: 'c_member_wb', label: '家庭成员 WorkBuddy', audiences: ['private', 'family'], ws: '', curate: 'false', rpm: 30, quota: 150 },
    steward: { client_id: 'c_admin_steward', label: '云端管家 Muse', audiences: ['family', 'workspace'], ws: '', curate: 'true', rpm: 30, quota: 100 },
  };
  const cfg = presets[preset];
  if (!cfg) return;
  form.querySelector('input[name="client_id"]').value = cfg.client_id;
  form.querySelector('input[name="label"]').value = cfg.label;
  form.querySelector('select[name="can_curate"]').value = cfg.curate;
  form.querySelector('select[name="workspace_whitelist"]').value = cfg.ws;
  form.querySelector('input[name="rate_limit_rpm"]').value = String(cfg.rpm);
  form.querySelector('input[name="daily_write_quota"]').value = String(cfg.quota);
  form.querySelectorAll('input[name="allowed_audiences"]').forEach(cb => {
    cb.checked = cfg.audiences.includes(cb.value);
  });
}
function copyTextById(id, msg) {
  const el = document.getElementById(id);
  if (!el) return;
  navigator.clipboard?.writeText(el.textContent || '');
  alert(msg || '已复制到剪贴板');
}
async function toggleL2Decrypt(entryId) {
  const pre = document.getElementById('l2-plain-' + entryId);
  const btn = document.querySelector('[data-l2-btn="' + entryId + '"]');
  if (!pre || !btn) return;
  if (!pre.classList.contains('hidden')) {
    pre.textContent = '';
    pre.classList.add('hidden');
    btn.textContent = '临时解密查看';
    return;
  }
  btn.textContent = '解密中...';
  try {
    const res = await fetch('/entries/' + encodeURIComponent(entryId) + '/decrypt', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || '解密失败');
      btn.textContent = '临时解密查看';
      return;
    }
    pre.textContent = data.body || '（空正文）';
    pre.classList.remove('hidden');
    btn.textContent = '隐藏明文';
  } catch {
    alert('网络错误，无法解密');
    btn.textContent = '临时解密查看';
  }
}
</script>`;
}

/** 渲染完整管理控制台页面 */
export function renderAdminDashboard(vm: AdminDashboardViewModel): string {
  const activeCredsCount = vm.credentials.filter((c) => !c.revoked_at).length;
  const clientLabels = new Map<string, string>(
    vm.credentials.map((c) => [c.client_id, c.label]),
  );

  const navBadge = (n: number, highlight = false) =>
    n > 0
      ? `<span class="rounded-full px-1.5 py-0.5 font-mono text-[11px] font-medium ${
          highlight
            ? 'bg-amber-100 text-amber-800 group-data-[active=true]:bg-white/20 group-data-[active=true]:text-white'
            : 'bg-slate-100 text-slate-500 group-data-[active=true]:bg-white/15 group-data-[active=true]:text-white'
        }">${n}</span>`
      : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>FKB · 家庭知识库控制台</title>
  <link rel="stylesheet" href="/assets/admin.css" />
</head>
<body class="bg-slate-50/70 text-slate-900">
<div class="flex min-h-screen flex-col lg:flex-row">
  <aside class="flex w-full shrink-0 flex-col border-b border-slate-200/80 bg-white px-4 py-4 lg:sticky lg:top-0 lg:h-screen lg:w-60 lg:overflow-y-auto lg:border-r lg:border-b-0 lg:py-6">
    <div class="flex items-center justify-between px-2 lg:mb-6">
      <div class="flex items-center gap-2.5">
        <div class="flex h-8 w-8 items-center justify-center rounded-xl bg-slate-900 text-xs font-bold tracking-tight text-white">FKB</div>
        <div>
          <div class="text-sm font-semibold tracking-tight text-slate-900">家庭知识库</div>
          <div class="text-[11px] text-slate-400">本地管理控制台</div>
        </div>
      </div>
    </div>

    <nav id="sidebar-nav" class="mt-3 flex gap-1 overflow-x-auto lg:mt-0 lg:flex-col lg:gap-5">
      <div class="flex shrink-0 gap-1 lg:flex-col lg:gap-0.5">
        <div class="hidden px-2.5 pb-1.5 text-[11px] font-medium tracking-wider text-slate-400 lg:block">工作台</div>
        <button type="button" data-tab="overview" data-active="${vm.activeTab === 'overview'}" class="${NAV_ITEM} shrink-0">
          <span class="flex items-center gap-2.5">${ICON.overview}<span>总览</span></span>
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
        <div class="hidden px-2.5 pb-1.5 text-[11px] font-medium tracking-wider text-slate-400 lg:block">知识资产</div>
        <button type="button" data-tab="captures" data-active="${vm.activeTab === 'captures'}" class="${NAV_ITEM} shrink-0">
          <span class="flex items-center gap-2.5">${ICON.stream}<span>日常流水</span></span>
          ${navBadge(vm.stats.unconsolidatedCaptures)}
        </button>
        <button type="button" data-tab="entries" data-active="${vm.activeTab === 'entries'}" class="${NAV_ITEM} shrink-0">
          <span class="flex items-center gap-2.5">${ICON.book}<span>知识条目</span></span>
          ${navBadge(vm.entries.length)}
        </button>
      </div>

      <div class="flex shrink-0 gap-1 lg:flex-col lg:gap-0.5">
        <div class="hidden px-2.5 pb-1.5 text-[11px] font-medium tracking-wider text-slate-400 lg:block">权限与系统</div>
        <button type="button" data-tab="access" data-active="${vm.activeTab === 'access'}" class="${NAV_ITEM} shrink-0">
          <span class="flex items-center gap-2.5">${ICON.users}<span>成员与凭证</span></span>
          ${navBadge(activeCredsCount)}
        </button>
        <button type="button" data-tab="governance" data-active="${vm.activeTab === 'governance'}" class="${NAV_ITEM} shrink-0">
          <span class="flex items-center gap-2.5">${ICON.shield}<span>安全与运维</span></span>
        </button>
      </div>
    </nav>

    <div class="mt-auto hidden space-y-2 border-t border-slate-100 pt-4 text-xs lg:block">
      <button type="button" onclick="switchTab('governance')" class="flex w-full cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-left transition hover:bg-slate-50">
        <span class="text-slate-500">L2 密钥环</span>
        <span class="inline-flex items-center gap-1 font-mono text-[11px] font-medium ${vm.unlocked ? 'text-emerald-700' : 'text-amber-700'}">
          <span class="h-1.5 w-1.5 rounded-full ${vm.unlocked ? 'bg-emerald-500' : 'bg-amber-500'}"></span>
          ${vm.unlocked ? 'UNLOCKED' : 'LOCKED'}
        </span>
      </button>
      <button type="button" onclick="switchTab('governance')" class="flex w-full cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-left transition hover:bg-slate-50">
        <span class="text-slate-500">自动归档模式</span>
        <span class="text-[11px] font-medium ${vm.dryRun ? 'text-slate-600' : 'text-emerald-700'}">${vm.dryRun ? 'Dry-Run 观察' : '已开启'}</span>
      </button>
      ${
        vm.hasSessionAuth
          ? `<form method="post" action="/logout" class="pt-1">
              <button type="submit" class="${BTN_GHOST} w-full text-xs">退出登录</button>
            </form>`
          : ''
      }
    </div>
  </aside>

  <main class="min-w-0 flex-1 px-5 py-6 lg:px-10 lg:py-8">
    <div class="mx-auto max-w-5xl space-y-6">
      ${renderMintedBanner(vm)}
      ${
        vm.flash
          ? `<div id="flash-banner" class="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-700 shadow-2xs transition-opacity duration-300">
              <span>${escapeHtml(vm.flash)}</span>
              <button type="button" onclick="dismissBanner('flash-banner')" aria-label="关闭" class="cursor-pointer rounded-md px-1.5 py-0.5 text-xs text-slate-400 hover:bg-slate-100 hover:text-slate-700">✕</button>
            </div>`
          : ''
      }
      ${
        vm.errorFlash
          ? `<div id="error-banner" class="flex items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-700 transition-opacity duration-300">
              <span>${escapeHtml(vm.errorFlash)}</span>
              <button type="button" onclick="dismissBanner('error-banner')" aria-label="关闭" class="cursor-pointer rounded-md px-1.5 py-0.5 text-xs text-rose-500 hover:bg-rose-100 hover:text-rose-800">✕</button>
            </div>`
          : ''
      }
      ${renderOverviewTab(vm, clientLabels)}
      ${renderProposalsTab(vm, clientLabels)}
      ${renderTicketsTab(vm, clientLabels)}
      ${renderCapturesTab(vm, clientLabels)}
      ${renderEntriesTab(vm, clientLabels)}
      ${renderAccessTab(vm)}
      ${renderGovernanceTab(vm, clientLabels)}
    </div>
  </main>
</div>
${renderClientScript()}
</body>
</html>`;
}
