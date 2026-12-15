/** 服务端真分页、本地分页与审批/条目/流水/审计筛选 */
export const PAGINATION_AND_FILTER_JS = String.raw`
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
