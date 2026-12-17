import { PAGINATION_AND_FILTER_JS } from './pagination-client-scripts.js';
import { TODO_KANBAN_CLIENT_JS } from './todo-client-scripts.js';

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
  for (const k of ['msg', 'err', 'secret_flash']) {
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
  security: { group: '个人设置', title: '账号安全' },
};
function getActiveTabName() {
  const activeBtn = document.querySelector('#sidebar-nav button[data-active="true"]');
  return activeBtn?.dataset.tab || 'overview';
}
function switchTab(name) {
  if (name === 'proposals' && document.querySelector('.fkb-l2-deferred-preview')) {
    window.location.assign('/?tab=proposals');
    return;
  }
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

/** Toast 提示、快捷键、无刷新表单、凭证预设与 L2 临时解密 */
const KNOWLEDGE_AND_ADMIN_AJAX_JS = String.raw`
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
function applyCredPreset(preset) {
  const form = document.getElementById('new-cred-form');
  if (!form) return;
  const presets = {
    daily: { client_id: 'c_admin_daily_new', label: 'Antigravity 日常', audiences: ['private', 'family', 'workspace'], ws: '', curate: false, arbitrate: false, readL2: false, rpm: 60, quota: 300 },
    coding: { client_id: 'c_admin_coding', label: 'Codex 编码收窄', audiences: ['workspace'], ws: 'coding', curate: false, arbitrate: false, readL2: false, rpm: 60, quota: 300 },
    member: { client_id: 'c_member_wb', label: '家庭成员 WorkBuddy', audiences: ['private', 'family'], ws: '', curate: false, arbitrate: false, readL2: false, rpm: 30, quota: 150 },
    steward: { client_id: 'c_admin_steward', label: '云端管家 Muse', audiences: ['family', 'workspace'], ws: '', curate: true, arbitrate: false, readL2: false, rpm: 30, quota: 100 },
    arbiter: { client_id: 'c_admin_workbench', label: '主力大管家 Antigravity', audiences: ['private', 'family', 'workspace'], ws: '', curate: true, arbitrate: true, readL2: true, rpm: 60, quota: 300 },
  };
  const cfg = presets[preset];
  if (!cfg) return;
  form.querySelector('input[name="client_id"]').value = cfg.client_id;
  form.querySelector('input[name="label"]').value = cfg.label;
  const curateCb = form.querySelector('input[type="checkbox"][name="can_curate"]');
  if (curateCb) curateCb.checked = cfg.curate;
  const arbCb = form.querySelector('input[type="checkbox"][name="can_arbitrate"]');
  if (arbCb) arbCb.checked = cfg.arbitrate;
  const l2Cb = form.querySelector('input[type="checkbox"][name="can_read_l2"]');
  if (l2Cb) l2Cb.checked = cfg.readL2;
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
  return `<script>${THEME_RUNTIME_JS}${NAVIGATION_AND_MODAL_JS}${PAGINATION_AND_FILTER_JS}${KNOWLEDGE_AND_ADMIN_AJAX_JS}${TODO_KANBAN_CLIENT_JS}</script>`;
}
