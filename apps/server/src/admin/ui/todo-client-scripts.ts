/** 待办看板专属客户端交互脚本（抽屉、快捷弹窗、Checklist 异步勾选、HTML5 拖拽流转与筛选联动） */
export const TODO_KANBAN_CLIENT_JS = String.raw`
const todoState = {
  view: new URL(window.location.href).searchParams.get('tview') === 'quadrant' ? 'quadrant' : 'status',
  page: 1,
  canceledPage: 1,
  frozenPage: 1,
  toastTimer: null,
};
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
let todoChecklistBusy = false;
let todoBoardRequestId = 0;
async function toggleTodoDrawerChecklistItem(todoId, lineIdx, btnEl) {
  if (todoChecklistBusy) return;
  const panel = document.getElementById('todo-drawer-panel');
  if (!panel) return;
  const form = panel.querySelector('form[data-todo-ajax="1"]');
  const bodyArea = form?.querySelector('textarea[name="body"]');
  const verInput = form?.querySelector('input[name="base_version"]');
  if (!form || !bodyArea || !verInput) return;

  // 预览行号只适用于最近一次保存的正文。
  if (bodyArea.value !== bodyArea.defaultValue) {
    showTodoToast('正文有未保存修改，请先保存后再勾选步骤', true);
    return;
  }

  const originalBody = bodyArea.value;
  const lines = originalBody.split(/\r\n|\r|\n/);
  const origLine = lines[lineIdx];
  if (typeof origLine !== 'string') return;
  const match = origLine.match(/^(\s*[-*]\s+\[)([ xX])(\]\s*.*)$/);
  if (!match) return;
  const nextChecked = match[2].toLowerCase() !== 'x';
  lines[lineIdx] = match[1] + (nextChecked ? 'x' : ' ') + match[3];
  const nextBody = lines.join('\n');

  todoChecklistBusy = true;
  bodyArea.readOnly = true;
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
    // 同一个抽屉容器可能已切换到另一张卡片。
    if (panel.querySelector('form[data-todo-ajax="1"]') !== form) {
      if (res.ok || res.status === 409) fetchTodoBoard();
      return;
    }
    if (!res.ok) {
      showTodoToast(data.error || data.message || ('步骤更新失败 (HTTP ' + res.status + ')'), true);
      if (res.status === 409) {
        closeTodoDrawer();
        await fetchTodoBoard();
      }
      return;
    }
    if (data.status === 'QUEUED') {
      showTodoToast('步骤变更已进入审批队列，审批通过后生效', false);
      return;
    }
    if (bodyArea.value === originalBody) bodyArea.value = nextBody;
    else showTodoToast('步骤已保存，正文还有未保存的修改，请核对后保存', true);
    bodyArea.defaultValue = nextBody;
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
    bodyArea.readOnly = false;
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
  const requestId = ++todoBoardRequestId;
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
    if (requestId !== todoBoardRequestId) return;
    if (!res.ok) return;
    const data = await res.json();
    if (requestId !== todoBoardRequestId) return;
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
    if (requestId === todoBoardRequestId) bodyEl.style.opacity = '';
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
`;
