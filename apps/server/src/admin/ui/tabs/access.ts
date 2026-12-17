import { isEffectiveAdminRow } from '@fkb/storage';
import { escapeHtml, parseJsonArray } from '../../helpers.js';
import type { AdminDashboardViewModel } from '../../types.js';
import {
  audienceLabel,
  BTN_DARK,
  BTN_GHOST,
  BTN_SOFT_DANGER,
  CARD,
  ICON,
  PILL,
  renderAvatarMonogram,
  renderKpiCard,
  renderModalShell,
  renderPageHeader,
  renderPaginationBar,
  SELECT_MD,
} from '../tokens.js';
import {
  renderBrokenArbiterBannerHtml,
  renderNewCredentialFormHtml,
  renderNewUserFormHtml,
} from './access-modals.js';

/** 渲染「成员与接入凭证」页签 */
export function renderAccessTab(vm: AdminDashboardViewModel): string {
  const knownWorkspaces = Array.from(
    new Set([
      'coding',
      ...vm.users.flatMap((u) => parseJsonArray(u.allowed_workspaces_json)),
    ]),
  ).sort();

  const userById = new Map(vm.users.map((u) => [u.user_id, u]));
  const effectiveAdmins = vm.users.filter(isEffectiveAdminRow);

  const activeCreds = vm.credentials.filter((c) => !c.revoked_at);
  const stewardCredsCount = activeCreds.filter(
    (c) => Boolean(c.can_curate) || Boolean(c.can_arbitrate),
  ).length;
  const revokedCredsCount = vm.credentials.length - activeCreds.length;
  const activeUsersCount = vm.users.filter((u) => u.status === 'ACTIVE').length;

  const newCredFormHtml = renderNewCredentialFormHtml(vm.users, knownWorkspaces);
  const newUserFormHtml = renderNewUserFormHtml(vm.users);
  const brokenBannerHtml = renderBrokenArbiterBannerHtml(vm.brokenArbiterBindings, vm.users);

  return `<section class="panel fkb-panel-enter space-y-6 ${vm.activeTab === 'access' ? '' : 'hidden'}" data-panel="access">
    ${renderPageHeader({
      title: '成员与接入凭证',
      subtitle: '管理家庭成员权限、L2 裁决交接与各 AI 客户端的三布尔位能力开关（不轮换密钥热编辑）。',
      actionsHtml: `
        <button type="button" onclick="openPanel('new-user-box')" class="${BTN_GHOST} py-2 text-xs sm:text-sm">${ICON.plus}<span>添加成员</span></button>
        <button type="button" onclick="openPanel('new-cred-box')" class="${BTN_DARK} py-2 text-xs sm:text-sm">${ICON.plus}<span>签发新凭证</span></button>
      `,
    })}

    ${brokenBannerHtml}

    <div class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
      ${renderKpiCard({
        label: '活跃客户端凭证',
        value: activeCreds.length,
        subtext: `共 ${vm.credentials.length} 张凭证`,
        iconHtml: ICON.key,
        iconToneCls: 'fkb-badge-ok',
      })}
      ${renderKpiCard({
        label: '管家/审批凭证',
        value: stewardCredsCount,
        subtext: '具备整理或审批能力位',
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

    <div class="space-y-6">
      <div class="${CARD} overflow-hidden">
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle px-5 py-4">
          <div>
            <h2 class="text-sm font-semibold text-ink">客户端凭证（${vm.credentials.length}）</h2>
            <p class="mt-0.5 text-xs text-ink-muted">可热编辑三项能力开关而不轮换 Token；审批与常驻 L2 读仅限管理员账号。</p>
          </div>
          <button type="button" onclick="openPanel('new-cred-box')" class="${BTN_GHOST} h-8 px-3 py-0 text-xs">${ICON.plus}<span>签发凭证</span></button>
        </div>

        <div class="overflow-x-auto">
          <table class="w-full border-collapse text-left text-sm">
            <thead>
              <tr class="border-b border-line-subtle bg-surface-subtle/65 text-xs text-ink-muted">
                <th class="px-5 py-3 font-medium">客户端与归属</th>
                <th class="px-4 py-3 font-medium">访问范围</th>
                <th class="px-4 py-3 font-medium">治理能力（热编辑）</th>
                <th class="px-4 py-3 font-medium">状态与配额</th>
                <th class="px-5 py-3 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody id="credentials-tbody" class="divide-y divide-line-subtle">
              ${vm.credentials
                .map((cr) => {
                  const auds = parseJsonArray(cr.allowed_audiences_json);
                  const wsList = cr.workspace_whitelist_json
                    ? parseJsonArray(cr.workspace_whitelist_json)
                    : null;
                  const owner = userById.get(cr.user_id);
                  const isOwnerAdmin = owner?.role === 'admin';
                  const isRevoked = Boolean(cr.revoked_at);
                  const permForm = !isRevoked
                    ? `<form method="post" action="/credentials/${encodeURIComponent(cr.client_id)}/permissions?tab=access" class="inline-flex flex-wrap items-center gap-2.5 rounded-lg border border-line-subtle bg-surface-subtle/70 px-2.5 py-1.5 text-xs text-ink-secondary">
                        <label class="inline-flex cursor-pointer items-center gap-1">
                          <input type="hidden" name="can_curate" value="0" />
                          <input type="checkbox" name="can_curate" value="1" ${cr.can_curate ? 'checked' : ''} class="rounded border-line-strong" />整理
                        </label>
                        <label class="inline-flex cursor-pointer items-center gap-1 ${isOwnerAdmin ? '' : 'opacity-50'}" title="${isOwnerAdmin ? '审批队列与票据裁决权' : '仅管理员账号可开启'}">
                          <input type="hidden" name="can_arbitrate" value="0" />
                          <input type="checkbox" name="can_arbitrate" value="1" ${cr.can_arbitrate ? 'checked' : ''} ${isOwnerAdmin ? '' : 'disabled'} class="rounded border-line-strong" />审批
                        </label>
                        <label class="inline-flex cursor-pointer items-center gap-1 ${isOwnerAdmin ? '' : 'opacity-50'}" title="${isOwnerAdmin ? '解锁态常驻 L2 明文读取权' : '仅管理员账号可开启'}">
                          <input type="hidden" name="can_read_l2" value="0" />
                          <input type="checkbox" name="can_read_l2" value="1" ${cr.can_read_l2 ? 'checked' : ''} ${isOwnerAdmin ? '' : 'disabled'} class="rounded border-line-strong" />常驻L2
                        </label>
                        <button type="submit" class="${BTN_GHOST} h-6 px-2 py-0 text-[11px]">保存</button>
                      </form>`
                    : '<span class="text-xs text-ink-muted">凭证已失效</span>';
                  return `<tr class="hover:bg-surface-subtle/50">
                    <td class="px-5 py-3.5 align-top">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span class="font-medium text-ink">${escapeHtml(cr.label)}</span>
                        ${cr.can_curate ? `<span class="${PILL} fkb-badge-vault">整理</span>` : ''}
                        ${cr.can_arbitrate ? `<span class="${PILL} fkb-badge-brand">审批</span>` : ''}
                        ${cr.can_read_l2 ? `<span class="${PILL} fkb-badge-warn">L2常驻</span>` : ''}
                      </div>
                      <div class="mt-1 font-mono text-xs text-ink-muted">${escapeHtml(cr.client_id)} · ${escapeHtml(cr.user_id)}</div>
                    </td>
                    <td class="px-4 py-3.5 align-top">
                      <div class="flex flex-wrap items-center gap-1.5">
                        ${auds.map((a) => `<span class="${PILL} ${a === 'private' ? 'fkb-badge-vault' : 'fkb-badge-neutral'}">${escapeHtml(audienceLabel(a))}</span>`).join('')}
                        ${
                          wsList === null
                            ? `<span class="text-xs text-ink-muted">· 继承工作区</span>`
                            : wsList.length === 0
                              ? `<span class="text-xs text-ink-muted">· 无工作区</span>`
                              : wsList.map((w) => `<span class="${PILL} fkb-badge-brand">仅 ${escapeHtml(w)}</span>`).join('')
                        }
                      </div>
                    </td>
                    <td class="px-4 py-3.5 align-top">${permForm}</td>
                    <td class="px-4 py-3.5 align-top whitespace-nowrap">
                      <div class="flex flex-col items-start gap-1">
                        ${
                          isRevoked
                            ? `<span class="${PILL} fkb-badge-danger">已吊销</span>`
                            : `<span class="${PILL} fkb-badge-ok"><span class="h-1.5 w-1.5 rounded-full bg-ok-dot"></span>活跃</span>`
                        }
                        <span class="font-mono text-xs text-ink-muted tabular-nums">${cr.rate_limit_rpm}/分 · ${cr.daily_write_quota}/日</span>
                      </div>
                    </td>
                    <td class="px-5 py-3.5 text-right align-top whitespace-nowrap">
                      <div class="inline-flex items-center gap-1.5">
                        ${
                          !isRevoked
                            ? `<form method="post" action="/credentials/${encodeURIComponent(cr.client_id)}/revoke?tab=access" data-confirm="确认立即吊销凭证 ${escapeHtml(cr.client_id)}？" onsubmit="return confirm(this.dataset.confirm)"><button type="submit" class="${BTN_SOFT_DANGER} h-7 px-2.5 py-0 text-xs">吊销</button></form>`
                            : ''
                        }
                        <form method="post" action="/credentials/${encodeURIComponent(cr.client_id)}/rotate?tab=access" data-confirm="轮换将使旧 Token 立即失效并签发新 Token，确认继续？" onsubmit="return confirm(this.dataset.confirm)"><button type="submit" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">轮换</button></form>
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

      <div class="${CARD} overflow-hidden">
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle px-5 py-4">
          <div>
            <h2 class="text-sm font-semibold text-ink">家庭成员（${vm.users.length}）</h2>
            <p class="mt-0.5 text-xs text-ink-muted">独立个人私有空间与 L2 裁决归属。</p>
          </div>
          <button type="button" onclick="openPanel('new-user-box')" class="${BTN_GHOST} h-8 px-3 py-0 text-xs">${ICON.plus}<span>添加成员</span></button>
        </div>

        <div class="overflow-x-auto">
          <table class="w-full border-collapse text-left text-sm">
            <thead>
              <tr class="border-b border-line-subtle bg-surface-subtle/65 text-xs text-ink-muted">
                <th class="px-5 py-3 font-medium">成员</th>
                <th class="px-4 py-3 font-medium">角色</th>
                <th class="px-4 py-3 font-medium">工作区</th>
                <th class="px-4 py-3 font-medium">激活与 MFA</th>
                <th class="px-4 py-3 font-medium">状态</th>
                <th class="px-5 py-3 text-right font-medium">操作</th>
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
                  const otherAdmins = effectiveAdmins.filter((a) => a.user_id !== u.user_id);
                  const handoverSelect =
                    u.role === 'admin' && u.status === 'ACTIVE' && otherAdmins.length > 0
                      ? `<select name="replacement_arbiter_user_id" title="停用管理员时指定接任 L2 裁决人" class="${SELECT_MD} h-7 max-w-28 py-0 text-[11px]"><option value="">接任裁决人</option>${otherAdmins.map((a) => `<option value="${escapeHtml(a.user_id)}">${escapeHtml(a.user_id)}</option>`).join('')}</select>`
                      : '';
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
                        <form method="post" action="/users/${encodeURIComponent(u.user_id)}/status?tab=access" class="inline-flex items-center gap-1">
                          <input type="hidden" name="status" value="${u.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE'}" />
                          ${handoverSelect}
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
