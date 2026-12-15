import type { EntryMetaRow } from '@fkb/storage';
import {
  escapeHtml,
  formatTime,
  parseJsonArray,
  parseSourceClientId,
  shortId,
} from '../../helpers.js';
import type { AdminDashboardViewModel } from '../../types.js';
import {
  audienceLabel,
  BTN_DARK,
  BTN_GHOST,
  BTN_SOFT_DANGER,
  BTN_SOFT_SUCCESS,
  CARD,
  ICON,
  INPUT,
  PILL,
  renderClientBadge,
  renderEntryExtCard,
  renderPaginationBar,
  SELECT,
  sensitivityBadge,
  stageBadge,
  typeLabel,
} from '../tokens.js';

/** 渲染单页知识条目列表项 HTML（供首屏 SSR 与 /partials/entries 局部刷新共用） */
export function renderEntryItemsHtml(
  entries: readonly EntryMetaRow[],
  unlocked: boolean,
  clientLabels: Map<string, string>,
): string {
  return entries
    .map((e) => {
      const aliases = parseJsonArray(e.aliases_json);
      const entryTags = parseJsonArray(e.tags_json || '[]');
      const relations = parseJsonArray(e.relations_json);
      const sourceClientId = parseSourceClientId(e.source_json);
      const extCard = renderEntryExtCard(e);
      const bodyBlock =
        e.sensitivity === 'L2'
          ? `<div class="space-y-2.5 rounded-xl border border-violet-200/80 bg-violet-50/60 p-3.5 text-xs text-violet-900">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span>L2 加密受控条目：索引库不存明文（INV-03）。</span>
                ${
                  unlocked
                    ? `<button type="button" data-l2-btn="${escapeHtml(e.id)}" onclick="toggleL2Decrypt('${escapeHtml(e.id)}')" class="${BTN_GHOST} py-1 text-xs">临时解密查看</button>`
                    : `<button type="button" onclick="switchTab('governance')" class="${BTN_GHOST} py-1 text-xs">先去解锁密钥环</button>`
                }
              </div>
              <pre id="l2-plain-${escapeHtml(e.id)}" class="hidden max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-violet-200 bg-white p-3 font-mono text-xs leading-relaxed text-slate-800"></pre>
            </div>`
          : `<pre class="max-h-64 overflow-auto whitespace-pre-wrap rounded-xl border border-slate-200/70 bg-slate-50 p-3.5 font-mono text-xs leading-relaxed text-slate-800">${escapeHtml(e.body_plain ?? '（无正文）')}</pre>`;

      const canEdit = e.sensitivity !== 'L2' && (e.stage === 'archived' || e.stage === 'frozen');
      const lifecycleBtns =
        e.stage === 'archived'
          ? `${canEdit ? `<button type="button" onclick="togglePanel('edit-entry-${escapeHtml(e.id)}')" class="${BTN_GHOST} py-1 text-xs">编辑</button>` : ''}
            ${
              !e.is_redline
                ? `<form method="post" action="/entries/${encodeURIComponent(e.id)}/lifecycle?tab=entries"><input type="hidden" name="action" value="freeze" /><button type="submit" class="${BTN_GHOST} py-1 text-xs">冷冻</button></form>`
                : ''
            }
            <form method="post" action="/entries/${encodeURIComponent(e.id)}/lifecycle?tab=entries" onsubmit="return confirm('确认作废条目「${escapeHtml(e.stub_title)}」？')"><input type="hidden" name="action" value="deprecate" /><button type="submit" class="${BTN_SOFT_DANGER} py-1 text-xs">作废</button></form>`
          : e.stage === 'frozen'
            ? `${canEdit ? `<button type="button" onclick="togglePanel('edit-entry-${escapeHtml(e.id)}')" class="${BTN_GHOST} py-1 text-xs">编辑</button>` : ''}
               <form method="post" action="/entries/${encodeURIComponent(e.id)}/lifecycle?tab=entries"><input type="hidden" name="action" value="unfreeze" /><button type="submit" class="${BTN_SOFT_SUCCESS} py-1 text-xs">解冻</button></form>
               <form method="post" action="/entries/${encodeURIComponent(e.id)}/lifecycle?tab=entries" onsubmit="return confirm('确认作废条目「${escapeHtml(e.stub_title)}」？')"><input type="hidden" name="action" value="deprecate" /><button type="submit" class="${BTN_SOFT_DANGER} py-1 text-xs">作废</button></form>`
            : '';

      return `<details class="entry-item group px-5 py-3.5 transition hover:bg-slate-50/60" data-aud="${escapeHtml(e.audience)}" data-dom="${escapeHtml(e.domain)}" data-client="${escapeHtml(sourceClientId)}" data-stage="${escapeHtml(e.stage)}" data-sens="${escapeHtml(e.sensitivity)}" data-tags="${escapeHtml(entryTags.length ? `,${entryTags.join(',')},` : '')}">
        <summary class="cursor-pointer space-y-1.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex min-w-0 items-center gap-2">
              ${ICON.chevron}
              <span class="truncate text-sm font-medium text-slate-900">${escapeHtml(e.stub_title)}</span>
              ${e.is_redline ? `<span class="${PILL} bg-rose-50 text-rose-700 ring-1 ring-inset ring-rose-200">红线</span>` : ''}
              ${e.is_calibration ? `<span class="${PILL} bg-indigo-50 text-indigo-700">校准</span>` : ''}
            </div>
            <div class="flex shrink-0 items-center gap-2 text-xs">
              ${renderClientBadge(sourceClientId, clientLabels)}
              ${stageBadge(e.stage)}
              <span class="font-mono text-slate-400">v${e.version}</span>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1 pl-5 text-xs text-slate-400">
            <span>${escapeHtml(audienceLabel(e.audience))} · ${escapeHtml(e.domain)} · ${escapeHtml(typeLabel(e.type))}</span>
            ${e.sensitivity !== 'L1' ? sensitivityBadge(e.sensitivity) : ''}
            ${entryTags
              .map(
                (t) =>
                  `<span class="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">#${escapeHtml(t)}</span>`,
              )
              .join('')}
          </div>
        </summary>
        <div class="mt-3.5 space-y-3 pl-5">
          ${extCard}
          ${bodyBlock}
          ${
            canEdit
              ? `<form id="edit-entry-${escapeHtml(e.id)}" method="post" action="/entries/${encodeURIComponent(e.id)}/edit?tab=entries" class="hidden space-y-3 rounded-xl border border-slate-200 bg-slate-50/80 p-4">
                  <div class="text-xs font-semibold text-slate-700">编辑条目（保存将生成新版本 v${e.version + 1}）</div>
                  <div class="grid gap-3 sm:grid-cols-3">
                    <div>
                      <label class="mb-1 block text-[11px] font-medium text-slate-500">标题</label>
                      <input name="stub_title" value="${escapeHtml(e.stub_title)}" required class="${INPUT} py-1.5 text-xs" />
                    </div>
                    <div>
                      <label class="mb-1 block text-[11px] font-medium text-slate-500">主题标签（逗号分隔，最多 5 个）</label>
                      <input name="tags" value="${escapeHtml(entryTags.join(', '))}" placeholder="如：三亚旅行, 亲子" class="${INPUT} py-1.5 text-xs" />
                    </div>
                    <div>
                      <label class="mb-1 block text-[11px] font-medium text-slate-500">别名（逗号分隔）</label>
                      <input name="aliases" value="${escapeHtml(aliases.join(', '))}" class="${INPUT} py-1.5 text-xs" />
                    </div>
                  </div>
                  <div>
                    <label class="mb-1 block text-[11px] font-medium text-slate-500">正文</label>
                    <textarea name="body" rows="4" required class="${INPUT} py-1.5 text-xs">${escapeHtml(e.body_plain ?? '')}</textarea>
                  </div>
                  <div class="flex justify-end gap-2">
                    <button type="button" onclick="togglePanel('edit-entry-${escapeHtml(e.id)}')" class="${BTN_GHOST} py-1 text-xs">取消</button>
                    <button type="submit" class="${BTN_DARK} py-1.5 text-xs">保存修改</button>
                  </div>
                </form>`
              : ''
          }
          <div class="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
            <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
              <span title="${escapeHtml(e.id)}">ID <code class="font-mono text-slate-600">${escapeHtml(shortId(e.id))}</code></span>
              <span>记录于 ${escapeHtml(formatTime(e.recorded_at))}</span>
              <span>Commit <code class="font-mono text-slate-600">${escapeHtml(e.git_commit_sha.slice(0, 8))}</code></span>
              ${aliases.length > 0 ? `<span>别名：${escapeHtml(aliases.join('、'))}</span>` : ''}
              ${relations.length > 0 ? `<span>关联 ${relations.length} 项</span>` : ''}
            </div>
            <div class="flex items-center gap-2">${lifecycleBtns}</div>
          </div>
        </div>
      </details>`;
    })
    .join('');
}

/** 渲染「知识条目」页签 */
export function renderEntriesTab(
  vm: AdminDashboardViewModel,
  clientLabels: Map<string, string>,
): string {
  const topDomains = Object.entries(vm.stats.byDomain).sort((a, b) => b[1] - a[1]);
  const topTags = Object.entries(vm.stats.byTag).sort((a, b) => b[1] - a[1]);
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
    ]),
  ).sort();
  const entryClients = vm.entryClients;
  const f = vm.entryFilters;
  const filterDirty = Boolean(f.q || f.client || f.domain || f.tag || f.audience || f.stage || f.sensitivity);
  const initialCountLabel = `显示 ${vm.entries.length} / ${vm.totalEntries} 条`;

  return `<section class="panel space-y-5 ${vm.activeTab === 'entries' ? '' : 'hidden'}" data-panel="entries">
    <header class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 class="text-xl font-semibold tracking-tight text-slate-900">知识条目</h1>
        <p class="mt-1 text-sm text-slate-500">已正式归档的长期知识、实体与红线规则，点击任意条目展开正文、编辑或管理阶段。</p>
      </div>
      <button type="button" onclick="togglePanel('new-entry-box')" class="${BTN_DARK}">${ICON.plus} 新建条目</button>
    </header>

    <datalist id="fkb-domains-list">
      ${allDomainsForDatalist.map((d) => `<option value="${escapeHtml(d)}"></option>`).join('')}
    </datalist>

    <div id="new-entry-box" class="${CARD} hidden p-5">
      <div class="mb-4 flex items-center justify-between">
        <h2 class="text-sm font-semibold text-slate-900">新建正式条目</h2>
        <span class="text-xs text-slate-400">统一经规则引擎与 L3 安全校验</span>
      </div>
      <form method="post" action="/entries?tab=entries" class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div class="lg:col-span-2">
          <label class="mb-1 block text-xs font-medium text-slate-600">标题</label>
          <input name="stub_title" placeholder="如：家庭饮食过敏红线 / 书房设备清单" required class="${INPUT}" />
        </div>
        <div>
          <label class="mb-1 block text-xs font-medium text-slate-600">空间</label>
          <select name="audience" class="${INPUT}">
            <option value="family">家庭共享 (family)</option>
            <option value="private">个人私有 (private)</option>
            <option value="workspace">工作区 (workspace)</option>
          </select>
        </div>
        <div>
          <label class="mb-1 block text-xs font-medium text-slate-600">领域</label>
          <input name="domain" list="fkb-domains-list" value="home" required class="${INPUT}" />
        </div>
        <div>
          <label class="mb-1 block text-xs font-medium text-slate-600">类型</label>
          <select name="type" class="${INPUT}">
            <option value="fact">事实 (fact)</option>
            <option value="entity">实体 (entity)</option>
            <option value="preference">偏好 (preference)</option>
            <option value="decision">决策 (decision)</option>
            <option value="procedure">流程 (procedure)</option>
            <option value="project">项目 (project)</option>
            <option value="ledger">台账 (ledger)</option>
          </select>
        </div>
        <div>
          <label class="mb-1 block text-xs font-medium text-slate-600">重要度</label>
          <select name="importance" class="${INPUT}">
            <option value="routine">常规 (routine)</option>
            <option value="high">高重要 (high)</option>
            <option value="critical">关键 (critical)</option>
          </select>
        </div>
        <div>
          <label class="mb-1 block text-xs font-medium text-slate-600">别名（逗号分隔）</label>
          <input name="aliases" placeholder="如：客厅空调,格力柜机" class="${INPUT}" />
        </div>
        <div>
          <label class="mb-1 block text-xs font-medium text-slate-600">主题标签（最多 5 个）</label>
          <input name="tags" placeholder="如：三亚旅行,亲子,健康" class="${INPUT}" />
        </div>
        <div class="flex items-center gap-4 text-xs text-slate-600 sm:col-span-2 lg:col-span-4">
          <label class="inline-flex cursor-pointer items-center gap-1.5"><input type="checkbox" name="is_redline" value="true" class="rounded border-slate-300" /> 标为红线</label>
          <label class="inline-flex cursor-pointer items-center gap-1.5"><input type="checkbox" name="is_calibration" value="true" class="rounded border-slate-300" /> 标为校准</label>
        </div>
        <div class="sm:col-span-2 lg:col-span-4">
          <label class="mb-1 block text-xs font-medium text-slate-600">正文（Markdown）</label>
          <textarea name="body" rows="4" placeholder="输入正式归档正文..." required class="${INPUT}"></textarea>
        </div>
        <div class="flex justify-end gap-2 sm:col-span-2 lg:col-span-4">
          <button type="button" onclick="togglePanel('new-entry-box')" class="${BTN_GHOST}">取消</button>
          <button type="submit" class="${BTN_DARK}">提交归档</button>
        </div>
      </form>
    </div>

    <div class="${CARD} overflow-hidden">
      <div class="space-y-2.5 border-b border-slate-100 px-5 py-3.5">
        <div class="flex flex-wrap items-center gap-2">
          <input id="entry-filter" value="${escapeHtml(f.q)}" placeholder="搜索标题、正文、别名、标签或 ID..." oninput="scheduleFilterEntries()" class="${INPUT} !w-56 flex-1 py-1.5 text-xs" />
          <select id="entry-client-filter" onchange="filterEntries()" class="${SELECT}">
            <option value="">全部来源</option>
            ${entryClients
              .map(
                (cid) =>
                  `<option value="${escapeHtml(cid)}"${f.client === cid ? ' selected' : ''}>${escapeHtml(clientLabels.get(cid) ?? cid)}</option>`,
              )
              .join('')}
          </select>
          <select id="entry-dom-filter" onchange="filterEntries()" class="${SELECT}">
            <option value="">全部领域</option>
            ${topDomains.map(([d, cnt]) => `<option value="${escapeHtml(d)}"${f.domain === d ? ' selected' : ''}>${escapeHtml(d)} (${cnt})</option>`).join('')}
          </select>
          <select id="entry-tag-filter" onchange="filterEntries()" class="${SELECT}">
            <option value="">全部主题标签</option>
            ${topTags
              .map(([tag, cnt]) => `<option value="${escapeHtml(tag)}"${f.tag === tag ? ' selected' : ''}>#${escapeHtml(tag)} (${cnt})</option>`)
              .join('')}
          </select>
          <select id="entry-aud-filter" onchange="filterEntries()" class="${SELECT}">
            <option value="">全部空间</option>
            <option value="family"${f.audience === 'family' ? ' selected' : ''}>家庭共享</option>
            <option value="private"${f.audience === 'private' ? ' selected' : ''}>个人私有</option>
            <option value="workspace"${f.audience === 'workspace' ? ' selected' : ''}>工作区</option>
          </select>
          <select id="entry-stage-filter" onchange="filterEntries()" class="${SELECT}">
            <option value="">全部阶段</option>
            <option value="archived"${f.stage === 'archived' ? ' selected' : ''}>已归档</option>
            <option value="frozen"${f.stage === 'frozen' ? ' selected' : ''}>已冷冻</option>
            <option value="superseded"${f.stage === 'superseded' ? ' selected' : ''}>已被取代</option>
            <option value="deprecated"${f.stage === 'deprecated' ? ' selected' : ''}>已作废</option>
          </select>
          <select id="entry-sens-filter" onchange="filterEntries()" class="${SELECT}">
            <option value="">敏感度</option>
            <option value="L1"${f.sensitivity === 'L1' ? ' selected' : ''}>L1</option>
            <option value="L2"${f.sensitivity === 'L2' ? ' selected' : ''}>L2 加密</option>
            <option value="L3_POINTER"${f.sensitivity === 'L3_POINTER' ? ' selected' : ''}>L3 指针</option>
          </select>
        </div>
        <div class="flex items-center justify-between text-[11px] text-slate-400">
          <span id="entry-count-label">${escapeHtml(initialCountLabel)}</span>
          <button type="button" id="entry-reset-btn" onclick="resetEntryFilters()" class="${filterDirty ? '' : 'hidden '}cursor-pointer font-medium text-indigo-600 hover:text-indigo-800">清空筛选</button>
        </div>
      </div>
      ${
        vm.totalEntries === 0
          ? `<div class="py-14 text-center text-sm text-slate-400">知识库尚无正式归档条目。</div>`
          : `<div id="entries-list" class="divide-y divide-slate-100">
              ${renderEntryItemsHtml(vm.entries, vm.unlocked, clientLabels)}
            </div>
            <div id="entries-empty-filter" class="${vm.entries.length === 0 ? '' : 'hidden '}py-12 text-center text-xs text-slate-400">没有符合筛选条件的知识条目。</div>
            ${renderPaginationBar({ key: 'entries', defaultSize: 15, sizeOptions: [15, 30, 50, 100], serverMeta: vm.entriesPageMeta })}`
      }
    </div>
  </section>`;
}
