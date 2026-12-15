/** 零闪烁同步主题启动脚本（在首屏渲染前同步写入 data-palette 与 data-theme） */
export function renderThemeBootScript(): string {
  return String.raw`<script>
(function(){
  try {
    var p = localStorage.getItem('fkb_palette');
    if (p === 'pine' || p === 'indigo' || p === 'terracotta') {
      document.documentElement.dataset.palette = p;
    } else {
      document.documentElement.dataset.palette = 'pine';
    }
    var m = localStorage.getItem('fkb_theme_mode') || 'light';
    var dark = m === 'dark' || (m === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
  } catch (e) {}
})();
</script>`;
}

/** 登录页与控制台共用的主题色与亮暗模式运行时（单真源，确保图标与跟随系统监听一致） */
const THEME_RUNTIME_JS = String.raw`
const THEME_MODE_ICONS = {
  light: '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>',
  dark: '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>',
  system: '<svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>',
};
const PALETTE_LABELS = { pine: '松石暖纸', indigo: '墨靛清透', terracotta: '赤陶暖砂' };
const MODE_LABELS = { light: '亮色', dark: '暗色', system: '跟随系统' };
function applyFkbTheme(palette, mode) {
  const p = (palette === 'pine' || palette === 'indigo' || palette === 'terracotta') ? palette : 'pine';
  const m = (mode === 'light' || mode === 'dark' || mode === 'system') ? mode : 'light';
  document.documentElement.dataset.palette = p;
  const dark = m === 'dark' || (m === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
  document.querySelectorAll('[data-palette-btn]').forEach((b) => {
    b.dataset.active = String(b.dataset.paletteBtn === p);
  });
  const iconEl = document.getElementById('fkb-theme-mode-icon');
  const lblEl = document.getElementById('fkb-theme-mode-label');
  if (iconEl) iconEl.innerHTML = THEME_MODE_ICONS[m] || THEME_MODE_ICONS.light;
  if (lblEl) lblEl.textContent = MODE_LABELS[m] || '亮色';
}
function setFkbPalette(p) {
  let mode = 'light';
  try {
    localStorage.setItem('fkb_palette', p);
    mode = localStorage.getItem('fkb_theme_mode') || 'light';
  } catch {}
  applyFkbTheme(p, mode);
  if (typeof showAdminToast === 'function') {
    showAdminToast('已切换主题色：' + (PALETTE_LABELS[p] || p), false);
  }
}
function cycleFkbThemeMode() {
  let cur = 'light';
  let palette = 'pine';
  try {
    cur = localStorage.getItem('fkb_theme_mode') || 'light';
    palette = localStorage.getItem('fkb_palette') || 'pine';
  } catch {}
  const next = cur === 'light' ? 'dark' : cur === 'dark' ? 'system' : 'light';
  try { localStorage.setItem('fkb_theme_mode', next); } catch {}
  applyFkbTheme(palette, next);
  if (typeof showAdminToast === 'function') {
    showAdminToast('外观模式：' + (MODE_LABELS[next] || next), false);
  }
}
(function initFkbThemeSync() {
  let p = 'pine';
  let m = 'light';
  try {
    p = localStorage.getItem('fkb_palette') || 'pine';
    m = localStorage.getItem('fkb_theme_mode') || 'light';
  } catch {}
  applyFkbTheme(p, m);
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      try {
        if ((localStorage.getItem('fkb_theme_mode') || 'light') === 'system') {
          applyFkbTheme(localStorage.getItem('fkb_palette') || 'pine', 'system');
        }
      } catch {}
    });
  }
})();
`;

