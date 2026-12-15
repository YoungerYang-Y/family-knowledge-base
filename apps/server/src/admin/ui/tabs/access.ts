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
  renderPaginationBar,
} from '../tokens.js';

/** 渲染「成员与接入凭证」页签 */
export function renderAccessTab(vm: AdminDashboardViewModel): string {
  const knownWorkspaces = Array.from(
    new Set([
      'coding',
      ...vm.users.flatMap((u) => parseJsonArray(u.allowed_workspaces_json)),
    ]),
  ).sort();

  return `<section class="panel space-y-6 ${vm.activeTab === 'access' ? '' : 'hidden'}" data-panel="access">
    <header>
      <h1 class="text-xl font-semibold tracking-tight text-slate-900">成员与接入凭证</h1>
      <p class="mt-1 text-sm text-slate-500">管理家庭成员权限与各 AI 客户端（agy、Codex、WorkBuddy、管家）的 Bearer Token。</p>
    </header>

    <div class="${CARD} overflow-hidden">
      <div class="flex items-center justify-between border-b border-slate-100 px-5 py-4">
        <div>
          <h2 class="text-sm font-semibold text-slate-900">客户端凭证（${vm.credentials.length}）</h2>
          <p class="mt-0.5 text-xs text-slate-400">可为不同终端收窄空间与工作区权限，支持随时吊销或轮换。</p>
        </div>
        <button type="button" onclick="togglePanel('new-cred-box')" class="${BTN_DARK} py-1.5 text-xs">${ICON.plus} 签发新凭证</button>
      </div>

      <div id="new-cred-box" class="hidden border-b border-slate-100 bg-slate-50/70 p-5">
        <div class="mb-4 flex flex-wrap items-center gap-2">
          <span class="text-xs font-medium text-slate-500">快捷模板：</span>
          <button type="button" onclick="applyCredPreset('daily')" class="${BTN_GHOST} py-1 text-xs">日常全能 (agy)</button>
          <button type="button" onclick="applyCredPreset('coding')" class="${BTN_GHOST} py-1 text-xs">编码收窄 (Codex)</button>
          <button type="button" onclick="applyCredPreset('member')" class="${BTN_GHOST} py-1 text-xs">家庭成员 (WorkBuddy)</button>
          <button type="button" onclick="applyCredPreset('steward')" class="${BTN_GHOST} py-1 text-xs">云端管家 (Muse)</button>
        </div>
        <form id="new-cred-form" method="post" action="/credentials?tab=access" class="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label class="mb-1 block text-xs font-medium text-slate-600">Client ID</label>
            <input name="client_id" placeholder="如 c_admin_coding" required pattern="[A-Za-z0-9_-]{3,48}" title="3-48位字母、数字、下划线或短横线" class="${INPUT}" />
          </div>
          <div>
            <label class="mb-1 block text-xs font-medium text-slate-600">绑定成员</label>
            <select name="user_id" required class="${INPUT}">
              ${vm.users
                .map(
                  (u) =>
                    `<option value="${escapeHtml(u.user_id)}">${escapeHtml(u.display_name)} (${escapeHtml(u.user_id)})</option>`,
                )
                .join('')}
            </select>
          </div>
          <div>
            <label class="mb-1 block text-xs font-medium text-slate-600">客户端名称</label>
            <input name="label" placeholder="如 Codex Coding" required class="${INPUT}" />
          </div>
          <div>
            <label class="mb-1 block text-xs font-medium text-slate-600">管家权限</label>
            <select name="can_curate" class="${INPUT}">
              <option value="false">否（普通客户端）</option>
              <option value="true">是（允许整理 can_curate）</option>
            </select>
          </div>
          <div class="sm:col-span-2">
            <label class="mb-1.5 block text-xs font-medium text-slate-600">允许访问的空间（至少选一项）</label>
            <div class="flex flex-wrap gap-3 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-700">
              <label class="inline-flex cursor-pointer items-center gap-1.5"><input type="checkbox" name="allowed_audiences" value="private" checked class="rounded border-slate-300" /> 个人私有 (private)</label>
              <label class="inline-flex cursor-pointer items-center gap-1.5"><input type="checkbox" name="allowed_audiences" value="family" checked class="rounded border-slate-300" /> 家庭共享 (family)</label>
              <label class="inline-flex cursor-pointer items-center gap-1.5"><input type="checkbox" name="allowed_audiences" value="workspace" class="rounded border-slate-300" /> 工作区 (workspace)</label>
            </div>
          </div>
          <div>
            <label class="mb-1 block text-xs font-medium text-slate-600">工作区白名单</label>
            <select name="workspace_whitelist" class="${INPUT}">
              <option value="">继承成员全部工作区</option>
              ${knownWorkspaces
                .map((ws) => `<option value="${escapeHtml(ws)}">仅限 ${escapeHtml(ws)}</option>`)
                .join('')}
            </select>
          </div>
          <div>
            <label class="mb-1 block text-xs font-medium text-slate-600">限流 (RPM) / 日写配额</label>
            <div class="flex gap-2">
              <input name="rate_limit_rpm" type="number" value="60" min="1" max="600" class="${INPUT}" />
              <input name="daily_write_quota" type="number" value="300" min="1" max="10000" class="${INPUT}" />
            </div>
          </div>
          <div class="flex justify-end gap-2 sm:col-span-2 lg:col-span-4">
            <button type="button" onclick="togglePanel('new-cred-box')" class="${BTN_GHOST}">取消</button>
            <button type="submit" class="${BTN_DARK}">生成 Token</button>
          </div>
        </form>
      </div>

      <div class="overflow-x-auto">
        <table class="w-full border-collapse text-left text-sm">
          <thead>
            <tr class="border-b border-slate-100 text-xs text-slate-400">
              <th class="px-5 py-3 font-medium">客户端</th>
              <th class="px-4 py-3 font-medium">允许空间与工作区</th>
              <th class="px-4 py-3 font-medium">配额</th>
              <th class="px-4 py-3 font-medium">状态</th>
              <th class="px-5 py-3 text-right font-medium">操作</th>
            </tr>
          </thead>
          <tbody id="credentials-tbody" class="divide-y divide-slate-100">
            ${vm.credentials
              .map((cr) => {
                const auds = parseJsonArray(cr.allowed_audiences_json);
                const wsList = cr.workspace_whitelist_json
                  ? parseJsonArray(cr.workspace_whitelist_json)
                  : null;
                return `<tr class="hover:bg-slate-50/50">
                  <td class="px-5 py-3.5">
                    <div class="flex items-center gap-2">
                      <span class="font-medium text-slate-900">${escapeHtml(cr.label)}</span>
                      ${cr.can_curate ? `<span class="${PILL} bg-violet-50 text-violet-700">管家</span>` : ''}
                    </div>
                    <div class="mt-0.5 font-mono text-xs text-slate-400">${escapeHtml(cr.client_id)} · ${escapeHtml(cr.user_id)}</div>
                  </td>
                  <td class="px-4 py-3.5">
                    <div class="flex flex-wrap items-center gap-1">
                      ${auds.map((a) => `<span class="${PILL} bg-slate-100 text-slate-700">${escapeHtml(audienceLabel(a))}</span>`).join('')}
                      ${
                        wsList === null
                          ? `<span class="text-[11px] text-slate-400">· 继承工作区</span>`
                          : wsList.length === 0
                            ? `<span class="text-[11px] text-slate-400">· 无工作区</span>`
                            : wsList.map((w) => `<span class="${PILL} bg-emerald-50 text-emerald-700">仅 ${escapeHtml(w)}</span>`).join('')
                      }
                    </div>
                  </td>
                  <td class="px-4 py-3.5 font-mono text-xs text-slate-500 whitespace-nowrap">${cr.rate_limit_rpm}/分 · ${cr.daily_write_quota}/日</td>
                  <td class="px-4 py-3.5 whitespace-nowrap">
                    ${
                      cr.revoked_at
                        ? `<span class="${PILL} bg-rose-50 text-rose-700">已吊销</span>`
                        : `<span class="${PILL} bg-emerald-50 text-emerald-700"><span class="h-1.5 w-1.5 rounded-full bg-emerald-500"></span>活跃</span>`
                    }
                  </td>
                  <td class="px-5 py-3.5 text-right whitespace-nowrap">
                    <div class="inline-flex items-center gap-1.5">
                      ${
                        !cr.revoked_at
                          ? `<form method="post" action="/credentials/${encodeURIComponent(cr.client_id)}/revoke?tab=access" onsubmit="return confirm('确认立即吊销凭证 ${escapeHtml(cr.client_id)}？')"><button type="submit" class="${BTN_SOFT_DANGER} py-1 text-xs">吊销</button></form>`
                          : ''
                      }
                      <form method="post" action="/credentials/${encodeURIComponent(cr.client_id)}/rotate?tab=access" onsubmit="return confirm('轮换将使旧 Token 立即失效并签发新 Token，确认继续？')"><button type="submit" class="${BTN_GHOST} py-1 text-xs">轮换</button></form>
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
      <div class="flex items-center justify-between border-b border-slate-100 px-5 py-4">
        <h2 class="text-sm font-semibold text-slate-900">家庭成员（${vm.users.length}）</h2>
        <button type="button" onclick="togglePanel('new-user-box')" class="${BTN_GHOST} py-1.5 text-xs">${ICON.plus} 添加成员</button>
      </div>

      <div id="new-user-box" class="hidden border-b border-slate-100 bg-slate-50/70 p-5">
        <form method="post" action="/users?tab=access" class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-6">
          <div><label class="mb-1 block text-xs font-medium text-slate-600">User ID</label><input name="user_id" placeholder="u_member_01" required class="${INPUT}" /></div>
          <div><label class="mb-1 block text-xs font-medium text-slate-600">显示名</label><input name="display_name" placeholder="另一半" required class="${INPUT}" /></div>
          <div><label class="mb-1 block text-xs font-medium text-slate-600">角色</label><select name="role" class="${INPUT}"><option value="member">家庭成员 (member)</option><option value="admin">管理员 (admin)</option></select></div>
          <div><label class="mb-1 block text-xs font-medium text-slate-600">工作区</label><input name="allowed_workspaces" placeholder="留空或 coding" class="${INPUT}" /></div>
          <div><label class="mb-1 block text-xs font-medium text-slate-600">L2 裁决人</label><select name="l2_arbiter_user_id" class="${INPUT}">${vm.users.map((u) => `<option value="${escapeHtml(u.user_id)}">${escapeHtml(u.display_name)} (${escapeHtml(u.user_id)})</option>`).join('')}</select></div>
          <div class="flex items-end gap-2"><button type="submit" class="${BTN_DARK} flex-1">保存</button></div>
        </form>
      </div>

      <div class="overflow-x-auto">
        <table class="w-full border-collapse text-left text-sm">
          <thead>
            <tr class="border-b border-slate-100 text-xs text-slate-400">
              <th class="px-5 py-3 font-medium">成员</th>
              <th class="px-4 py-3 font-medium">角色</th>
              <th class="px-4 py-3 font-medium">工作区权限</th>
              <th class="px-4 py-3 font-medium">状态</th>
              <th class="px-5 py-3 text-right font-medium">操作</th>
            </tr>
          </thead>
          <tbody id="users-tbody" class="divide-y divide-slate-100">
            ${vm.users
              .map((u) => {
                const ws = parseJsonArray(u.allowed_workspaces_json);
                return `<tr class="hover:bg-slate-50/50">
                  <td class="px-5 py-3.5">
                    <div class="font-medium text-slate-900">${escapeHtml(u.display_name)}</div>
                    <div class="font-mono text-xs text-slate-400">${escapeHtml(u.user_id)} · 裁决人 ${escapeHtml(u.l2_arbiter_user_id)}</div>
                  </td>
                  <td class="px-4 py-3.5"><span class="${PILL} ${u.role === 'admin' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700'}">${u.role === 'admin' ? '管理员' : '家庭成员'}</span></td>
                  <td class="px-4 py-3.5">
                    ${
                      ws.length === 0
                        ? `<span class="text-xs text-slate-400">无工作区</span>`
                        : `<div class="flex flex-wrap gap-1">${ws.map((w) => `<span class="${PILL} bg-emerald-50 text-emerald-700">${escapeHtml(w)}</span>`).join('')}</div>`
                    }
                  </td>
                  <td class="px-4 py-3.5"><span class="${PILL} ${u.status === 'ACTIVE' ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}">${u.status === 'ACTIVE' ? '正常' : '已停用'}</span></td>
                  <td class="px-5 py-3.5 text-right">
                    <form method="post" action="/users/${encodeURIComponent(u.user_id)}/status?tab=access" class="inline">
                      <input type="hidden" name="status" value="${u.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE'}" />
                      <button type="submit" class="${BTN_GHOST} py-1 text-xs">${u.status === 'ACTIVE' ? '停用' : '启用'}</button>
                    </form>
                  </td>
                </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>
      ${vm.users.length > 0 ? renderPaginationBar({ key: 'users', defaultSize: 5, sizeOptions: [5, 10, 20] }) : ''}
    </div>
  </section>`;
}
