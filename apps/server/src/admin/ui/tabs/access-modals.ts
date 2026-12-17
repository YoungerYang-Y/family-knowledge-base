import { isEffectiveAdminRow, type BrokenArbiterBindingSummary, type UserRow } from '@fkb/storage';
import { escapeHtml } from '../../helpers.js';
import { BTN_DARK, BTN_GHOST, CARD, INPUT, SELECT_MD } from '../tokens.js';

/** 渲染「签发新凭证」表单（含三布尔位能力开关与 arbiter 预设） */
export function renderNewCredentialFormHtml(users: UserRow[], knownWorkspaces: string[]): string {
  return `<div class="space-y-4">
    <div class="flex flex-wrap items-center gap-2 rounded-xl border border-line-subtle bg-surface-subtle/75 px-3.5 py-2.5">
      <span class="text-xs font-medium text-ink-secondary">快捷模板：</span>
      <button type="button" onclick="applyCredPreset('daily')" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">日常全能 (agy)</button>
      <button type="button" onclick="applyCredPreset('coding')" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">编码收窄 (Codex)</button>
      <button type="button" onclick="applyCredPreset('member')" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">家庭成员 (WorkBuddy)</button>
      <button type="button" onclick="applyCredPreset('steward')" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">云端管家 (1/0/0)</button>
      <button type="button" onclick="applyCredPreset('arbiter')" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">主力大管家 (1/1/1)</button>
    </div>
    <form id="new-cred-form" method="post" action="/credentials?tab=access" class="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
      <div>
        <label class="mb-1 block text-xs font-medium text-ink-secondary">Client ID *</label>
        <input name="client_id" placeholder="如 c_admin_workbench" required pattern="[A-Za-z0-9_-]{3,48}" title="3-48位字母、数字、下划线或短横线" class="${INPUT}" />
      </div>
      <div>
        <label class="mb-1 block text-xs font-medium text-ink-secondary">绑定成员</label>
        <select name="user_id" required class="${SELECT_MD}">
          ${users
            .map(
              (u) =>
                `<option value="${escapeHtml(u.user_id)}" data-role="${escapeHtml(u.role)}">${escapeHtml(u.display_name)} (${escapeHtml(u.user_id)} · ${u.role === 'admin' ? '管理员' : '成员'})</option>`,
            )
            .join('')}
        </select>
      </div>
      <div>
        <label class="mb-1 block text-xs font-medium text-ink-secondary">客户端名称 *</label>
        <input name="label" placeholder="如 Antigravity 大管家" required class="${INPUT}" />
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
      <div class="sm:col-span-2">
        <label class="mb-1.5 block text-xs font-medium text-ink-secondary">能力开关（审批与常驻 L2 读取仅限管理员账号）</label>
        <div class="flex flex-wrap gap-4 rounded-lg border border-line bg-surface-subtle/60 px-3.5 py-2.5 text-xs text-ink">
          <label class="inline-flex cursor-pointer items-center gap-1.5">
            <input type="hidden" name="can_curate" value="0" />
            <input type="checkbox" name="can_curate" value="1" class="rounded border-line-strong" /> 整理 (can_curate)
          </label>
          <label class="inline-flex cursor-pointer items-center gap-1.5">
            <input type="hidden" name="can_arbitrate" value="0" />
            <input type="checkbox" name="can_arbitrate" value="1" class="rounded border-line-strong" /> 审批 (can_arbitrate · 仅管理员)
          </label>
          <label class="inline-flex cursor-pointer items-center gap-1.5">
            <input type="hidden" name="can_read_l2" value="0" />
            <input type="checkbox" name="can_read_l2" value="1" class="rounded border-line-strong" /> 常驻 L2 读 (can_read_l2 · 仅管理员)
          </label>
        </div>
      </div>
      <div class="sm:col-span-2">
        <label class="mb-1.5 block text-xs font-medium text-ink-secondary">允许访问的空间（至少选一项）</label>
        <div class="flex flex-wrap gap-4 rounded-lg border border-line bg-surface-subtle/60 px-3.5 py-2.5 text-xs text-ink">
          <label class="inline-flex cursor-pointer items-center gap-1.5"><input type="checkbox" name="allowed_audiences" value="private" checked class="rounded border-line-strong" /> 个人私有 (private)</label>
          <label class="inline-flex cursor-pointer items-center gap-1.5"><input type="checkbox" name="allowed_audiences" value="family" checked class="rounded border-line-strong" /> 家庭共享 (family)</label>
          <label class="inline-flex cursor-pointer items-center gap-1.5"><input type="checkbox" name="allowed_audiences" value="workspace" class="rounded border-line-strong" /> 工作区 (workspace)</label>
        </div>
      </div>
      <div class="sm:col-span-2">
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
}

/** 渲染「添加/编辑成员」表单（含降级时可选接任裁决人） */
export function renderNewUserFormHtml(users: UserRow[]): string {
  const effectiveAdmins = users.filter(isEffectiveAdminRow);
  const arbiterOptions = (effectiveAdmins.length > 0 ? effectiveAdmins : users)
    .map(
      (u) =>
        `<option value="${escapeHtml(u.user_id)}">${escapeHtml(u.display_name)} (${escapeHtml(u.user_id)})</option>`,
    )
    .join('');

  return `<form method="post" action="/users?tab=access" class="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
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
      <label class="mb-1 block text-xs font-medium text-ink-secondary">L2 裁决人（须有效管理员）</label>
      <select name="l2_arbiter_user_id" class="${SELECT_MD}">
        ${arbiterOptions}
      </select>
    </div>
    <div class="sm:col-span-2">
      <label class="mb-1 block text-xs font-medium text-ink-secondary">降级原管理员时的接任裁决人（可选）</label>
      <select name="replacement_arbiter_user_id" class="${SELECT_MD}">
        <option value="">不适用 / 无需交接</option>
        ${arbiterOptions}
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
}