/** 导航切换、横幅清理、弹窗与标签/领域快捷跳转 */
const NAVIGATION_AND_MODAL_JS = String.raw`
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
const TAB_META = {
  overview: { group: '工作台', title: '总览' },
  todos: { group: '工作台', title: '待办看板' },
  proposals: { group: '工作台', title: '审批队列' },
  tickets: { group: '工作台', title: 'L2 票据' },
  captures: { group: '知识资产', title: '日常流水' },
  entries: { group: '知识资产', title: '知识条目' },
  access: { group: '权限与系统', title: '成员与凭证' },
  governance: { group: '权限与系统', title: '安全与运维' },
};
function getActiveTabName() {
  const activeBtn = document.querySelector('#sidebar-nav button[data-active="true"]');
  return activeBtn?.dataset.tab || 'overview';
}
function switchTab(name) {
  dismissBanner('flash-banner');
  document.querySelectorAll('#sidebar-nav button').forEach(b => {
    b.dataset.active = String(b.dataset.tab === name);
  });
  document.querySelectorAll('.panel').forEach(p => {
    p.classList.toggle('hidden', p.dataset.panel !== name);
  });
  const meta = TAB_META[name] || TAB_META.overview;
  const grpEl = document.getElementById('topbar-active-group');
  const titleEl = document.getElementById('topbar-active-title');
  if (grpEl) grpEl.textContent = meta.group;
  if (titleEl) titleEl.textContent = meta.title;
  const url = new URL(window.location.href);
  url.searchParams.set('tab', name);
  history.replaceState(null, '', url.toString());
}
document.querySelectorAll('#sidebar-nav button').forEach(btn => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});
function hasOpenOverlay() {
  const drawer = document.getElementById('todo-drawer-root');
  if (drawer && !drawer.classList.contains('hidden')) return true;
  const quickTodo = document.getElementById('quick-todo-modal');
  if (quickTodo && !quickTodo.classList.contains('hidden')) return true;
  return Boolean(document.querySelector('[data-fkb-modal="1"]:not(.hidden)'));
}
function openPanel(id) {
  const el = document.getElementById(id);
  if (!el) return;
  if (el.dataset.fkbModal === '1') {
    el.classList.remove('hidden');
    el.classList.add('flex');
    document.body.style.overflow = 'hidden';
    const firstField = el.querySelector('input:not([type="hidden"]), textarea, select');
    if (firstField) setTimeout(() => firstField.focus(), 20);
    return;
  }
  el.classList.remove('hidden');
}
function closePanel(id) {
  const el = document.getElementById(id);
  if (!el) return;
  if (el.dataset.fkbModal === '1') {
    el.classList.add('hidden');
    el.classList.remove('flex');
    if (!hasOpenOverlay()) document.body.style.overflow = '';
    return;
  }
  el.classList.add('hidden');
}
function togglePanel(id) {
  const el = document.getElementById(id);
  if (!el) return;
  if (el.classList.contains('hidden')) openPanel(id);
  else closePanel(id);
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
`;

/** 服务端真分页、本地分页与审批/条目/流水/审计筛选 */
const PAGINATION_AND_FILTER_JS = String.raw`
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
const PAGER_BTN_INACTIVE = 'inline-flex h-7 min-w-7 cursor-pointer items-center justify-center rounded-lg border border-line bg-surface px-2 text-xs font-medium text-ink-secondary transition-colors hover:border-line-strong hover:bg-surface-subtle hover:text-ink';
const PAGER_BTN_ACTIVE = 'inline-flex h-7 min-w-7 cursor-pointer items-center justify-center rounded-lg border border-brand bg-brand px-2 text-xs font-medium text-brand-fg';
const PAGER_NAV_ENABLED = 'inline-flex h-7 cursor-pointer items-center justify-center rounded-lg border border-line bg-surface px-2.5 text-xs font-medium text-ink-secondary transition-colors hover:border-line-strong hover:bg-surface-subtle hover:text-ink';
const PAGER_NAV_DISABLED = 'inline-flex h-7 cursor-not-allowed items-center justify-center rounded-lg border border-line bg-surface px-2.5 text-xs font-medium text-ink-muted opacity-50';
const PAGER_ELLIPSIS = 'inline-flex h-7 items-center px-1 text-xs text-ink-muted';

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
      etype: document.getElementById('entry-type-filter')?.value || '',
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
    ? ['eq', 'eclient', 'edom', 'etag', 'eaud', 'etype', 'estage', 'esens', 'epage', 'esize']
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
  const etype = document.getElementById('entry-type-filter')?.value || '';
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
      (!etype || el.dataset.type === etype) &&
      (!stage || el.dataset.stage === stage) &&
      (!sens || el.dataset.sens === sens) &&
      (!tag || (el.dataset.tags || '').includes(',' + tag + ','));
    el.dataset.filteredOut = ok ? '0' : '1';
  });
  const reset = document.getElementById('entry-reset-btn');
  const dirty = Boolean(kw || client || dom || aud || etype || stage || sens || tag);
  if (reset) reset.classList.toggle('hidden', !dirty);
  if (!preservePage) {
    pagerState.entries.page = 1;
    savePagerState();
  }
  applyPagination('entries');
}
function resetEntryFilters(silent) {
  for (const id of ['entry-filter', 'entry-client-filter', 'entry-dom-filter', 'entry-aud-filter', 'entry-type-filter', 'entry-stage-filter', 'entry-sens-filter', 'entry-tag-filter']) {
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
`;

