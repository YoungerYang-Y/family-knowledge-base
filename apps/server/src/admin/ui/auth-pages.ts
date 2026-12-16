import { escapeHtml } from '../helpers.js';
import { renderLoginClientScript, renderThemeBootScript } from './client-scripts.js';
import { BTN_DARK, BTN_GHOST, ICON, INPUT } from './tokens.js';

function renderThemeControlsHtml(): string {
  return `<div class="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-1.5 py-1" role="group" aria-label="主题色与明暗模式切换">
    <button type="button" data-palette-btn="pine" onclick="setFkbPalette('pine')" title="松石暖纸（默认）" aria-label="切换松石暖纸主题" class="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-transform hover:scale-110">
      <span class="h-3 w-3 rounded-full" style="background-color:#0f5c52"></span>
    </button>
    <button type="button" data-palette-btn="indigo" onclick="setFkbPalette('indigo')" title="墨靛清透" aria-label="切换墨靛清透主题" class="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-transform hover:scale-110">
      <span class="h-3 w-3 rounded-full" style="background-color:#3346a8"></span>
    </button>
    <button type="button" data-palette-btn="terracotta" onclick="setFkbPalette('terracotta')" title="赤陶暖砂" aria-label="切换赤陶暖砂主题" class="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-transform hover:scale-110">
      <span class="h-3 w-3 rounded-full" style="background-color:#a64621"></span>
    </button>
    <span class="mx-0.5 h-3.5 w-px bg-line-subtle" aria-hidden="true"></span>
    <button type="button" id="fkb-theme-mode-btn" onclick="cycleFkbThemeMode()" title="切换亮色 / 暗色 / 跟随系统" class="inline-flex h-5 cursor-pointer items-center gap-1 rounded-full px-1.5 text-[11px] font-medium text-ink-secondary">
      <span id="fkb-theme-mode-icon">${ICON.sun}</span>
      <span id="fkb-theme-mode-label" class="hidden sm:inline">亮色</span>
    </button>
  </div>`;
}

function renderAuthShell(opts: {
  pageTitle: string;
  subtitle: string;
  error?: string;
  info?: string;
  maxWidthCls?: string;
  bodyHtml: string;
}): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(opts.pageTitle)} · FKB</title>
  ${renderThemeBootScript()}
  <link rel="stylesheet" href="/assets/admin.css" />
</head>
<body class="fkb-login-bg relative flex min-h-screen items-center justify-center p-4 text-ink">
  <div class="fixed top-4 right-4 z-20">${renderThemeControlsHtml()}</div>
  <div class="fkb-modal-card w-full ${opts.maxWidthCls ?? 'max-w-sm'} rounded-2xl border border-line bg-surface-elevated p-7 shadow-[0_12px_36px_-12px_rgba(15,23,42,0.16)]">
    <div class="mb-6 flex items-center gap-3">
      <div class="flex h-10 w-10 items-center justify-center rounded-xl bg-brand text-xs font-bold tracking-tight text-brand-fg shadow-xs">FKB</div>
      <div>
        <div class="text-base font-semibold tracking-tight text-ink">FKB 家庭知识库</div>
        <div class="text-xs text-ink-secondary">${escapeHtml(opts.subtitle)}</div>
      </div>
    </div>
    ${
      opts.error
        ? `<div class="fkb-callout-danger mb-4 flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-xs font-medium">
            <span class="mt-0.5 shrink-0">${ICON.alert}</span>
            <span>${escapeHtml(opts.error)}</span>
          </div>`
        : ''
    }
    ${
      opts.info
        ? `<div class="fkb-callout-ok mb-4 flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-xs font-medium">
            <span class="mt-0.5 shrink-0">${ICON.check}</span>
            <span>${escapeHtml(opts.info)}</span>
          </div>`
        : ''
    }
    ${opts.bodyHtml}
    <div class="mt-5 flex items-center justify-center gap-1.5 border-t border-line-subtle pt-4 text-[11px] text-ink-muted">
      ${ICON.lock}
      <span>个人账号认证 · 禁止缓存</span>
    </div>
  </div>
  ${renderLoginClientScript()}