/** 渲染升级或灾备恢复后的失效裁决绑定修复提示横幅 */
export function renderBrokenArbiterBannerHtml(
  summary: BrokenArbiterBindingSummary | undefined,
  users: UserRow[],
): string {
  if (!summary || (summary.totalBrokenUsers === 0 && summary.totalOrphanedPendingTickets === 0)) {
    return '';
  }
  const effectiveAdmins = users.filter(isEffectiveAdminRow);
  const options = effectiveAdmins
    .map(
      (a) =>
        `<option value="${escapeHtml(a.user_id)}">${escapeHtml(a.display_name)} (${escapeHtml(a.user_id)})</option>`,
    )
    .join('');

  return `<div class="${CARD} fkb-callout-warn space-y-3 p-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="text-xs font-semibold">检测到失效 L2 裁决绑定：${summary.totalBrokenUsers} 位成员、${summary.totalOrphanedPendingTickets} 张待批票据需显式改派</div>
    </div>
    <div class="space-y-2">
      ${summary.brokenUsers
        .map(
          (b) => `<form method="post" action="/users/${encodeURIComponent(b.user_id)}/repair-arbiter?tab=access" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-xs">
            <span><strong>${escapeHtml(b.display_name)}</strong> (${escapeHtml(b.user_id)}) · 原裁决人 <code>${escapeHtml(b.current_arbiter_user_id)}</code> · 待批票据 ${b.pending_ticket_count} 张</span>
            <span class="inline-flex items-center gap-2">
              <select name="l2_arbiter_user_id" required class="${SELECT_MD} h-7 py-0 text-xs">${options}</select>
              <button type="submit" class="${BTN_DARK} h-7 px-2.5 py-0 text-xs">改派并修复</button>
            </span>
          </form>`,
        )
        .join('')}
    </div>
  </div>`;
}