/** Toast 提示、待办看板交互/抽屉/检查清单/拖拽、无刷新表单、凭证预设与 L2 临时解密 */
const TODO_AND_KNOWLEDGE_AJAX_JS = String.raw`
const todoState = {
  view: new URL(window.location.href).searchParams.get('tview') === 'quadrant' ? 'quadrant' : 'status',
  page: 1,
  canceledPage: 1,
  frozenPage: 1,
  toastTimer: null,
};
function showAdminToast(message, isError) {
  let stack = document.getElementById('admin-toast-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'admin-toast-stack';
    stack.className = 'fixed right-5 bottom-5 z-50 flex w-full max-w-sm flex-col gap-2 pointer-events-none';
    document.body.appendChild(stack);
  }
  while (stack.children.length >= 3) {
    stack.firstElementChild?.remove();
  }
  const toast = document.createElement('div');
  toast.setAttribute('role', isError ? 'alert' : 'status');
  toast.className = 'fkb-modal-card pointer-events-auto flex items-start justify-between gap-3 rounded-xl px-3.5 py-3 text-xs font-medium shadow-lg transition-opacity duration-200 ' +
    (isError
      ? 'fkb-callout-danger'
      : 'border border-line bg-surface-elevated text-ink');
  const textWrap = document.createElement('div');
  textWrap.className = 'flex min-w-0 items-start gap-2 leading-relaxed';
  const dot = document.createElement('span');
  dot.className = 'mt-1 h-2 w-2 shrink-0 rounded-full ' + (isError ? 'bg-danger-dot' : 'bg-brand');
  const msgSpan = document.createElement('span');
  msgSpan.className = 'min-w-0 flex-1 break-words';
  msgSpan.textContent = message;
  textWrap.appendChild(dot);
  textWrap.appendChild(msgSpan);
  toast.appendChild(textWrap);

  const dismiss = () => {
    toast.style.opacity = '0';
    setTimeout(() => toast.remove(), 200);
  };
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', '关闭提示');
  closeBtn.className = 'shrink-0 cursor-pointer rounded-md px-1 py-0.5 text-[11px] opacity-70 transition-opacity hover:opacity-100';
  closeBtn.textContent = '✕';
  closeBtn.addEventListener('click', dismiss);
  toast.appendChild(closeBtn);
  stack.appendChild(toast);

  setTimeout(dismiss, isError ? 12000 : 3200);
}
function showTodoToast(message, isError) {
  showAdminToast(message, isError);
}
function syncTodoLocalDatetime(el) {
  if (!el || !el.form) return;
  const targetName = el.dataset.isoTarget;
  if (!targetName) return;
  const hidden = el.form.querySelector('input[type="hidden"][name="' + targetName + '"]');
  if (!hidden) return;
  const val = (el.value || '').trim();
  hidden.value = val ? (val.length === 16 ? val + ':00+08:00' : val + '+08:00') : '';
}
function openTodoDrawer(todoId) {
  const root = document.getElementById('todo-drawer-root');
  const panel = document.getElementById('todo-drawer-panel');
  const tpl = document.querySelector('template[data-todo-drawer-tpl="' + todoId + '"]');
  if (!root || !panel || !tpl) return;
  panel.textContent = '';
  panel.appendChild(tpl.content.cloneNode(true));
  root.classList.remove('hidden');
  root.classList.add('flex');
  document.body.style.overflow = 'hidden';
}
function closeTodoDrawer() {
  const root = document.getElementById('todo-drawer-root');
  if (!root) return;
  root.classList.add('hidden');
  root.classList.remove('flex');
  if (!hasOpenOverlay()) document.body.style.overflow = '';
}
function openQuickTodoModal(preset) {
  const modal = document.getElementById('quick-todo-modal');
  const form = document.getElementById('quick-todo-form');
  if (!modal || !form) return;
  form.reset();
  form.querySelectorAll('input[type="hidden"][name="due_at"], input[type="hidden"][name="scheduled_at"]').forEach(i => { i.value = ''; });
  if (preset && preset.status) {
    const sel = document.getElementById('quick-todo-status');
    if (sel) sel.value = preset.status;
  }
  if (preset && preset.quadrant) {
    const sel = document.getElementById('quick-todo-quadrant');
    if (sel) sel.value = preset.quadrant;
  }
  modal.classList.remove('hidden');
  modal.classList.add('flex');
  document.body.style.overflow = 'hidden';
  const titleInput = form.querySelector('input[name="stub_title"]');
  if (titleInput) setTimeout(() => titleInput.focus(), 20);
}
function closeQuickTodoModal() {
  const modal = document.getElementById('quick-todo-modal');
  if (!modal) return;
  modal.classList.add('hidden');
  modal.classList.remove('flex');
  if (!hasOpenOverlay()) document.body.style.overflow = '';
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeTodoDrawer();
    closeQuickTodoModal();
    document.querySelectorAll('[data-fkb-modal="1"]:not(.hidden)').forEach((el) => closePanel(el.id));
    return;
  }
  const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : '';
  const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable);
  if (isTyping || hasOpenOverlay()) return;
  if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const tab = getActiveTabName();
    const searchMap = {
      todos: 'todo-kw-filter',
      captures: 'capture-kw-filter',
      entries: 'entry-filter',
      governance: 'audit-filter',
    };
    const input = document.getElementById(searchMap[tab] || '');
    if (input) {
      e.preventDefault();
      input.focus();
      input.select?.();
    }
  } else if (e.altKey && (e.key === 'n' || e.key === 'N')) {
    const tab = getActiveTabName();
    if (tab === 'todos') { e.preventDefault(); openQuickTodoModal(); }
    else if (tab === 'captures') { e.preventDefault(); openPanel('quick-capture-box'); }
    else if (tab === 'entries') { e.preventDefault(); openPanel('new-entry-box'); }
    else if (tab === 'access') { e.preventDefault(); openPanel('new-cred-box'); }
  }
});
function toggleCapturePromoteType(sel) {
  if (!sel || !sel.form) return;
  const todoBox = sel.form.querySelector('[data-promote-todo-fields]');
  if (!todoBox) return;
  todoBox.classList.toggle('hidden', sel.value !== 'todo');
}
function updateSidebarBadge(tabName, count) {
  const badge = document.querySelector('#sidebar-nav button[data-tab="' + tabName + '"] .rounded-full');
  if (badge && typeof count === 'number') {
    badge.textContent = String(count);
  }
}
document.addEventListener('submit', async (e) => {
  const form = e.target;
  if (!(form instanceof HTMLFormElement)) return;
  const knowledgeKind = form.dataset.knowledgeAjax;
  if (knowledgeKind) {
    e.preventDefault();
    if (form.dataset.confirm && !window.confirm(form.dataset.confirm)) return;
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const fd = new FormData(form);
      const isPromoteToTodo = form.action.includes('/promote') && fd.get('type') === 'todo';
      const res = await fetch(form.action, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showAdminToast(data.error || data.message || ('操作失败 (HTTP ' + res.status + ')'), true);
        return;
      }
      const modalWrap = form.closest('[data-fkb-modal="1"]');
      if (modalWrap && modalWrap.id) {
        form.reset();
        closePanel(modalWrap.id);
      }
      await fetchServerPage(knowledgeKind);
      if (knowledgeKind === 'captures' && (isPromoteToTodo || form.action.includes('/promote'))) {
        await fetchServerPage('entries');
        if (isPromoteToTodo) await fetchTodoBoard();
      }
      const pagerEl = document.getElementById('pager-' + knowledgeKind);
      if (pagerEl && pagerEl.dataset.totalItems) {
        updateSidebarBadge(knowledgeKind, Number(pagerEl.dataset.totalItems));
      }
      if (data.status === 'QUEUED' || data.status === 'SEALED_PENDING_ARCHIVE') {
        showAdminToast('已按治理/隐私规则转入审批队列（' + (data.proposal_id || data.capture_id || '待审') + '）', false);
      } else if (form.action.includes('/promote')) {
        showAdminToast(isPromoteToTodo ? '流水已转为待办并同步看板' : '流水已整理归档为正式条目', false);
      } else if (form.action.includes('/lifecycle')) {
        showAdminToast('条目生命周期阶段已更新', false);
      } else if (form.action.includes('/edit')) {
        showAdminToast('条目已更新并生成新版本', false);
      } else if (knowledgeKind === 'captures') {
        showAdminToast('流水已记录', false);
      } else {
        showAdminToast('条目已归档入库', false);
      }
    } catch {
      showAdminToast('网络异常，请稍后重试', true);
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
    return;
  }
  if (form.dataset.todoAjax !== '1') return;
  e.preventDefault();
  if (form.dataset.confirm && !window.confirm(form.dataset.confirm)) return;
  form.querySelectorAll('input[type="datetime-local"][data-iso-target]').forEach(syncTodoLocalDatetime);
  const submitBtn = form.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.disabled = true;
  try {
    const res = await fetch(form.action, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: new FormData(form),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showTodoToast(data.error || data.message || ('操作失败 (HTTP ' + res.status + ')'), true);
      if (res.status === 409) await fetchTodoBoard();
      return;
    }
    closeTodoDrawer();
    closeQuickTodoModal();
    await fetchTodoBoard();
    if (data.status === 'QUEUED') {
      showTodoToast('已按隐私保护策略密封入审批队列（' + (data.proposal_id || '待审') + '）', false);
    } else if (data.version) {
      showTodoToast('待办已更新至 v' + data.version, false);
    } else {
      showTodoToast('待办已创建并同步看板', false);
    }
  } catch {
    showTodoToast('网络异常，请稍后重试', true);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});
let todoChecklistBusy = false;
async function toggleTodoDrawerChecklistItem(todoId, lineIdx, btnEl) {
  if (todoChecklistBusy) return;
  const panel = document.getElementById('todo-drawer-panel');
  if (!panel) return;
  const form = panel.querySelector('form[data-todo-ajax="1"]');
  const bodyArea = form?.querySelector('textarea[name="body"]');
  const verInput = form?.querySelector('input[name="base_version"]');
  if (!form || !bodyArea || !verInput) return;

  const lines = bodyArea.value.split(/\r?\n/);
  const origLine = lines[lineIdx];
  if (typeof origLine !== 'string') return;
  const match = origLine.match(/^(\s*[-*]\s+\[)([ xX])(\]\s*.*)$/);
  if (!match) return;
  const nextChecked = match[2].toLowerCase() !== 'x';
  lines[lineIdx] = match[1] + (nextChecked ? 'x' : ' ') + match[3];
  const nextBody = lines.join('\n');

  todoChecklistBusy = true;
  const allCheckBtns = Array.from(panel.querySelectorAll('[data-drawer-check-btn="1"]'));
  allCheckBtns.forEach((b) => { b.disabled = true; });

  try {
    const fd = new FormData();
    fd.append('base_version', verInput.value);
    fd.append('body', nextBody);
    const res = await fetch('/todos/' + encodeURIComponent(todoId) + '/transition?tab=todos', {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: fd,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showTodoToast(data.error || data.message || ('步骤更新失败 (HTTP ' + res.status + ')'), true);
      if (res.status === 409) {
        closeTodoDrawer();
        await fetchTodoBoard();
      }
      return;
    }
    bodyArea.value = nextBody;
    if (data.version) {
      verInput.value = String(data.version);
      panel.querySelectorAll('input[name="base_version"]').forEach((i) => { i.value = String(data.version); });
      const verSpan = panel.querySelector('[data-drawer-version]');
      if (verSpan) verSpan.textContent = 'v' + data.version;
    }
    if (btnEl) {
      btnEl.dataset.checked = nextChecked ? '1' : '0';
      btnEl.classList.toggle('text-ink-muted', nextChecked);
      btnEl.classList.toggle('line-through', nextChecked);
      btnEl.classList.toggle('text-ink-secondary', !nextChecked);
      const box = btnEl.querySelector('[data-check-box]');
      if (box) {
        box.className = 'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded transition-colors ' +
          (nextChecked ? 'bg-ok-dot text-white' : 'border border-line-strong bg-surface');
        box.innerHTML = nextChecked
          ? '<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>'
          : '';
      }
    }
    const progressEl = panel.querySelector('[data-drawer-check-progress]');
    if (progressEl) {
      const doneCnt = allCheckBtns.filter((b) => b.dataset.checked === '1').length;
      progressEl.textContent = '已完成 ' + doneCnt + ' / ' + allCheckBtns.length;
    }
    fetchTodoBoard();
  } catch {
    showTodoToast('网络异常，步骤未保存', true);
  } finally {
    todoChecklistBusy = false;
    allCheckBtns.forEach((b) => { b.disabled = false; });
  }
}
let draggingTodo = null;
document.addEventListener('dragstart', (e) => {
  const target = e.target;
  if (!(target instanceof Element)) return;
  if (target.closest('button, a, input, select, textarea, form')) {
    e.preventDefault();
    return;
  }
  const card = target.closest('.todo-card[draggable="true"]');
  if (!card) return;
  draggingTodo = {
    id: card.dataset.todoId || '',
    version: card.dataset.baseVersion || '',
    status: card.dataset.status || '',
    quadrant: card.dataset.quadrant || '',
  };
  card.classList.add('fkb-dragging');
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', draggingTodo.id);
  }
});
document.addEventListener('dragend', () => {
  draggingTodo = null;
  document.querySelectorAll('.fkb-dragging').forEach((el) => el.classList.remove('fkb-dragging'));
  document.querySelectorAll('.fkb-drop-active').forEach((el) => el.classList.remove('fkb-drop-active'));
});
document.addEventListener('dragover', (e) => {
  if (!draggingTodo) return;
  const target = e.target instanceof Element ? e.target.closest('[data-status-col], [data-quadrant-cell]') : null;
  if (!target) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  document.querySelectorAll('.fkb-drop-active').forEach((el) => {
    if (el !== target) el.classList.remove('fkb-drop-active');
  });
  target.classList.add('fkb-drop-active');
});
document.addEventListener('dragleave', (e) => {
  if (!draggingTodo) return;
  const target = e.target instanceof Element ? e.target.closest('[data-status-col], [data-quadrant-cell]') : null;
  if (!target) return;
  if (e.relatedTarget instanceof Node && target.contains(e.relatedTarget)) return;
  target.classList.remove('fkb-drop-active');
});
document.addEventListener('drop', async (e) => {
  if (!draggingTodo) return;
  const target = e.target instanceof Element ? e.target.closest('[data-status-col], [data-quadrant-cell]') : null;
  document.querySelectorAll('.fkb-drop-active').forEach((el) => el.classList.remove('fkb-drop-active'));
  if (!target) return;
  e.preventDefault();
  const payload = draggingTodo;
  draggingTodo = null;
  const nextStatus = target.dataset.statusCol;
  const nextQuad = target.dataset.quadrantCell;
  const fd = new FormData();
  fd.append('base_version', payload.version);
  let label = '';
  if (nextStatus) {
    if (nextStatus === payload.status) return;
    fd.append('status', nextStatus);
    label = { backlog: '待规划', todo: '待办', doing: '进行中', done: '已完成' }[nextStatus] || nextStatus;
  } else if (nextQuad) {
    if (nextQuad === payload.quadrant) return;
    fd.append('quadrant', nextQuad);
    label = nextQuad.toUpperCase();
  } else {
    return;
  }
  try {
    const res = await fetch('/todos/' + encodeURIComponent(payload.id) + '/transition?tab=todos', {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: fd,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showTodoToast(data.error || data.message || ('拖拽流转失败 (HTTP ' + res.status + ')'), true);
      if (res.status === 409) await fetchTodoBoard();
      return;
    }
    await fetchTodoBoard();
    showTodoToast('已移至「' + label + '」', false);
  } catch {
    showTodoToast('网络异常，拖拽流转未保存', true);
  }
});
async function fetchTodoBoard() {
  const bodyEl = document.getElementById('todo-board-body');
  if (!bodyEl) return;
  const params = new URLSearchParams();
  params.set('tview', todoState.view);
  const map = {
    tq: (document.getElementById('todo-kw-filter')?.value || '').trim(),
    tdue: document.getElementById('todo-due-filter')?.value || '',
    taud: document.getElementById('todo-aud-filter')?.value || '',
    tdom: document.getElementById('todo-dom-filter')?.value || '',
    tproj: document.getElementById('todo-proj-filter')?.value || '',
    ttag: document.getElementById('todo-tag-filter')?.value || '',
    tass: document.getElementById('todo-ass-filter')?.value || '',
    tquad: document.getElementById('todo-quad-filter')?.value || '',
    tstatus: document.getElementById('todo-status-filter')?.value || '',
    tsize: document.getElementById('todo-size-filter')?.value || '20',
  };
  const mineBtn = document.getElementById('todo-mine-toggle-btn');
  if (mineBtn) mineBtn.dataset.active = String(map.tass === '__me__');
  for (const [k, v] of Object.entries(map)) if (v) params.set(k, v);
  if (document.getElementById('todo-older-done')?.checked) params.set('tolder_done', '1');
  if (document.getElementById('todo-quad-done')?.checked) params.set('tq_done', '1');
  if (document.getElementById('todo-show-canceled')?.checked) params.set('tcanceled', '1');
  if (document.getElementById('todo-show-frozen')?.checked) params.set('tfrozen', '1');
  params.set('tpage', String(todoState.page));
  params.set('tcpage', String(todoState.canceledPage));
  params.set('tfpage', String(todoState.frozenPage));
  bodyEl.style.opacity = '0.6';
  try {
    const res = await fetch('/partials/todos?' + params.toString());
    if (!res.ok) return;
    const data = await res.json();
    bodyEl.innerHTML = data.boardHtml || '';
    if (data.summary) {
      const kpiMap = {
        'todo-kpi-doing': data.summary.doingCount,
        'todo-kpi-q1': data.summary.q1ActiveCount,
        'todo-kpi-urgent': data.summary.urgentDueCount,
        'todo-kpi-done': data.summary.recentDoneCount,
      };
      for (const [id, val] of Object.entries(kpiMap)) {
        const el = document.getElementById(id);
        if (el) el.textContent = String(val);
      }
    }
    const matchedLabel = document.getElementById('todo-matched-label');
    if (matchedLabel && data.mainMeta && typeof data.activeTotalCount === 'number') {
      matchedLabel.textContent = '当前视图匹配 ' + data.mainMeta.matchedCount + ' 条 · 活跃总计 ' + data.activeTotalCount + ' 条';
    }
    if (typeof data.activeTotalCount === 'number') {
      updateSidebarBadge('todos', data.activeTotalCount);
    }
    const projSel = document.getElementById('todo-proj-filter');
    if (projSel && Array.isArray(data.projects)) {
      const selected = data.filters?.project || '';
      projSel.textContent = '';
      const opts = [
        { value: '', label: '全部项目' },
        { value: '__none__', label: '未归项目' },
        ...data.projects.map((p) => ({ value: p.id, label: p.title })),
      ];
      for (const o of opts) {
        const opt = document.createElement('option');
        opt.value = o.value;
        opt.textContent = o.label;
        if (o.value === selected) opt.selected = true;
        projSel.appendChild(opt);
      }
    }
    const url = new URL(window.location.href);
    for (const k of ['tview', 'tq', 'tdue', 'taud', 'tdom', 'tproj', 'ttag', 'tass', 'tquad', 'tstatus', 'tsize', 'tolder_done', 'tq_done', 'tcanceled', 'tfrozen', 'tpage', 'tcpage', 'tfpage']) {
      url.searchParams.delete(k);
    }
    for (const [k, v] of params.entries()) if (v) url.searchParams.set(k, v);
    history.replaceState(null, '', url.toString());
  } catch {} finally {
    bodyEl.style.opacity = '';
  }
}
function scheduleFilterTodos() {
  clearTimeout(filterDebounceTimers.todos);
  filterDebounceTimers.todos = setTimeout(() => filterTodos(), 160);
}
function setTodoView(view) {
  todoState.view = view === 'quadrant' ? 'quadrant' : 'status';
  todoState.page = 1;
  const sBtn = document.getElementById('todo-view-status-btn');
  const qBtn = document.getElementById('todo-view-quadrant-btn');
  const baseCls = 'inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/25 ';
  if (sBtn) sBtn.className = baseCls + (todoState.view === 'status' ? 'bg-surface text-ink shadow-2xs' : 'text-ink-secondary hover:text-ink');
  if (qBtn) qBtn.className = baseCls + (todoState.view === 'quadrant' ? 'bg-surface text-ink shadow-2xs' : 'text-ink-secondary hover:text-ink');
  const olderWrap = document.getElementById('todo-older-done-wrap');
  const quadWrap = document.getElementById('todo-quad-done-wrap');
  if (olderWrap) olderWrap.classList.toggle('hidden', todoState.view === 'quadrant');
  if (quadWrap) quadWrap.classList.toggle('hidden', todoState.view === 'status');
  fetchTodoBoard();
}
function filterTodos() {
  clearTimeout(filterDebounceTimers.todos);
  todoState.page = 1;
  todoState.canceledPage = 1;
  todoState.frozenPage = 1;
  fetchTodoBoard();
}
function toggleTodoMineFilter() {
  const el = document.getElementById('todo-ass-filter');
  if (!el) return;
  el.value = el.value === '__me__' ? '' : '__me__';
  filterTodos();
}
function resetTodoFilters() {
  for (const id of ['todo-kw-filter', 'todo-due-filter', 'todo-aud-filter', 'todo-dom-filter', 'todo-proj-filter', 'todo-tag-filter', 'todo-ass-filter', 'todo-quad-filter', 'todo-status-filter']) {
    const el = document.getElementById(id);
    if (el) el.value = '';
  }
  for (const id of ['todo-older-done', 'todo-quad-done', 'todo-show-canceled', 'todo-show-frozen']) {
    const el = document.getElementById(id);
    if (el) el.checked = false;
  }
  filterTodos();
}
function applyTodoQuickPreset(kind) {
  for (const id of ['todo-kw-filter', 'todo-due-filter', 'todo-aud-filter', 'todo-dom-filter', 'todo-proj-filter', 'todo-tag-filter', 'todo-ass-filter', 'todo-quad-filter', 'todo-status-filter']) {
    const el = document.getElementById(id);
    if (el) el.value = '';
  }
  if (kind === 'doing') {
    const el = document.getElementById('todo-status-filter');
    if (el) el.value = 'doing';
  } else if (kind === 'q1') {
    const el = document.getElementById('todo-quad-filter');
    if (el) el.value = 'q1';
  } else if (kind === 'urgent') {
    const el = document.getElementById('todo-due-filter');
    if (el) el.value = 'urgent';
  } else if (kind === 'me') {
    const el = document.getElementById('todo-ass-filter');
    if (el) el.value = '__me__';
  } else if (kind === 'done') {
    const el = document.getElementById('todo-status-filter');
    if (el) el.value = 'done';
    const qDone = document.getElementById('todo-quad-done');
    if (qDone && todoState.view === 'quadrant') qDone.checked = true;
  }
  filterTodos();
}
function applyTodoTagFilter(tag) {
  const el = document.getElementById('todo-tag-filter');
  if (el) { el.value = tag; filterTodos(); }
}
function applyTodoProjectFilter(projectId) {
  const el = document.getElementById('todo-proj-filter');
  if (el) { el.value = projectId; filterTodos(); }
}
function applyTodoAssigneeFilter(userId) {
  const el = document.getElementById('todo-ass-filter');
  if (el) { el.value = userId; filterTodos(); }
}
function goTodoGroupPage(groupKey, page) {
  if (groupKey === 'canceled') todoState.canceledPage = page;
  else if (groupKey === 'frozen') todoState.frozenPage = page;
  else todoState.page = page;
  fetchTodoBoard();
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
  showAdminToast(msg || '已复制到剪贴板', false);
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
  btn.textContent = '解密中…';
  try {
    const res = await fetch('/entries/' + encodeURIComponent(entryId) + '/decrypt', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) {
      showAdminToast(data.error || '解密失败', true);
      btn.textContent = '临时解密查看';
      return;
    }
    pre.textContent = data.body || '（空正文）';
    pre.classList.remove('hidden');
    btn.textContent = '隐藏明文';
  } catch {
    showAdminToast('网络错误，无法解密', true);
    btn.textContent = '临时解密查看';
  }
}
`;

/** 渲染登录页底部主题切换交互脚本 */
export function renderLoginClientScript(): string {
  return `<script>${THEME_RUNTIME_JS}</script>`;
}

/** 渲染管理控制台完整前端交互脚本（主题切换、导航、分页、待办看板与 L2 解密） */
export function renderDashboardClientScript(): string {
  return `<script>${THEME_RUNTIME_JS}${NAVIGATION_AND_MODAL_JS}${PAGINATION_AND_FILTER_JS}${TODO_AND_KNOWLEDGE_AJAX_JS}</script>`;
}
