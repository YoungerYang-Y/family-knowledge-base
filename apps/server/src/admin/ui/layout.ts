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
export function renderLoginPage(opts: { error?: string; requireTotp: boolean; showTotp?: boolean }): string {
  const showTotpInput = opts.showTotp ?? opts.requireTotp;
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
        <label class="block text-xs font-medium text-slate-600">用户 ID（可选，默认主管理员）</label>
        <input name="user_id" placeholder="例如 u_admin 或 u_member_01" class="${INPUT}" />
      </div>
      <div class="space-y-1.5">
        <label class="block text-xs font-medium text-slate-600">登录口令</label>
        <input type="password" name="passphrase" placeholder="输入个人或主口令" required autofocus class="${INPUT}" />
      </div>
      ${
        showTotpInput
          ? `<div class="space-y-1.5">
              <label class="block text-xs font-medium text-slate-600">TOTP 6 位动态码${opts.requireTotp ? '' : '（账户要求时必填，管理员可能使用全局动态码）'}</label>
              <input name="totp" placeholder="000000" inputmode="numeric" ${opts.requireTotp ? 'required ' : ''}class="${INPUT}" />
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
const PAGER_STORAGE_KEY = 'fkb_admin_pager_v1';
const PAGER_CONFIG = {
  proposals: { container: '#proposals-list', item: '.proposal-card', defaultSize: 5, emptyId: 'proposals-empty-filter' },
  resolvedProposals: { container: '#resolved-proposals-tbody', item: 'tr', defaultSize: 10 },
  pendingTickets: { container: '#pending-tickets-list', item: '.pending-ticket-card', defaultSize: 5 },
  recentTickets: { container: '#recent-tickets-tbody', item: 'tr', defaultSize: 5 },
  captures: { container: '#captures-list', item: '.capture-item', defaultSize: 12, countLabelId: 'capture-count-label', emptyId: 'captures-empty-filter', endpoint: '/partials/captures' },
  entries: { container: '#entries-list', item: '.entry-item', defaultSize: 15, countLabelId: 'entry-count-label', emptyId: 'entries-empty-filter', endpoint: '/partials/entries' },
  credentials: { container: '#credentials-tbody', item: 'tr', defaultSize: 5 },
  users: { container: '#users-tbody', item: 'tr', defaultSize: 5 },
  batches: { container: '#batches-tbody', item: 'tr', defaultSize: 5 },
  audits: { container: '#audits-tbody', item: 'tr', defaultSize: 15, emptyId: 'audits-empty-filter' },
};
const serverAbortControllers = {};
const filterDebounceTimers = {};

function isServerPager(key) {
  const el = document.getElementById('pager-' + key);
  return Boolean(el && el.dataset.serverMode === '1');
}
const PAGER_BTN_INACTIVE = 'inline-flex h-7 min-w-7 cursor-pointer items-center justify-center rounded-lg border border-slate-200 bg-white px-2 text-xs font-medium text-slate-700 transition hover:border-slate-300 hover:bg-slate-50';
const PAGER_BTN_ACTIVE = 'inline-flex h-7 min-w-7 cursor-pointer items-center justify-center rounded-lg border border-slate-900 bg-slate-900 px-2 text-xs font-medium text-white';
const PAGER_NAV_ENABLED = 'inline-flex h-7 cursor-pointer items-center justify-center rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 transition hover:border-slate-300 hover:bg-slate-50';
const PAGER_NAV_DISABLED = 'inline-flex h-7 cursor-not-allowed items-center justify-center rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-400 opacity-50';
const PAGER_ELLIPSIS = 'inline-flex h-7 items-center px-1 text-xs text-slate-400';

const pagerState = (function loadPagerState() {
  let saved = {};
  try {
    saved = JSON.parse(sessionStorage.getItem(PAGER_STORAGE_KEY) || '{}') || {};
  } catch {}
  const st = {};
  for (const [key, cfg] of Object.entries(PAGER_CONFIG)) {
    const prev = saved[key] || {};
    const size = Number(prev.size) > 0 ? Number(prev.size) : cfg.defaultSize;
    const page = Number(prev.page) >= 1 ? Math.floor(Number(prev.page)) : 1;
    st[key] = { page, size };
  }
  return st;
})();

function savePagerState() {
  try {
    sessionStorage.setItem(PAGER_STORAGE_KEY, JSON.stringify(pagerState));
  } catch {}
}

function buildPageWindow(current, total) {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const pages = [1];
  const left = Math.max(2, current - 1);
  const right = Math.min(total - 1, current + 1);
  if (left > 2) pages.push('...');
  for (let p = left; p <= right; p++) pages.push(p);
  if (right < total - 1) pages.push('...');
  pages.push(total);
  return pages;
}

function renderPagerButtons(key, currentPage, totalPages) {
  const btnsEl = document.getElementById('pager-btns-' + key);
  if (!btnsEl) return;
  btnsEl.textContent = '';
  if (totalPages <= 1) return;
  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.textContent = '上一页';
  prevBtn.disabled = currentPage <= 1;
  prevBtn.className = currentPage <= 1 ? PAGER_NAV_DISABLED : PAGER_NAV_ENABLED;
  prevBtn.addEventListener('click', () => goToPage(key, currentPage - 1));
  btnsEl.appendChild(prevBtn);

  for (const item of buildPageWindow(currentPage, totalPages)) {
    if (item === '...') {
      const dots = document.createElement('span');
      dots.textContent = '…';
      dots.className = PAGER_ELLIPSIS;
      btnsEl.appendChild(dots);
    } else {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = String(item);
      btn.className = item === currentPage ? PAGER_BTN_ACTIVE : PAGER_BTN_INACTIVE;
      btn.addEventListener('click', () => goToPage(key, item));
      btnsEl.appendChild(btn);
    }
  }

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.textContent = '下一页';
  nextBtn.disabled = currentPage >= totalPages;
  nextBtn.className = currentPage >= totalPages ? PAGER_NAV_DISABLED : PAGER_NAV_ENABLED;
  nextBtn.addEventListener('click', () => goToPage(key, currentPage + 1));
  btnsEl.appendChild(nextBtn);
}

function renderServerPagerUi(key, meta) {
  const cfg = PAGER_CONFIG[key];
  if (!cfg) return;
  const totalItems = Number(meta.totalItems) || 0;
  const matchedCount = Number(meta.matchedCount) || 0;
  const size = Number(meta.size) > 0 ? Number(meta.size) : cfg.defaultSize;
  const totalPages = Math.max(1, Number(meta.totalPages) || Math.ceil(matchedCount / size) || 1);
  const page = Math.min(Math.max(1, Number(meta.page) || 1), totalPages);
  pagerState[key] = { page, size };

  const pagerEl = document.getElementById('pager-' + key);
  if (pagerEl) {
    pagerEl.dataset.totalItems = String(totalItems);
    pagerEl.dataset.matchedCount = String(matchedCount);
    pagerEl.dataset.page = String(page);
    pagerEl.dataset.size = String(size);
    pagerEl.dataset.totalPages = String(totalPages);
  }
  const sizeSel = document.getElementById('pager-size-' + key);
  if (sizeSel) sizeSel.value = String(size);

  const start = matchedCount === 0 ? 0 : (page - 1) * size;
  const end = Math.min(start + size, matchedCount);

  if (cfg.emptyId) {
    const emptyEl = document.getElementById(cfg.emptyId);
    if (emptyEl) emptyEl.classList.toggle('hidden', !(matchedCount === 0 && totalItems > 0));
  }
  if (cfg.countLabelId) {
    const lbl = document.getElementById(cfg.countLabelId);
    if (lbl) {
      if (matchedCount === 0) {
        lbl.textContent = '匹配 0 / 共 ' + totalItems + ' 条';
      } else if (matchedCount < totalItems) {
        lbl.textContent = '第 ' + (start + 1) + '–' + end + ' 条（筛选 ' + matchedCount + ' / 共 ' + totalItems + ' 条）';
      } else {
        lbl.textContent = '第 ' + (start + 1) + '–' + end + ' / 共 ' + totalItems + ' 条';
      }
    }
  }
  const infoEl = document.getElementById('pager-info-' + key);
  if (infoEl) {
    infoEl.textContent = matchedCount === 0
      ? '共 0 条匹配记录'
      : '第 ' + (start + 1) + '–' + end + ' 条 · 共 ' + matchedCount + ' 条（第 ' + page + '/' + totalPages + ' 页）';
  }
  renderPagerButtons(key, page, totalPages);
}

function collectServerParams(key, pageOverride) {
  const cfg = PAGER_CONFIG[key];
  const st = pagerState[key] || { page: 1, size: cfg.defaultSize };
  const page = pageOverride ?? st.page ?? 1;
  const sizeSel = document.getElementById('pager-size-' + key);
  const size = sizeSel ? Number(sizeSel.value) || cfg.defaultSize : (st.size || cfg.defaultSize);
  const params = new URLSearchParams();
  if (key === 'entries') {
    const map = {
      eq: (document.getElementById('entry-filter')?.value || '').trim(),
      eclient: document.getElementById('entry-client-filter')?.value || '',
      edom: document.getElementById('entry-dom-filter')?.value || '',
      etag: document.getElementById('entry-tag-filter')?.value || '',
      eaud: document.getElementById('entry-aud-filter')?.value || '',
      estage: document.getElementById('entry-stage-filter')?.value || '',
      esens: document.getElementById('entry-sens-filter')?.value || '',
    };
    const dirty = Object.values(map).some(Boolean);
    const reset = document.getElementById('entry-reset-btn');
    if (reset) reset.classList.toggle('hidden', !dirty);
    for (const [k, v] of Object.entries(map)) if (v) params.set(k, v);
    params.set('epage', String(page));
    params.set('esize', String(size));
  } else if (key === 'captures') {
    const map = {
      cq: (document.getElementById('capture-kw-filter')?.value || '').trim(),
      cclient: document.getElementById('capture-client-filter')?.value || '',
      cdom: document.getElementById('capture-dom-filter')?.value || '',
      caud: document.getElementById('capture-aud-filter')?.value || '',
      cstate: document.getElementById('capture-state-filter')?.value || '',
    };
    const dirty = Object.values(map).some(Boolean);
    const reset = document.getElementById('capture-reset-btn');
    if (reset) reset.classList.toggle('hidden', !dirty);
    for (const [k, v] of Object.entries(map)) if (v) params.set(k, v);
    params.set('cpage', String(page));
    params.set('csize', String(size));
  }
  return { params, page, size };
}

function syncServerUrlParams(key, params, defaultSize) {
  const url = new URL(window.location.href);
  const keys = key === 'entries'
    ? ['eq', 'eclient', 'edom', 'etag', 'eaud', 'estage', 'esens', 'epage', 'esize']
    : ['cq', 'cclient', 'cdom', 'caud', 'cstate', 'cpage', 'csize'];
  for (const k of keys) url.searchParams.delete(k);
  const pageKey = key === 'entries' ? 'epage' : 'cpage';
  const sizeKey = key === 'entries' ? 'esize' : 'csize';
  for (const [k, v] of params.entries()) {
    if (!v) continue;
    if (k === pageKey && v === '1') continue;
    if (k === sizeKey && Number(v) === defaultSize) continue;
    url.searchParams.set(k, v);
  }
  history.replaceState(null, '', url.toString());
}

async function fetchServerPage(key, pageOverride) {
  const cfg = PAGER_CONFIG[key];
  if (!cfg || !cfg.endpoint) return;
  const container = document.querySelector(cfg.container);
  if (!container) return;
  const { params } = collectServerParams(key, pageOverride);
  if (serverAbortControllers[key]) serverAbortControllers[key].abort();
  const controller = new AbortController();
  serverAbortControllers[key] = controller;
  container.style.opacity = '0.55';
  try {
    const res = await fetch(cfg.endpoint + '?' + params.toString(), {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return;
    const data = await res.json();
    if (controller.signal.aborted) return;
    container.innerHTML = data.itemsHtml || '';
    renderServerPagerUi(key, data);
    savePagerState();
    syncServerUrlParams(key, params, cfg.defaultSize);
  } catch (err) {
    if (err && err.name === 'AbortError') return;
  } finally {
    if (serverAbortControllers[key] === controller) {
      container.style.opacity = '';
    }
  }
}

function applyPagination(key) {
  const cfg = PAGER_CONFIG[key];
  if (!cfg) return;
  if (isServerPager(key)) {
    const pagerEl = document.getElementById('pager-' + key);
    if (!pagerEl) return;
    renderServerPagerUi(key, {
      totalItems: Number(pagerEl.dataset.totalItems || 0),
      matchedCount: Number(pagerEl.dataset.matchedCount || 0),
      page: Number(pagerEl.dataset.page || 1),
      size: Number(pagerEl.dataset.size || cfg.defaultSize),
      totalPages: Number(pagerEl.dataset.totalPages || 1),
    });
    return;
  }
  const container = document.querySelector(cfg.container);
  if (!container) return;
  const allItems = Array.from(container.querySelectorAll(cfg.item));
  const matched = allItems.filter(el => el.dataset.filteredOut !== '1');
  const totalItems = allItems.length;
  const matchedCount = matched.length;

  const st = pagerState[key] || { page: 1, size: cfg.defaultSize };
  const sizeSel = document.getElementById('pager-size-' + key);
  if (sizeSel) {
    const validSizes = Array.from(sizeSel.options).map(o => Number(o.value));
    if (!validSizes.includes(st.size)) st.size = cfg.defaultSize;
    sizeSel.value = String(st.size);
  }

  const totalPages = Math.max(1, Math.ceil(matchedCount / st.size));
  st.page = Math.min(Math.max(1, st.page), totalPages);
  pagerState[key] = st;

  const start = (st.page - 1) * st.size;
  const end = Math.min(start + st.size, matchedCount);

  allItems.forEach(el => { el.style.display = 'none'; });
  for (let i = start; i < end; i++) {
    matched[i].style.display = '';
  }

  if (cfg.emptyId) {
    const emptyEl = document.getElementById(cfg.emptyId);
    if (emptyEl) emptyEl.classList.toggle('hidden', !(matchedCount === 0 && totalItems > 0));
  }

  if (cfg.countLabelId) {
    const lbl = document.getElementById(cfg.countLabelId);
    if (lbl) {
      if (matchedCount === 0) {
        lbl.textContent = '匹配 0 / 共 ' + totalItems + ' 条';
      } else if (matchedCount < totalItems) {
        lbl.textContent = '第 ' + (start + 1) + '–' + end + ' 条（筛选 ' + matchedCount + ' / 共 ' + totalItems + ' 条）';
      } else {
        lbl.textContent = '第 ' + (start + 1) + '–' + end + ' / 共 ' + totalItems + ' 条';
      }
    }
  }

  const infoEl = document.getElementById('pager-info-' + key);
  if (infoEl) {
    infoEl.textContent = matchedCount === 0
      ? '共 0 条匹配记录'
      : '第 ' + (start + 1) + '–' + end + ' 条 · 共 ' + matchedCount + ' 条（第 ' + st.page + '/' + totalPages + ' 页）';
  }

  renderPagerButtons(key, st.page, totalPages);
}

function goToPage(key, page) {
  if (!pagerState[key]) return;
  pagerState[key].page = page;
  savePagerState();
  if (isServerPager(key)) {
    fetchServerPage(key, page);
    return;
  }
  applyPagination(key);
}

function changePageSize(key, sizeStr) {
  const n = Number(sizeStr);
  if (!pagerState[key] || !(n > 0)) return;
  pagerState[key].size = n;
  pagerState[key].page = 1;
  savePagerState();
  if (isServerPager(key)) {
    fetchServerPage(key, 1);
    return;
  }
  applyPagination(key);
}

function filterProposals(exType) {
  document.querySelectorAll('.prop-filter').forEach(b => {
    b.dataset.active = String((b.dataset.exFilter || '') === exType);
  });
  document.querySelectorAll('#proposals-list .proposal-card').forEach(el => {
    const ok = !exType || el.dataset.ex === exType;
    el.dataset.filteredOut = ok ? '0' : '1';
  });
  pagerState.proposals.page = 1;
  savePagerState();
  applyPagination('proposals');
}
function scheduleFilterEntries() {
  clearTimeout(filterDebounceTimers.entries);
  filterDebounceTimers.entries = setTimeout(() => filterEntries(), 150);
}
function filterEntries(preservePage) {
  clearTimeout(filterDebounceTimers.entries);
  if (isServerPager('entries')) {
    const nextPage = preservePage ? (pagerState.entries?.page || 1) : 1;
    fetchServerPage('entries', nextPage);
    return;
  }
  const kw = (document.getElementById('entry-filter')?.value || '').trim().toLowerCase();
  const client = document.getElementById('entry-client-filter')?.value || '';
  const dom = document.getElementById('entry-dom-filter')?.value || '';
  const aud = document.getElementById('entry-aud-filter')?.value || '';
  const stage = document.getElementById('entry-stage-filter')?.value || '';
  const sens = document.getElementById('entry-sens-filter')?.value || '';
  const tag = document.getElementById('entry-tag-filter')?.value || '';
  const items = document.querySelectorAll('#entries-list .entry-item');
  items.forEach(el => {
    const ok =
      (!kw || el.textContent.toLowerCase().includes(kw)) &&
      (!client || el.dataset.client === client) &&
      (!dom || el.dataset.dom === dom) &&
      (!aud || el.dataset.aud === aud) &&
      (!stage || el.dataset.stage === stage) &&
      (!sens || el.dataset.sens === sens) &&
      (!tag || (el.dataset.tags || '').includes(',' + tag + ','));
    el.dataset.filteredOut = ok ? '0' : '1';
  });
  const reset = document.getElementById('entry-reset-btn');
  const dirty = Boolean(kw || client || dom || aud || stage || sens || tag);
  if (reset) reset.classList.toggle('hidden', !dirty);
  if (!preservePage) {
    pagerState.entries.page = 1;
    savePagerState();
  }
  applyPagination('entries');
}
function resetEntryFilters(silent) {
  for (const id of ['entry-filter', 'entry-client-filter', 'entry-dom-filter', 'entry-aud-filter', 'entry-stage-filter', 'entry-sens-filter', 'entry-tag-filter']) {
    const el = document.getElementById(id);
    if (el) el.value = '';
  }
  if (!silent) filterEntries();
}
function scheduleFilterCaptures() {
  clearTimeout(filterDebounceTimers.captures);
  filterDebounceTimers.captures = setTimeout(() => filterCaptures(), 150);
}
function filterCaptures(preservePage) {
  clearTimeout(filterDebounceTimers.captures);
  if (isServerPager('captures')) {
    const nextPage = preservePage ? (pagerState.captures?.page || 1) : 1;
    fetchServerPage('captures', nextPage);
    return;
  }
  const kw = (document.getElementById('capture-kw-filter')?.value || '').trim().toLowerCase();
  const client = document.getElementById('capture-client-filter')?.value || '';
  const dom = document.getElementById('capture-dom-filter')?.value || '';
  const state = document.getElementById('capture-state-filter')?.value || '';
  const aud = document.getElementById('capture-aud-filter')?.value || '';
  const items = document.querySelectorAll('#captures-list .capture-item');
  items.forEach(el => {
    const ok =
      (!kw || el.textContent.toLowerCase().includes(kw)) &&
      (!client || el.dataset.client === client) &&
      (!dom || el.dataset.dom === dom) &&
      (!state || el.dataset.state === state) &&
      (!aud || el.dataset.aud === aud);
    el.dataset.filteredOut = ok ? '0' : '1';
  });
  const reset = document.getElementById('capture-reset-btn');
  const dirty = Boolean(kw || client || dom || state || aud);
  if (reset) reset.classList.toggle('hidden', !dirty);
  if (!preservePage) {
    pagerState.captures.page = 1;
    savePagerState();
  }
  applyPagination('captures');
}
function resetCaptureFilters() {
  for (const id of ['capture-kw-filter', 'capture-client-filter', 'capture-dom-filter', 'capture-state-filter', 'capture-aud-filter']) {
    const el = document.getElementById(id);
    if (el) el.value = '';
  }
  filterCaptures();
}
function filterAudits(q, preservePage) {
  const kw = (q || '').trim().toLowerCase();
  document.querySelectorAll('#audits-tbody tr').forEach(tr => {
    const ok = !kw || tr.textContent.toLowerCase().includes(kw);
    tr.dataset.filteredOut = ok ? '0' : '1';
  });
  if (!preservePage) {
    pagerState.audits.page = 1;
    savePagerState();
  }
  applyPagination('audits');
}
(function initAllPagers() {
  for (const key of Object.keys(PAGER_CONFIG)) {
    applyPagination(key);
  }
})();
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
          ${navBadge(vm.totalEntries)}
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
