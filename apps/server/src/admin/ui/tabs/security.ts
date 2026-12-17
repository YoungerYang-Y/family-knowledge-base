import { escapeHtml, formatTime } from '../../helpers.js';
import type { AdminDashboardViewModel } from '../../types.js';
import {
  BTN_DARK,
  BTN_GHOST,
  BTN_SOFT_DANGER,
  CARD,
  ICON,
  INPUT,
  PILL,
  renderPageHeader,
} from '../tokens.js';

/** 渲染「个人设置 → 账号安全」页签（管理员与普通成员均仅管理本人会话、设备、密码与 MFA） */
export function renderSecurityTab(vm: AdminDashboardViewModel): string {
  const sec = vm.accountSecurity;
  if (!sec) {
    return `<section class="panel fkb-panel-enter space-y-6 ${vm.activeTab === 'security' ? '' : 'hidden'}" data-panel="security"></section>`;
  }

  return `<section class="panel fkb-panel-enter space-y-6 ${vm.activeTab === 'security' ? '' : 'hidden'}" data-panel="security">
    ${renderPageHeader({
      title: '账号安全',
      subtitle: `管理 ${sec.userId} 的个人密码、TOTP 验证器、恢复码、活跃会话与可信设备。`,
    })}

    <div class="grid grid-cols-1 gap-5 lg:grid-cols-2">
      <div class="${CARD} space-y-4 p-5">
        <div class="flex items-center justify-between gap-2">
          <div>
            <h2 class="text-sm font-semibold text-ink">验证器（TOTP）与恢复码</h2>
            <p class="mt-0.5 text-xs text-ink-muted">${sec.role === 'admin' ? '管理员每次登录与批准 L2 票据均强制校验个人动态码。' : '普通成员可自主启用或更换验证器。'}</p>
          </div>
          <span class="${PILL} ${sec.mfaBound ? 'fkb-badge-ok' : 'fkb-badge-neutral'}">${sec.mfaBound ? '已绑定 TOTP' : '未绑定'}</span>
        </div>

        ${
          sec.pendingEnrollment
            ? `<div class="fkb-callout-warn flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-xs">
                <span>存在未确认的${sec.pendingEnrollment.mode === 'REBIND' ? '换绑' : '启用'}二维码（有效至 ${escapeHtml(formatTime(sec.pendingEnrollment.expiresAt))}），无需重新扫码。</span>
                <a href="/account/mfa/bind?enrollment_id=${encodeURIComponent(sec.pendingEnrollment.enrollmentId)}" class="${BTN_DARK} h-7 px-2.5 py-0 text-xs inline-flex items-center">继续输入动态码确认</a>
              </div>`
            : ''
        }

        ${
          sec.mfaBound
            ? `<div class="rounded-xl border border-line-subtle bg-surface-subtle/75 p-3.5 text-xs text-ink-secondary space-y-1">
                <div>剩余未使用恢复码：<strong class="font-mono text-ink">${sec.unusedRecoveryCodes}</strong> / 10</div>
                <div class="text-ink-muted">更换手机时须先校验个人密码与原验证器动态码，确认新设备首码前原设备仍有效；换绑成功后旧密钥、旧恢复码、旧会话及设备信任将一并作废。</div>
              </div>
              <form method="post" action="/account/mfa/rebind-start" class="space-y-3 border-t border-line-subtle pt-4">
                <div class="text-xs font-medium text-ink">更换验证器设备（换绑）</div>
                <input type="password" name="current_passphrase" placeholder="当前个人密码 *" required class="${INPUT}" />
                <input name="totp" placeholder="原验证器 6 位动态码 *" inputmode="numeric" maxlength="6" required class="${INPUT} font-mono tracking-widest" />
                <button type="submit" class="${BTN_DARK} text-xs">生成新设备二维码</button>
              </form>`
            : `<div class="rounded-xl border border-line-subtle bg-surface-subtle/75 p-3.5 text-xs text-ink-secondary">
                启用个人验证器后，将一次性生成 10 个恢复码，并自动撤销当前全部旧会话。
              </div>
              <form method="post" action="/account/mfa/enroll-start" class="space-y-3 border-t border-line-subtle pt-4">
                <input type="password" name="current_passphrase" placeholder="确认当前个人密码 *" required class="${INPUT}" />
                <button type="submit" class="${BTN_DARK} text-xs">立即绑定个人验证器</button>
              </form>`
        }
      </div>

      <div class="${CARD} space-y-4 p-5">
        <div>
          <h2 class="text-sm font-semibold text-ink">修改个人密码</h2>
          <p class="mt-0.5 text-xs text-ink-muted">修改密码后将立即撤销全部旧会话与可信设备，需要重新登录。</p>
        </div>
        <form method="post" action="/account/password" class="space-y-3">
          <input type="password" name="current_passphrase" placeholder="当前密码 *" required class="${INPUT}" />
          <input type="password" name="new_passphrase" placeholder="新密码（至少 8 位）*" required class="${INPUT}" />
          ${
            sec.mfaBound
              ? `<input name="totp" placeholder="个人 6 位动态码 *" inputmode="numeric" maxlength="6" required class="${INPUT} font-mono tracking-widest" />`
              : ''
          }
          <button type="submit" class="${BTN_DARK} text-xs">更新密码</button>
        </form>
      </div>
    </div>

    <div class="grid grid-cols-1 gap-5 lg:grid-cols-2">
      <div class="${CARD} overflow-hidden">
        <div class="flex items-center justify-between gap-2 border-b border-line-subtle px-5 py-4">
          <div>
            <h2 class="text-sm font-semibold text-ink">活跃会话（${sec.sessions.length}）</h2>
            <p class="mt-0.5 text-xs text-ink-muted">正式会话有效期固定 8 小时，可随时逐条撤销。</p>
          </div>
          ${
            sec.sessions.length > 1
              ? `<form method="post" action="/account/sessions/revoke-others?tab=security">
                  <button type="submit" class="${BTN_GHOST} h-7 px-2.5 py-0 text-xs">撤销其他会话</button>
                </form>`
              : ''
          }
        </div>
        <div class="divide-y divide-line-subtle">
          ${sec.sessions
            .map(
              (s) => `<div class="flex items-center justify-between gap-3 px-5 py-3 text-xs">
                <div class="min-w-0">
                  <div class="flex items-center gap-1.5 font-medium text-ink">
                    <span>${escapeHtml(s.user_agent_label || '浏览器会话')}</span>
                    ${s.session_id === sec.currentSessionId ? `<span class="${PILL} fkb-badge-brand">当前会话</span>` : ''}
                  </div>
                  <div class="mt-0.5 font-mono text-[11px] text-ink-muted">创建 ${escapeHtml(formatTime(s.created_at))} · 到期 ${escapeHtml(formatTime(s.expires_at))}</div>
                </div>
                <form method="post" action="/account/sessions/${encodeURIComponent(s.session_id)}/revoke?tab=security">
                  <button type="submit" class="${BTN_SOFT_DANGER} h-7 px-2.5 py-0 text-xs">撤销</button>
                </form>
              </div>`,
            )
            .join('')}
        </div>
      </div>

      <div class="${CARD} overflow-hidden">
        <div class="border-b border-line-subtle px-5 py-4">
          <h2 class="text-sm font-semibold text-ink">可信设备（${sec.trustedDevices.length}）</h2>
          <p class="mt-0.5 text-xs text-ink-muted">${
            sec.role === 'admin'
              ? '管理员账号按安全策略禁止创建或使用可信设备。'
              : '仅免除普通成员日常登录第二步动态码，自确认起固定 30 天有效且不自动续期。'
          }</p>
        </div>
        ${
          sec.role === 'admin'
            ? `<div class="flex items-center justify-center gap-1.5 px-5 py-8 text-center text-xs text-ink-muted">${ICON.shield}<span>管理员已禁用设备信任。</span></div>`
            : sec.trustedDevices.length === 0
              ? `<div class="px-5 py-8 text-center text-xs text-ink-muted">当前没有已信任设备。</div>`
              : `<div class="divide-y divide-line-subtle">
                  ${sec.trustedDevices
                    .map(
                      (d) => `<div class="flex items-center justify-between gap-3 px-5 py-3 text-xs">
                        <div class="min-w-0">
                          <div class="font-medium text-ink">${escapeHtml(d.device_label || '已信任设备')}</div>
                          <div class="mt-0.5 font-mono text-[11px] text-ink-muted">信任于 ${escapeHtml(formatTime(d.created_at))} · 固定到期 ${escapeHtml(formatTime(d.expires_at))}</div>
                        </div>
                        <form method="post" action="/account/trusted-devices/${encodeURIComponent(d.device_id)}/revoke?tab=security">
                          <button type="submit" class="${BTN_SOFT_DANGER} h-7 px-2.5 py-0 text-xs">取消信任</button>
                        </form>
                      </div>`,
                    )
                    .join('')}
                </div>`
        }
      </div>
    </div>
  </section>`;
}