</body>
</html>`;
}

export function renderLoginStep1Page(opts: {
  error?: string;
  info?: string;
  restricted?: boolean;
  restrictedReason?: string;
}): string {
  const restrictedBanner = opts.restricted
    ? `<div class="fkb-callout-warn mb-4 rounded-xl px-3.5 py-2.5 text-xs leading-relaxed">
        <strong>管理面当前处于受限模式</strong>：${escapeHtml(
          opts.restrictedReason ??
            '请先通过服务器本地 CLI 完成管理员激活或灾难恢复核实，并由管理员在 L2 锁定状态下完成首次双因素登录。',
        )}
      </div>`
    : '';

  return renderAuthShell({
    pageTitle: '登录控制台',
    subtitle: '个人账号登录 · 两步身份验证',
    error: opts.error,
    info: opts.info,
    bodyHtml: `${restrictedBanner}
    <form method="post" action="/login" class="space-y-4">
      <div class="space-y-1.5">
        <label class="block text-xs font-medium text-ink-secondary">用户 ID *</label>
        <input name="user_id" placeholder="例如 u_admin 或 u_member_01" required autofocus autocomplete="username" class="${INPUT}" />
      </div>
      <div class="space-y-1.5">
        <label class="block text-xs font-medium text-ink-secondary">个人密码 *</label>
        <input type="password" name="passphrase" placeholder="输入个人登录密码" required autocomplete="current-password" class="${INPUT}" />
      </div>
      <button type="submit" class="${BTN_DARK} w-full py-2.5">下一步</button>
    </form>
    <div class="mt-4 flex items-center justify-between text-xs text-ink-secondary">
      <a href="/activate" class="hover:text-ink underline underline-offset-2">首次激活账号</a>
      <a href="/recover" class="hover:text-ink underline underline-offset-2">忘记密码 / 恢复验证器</a>
    </div>`,
  });
}

export function renderLoginTotpPage(opts: {
  userId: string;
  canTrustDevice: boolean;
  error?: string;
}): string {
  return renderAuthShell({
    pageTitle: '验证动态码',
    subtitle: `第二步验证 · ${opts.userId}`,
    error: opts.error,
    bodyHtml: `<form method="post" action="/login/totp" class="space-y-4">
      <p class="text-xs leading-relaxed text-ink-secondary">请输入验证器应用（TOTP）为账号 <code class="font-mono text-ink">${escapeHtml(opts.userId)}</code> 生成的 6 位动态码。</p>
      <div class="space-y-1.5">
        <label class="block text-xs font-medium text-ink-secondary">6 位动态码 *</label>
        <input name="totp" placeholder="000000" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autofocus autocomplete="one-time-code" class="${INPUT} font-mono tracking-widest" />
      </div>
      ${
        opts.canTrustDevice
          ? `<label class="flex cursor-pointer items-start gap-2 rounded-xl border border-line-subtle bg-surface-subtle/70 p-3 text-xs text-ink-secondary">
              <input type="checkbox" name="trust_device" value="true" class="mt-0.5 rounded border-line-strong" />
              <span>信任此设备 30 天（到期不自动续期；8 小时会话过期后仍需输入个人密码）</span>
            </label>`
          : ''
      }
      <button type="submit" class="${BTN_DARK} w-full py-2.5">验证并进入控制台</button>
      <a href="/login" class="${BTN_GHOST} block w-full py-2 text-center text-xs">返回上一步</a>
    </form>`,
  });
}

export function renderActivateStep1Page(opts: { error?: string; info?: string }): string {
  return renderAuthShell({
    pageTitle: '激活个人账号',
    subtitle: '本人激活与密码设置',
    error: opts.error,
    info: opts.info,
    maxWidthCls: 'max-w-md',
    bodyHtml: `<form method="post" action="/activate" class="space-y-3.5">
      <div class="space-y-1.5">
        <label class="block text-xs font-medium text-ink-secondary">用户 ID *</label>
        <input name="user_id" placeholder="例如 u_admin 或 u_member_01" required autofocus class="${INPUT}" />
      </div>
      <div class="space-y-1.5">
        <label class="block text-xs font-medium text-ink-secondary">一次性激活码 *</label>
        <input name="activation_code" placeholder="fkb_act_..." required class="${INPUT} font-mono text-xs" />
      </div>
      <div class="space-y-1.5">
        <label class="block text-xs font-medium text-ink-secondary">个人密码 *</label>
        <input type="password" name="passphrase" placeholder="首次设置请填新密码（至少 8 位）；已有密码请填原密码" required class="${INPUT}" />
      </div>
      <div class="space-y-1.5">
        <label class="block text-xs font-medium text-ink-secondary">已有验证器动态码（仅存量已绑定验证器账号补设密码时必填）</label>
        <input name="totp" placeholder="若尚未绑定请留空" inputmode="numeric" maxlength="6" class="${INPUT} font-mono tracking-widest" />
      </div>
      <button type="submit" class="${BTN_DARK} w-full py-2.5">验证并继续</button>
      <a href="/login" class="${BTN_GHOST} block w-full py-2 text-center text-xs">返回登录</a>
    </form>`,
  });
}

export function renderMfaBindPage(opts: {
  title: string;
  subtitle: string;
  actionUrl: string;
  enrollmentId: string;
  qrSvg: string;
  secretBase32: string;
  canSkip: boolean;
  skipUrl?: string;
  backUrl?: string;
  backLabel?: string;
  error?: string;
}): string {
  return renderAuthShell({
    pageTitle: opts.title,
    subtitle: opts.subtitle,
    error: opts.error,
    maxWidthCls: 'max-w-md',
    bodyHtml: `<div class="space-y-4">
      <p class="text-xs leading-relaxed text-ink-secondary">请使用验证器应用（如 1Password、Google Authenticator、Apple 密码）扫描下方本地生成的二维码，并输入生成的首个 6 位动态码完成确认。</p>
      <div class="flex justify-center rounded-xl border border-line bg-white p-3">${opts.qrSvg}</div>
      <div class="rounded-xl border border-line-subtle bg-surface-subtle p-3 text-xs">
        <div class="text-ink-muted">无法扫码时可手动录入 Base32 密钥（仅此页面展示）：</div>
        <code class="mt-1 block break-all font-mono text-ink select-all">${escapeHtml(opts.secretBase32)}</code>
      </div>
      <form method="post" action="${escapeHtml(opts.actionUrl)}" class="space-y-3">
        <input type="hidden" name="enrollment_id" value="${escapeHtml(opts.enrollmentId)}" />
        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-ink-secondary">首个 6 位动态码 *</label>
          <input name="totp" placeholder="000000" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autofocus autocomplete="one-time-code" class="${INPUT} font-mono tracking-widest" />
        </div>
        <button type="submit" class="${BTN_DARK} w-full py-2.5">确认绑定并生成恢复码</button>
      </form>
      ${
        opts.canSkip && opts.skipUrl
          ? `<form method="post" action="${escapeHtml(opts.skipUrl)}">
              <button type="submit" class="${BTN_GHOST} w-full py-2 text-xs">暂不绑定验证器（仅普通成员首次激活可跳过）</button>
            </form>`
          : ''
      }
      ${
        opts.backUrl
          ? `<a href="${escapeHtml(opts.backUrl)}" class="${BTN_GHOST} block w-full py-2 text-center text-xs">${escapeHtml(opts.backLabel ?? '返回账号安全')}</a>`
          : ''
      }
    </div>`,
  });
}

export function renderRecoveryCodesOncePage(opts: {
  title: string;
  subtitle: string;
  codes: string[];
  nextUrl: string;
  nextLabel: string;
}): string {
  const joined = opts.codes.join('\n');
  return renderAuthShell({
    pageTitle: opts.title,
    subtitle: opts.subtitle,
    maxWidthCls: 'max-w-md',
    bodyHtml: `<div class="space-y-4">
      <div class="fkb-callout-warn rounded-xl px-3.5 py-2.5 text-xs leading-relaxed">
        <strong>请立即离线保存这 10 个一次性恢复码</strong>：关闭或刷新本页后将无法再次查看，每个恢复码仅可使用一次，且仅用于重新绑定验证器。
      </div>
      <pre id="recovery-codes-block" class="grid grid-cols-1 gap-1.5 rounded-xl border border-line bg-surface-subtle p-3.5 font-mono text-xs text-ink select-all sm:grid-cols-2">${opts.codes
        .map((code) => `<span>${escapeHtml(code)}</span>`)
        .join('')}</pre>
      <pre id="recovery-codes-raw" class="hidden">${escapeHtml(joined)}</pre>
      <a href="${escapeHtml(opts.nextUrl)}" class="${BTN_DARK} block w-full py-2.5 text-center">${escapeHtml(opts.nextLabel)}</a>
    </div>`,
  });
}

export function renderRecoverHubPage(opts: { error?: string; info?: string }): string {
  return renderAuthShell({
    pageTitle: '账号恢复与密码重置',
    subtitle: '忘记密码 / 丢失验证器 / CLI 应急恢复',
    error: opts.error,
    info: opts.info,
    maxWidthCls: 'max-w-lg',
    bodyHtml: `<div class="space-y-5">
      <details open class="rounded-xl border border-line bg-surface-subtle/60 p-4">
        <summary class="cursor-pointer text-xs font-semibold text-ink">1. 忘记密码（凭 30 分钟重置码）</summary>
        <form method="post" action="/recover/password" class="mt-3 space-y-2.5">
          <input name="user_id" placeholder="用户 ID *" required class="${INPUT}" />
          <input name="reset_code" placeholder="一次性重置码 fkb_rst_... *" required class="${INPUT} font-mono text-xs" />
          <input type="password" name="new_passphrase" placeholder="新个人密码（至少 8 位）*" required class="${INPUT}" />
          <input name="totp" placeholder="已绑定验证器者必填 6 位动态码（设备信任不可替代）" inputmode="numeric" maxlength="6" class="${INPUT} font-mono tracking-widest" />
          <button type="submit" class="${BTN_DARK} w-full py-2 text-xs">重置密码</button>
        </form>
      </details>

      <details class="rounded-xl border border-line bg-surface-subtle/60 p-4">
        <summary class="cursor-pointer text-xs font-semibold text-ink">2. 验证器丢失（凭个人密码 + 一次性恢复码重绑）</summary>
        <form method="post" action="/recover/totp" class="mt-3 space-y-2.5">
          <input name="user_id" placeholder="用户 ID *" required class="${INPUT}" />
          <input type="password" name="passphrase" placeholder="个人密码 *" required class="${INPUT}" />
          <input name="recovery_code" placeholder="一个未使用的恢复码 fkb_rec_... *" required class="${INPUT} font-mono text-xs" />
          <button type="submit" class="${BTN_DARK} w-full py-2 text-xs">进入验证器重新绑定</button>
        </form>
      </details>

      <details class="rounded-xl border border-line bg-surface-subtle/60 p-4">
        <summary class="cursor-pointer text-xs font-semibold text-ink">3. 服务器 CLI 应急激活码恢复</summary>
        <form method="post" action="/recover/emergency" class="mt-3 space-y-2.5">
          <input name="user_id" placeholder="用户 ID *" required class="${INPUT}" />
          <input name="emergency_code" placeholder="CLI 应急激活码 fkb_emg_... *" required class="${INPUT} font-mono text-xs" />
          <input type="password" name="new_passphrase" placeholder="设置新个人密码（至少 8 位）*" required class="${INPUT}" />
          <button type="submit" class="${BTN_DARK} w-full py-2 text-xs">启动应急恢复</button>
        </form>
      </details>

      <details class="rounded-xl border border-line bg-surface-subtle/60 p-4">
        <summary class="cursor-pointer text-xs font-semibold text-ink">4. 控制库快照回退后账号重验</summary>
        <form method="post" action="/recover/dr-confirm" class="mt-3 space-y-2.5">
          <input name="user_id" placeholder="已由 CLI 放行核实的 User ID *" required class="${INPUT}" />
          <input type="password" name="passphrase" placeholder="个人密码 *" required class="${INPUT}" />
          <input name="totp" placeholder="已绑定验证器者必填新 6 位动态码" inputmode="numeric" maxlength="6" class="${INPUT} font-mono tracking-widest" />
          <button type="submit" class="${BTN_DARK} w-full py-2 text-xs">核验身份并重发恢复码</button>
        </form>
      </details>

      <a href="/login" class="${BTN_GHOST} block w-full py-2 text-center text-xs">返回登录</a>
    </div>`,
  });
}
