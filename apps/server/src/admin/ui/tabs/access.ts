import { escapeHtml, parseJsonArray } from '../../helpers.js';
import type { AdminDashboardViewModel } from '../../types.js';
import {
  audienceLabel,
  BTN_DARK,
  BTN_GHOST,
  BTN_SOFT_DANGER,
  CARD,
  ICON,
  INPUT,
  PILL,
  renderAvatarMonogram,
  renderKpiCard,
  renderModalShell,
  renderPageHeader,
  renderPaginationBar,
  SELECT_MD,
} from '../tokens.js';

/** 渲染「成员与接入凭证」页签 */
export function renderAccessTab(vm: AdminDashboardViewModel): string {
  const knownWorkspaces = Array.from(
    new Set([
      'coding',
      ...vm.users.flatMap((u) => parseJsonArray(u.allowed_workspaces_json)),
    ]),
  ).sort();

  const activeCreds = vm.credentials.filter((c) => !c.revoked_at);
  const stewardCredsCount = activeCreds.filter((c) => Boolean(c.can_curate)).length;
  const revokedCredsCount = vm.credentials.length - activeCreds.length;
  const activeUsersCount = vm.users.filter((u) => u.status === 'ACTIVE').length;

  const newCredFormHtml = `<div class="space-y-4">
    <div class="flex flex-wrap items-center gap-2 rounded-xl border border-line-subtle bg-surface-subtle/75 px-3.5 py-2.5">
      <span class="text-xs font-medium text-ink-secondary">快捷模板：</span>
      <button type="button" onclick="applyCredPreset('daily')" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">日常全能 (agy)</button>
      <button type="button" onclick="applyCredPreset('coding')" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">编码收窄 (Codex)</button>
      <button type="button" onclick="applyCredPreset('member')" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">家庭成员 (WorkBuddy)</button>
      <button type="button" onclick="applyCredPreset('steward')" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">云端管家 (Muse)</button>
    </div>
    <form id="new-cred-form" method="post" action="/credentials?tab=access" class="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
      <div>
        <label class="mb-1 block text-xs font-medium text-ink-secondary">Client ID *</label>
        <input name="client_id" placeholder="如 c_admin_coding" required pattern="[A-Za-z0-9_-]{3,48}" title="3-48位字母、数字、下划线或短横线" class="${INPUT}" />
      </div>
      <div>
        <label class="mb-1 block text-xs font-medium text-ink-secondary">绑定成员</label>
        <select name="user_id" required class="${SELECT_MD}">
          ${vm.users
            .map(
              (u) =>
                `<option value="${escapeHtml(u.user_id)}">${escapeHtml(u.display_name)} (${escapeHtml(u.user_id)})</option>`,
            )
            .join('')}
        </select>
      </div>
      <div>
        <label class="mb-1 block text-xs font-medium text-ink-secondary">客户端名称 *</label>
        <input name="label" placeholder="如 Codex Coding" required class="${INPUT}" />
      </div>
      <div>
        <label class="mb-1 block text-xs font-medium text-ink-secondary">管家权限</label>
        <select name="can_curate" class="${SELECT_MD}">
          <option value="false">否（普通客户端）</option>
          <option value="true">是（允许整理 can_curate）</option>
        </select>
      </div>
      <div class="sm:col-span-2">
        <label class="mb-1.5 block text-xs font-medium text-ink-secondary">允许访问的空间（至少选一项）</label>
        <div class="flex flex-wrap gap-4 rounded-lg border border-line bg-surface-subtle/60 px-3.5 py-2.5 text-xs text-ink">
          <label class="inline-flex cursor-pointer items-center gap-1.5"><input type="checkbox" name="allowed_audiences" value="private" checked class="rounded border-line-strong" /> 个人私有 (private)</label>
          <label class="inline-flex cursor-pointer items-center gap-1.5"><input type="checkbox" name="allowed_audiences" value="family" checked class="rounded border-line-strong" /> 家庭共享 (family)</label>
          <label class="inline-flex cursor-pointer items-center gap-1.5"><input type="checkbox" name="allowed_audiences" value="workspace" class="rounded border-line-strong" /> 工作区 (workspace)</label>
        </div>
      </div>
      <div>
        <label class="mb-1 block text-xs font-medium text-ink-secondary">工作区白名单</label>
        <select name="workspace_whitelist" class="${SELECT_MD}">
          <option value="">继承成员全部工作区</option>
          ${knownWorkspaces
            .map((ws) => `<option value="${escapeHtml(ws)}">仅限 ${escapeHtml(ws)}</option>`)
            .join('')}
        </select>
      </div>
      <div>
        <label class="mb-1 block text-xs font-medium text-ink-secondary">限流 (RPM) / 日写配额</label>
        <div class="flex gap-2">
          <input name="rate_limit_rpm" type="number" value="60" min="1" max="600" class="${INPUT} tabular-nums" />
          <input name="daily_write_quota" type="number" value="300" min="1" max="10000" class="${INPUT} tabular-nums" />
        </div>
      </div>
      <div class="flex justify-end gap-2 border-t border-line-subtle pt-4 sm:col-span-2">
        <button type="button" onclick="closePanel('new-cred-box')" class="${BTN_GHOST}">取消</button>
        <button type="submit" class="${BTN_DARK}">生成 Token</button>
      </div>
    </form>
  </div>`;

  const newUserFormHtml = `<form method="post" action="/users?tab=access" class="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
    <div>
      <label class="mb-1 block text-xs font-medium text-ink-secondary">User ID *</label>
      <input name="user_id" placeholder="u_member_01" required class="${INPUT}" />
    </div>
    <div>
      <label class="mb-1 block text-xs font-medium text-ink-secondary">显示名 *</label>
      <input name="display_name" placeholder="另一半" required class="${INPUT}" />
    </div>
    <div>
      <label class="mb-1 block text-xs font-medium text-ink-secondary">角色</label>
      <select name="role" class="${SELECT_MD}">
        <option value="member">家庭成员 (member)</option>
        <option value="admin">管理员 (admin)</option>
      </select>
    </div>
    <div>
      <label class="mb-1 block text-xs font-medium text-ink-secondary">L2 裁决人</label>
      <select name="l2_arbiter_user_id" class="${SELECT_MD}">
        ${vm.users.map((u) => `<option value="${escapeHtml(u.user_id)}">${escapeHtml(u.display_name)} (${escapeHtml(u.user_id)})</option>`).join('')}
      </select>
    </div>
    <div class="sm:col-span-2">
      <label class="mb-1 block text-xs font-medium text-ink-secondary">允许工作区（逗号分隔，留空则无工作区权限）</label>
      <input name="allowed_workspaces" placeholder="留空或填写 coding" class="${INPUT}" />
    </div>
    <div class="sm:col-span-2">
      <label class="mb-1 block text-xs font-medium text-ink-secondary">Web 管理台开通策略（仅新建普通成员生效）</label>
      <select name="open_web" class="${SELECT_MD}">
        <option value="true" selected>开通 Web 管理台并签发 24 小时一次性激活码</option>
        <option value="false">仅开通 MCP 权限（暂不开通 Web，后续可再签发激活码）</option>
      </select>
    </div>
    <div class="flex justify-end gap-2 border-t border-line-subtle pt-4 sm:col-span-2">
      <button type="button" onclick="closePanel('new-user-box')" class="${BTN_GHOST}">取消</button>
      <button type="submit" class="${BTN_DARK}">保存成员</button>
    </div>
  </form>`;

  return `<section class="panel fkb-panel-enter space-y-5 ${vm.activeTab === 'access' ? '' : 'hidden'}" data-panel="access">
    ${renderPageHeader({
      title: '成员与接入凭证',
      subtitle: '管理家庭成员权限与各 AI 客户端（agy、Codex、WorkBuddy、管家）的 Bearer Token。',
      actionsHtml: `
        <button type="button" onclick="openPanel('new-user-box')" class="${BTN_GHOST} py-2 text-xs sm:text-sm">${ICON.plus}<span>添加成员</span></button>
        <button type="button" onclick="openPanel('new-cred-box')" class="${BTN_DARK} py-2 text-xs sm:text-sm">${ICON.plus}<span>签发新凭证</span></button>
      `,
    })}

    <div class="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
      ${renderKpiCard({
        label: '活跃客户端凭证',
        value: activeCreds.length,
        subtext: `共 ${vm.credentials.length} 张凭证`,
        iconHtml: ICON.key,
        iconToneCls: 'fkb-badge-ok',
      })}
      ${renderKpiCard({
        label: '管家整理凭证',
        value: stewardCredsCount,
        subtext: 'can_curate=true 受限整理权',
        iconHtml: ICON.sliders,
        iconToneCls: 'fkb-badge-vault',
      })}
      ${renderKpiCard({
        label: '活跃家庭成员',
        value: activeUsersCount,
        subtext: `共 ${vm.users.length} 位注册成员`,
        iconHtml: ICON.users,
        iconToneCls: 'fkb-badge-brand',
      })}
      ${renderKpiCard({
        label: '已吊销凭证',
        value: revokedCredsCount,
        subtext: '立即失效且不可复用',
        iconHtml: ICON.shield,
        iconToneCls: revokedCredsCount > 0 ? 'fkb-badge-danger' : 'fkb-badge-neutral',
      })}
    </div>

    <div class="grid grid-cols-1 items-start gap-5 2xl:grid-cols-12">
      <div class="${CARD} overflow-hidden 2xl:col-span-7">
        <div class="flex items-center justify-between gap-3 border-b border-line-subtle px-5 py-4">
          <div>
            <h2 class="text-sm font-semibold text-ink">客户端凭证（${vm.credentials.length}）</h2>
            <p class="mt-0.5 text-xs text-ink-muted">可为不同终端收窄空间与工作区权限，支持随时吊销或轮换。</p>
          </div>
          <button type="button" onclick="openPanel('new-cred-box')" class="${BTN_GHOST} h-8 px-2.5 py-0 text-xs">${ICON.plus}<span>签发</span></button>
        </div>

        <div class="overflow-x-auto">
          <table class="w-full border-collapse text-left text-sm">
            <thead>
              <tr class="border-b border-line-subtle bg-surface-subtle/65 text-xs text-ink-muted">
                <th class="px-5 py-2.5 font-medium">客户端</th>
                <th class="px-4 py-2.5 font-medium">允许空间与工作区</th>
                <th class="px-4 py-2.5 font-medium">配额</th>
                <th class="px-4 py-2.5 font-medium">状态</th>
                <th class="px-5 py-2.5 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody id="credentials-tbody" class="divide-y divide-line-subtle">
              ${vm.credentials
                .map((cr) => {
                  const auds = parseJsonArray(cr.allowed_audiences_json);
                  const wsList = cr.workspace_whitelist_json
                    ? parseJsonArray(cr.workspace_whitelist_json)
                    : null;
                  return `<tr class="hover:bg-surface-subtle/50">
                    <td class="px-5 py-3.5">
                      <div class="flex items-center gap-2">
                        <span class="font-medium text-ink">${escapeHtml(cr.label)}</span>
                        ${cr.can_curate ? `<span class="${PILL} fkb-badge-vault">管家</span>` : ''}
                      </div>
                      <div class="mt-0.5 font-mono text-xs text-ink-muted">${escapeHtml(cr.client_id)} · ${escapeHtml(cr.user_id)}</div>
                    </td>
                    <td class="px-4 py-3.5">
                      <div class="flex flex-wrap items-center gap-1">
                        ${auds.map((a) => `<span class="${PILL} ${a === 'private' ? 'fkb-badge-vault' : 'fkb-badge-neutral'}">${escapeHtml(audienceLabel(a))}</span>`).join('')}
                        ${
                          wsList === null
                            ? `<span class="text-[11px] text-ink-muted">· 继承工作区</span>`
                            : wsList.length === 0
                              ? `<span class="text-[11px] text-ink-muted">· 无工作区</span>`
                              : wsList.map((w) => `<span class="${PILL} fkb-badge-brand">仅 ${escapeHtml(w)}</span>`).join('')
                        }
                      </div>
                    </td>
                    <td class="px-4 py-3.5 font-mono text-xs text-ink-secondary whitespace-nowrap tabular-nums">${cr.rate_limit_rpm}/分 · ${cr.daily_write_quota}/日</td>
                    <td class="px-4 py-3.5 whitespace-nowrap">
                      ${
                        cr.revoked_at
                          ? `<span class="${PILL} fkb-badge-danger">已吊销</span>`
                          : `<span class="${PILL} fkb-badge-ok"><span class="h-1.5 w-1.5 rounded-full bg-ok-dot"></span>活跃</span>`
                      }
                    </td>
                    <td class="px-5 py-3.5 text-right whitespace-nowrap">
                      <div class="inline-flex items-center gap-1.5">
                        ${
                          !cr.revoked_at
                            ? `<form method="post" action="/credentials/${encodeURIComponent(cr.client_id)}/revoke?tab=access" onsubmit="return confirm('确认立即吊销凭证 ${escapeHtml(cr.client_id)}？')"><button type="submit" class="${BTN_SOFT_DANGER} h-7 px-2.5 py-0 text-xs">吊销</button></form>`
                            : ''
                        }
                        <form method="post" action="/credentials/${encodeURIComponent(cr.client_id)}/rotate?tab=access" onsubmit="return confirm('轮换将使旧 Token 立即失效并签发新 Token，确认继续？')"><button type="submit" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">轮换</button></form>
                      </div>
                    </td>
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table>
        </div>
        ${vm.credentials.length > 0 ? renderPaginationBar({ key: 'credentials', defaultSize: 5, sizeOptions: [5, 10, 20] }) : ''}
      </div>

      <div class="${CARD} overflow-hidden 2xl:col-span-5">
        <div class="flex items-center justify-between gap-3 border-b border-line-subtle px-5 py-4">
          <div>
            <h2 class="text-sm font-semibold text-ink">家庭成员（${vm.users.length}）</h2>
            <p class="mt-0.5 text-xs text-ink-muted">独立个人私有空间与 L2 裁决归属。</p>
          </div>
          <button type="button" onclick="openPanel('new-user-box')" class="${BTN_GHOST} h-8 px-2.5 py-0 text-xs">${ICON.plus}<span>添加</span></button>
        </div>

        <div class="overflow-x-auto">
          <table class="w-full border-collapse text-left text-sm">
            <thead>
              <tr class="border-b border-line-subtle bg-surface-subtle/65 text-xs text-ink-muted">
                <th class="px-5 py-2.5 font-medium">成员</th>
                <th class="px-4 py-2.5 font-medium">角色</th>
                <th class="px-4 py-2.5 font-medium">工作区</th>
                <th class="px-4 py-2.5 font-medium">激活与 MFA</th>
                <th class="px-4 py-2.5 font-medium">状态</th>
                <th class="px-5 py-2.5 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody id="users-tbody" class="divide-y divide-line-subtle">
              ${vm.users
                .map((u) => {
                  const ws = parseJsonArray(u.allowed_workspaces_json);
                  const webStateLabel =
                    u.web_state === 'ACTIVE'
                      ? '已激活'
                      : u.web_state === 'PENDING_MFA_BIND'
                        ? '待绑定'
                        : u.web_state === 'PENDING_ACTIVATION'
                          ? '待激活'
                          : u.web_state === 'DR_UNVERIFIED'
                            ? '待恢复核实'
                            : '未开通';
                  const hasMfa = Boolean(u.totp_secret_enc && u.totp_confirmed_at);
                  return `<tr class="hover:bg-surface-subtle/50">
                    <td class="px-5 py-3.5">
                      <div class="flex items-center gap-2.5">
                        ${renderAvatarMonogram(u.display_name, u.user_id, 'h-7 w-7 text-[11px]')}
                        <div class="min-w-0">
                          <div class="truncate font-medium text-ink">${escapeHtml(u.display_name)}</div>
                          <div class="truncate font-mono text-[11px] text-ink-muted">${escapeHtml(u.user_id)} · 裁决 ${escapeHtml(u.l2_arbiter_user_id)}</div>
                        </div>
                      </div>
                    </td>
                    <td class="px-4 py-3.5 whitespace-nowrap"><span class="${PILL} ${u.role === 'admin' ? 'bg-brand text-brand-fg' : 'fkb-badge-neutral'}">${u.role === 'admin' ? '管理员' : '家庭成员'}</span></td>
                    <td class="px-4 py-3.5">
                      ${
                        ws.length === 0
                          ? `<span class="text-xs text-ink-muted">无</span>`
                          : `<div class="flex flex-wrap gap-1">${ws.map((w) => `<span class="${PILL} fkb-badge-brand">${escapeHtml(w)}</span>`).join('')}</div>`
                      }
                    </td>
                    <td class="px-4 py-3.5 whitespace-nowrap">
                      <div class="flex flex-wrap items-center gap-1">
                        <span class="${PILL} ${u.web_state === 'ACTIVE' ? 'fkb-badge-ok' : 'fkb-badge-warn'}">${webStateLabel}</span>
                        <span class="${PILL} ${hasMfa ? 'fkb-badge-brand' : 'fkb-badge-neutral'}">${hasMfa ? '已绑 MFA' : '未绑 MFA'}</span>
                      </div>
                    </td>
                    <td class="px-4 py-3.5 whitespace-nowrap"><span class="${PILL} ${u.status === 'ACTIVE' ? 'fkb-badge-ok' : 'fkb-badge-danger'}">${u.status === 'ACTIVE' ? '正常' : '已停用'}</span></td>
                    <td class="px-5 py-3.5 text-right whitespace-nowrap">
                      <div class="inline-flex flex-wrap items-center justify-end gap-1.5">
                        ${
                          u.role === 'member' && u.status === 'ACTIVE'
                            ? u.web_state === 'ACTIVE'
                              ? `<form method="post" action="/users/${encodeURIComponent(u.user_id)}/reset-code?tab=access" class="inline">
                                  <button type="submit" class="${BTN_GHOST} h-7 px-2 py-0 text-xs">签发重置码</button>
                                </form>`
                              : u.web_state === 'DR_UNVERIFIED'
                                ? `<span class="text-[11px] text-warn">需 CLI 离线核实后赴 /recover 重验</span>`
                                : `<form method="post" action="/users/${encodeURIComponent(u.user_id)}/activation-code?tab=access" class="inline">
                                    <button type="submit" class="${BTN_GHOST} h-7 px-2 py-0 text-xs">${u.web_state === 'UNPROVISIONED' ? '开通并签发激活码' : '重发激活码'}</button>
                                  </form>`
                            : `<span class="text-[11px] text-ink-muted">${u.role === 'admin' ? 'CLI 维护' : ''}</span>`
                        }
                        <form method="post" action="/users/${encodeURIComponent(u.user_id)}/status?tab=access" class="inline">
                          <input type="hidden" name="status" value="${u.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE'}" />
                          <button type="submit" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">${u.status === 'ACTIVE' ? '停用' : '启用'}</button>
                        </form>
                      </div>
                    </td>
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table>
        </div>
        ${vm.users.length > 0 ? renderPaginationBar({ key: 'users', defaultSize: 5, sizeOptions: [5, 10, 20] }) : ''}
      </div>
    </div>

    ${renderModalShell({
      id: 'new-cred-box',
      title: '签发新客户端凭证',
      subtitle: 'Bearer Token 仅在签发时展示一次，请生成后立即复制保存。',
      maxWidthCls: 'max-w-2xl',
      bodyHtml: newCredFormHtml,
    })}

    ${renderModalShell({
      id: 'new-user-box',
      title: '添加家庭成员',
      subtitle: '每位成员拥有独立的个人私有空间，可指定 L2 裁决归属与工作区权限。',
      maxWidthCls: 'max-w-xl',
      bodyHtml: newUserFormHtml,
    })}
  </section>`;
}
