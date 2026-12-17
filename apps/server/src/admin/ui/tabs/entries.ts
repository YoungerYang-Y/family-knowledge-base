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
  INPUT_SM,
  PILL,
  renderClientBadge,
  renderEmptyState,
  renderEntryExtCard,
  renderFormattedMarkdown,
  renderModalShell,
  renderPageHeader,
  renderPaginationBar,
  SELECT,
  SELECT_MD,
  sensitivityBadge,
  stageBadge,
  TEXTAREA,
  typeLabel,
} from '../tokens.js';

/** 渲染单页知识条目列表项 HTML（供首屏 SSR 与 /partials/entries 局部刷新共用） */
export function renderEntryItemsHtml(
  entries: readonly EntryMetaRow[],
  unlocked: boolean,
  clientLabels: Map<string, string>,
  visibleProjectTitles?: Record<string, string>,
): string {
  return entries
    .map((e) => {
      const aliases = parseJsonArray(e.aliases_json);
      const entryTags = parseJsonArray(e.tags_json || '[]');
      const relations = parseJsonArray(e.relations_json);
      const sourceClientId = parseSourceClientId(e.source_json);
      const extCard = renderEntryExtCard(e, visibleProjectTitles);
      const accentCls = e.is_redline
        ? 'border-l-[3px] border-l-danger-dot'
        : e.sensitivity === 'L2'
          ? 'border-l-[3px] border-l-vault-dot'
          : e.sensitivity === 'L3_POINTER'
            ? 'border-l-[3px] border-l-warn-dot'
            : e.is_calibration
              ? 'border-l-[3px] border-l-brand'
              : '';

      const bodyBlock =
        e.sensitivity === 'L2'
          ? `<div class="fkb-callout-vault space-y-2.5 rounded-xl p-3.5 text-xs">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span>L2 加密受控条目：索引库不存明文（INV-03）。</span>
                ${
                  unlocked
                    ? `<button type="button" data-l2-btn="${escapeHtml(e.id)}" onclick="toggleL2Decrypt('${escapeHtml(e.id)}')" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">临时解密查看</button>`
                    : `<button type="button" onclick="switchTab('governance')" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">先去解锁密钥环</button>`
                }
              </div>
              <pre id="l2-plain-${escapeHtml(e.id)}" class="hidden max-h-72 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-surface p-3 font-mono text-xs leading-relaxed text-ink fkb-scroll-thin"></pre>
            </div>`
          : `<div class="max-h-80 overflow-auto rounded-xl border border-line-subtle bg-surface-subtle/65 p-4 text-xs leading-relaxed fkb-scroll-thin">${renderFormattedMarkdown(e.body_plain ?? '（无正文）')}</div>`;

      const canEdit = e.sensitivity !== 'L2' && (e.stage === 'archived' || e.stage === 'frozen');
      const lifecycleBtns =
        e.stage === 'archived'
          ? `${canEdit ? `<button type="button" onclick="togglePanel('edit-entry-${escapeHtml(e.id)}')" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">编辑</button>` : ''}
            ${
              !e.is_redline
                ? `<form method="post" action="/entries/${encodeURIComponent(e.id)}/lifecycle?tab=entries" data-knowledge-ajax="entries"><input type="hidden" name="action" value="freeze" /><button type="submit" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">冷冻</button></form>`
                : ''
            }
            <form method="post" action="/entries/${encodeURIComponent(e.id)}/lifecycle?tab=entries" data-knowledge-ajax="entries" data-confirm="确认作废条目「${escapeHtml(e.stub_title)}」？"><input type="hidden" name="action" value="deprecate" /><button type="submit" class="${BTN_SOFT_DANGER} h-7 px-2.5 py-0 text-xs">作废</button></form>`
          : e.stage === 'frozen'
            ? `${canEdit ? `<button type="button" onclick="togglePanel('edit-entry-${escapeHtml(e.id)}')" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">编辑</button>` : ''}
               <form method="post" action="/entries/${encodeURIComponent(e.id)}/lifecycle?tab=entries" data-knowledge-ajax="entries"><input type="hidden" name="action" value="unfreeze" /><button type="submit" class="${BTN_SOFT_SUCCESS} h-7 px-2.5 py-0 text-xs">解冻</button></form>
               <form method="post" action="/entries/${encodeURIComponent(e.id)}/lifecycle?tab=entries" data-knowledge-ajax="entries" data-confirm="确认作废条目「${escapeHtml(e.stub_title)}」？"><input type="hidden" name="action" value="deprecate" /><button type="submit" class="${BTN_SOFT_DANGER} h-7 px-2.5 py-0 text-xs">作废</button></form>`
            : '';

      return `<details class="entry-item fkb-card fkb-card-hover group rounded-xl p-4 sm:p-5 open:border-line-strong ${accentCls}" data-aud="${escapeHtml(e.audience)}" data-dom="${escapeHtml(e.domain)}" data-type="${escapeHtml(e.type)}" data-client="${escapeHtml(sourceClientId)}" data-stage="${escapeHtml(e.stage)}" data-sens="${escapeHtml(e.sensitivity)}" data-tags="${escapeHtml(entryTags.length ? `,${entryTags.join(',')},` : '')}">
        <summary class="cursor-pointer space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex min-w-0 flex-1 items-center gap-2">
              ${ICON.chevron}
              <span class="truncate text-sm font-semibold text-ink">${escapeHtml(e.stub_title)}</span>
              ${e.is_redline ? `<span class="${PILL} fkb-badge-danger shrink-0">红线</span>` : ''}
              ${e.is_calibration ? `<span class="${PILL} fkb-badge-brand shrink-0">校准</span>` : ''}
            </div>
            <div class="flex shrink-0 items-center gap-1.5 text-xs">
              ${stageBadge(e.stage)}
              <span class="font-mono text-[11px] text-ink-muted tabular-nums">v${e.version}</span>
            </div>
          </div>
          <div class="flex flex-wrap items-center justify-between gap-2 pl-5 text-xs">
            <div class="flex flex-wrap items-center gap-1.5 text-ink-secondary">
              <span class="${PILL} fkb-badge-neutral">${escapeHtml(typeLabel(e.type))}</span>
              <span>${escapeHtml(audienceLabel(e.audience))} · ${escapeHtml(e.domain)}</span>
              ${e.sensitivity !== 'L1' ? sensitivityBadge(e.sensitivity) : ''}
              ${entryTags
                .map(
                  (t) =>
                    `<span class="rounded-md bg-surface-subtle px-1.5 py-0.5 text-[11px] font-medium text-ink-secondary">#${escapeHtml(t)}</span>`,
                )
                .join('')}
            </div>
            <div class="shrink-0">${renderClientBadge(sourceClientId, clientLabels)}</div>
          </div>
        </summary>
        <div class="mt-3.5 grid grid-cols-1 gap-4 border-t border-line-subtle pt-3.5 lg:grid-cols-12">
          <div class="space-y-3 lg:col-span-8">
            ${bodyBlock}
            ${
              canEdit
                ? `<form id="edit-entry-${escapeHtml(e.id)}" method="post" action="/entries/${encodeURIComponent(e.id)}/edit?tab=entries" data-knowledge-ajax="entries" class="hidden space-y-3 rounded-xl border border-line bg-surface-subtle p-4">
                    <div class="text-xs font-semibold text-ink">编辑条目（保存将生成新版本 v${e.version + 1}）</div>
                    <div class="grid gap-3 sm:grid-cols-3">
                      <div>
                        <label class="mb-1 block text-[11px] font-medium text-ink-secondary">标题</label>
                        <input name="stub_title" value="${escapeHtml(e.stub_title)}" required class="${INPUT_SM} w-full" />
                      </div>
                      <div>
                        <label class="mb-1 block text-[11px] font-medium text-ink-secondary">主题标签（逗号分隔，最多 5 个）</label>
                        <input name="tags" value="${escapeHtml(entryTags.join(', '))}" placeholder="如：三亚旅行, 亲子" class="${INPUT_SM} w-full" />
                      </div>
                      <div>
                        <label class="mb-1 block text-[11px] font-medium text-ink-secondary">别名（逗号分隔）</label>
                        <input name="aliases" value="${escapeHtml(aliases.join(', '))}" class="${INPUT_SM} w-full" />
                      </div>
                    </div>
                    <div>
                      <label class="mb-1 block text-[11px] font-medium text-ink-secondary">正文</label>
                      <textarea name="body" rows="4" required class="${TEXTAREA} font-mono text-xs leading-relaxed">${escapeHtml(e.body_plain ?? '')}</textarea>
                    </div>
                    <div class="flex justify-end gap-2">
                      <button type="button" onclick="togglePanel('edit-entry-${escapeHtml(e.id)}')" class="${BTN_GHOST} h-8 px-3 py-0 text-xs">取消</button>
                      <button type="submit" class="${BTN_DARK} h-8 px-3 py-0 text-xs">保存修改</button>
                    </div>
                  </form>`
                : ''
            }
          </div>
          <div class="flex flex-col justify-between gap-3 lg:col-span-4">
            <div class="space-y-3">
              ${extCard}
              <div class="space-y-1.5 rounded-xl border border-line-subtle bg-surface-subtle/65 p-3.5 text-xs text-ink-secondary">
                <div class="flex items-center justify-between gap-2">
                  <span class="text-ink-muted">条目 ID</span>
                  <code class="font-mono text-ink" title="${escapeHtml(e.id)}">${escapeHtml(shortId(e.id))}</code>
                </div>
                <div class="flex items-center justify-between gap-2">
                  <span class="text-ink-muted">记录时间</span>
                  <span class="font-mono text-ink tabular-nums">${escapeHtml(formatTime(e.recorded_at))}</span>
                </div>
                <div class="flex items-center justify-between gap-2">
                  <span class="text-ink-muted">Git Commit</span>
                  <code class="font-mono text-ink">${escapeHtml(e.git_commit_sha.slice(0, 8))}</code>
                </div>
                ${aliases.length > 0 ? `<div class="border-t border-line-subtle pt-1.5"><span class="text-ink-muted">别名：</span><span class="text-ink">${escapeHtml(aliases.join('、'))}</span></div>` : ''}
                ${relations.length > 0 ? `<div><span class="text-ink-muted">关联条目：</span><span class="font-medium text-ink">${relations.length} 项</span></div>` : ''}
              </div>
            </div>
            ${lifecycleBtns ? `<div class="flex flex-wrap items-center justify-end gap-2 border-t border-line-subtle pt-2.5">${lifecycleBtns}</div>` : ''}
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
  const entryClients = vm.entryClients;
  const f = vm.entryFilters;
  const filterDirty = Boolean(f.q || f.client || f.domain || f.tag || f.audience || f.type || f.stage || f.sensitivity);
  const hasSecondaryEntryFilters = Boolean(f.client || f.tag || f.stage || f.sensitivity);
  const initialCountLabel = `显示 ${vm.entries.length} / ${vm.totalEntries} 条`;

  const newEntryFormHtml = `<form method="post" action="/entries?tab=entries" data-knowledge-ajax="entries" class="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
    <div class="lg:col-span-2">
      <label class="mb-1 block text-xs font-medium text-ink-secondary">标题 *</label>
      <input name="stub_title" placeholder="如：家庭饮食过敏红线 / 书房设备清单" required class="${INPUT}" />
    </div>
    <div>
      <label class="mb-1 block text-xs font-medium text-ink-secondary">空间</label>
      <select name="audience" class="${SELECT_MD}">
        <option value="family">家庭共享 (family)</option>
        <option value="private">个人私有 (private)</option>
        <option value="workspace">工作区 (workspace)</option>
      </select>
    </div>
    <div>
      <label class="mb-1 block text-xs font-medium text-ink-secondary">领域 *</label>
      <input name="domain" list="fkb-domains-list" value="home" required class="${INPUT}" />
    </div>
    <div>
      <label class="mb-1 block text-xs font-medium text-ink-secondary">类型</label>
      <select name="type" class="${SELECT_MD}">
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
      <label class="mb-1 block text-xs font-medium text-ink-secondary">重要度</label>
      <select name="importance" class="${SELECT_MD}">
        <option value="routine">常规 (routine)</option>
        <option value="high">高重要 (high)</option>
        <option value="critical">关键 (critical)</option>
      </select>
    </div>
    <div>
      <label class="mb-1 block text-xs font-medium text-ink-secondary">别名（逗号分隔）</label>
      <input name="aliases" placeholder="如：客厅空调,格力柜机" class="${INPUT}" />
    </div>
    <div>
      <label class="mb-1 block text-xs font-medium text-ink-secondary">主题标签（最多 5 个）</label>
      <input name="tags" placeholder="如：三亚旅行,亲子,健康" class="${INPUT}" />
    </div>
    <div class="flex items-center gap-5 text-xs text-ink-secondary sm:col-span-2 lg:col-span-4">
      <label class="inline-flex cursor-pointer items-center gap-1.5"><input type="checkbox" name="is_redline" value="true" class="rounded border-line-strong" /> 标为红线</label>
      <label class="inline-flex cursor-pointer items-center gap-1.5"><input type="checkbox" name="is_calibration" value="true" class="rounded border-line-strong" /> 标为校准</label>
    </div>
    <div class="sm:col-span-2 lg:col-span-4">
      <label class="mb-1 block text-xs font-medium text-ink-secondary">正文（Markdown）*</label>
      <textarea name="body" rows="5" placeholder="输入正式归档正文…" required class="${TEXTAREA} font-mono text-xs leading-relaxed"></textarea>
    </div>
    <div class="flex justify-end gap-2 border-t border-line-subtle pt-4 sm:col-span-2 lg:col-span-4">
      <button type="button" onclick="closePanel('new-entry-box')" class="${BTN_GHOST}">取消</button>
      <button type="submit" class="${BTN_DARK}">提交归档</button>
    </div>
  </form>`;

  return `<section class="panel fkb-panel-enter space-y-6 ${vm.activeTab === 'entries' ? '' : 'hidden'}" data-panel="entries">
    ${renderPageHeader({
      title: '知识条目',
      subtitle: '已正式归档的长期知识、实体与红线规则，点击任意卡片展开双栏详情、编辑或管理阶段。',
      actionsHtml: `<button type="button" onclick="openPanel('new-entry-box')" class="${BTN_DARK} py-2 text-xs sm:text-sm">${ICON.plus}<span>新建条目</span></button>`,
    })}

    <div class="${CARD} p-4 space-y-3">
      <div class="flex flex-wrap items-center gap-2.5">
        <div class="relative min-w-[220px] flex-1">
          <span class="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-muted">${ICON.search}</span>
          <input id="entry-filter" value="${escapeHtml(f.q)}" placeholder="搜索标题、正文、别名、标签或 ID…" oninput="scheduleFilterEntries()" class="${INPUT_SM} w-full pl-8" />
        </div>
        <select id="entry-aud-filter" onchange="filterEntries()" aria-label="按空间筛选" class="${SELECT}">
          <option value="">全部空间</option>
          <option value="family"${f.audience === 'family' ? ' selected' : ''}>家庭共享</option>
          <option value="private"${f.audience === 'private' ? ' selected' : ''}>个人私有</option>
          <option value="workspace"${f.audience === 'workspace' ? ' selected' : ''}>工作区</option>
        </select>
        <select id="entry-type-filter" onchange="filterEntries()" aria-label="按类型筛选" class="${SELECT}">
          <option value="">全部类型</option>
          <option value="todo"${f.type === 'todo' ? ' selected' : ''}>待办</option>
          <option value="fact"${f.type === 'fact' ? ' selected' : ''}>事实</option>
          <option value="preference"${f.type === 'preference' ? ' selected' : ''}>偏好</option>
          <option value="decision"${f.type === 'decision' ? ' selected' : ''}>决策</option>
          <option value="ledger"${f.type === 'ledger' ? ' selected' : ''}>台账</option>
          <option value="goal"${f.type === 'goal' ? ' selected' : ''}>目标</option>
          <option value="project"${f.type === 'project' ? ' selected' : ''}>项目</option>
          <option value="entity"${f.type === 'entity' ? ' selected' : ''}>实体</option>
          <option value="procedure"${f.type === 'procedure' ? ' selected' : ''}>流程</option>
        </select>
        <select id="entry-dom-filter" onchange="filterEntries()" aria-label="按领域筛选" class="${SELECT}">
          <option value="">全部领域</option>
          ${topDomains.map(([d, cnt]) => `<option value="${escapeHtml(d)}"${f.domain === d ? ' selected' : ''}>${escapeHtml(d)} (${cnt})</option>`).join('')}
        </select>
        <button type="button" id="entry-reset-btn" onclick="resetEntryFilters()" class="${filterDirty ? '' : 'hidden '}inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-ink-secondary transition-colors hover:bg-surface-subtle hover:text-ink">${ICON.rotateCcw}<span>重置</span></button>
      </div>

      <details class="group border-t border-line-subtle pt-2.5"${hasSecondaryEntryFilters ? ' open' : ''}>
        <summary class="flex cursor-pointer flex-wrap items-center justify-between gap-2 text-xs text-ink-secondary transition-colors hover:text-ink">
          <span class="inline-flex items-center gap-1.5 font-medium">${ICON.chevron}<span>更多筛选（主题标签 / 来源 / 阶段 / 敏感度）</span></span>
          <span class="text-ink-muted tabular-nums"><span id="entry-count-label">${escapeHtml(initialCountLabel)}</span></span>
        </summary>
        <div class="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <select id="entry-tag-filter" onchange="filterEntries()" aria-label="按主题标签筛选" class="${SELECT} w-full">
            <option value="">全部主题标签</option>
            ${topTags
              .map(([tag, cnt]) => `<option value="${escapeHtml(tag)}"${f.tag === tag ? ' selected' : ''}>#${escapeHtml(tag)} (${cnt})</option>`)
              .join('')}
          </select>
          <select id="entry-client-filter" onchange="filterEntries()" aria-label="按来源筛选" class="${SELECT} w-full">
            <option value="">全部来源</option>
            ${entryClients
              .map(
                (cid) =>
                  `<option value="${escapeHtml(cid)}"${f.client === cid ? ' selected' : ''}>${escapeHtml(clientLabels.get(cid) ?? cid)}</option>`,
              )
              .join('')}
          </select>
          <select id="entry-stage-filter" onchange="filterEntries()" aria-label="按阶段筛选" class="${SELECT} w-full">
            <option value="">全部阶段</option>
            <option value="archived"${f.stage === 'archived' ? ' selected' : ''}>已归档</option>
            <option value="frozen"${f.stage === 'frozen' ? ' selected' : ''}>已冷冻</option>
            <option value="superseded"${f.stage === 'superseded' ? ' selected' : ''}>已被取代</option>
            <option value="deprecated"${f.stage === 'deprecated' ? ' selected' : ''}>已作废</option>
          </select>
          <select id="entry-sens-filter" onchange="filterEntries()" aria-label="按敏感度筛选" class="${SELECT} w-full">
            <option value="">全部敏感度</option>
            <option value="L1"${f.sensitivity === 'L1' ? ' selected' : ''}>L1</option>
            <option value="L2"${f.sensitivity === 'L2' ? ' selected' : ''}>L2 加密</option>
            <option value="L3_POINTER"${f.sensitivity === 'L3_POINTER' ? ' selected' : ''}>L3 指针</option>
          </select>
        </div>
      </details>
    </div>

    ${
      vm.totalEntries === 0
        ? renderEmptyState('知识库尚无正式归档条目', '点击右上角「新建条目」或从日常流水转归档。', ICON.book)
        : `<div id="entries-list" class="space-y-3">
            ${renderEntryItemsHtml(vm.entries, vm.unlocked, clientLabels, vm.visibleProjectTitles)}
          </div>
          <div id="entries-empty-filter" class="${vm.entries.length === 0 ? '' : 'hidden '}${CARD} py-12 text-center text-xs text-ink-muted">没有符合筛选条件的知识条目。</div>
          ${renderPaginationBar({ key: 'entries', defaultSize: 15, sizeOptions: [15, 30, 50, 100], cardWrap: true, serverMeta: vm.entriesPageMeta })}`
    }

    ${renderModalShell({
      id: 'new-entry-box',
      title: '新建正式条目',
      subtitle: '统一经规则引擎与 L3 安全校验。',
      maxWidthCls: 'max-w-3xl',
      bodyHtml: newEntryFormHtml,
    })}
  </section>`;
}
