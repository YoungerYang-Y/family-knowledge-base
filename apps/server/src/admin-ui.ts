import type {
  AccessTicketRow,
  ClientCredentialRow,
  EntryMetaRow,
  ProposalQueueRow,
  UserRow,
} from '@fkb/storage';

export interface AdminDashboardViewModel {
  unlocked: boolean;
  dryRun: boolean;
  flash?: string;
  mintedToken?: string;
  activeTab: string;
  hasSessionAuth: boolean;
  proposals: Array<{ row: ProposalQueueRow; previewHtml: string }>;
  pendingTickets: AccessTicketRow[];
  entries: EntryMetaRow[];
  users: UserRow[];
  credentials: ClientCredentialRow[];
  recentBatches: Array<{ batch_id: string; client_id: string; cnt: number; last_at: string }>;
  recentAudits: Array<{
    seq: number;
    timestamp: string;
    actor_user_id: string;
    actor_client_id: string;
    action: string;
    result: string;
  }>;
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const BADGE_BASE =
  'inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold tracking-tight';

function exceptionBadgeClass(type: string): string {
  switch (type) {
    case 'SENSITIVITY_FUSE':
      return `${BADGE_BASE} bg-violet-100 text-violet-700`;
    case 'CONFLICT':
    case 'DESTRUCTIVE':
      return `${BADGE_BASE} bg-rose-100 text-rose-700`;
    case 'HIGH_IMPORTANCE':
    case 'QUOTA_CIRCUIT_BREAK':
      return `${BADGE_BASE} bg-amber-100 text-amber-800`;
    default:
      return `${BADGE_BASE} bg-sky-100 text-sky-700`;
  }
}

function sensitivityBadgeClass(sens: string): string {
  if (sens === 'L2') return `${BADGE_BASE} bg-violet-100 text-violet-700`;
  if (sens === 'L3_POINTER') return `${BADGE_BASE} bg-amber-100 text-amber-800`;
  return `${BADGE_BASE} bg-slate-100 text-slate-600`;
}

const INPUT_CLS =
  'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20';
const BTN_PRIMARY =
  'inline-flex cursor-pointer items-center justify-center rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white shadow-xs transition hover:bg-indigo-700';
const BTN_SUCCESS =
  'inline-flex cursor-pointer items-center justify-center rounded-lg bg-emerald-600 px-3.5 py-2 text-sm font-medium text-white shadow-xs transition hover:bg-emerald-700';
const BTN_DANGER =
  'inline-flex cursor-pointer items-center justify-center rounded-lg bg-rose-600 px-3.5 py-2 text-sm font-medium text-white shadow-xs transition hover:bg-rose-700';
const BTN_OUTLINE =
  'inline-flex cursor-pointer items-center justify-center rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 shadow-xs transition hover:bg-slate-50';
const NAV_BTN =
  'flex w-full cursor-pointer items-center justify-between rounded-lg px-3 py-2.5 text-sm font-medium text-slate-300 transition hover:bg-slate-800 hover:text-white data-[active=true]:bg-indigo-600 data-[active=true]:text-white';
const CODE_CLS =
  'rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-700';

export function renderLoginPage(opts: { error?: string; requireTotp: boolean }): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>FKB 管理面登录</title>
  <link rel="stylesheet" href="/assets/admin.css" />
</head>
<body class="flex min-h-screen items-center justify-center bg-slate-100 p-4 text-slate-900 antialiased">
  <div class="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-7 shadow-sm">
    <div class="mb-6">
      <div class="text-xl font-bold tracking-tight text-slate-900">FKB 管理面登录</div>
      <div class="mt-1 text-sm text-slate-500">Family Knowledge Base · 管理员独占裁决台</div>
    </div>
    ${
      opts.error
        ? `<div class="mb-4 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm font-medium text-rose-700">${escapeHtml(opts.error)}</div>`
        : ''
    }
    <form method="post" action="/login" class="space-y-4">
      <div class="space-y-1.5">
        <label class="block text-xs font-semibold text-slate-600">管理员主口令</label>
        <input type="password" name="passphrase" placeholder="输入高熵主口令" required autofocus class="${INPUT_CLS}" />
      </div>
      ${
        opts.requireTotp
          ? `<div class="space-y-1.5">
              <label class="block text-xs font-semibold text-slate-600">TOTP 6 位动态码</label>
              <input name="totp" placeholder="000000" inputmode="numeric" required class="${INPUT_CLS}" />
            </div>`
          : ''
      }
      <button type="submit" class="${BTN_PRIMARY} w-full py-2.5">登录管理台</button>
    </form>
  </div>
</body>
</html>`;
}

export function renderAdminDashboard(vm: AdminDashboardViewModel): string {
  const activeCredsCount = vm.credentials.filter((c) => !c.revoked_at).length;

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>FKB 管理控制台</title>
  <link rel="stylesheet" href="/assets/admin.css" />
</head>
<body class="bg-slate-100 text-slate-900 antialiased">
<div class="flex min-h-screen flex-col lg:flex-row">
  <!-- Sidebar -->
  <aside class="flex w-full shrink-0 flex-col gap-5 bg-slate-900 px-4 py-5 text-slate-200 lg:w-64">
    <div class="px-2">
      <div class="brand-title text-lg font-bold tracking-tight text-white">FKB Console</div>
      <div class="mt-0.5 text-xs text-slate-400">家庭私有跨模型知识库</div>
    </div>

    <nav class="flex gap-1 overflow-x-auto lg:flex-col" id="sidebar-nav">
      <button type="button" data-tab="proposals" data-active="${vm.activeTab === 'proposals'}" class="${NAV_BTN} shrink-0">
        <span>审批队列</span>
        <span class="nav-count rounded-full bg-white/15 px-2 py-0.5 text-xs font-semibold">${vm.proposals.length}</span>
      </button>
      <button type="button" data-tab="tickets" data-active="${vm.activeTab === 'tickets'}" class="${NAV_BTN} shrink-0">
        <span>L2 访问票据</span>
        <span class="nav-count rounded-full bg-white/15 px-2 py-0.5 text-xs font-semibold">${vm.pendingTickets.length}</span>
      </button>
      <button type="button" data-tab="entries" data-active="${vm.activeTab === 'entries'}" class="${NAV_BTN} shrink-0">
        <span>知识库条目</span>
        <span class="nav-count rounded-full bg-white/15 px-2 py-0.5 text-xs font-semibold">${vm.entries.length}</span>
      </button>
      <button type="button" data-tab="access" data-active="${vm.activeTab === 'access'}" class="${NAV_BTN} shrink-0">
        <span>成员与凭证</span>
        <span class="nav-count rounded-full bg-white/15 px-2 py-0.5 text-xs font-semibold">${activeCredsCount}</span>
      </button>
      <button type="button" data-tab="governance" data-active="${vm.activeTab === 'governance'}" class="${NAV_BTN} shrink-0">
        <span>密钥环与治理</span>
        <span class="nav-count rounded-full bg-white/15 px-2 py-0.5 text-xs font-semibold">${vm.recentBatches.length}</span>
      </button>
    </nav>

    <div class="mt-auto space-y-2.5 border-t border-slate-800 pt-4 text-xs">
      <div class="flex items-center justify-between px-1">
        <span class="text-slate-400">L2 密钥环</span>
        <span class="${BADGE_BASE} ${vm.unlocked ? 'bg-emerald-500/20 text-emerald-300' : 'bg-amber-500/20 text-amber-300'}">${vm.unlocked ? 'UNLOCKED' : 'LOCKED'}</span>
      </div>
      <div class="flex items-center justify-between px-1">
        <span class="text-slate-400">Dry-Run 刹车</span>
        <span class="${BADGE_BASE} ${vm.dryRun ? 'bg-sky-500/20 text-sky-300' : 'bg-emerald-500/20 text-emerald-300'}">${vm.dryRun ? 'ON' : 'OFF'}</span>
      </div>
      ${
        vm.hasSessionAuth
          ? `<form method="post" action="/logout" class="pt-1">
              <button type="submit" class="w-full cursor-pointer rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-slate-700">退出登录</button>
            </form>`
          : ''
      }
    </div>
  </aside>

  <!-- Main Content -->
  <main class="min-w-0 flex-1 p-5 lg:p-8">
    <div class="mx-auto max-w-6xl space-y-6">
      <!-- Topbar -->
      <header class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 class="text-2xl font-bold tracking-tight text-slate-900">管理员裁决与治理台</h1>
          <p class="mt-0.5 text-sm text-slate-500">Hono SSR + Tailwind CSS · 零外部 CDN · 本地直出</p>
        </div>
        <div class="flex items-center gap-2">
          ${
            vm.unlocked
              ? `<form method="post" action="/vault/lock"><button type="submit" class="${BTN_OUTLINE}">🔒 锁定密钥环并清零内存</button></form>`
              : `<button type="button" class="${BTN_PRIMARY}" onclick="switchTab('governance')">🔓 解锁 L2 密钥环</button>`
          }
        </div>
      </header>

      <!-- Minted Token Banner -->
      ${
        vm.mintedToken
          ? `<div class="rounded-xl border border-emerald-300 bg-emerald-50 p-4 shadow-xs">
              <div class="text-sm font-semibold text-emerald-900">新 Bearer 凭证已签发（此 Token 仅展示一次，请立即复制到客户端配置）：</div>
              <div class="mt-2.5 flex flex-wrap items-center gap-2">
                <code id="minted-token" class="flex-1 break-all rounded-lg border border-emerald-200 bg-white px-3 py-2 font-mono text-xs text-slate-900">${escapeHtml(vm.mintedToken)}</code>
                <button type="button" class="${BTN_PRIMARY} py-2 text-xs" onclick="copyToken()">复制 Token</button>
              </div>
            </div>`
          : ''
      }

      <!-- Flash Banner -->
      ${
        vm.flash
          ? `<div class="rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-sm font-medium text-sky-900 shadow-xs">${escapeHtml(vm.flash)}</div>`
          : ''
      }

      <!-- KPI Grid -->
      <section class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div class="text-xs font-medium text-slate-500">待裁决提案</div>
          <div class="mt-1.5 text-2xl font-bold text-slate-900">${vm.proposals.length}</div>
        </div>
        <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div class="text-xs font-medium text-slate-500">待批 L2 票据</div>
          <div class="mt-1.5 text-2xl font-bold text-slate-900">${vm.pendingTickets.length}</div>
        </div>
        <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div class="text-xs font-medium text-slate-500">归档/冷冻条目</div>
          <div class="mt-1.5 text-2xl font-bold text-slate-900">${vm.entries.length}</div>
        </div>
        <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div class="text-xs font-medium text-slate-500">活跃凭证</div>
          <div class="mt-1.5 text-2xl font-bold text-slate-900">${activeCredsCount}</div>
        </div>
        <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
          <div class="text-xs font-medium text-slate-500">L2 密钥环</div>
          <div class="mt-2">
            <span class="${BADGE_BASE} ${vm.unlocked ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-800'}">${vm.unlocked ? 'UNLOCKED' : 'LOCKED'}</span>
          </div>
        </div>
      </section>

      <!-- TAB 1: PROPOSALS -->
      <section class="panel space-y-4 ${vm.activeTab === 'proposals' ? '' : 'hidden'}" data-panel="proposals">
        <div class="card-header flex items-center justify-between">
          <h2 class="card-title text-base font-semibold text-slate-900">例外审批队列（三行审批卡）</h2>
        </div>
        ${
          vm.proposals.length === 0
            ? `<div class="rounded-xl border border-dashed border-slate-300 bg-white py-12 text-center text-sm text-slate-500">当前没有待裁决提案，队列清空。</div>`
            : vm.proposals
                .map(
                  ({ row: p, previewHtml }) => `<article class="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <span class="${exceptionBadgeClass(p.exception_type)}">${escapeHtml(p.exception_type)}</span>
              <code class="${CODE_CLS}">${escapeHtml(p.proposal_id)}</code>
            </div>
            <span class="font-mono text-xs text-slate-400">${escapeHtml(p.created_at)}</span>
          </div>
          <div class="mt-3 space-y-1.5 rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-sm">
            <div class="flex gap-3"><span class="w-16 shrink-0 text-xs font-semibold text-slate-500">旧内容</span><span class="text-slate-700">${escapeHtml(p.old_summary_line ?? '（新建条目 / 熔断捕获）')}</span></div>
            <div class="flex gap-3"><span class="w-16 shrink-0 text-xs font-semibold text-slate-500">建议修改</span><span class="font-semibold text-slate-900">${escapeHtml(p.new_summary_line)}</span></div>
            <div class="flex gap-3"><span class="w-16 shrink-0 text-xs font-semibold text-slate-500">来源对话</span><span class="text-slate-600">${escapeHtml(p.source_line)}</span></div>
          </div>
          <details class="mt-3">
            <summary class="cursor-pointer text-xs font-semibold text-indigo-600 hover:text-indigo-700">展开载荷预览与 Diff</summary>
            ${previewHtml}
          </details>
          <div class="mt-4 flex flex-wrap items-center gap-2">
            <form method="post" action="/proposals/${encodeURIComponent(p.proposal_id)}/approve">
              <button type="submit" class="${BTN_SUCCESS}">同意入库</button>
            </form>
            <form method="post" action="/proposals/${encodeURIComponent(p.proposal_id)}/reject" onsubmit="return confirm('确认拒绝并清理该提案？')">
              <button type="submit" class="${BTN_DANGER}">拒绝</button>
            </form>
          </div>
        </article>`,
                )
                .join('')
        }
      </section>

      <!-- TAB 2: TICKETS -->
      <section class="panel space-y-4 ${vm.activeTab === 'tickets' ? '' : 'hidden'}" data-panel="tickets">
        <div class="flex items-center justify-between">
          <h2 class="text-base font-semibold text-slate-900">L2 访问票据放行台</h2>
        </div>
        ${
          vm.pendingTickets.length === 0
            ? `<div class="rounded-xl border border-dashed border-slate-300 bg-white py-12 text-center text-sm text-slate-500">当前没有待审批的 L2 访问票据。</div>`
            : vm.pendingTickets
                .map(
                  (t) => `<article class="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <span class="${BADGE_BASE} ${t.mode === 'curate' ? 'bg-violet-100 text-violet-700' : 'bg-sky-100 text-sky-700'}">${escapeHtml(t.mode.toUpperCase())}</span>
              <code class="${CODE_CLS}">${escapeHtml(t.ticket_id)}</code>
            </div>
            <span class="font-mono text-xs text-slate-400">${escapeHtml(t.created_at)}</span>
          </div>
          <div class="mt-3 space-y-1.5 rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-sm">
            <div class="flex gap-3"><span class="w-16 shrink-0 text-xs font-semibold text-slate-500">申领主体</span><span>${escapeHtml(t.user_id)} / <code class="${CODE_CLS}">${escapeHtml(t.client_id)}</code></span></div>
            <div class="flex gap-3"><span class="w-16 shrink-0 text-xs font-semibold text-slate-500">访问意图</span><span class="font-semibold text-slate-900">${escapeHtml(t.intent)}</span></div>
            <div class="flex gap-3"><span class="w-16 shrink-0 text-xs font-semibold text-slate-500">目标存根</span><code class="${CODE_CLS}">${escapeHtml(t.target_ids_json)}</code></div>
          </div>
          <div class="mt-4 flex flex-wrap items-center gap-2">
            <form method="post" action="/tickets/${encodeURIComponent(t.ticket_id)}/approve" class="flex flex-wrap items-center gap-2">
              <input name="totp" placeholder="TOTP 6位码(如已配)" class="${INPUT_CLS} !w-44" />
              <button type="submit" class="${BTN_SUCCESS}">批准（15分钟 / 3次）</button>
            </form>
            <form method="post" action="/tickets/${encodeURIComponent(t.ticket_id)}/deny">
              <button type="submit" class="${BTN_DANGER}">拒绝</button>
            </form>
          </div>
        </article>`,
                )
                .join('')
        }
      </section>

      <!-- TAB 3: ENTRIES -->
      <section class="panel ${vm.activeTab === 'entries' ? '' : 'hidden'}" data-panel="entries">
        <div class="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 class="text-base font-semibold text-slate-900">知识库归档与存根总览（最近 ${vm.entries.length} 条）</h2>
            <input id="entry-filter" placeholder="按标题 / 域 / 受众过滤..." oninput="filterEntries(this.value)" class="${INPUT_CLS} !w-64" />
          </div>
          ${
            vm.entries.length === 0
              ? `<div class="py-10 text-center text-sm text-slate-500">知识库尚无归档条目。</div>`
              : `<div class="overflow-x-auto">
                <table id="entries-table" class="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr class="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-500">
                      <th class="px-3 py-2.5">ID / 版本</th>
                      <th class="px-3 py-2.5">标题存根</th>
                      <th class="px-3 py-2.5">空间 / 域</th>
                      <th class="px-3 py-2.5">类型 / 敏感度</th>
                      <th class="px-3 py-2.5">阶段</th>
                      <th class="px-3 py-2.5">更新人</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-100">
                  ${vm.entries
                    .map(
                      (e) => `<tr class="hover:bg-slate-50/80">
                    <td class="px-3 py-2.5 font-mono text-xs text-slate-600">${escapeHtml(e.id)}<br/><span class="text-slate-400">v${e.version}</span></td>
                    <td class="px-3 py-2.5">
                      <span class="font-medium text-slate-900">${escapeHtml(e.stub_title)}</span>
                      ${e.is_redline ? ` <span class="${BADGE_BASE} bg-rose-100 text-rose-700">红线</span>` : ''}
                      ${e.is_calibration ? ` <span class="${BADGE_BASE} bg-sky-100 text-sky-700">校准</span>` : ''}
                    </td>
                    <td class="px-3 py-2.5 text-xs"><code class="${CODE_CLS}">${escapeHtml(e.audience)}</code> <span class="text-slate-500">/ ${escapeHtml(e.domain)}</span></td>
                    <td class="px-3 py-2.5 text-xs text-slate-700">${escapeHtml(e.type)} <span class="${sensitivityBadgeClass(e.sensitivity)}">${escapeHtml(e.sensitivity)}</span></td>
                    <td class="px-3 py-2.5"><span class="${BADGE_BASE} bg-slate-100 text-slate-600">${escapeHtml(e.stage)}</span></td>
                    <td class="px-3 py-2.5 font-mono text-xs text-slate-600">${escapeHtml(e.updated_by)}</td>
                  </tr>`,
                    )
                    .join('')}
                  </tbody>
                </table>
              </div>`
          }
        </div>
      </section>

      <!-- TAB 4: USERS & CREDENTIALS -->
      <section class="panel space-y-5 ${vm.activeTab === 'access' ? '' : 'hidden'}" data-panel="access">
        <div class="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <h2 class="mb-4 text-base font-semibold text-slate-900">家庭成员（${vm.users.length}）</h2>
          <div class="mb-5 overflow-x-auto">
            <table class="w-full border-collapse text-left text-sm">
              <thead>
                <tr class="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-500">
                  <th class="px-3 py-2.5">User ID</th>
                  <th class="px-3 py-2.5">显示名</th>
                  <th class="px-3 py-2.5">角色</th>
                  <th class="px-3 py-2.5">工作区权限</th>
                  <th class="px-3 py-2.5">L2 裁决人</th>
                  <th class="px-3 py-2.5">状态</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100">
              ${vm.users
                .map(
                  (u) => `<tr class="hover:bg-slate-50/80">
                <td class="px-3 py-2.5 font-mono text-xs text-slate-700">${escapeHtml(u.user_id)}</td>
                <td class="px-3 py-2.5 font-medium text-slate-900">${escapeHtml(u.display_name)}</td>
                <td class="px-3 py-2.5"><span class="${BADGE_BASE} ${u.role === 'admin' ? 'bg-violet-100 text-violet-700' : 'bg-sky-100 text-sky-700'}">${escapeHtml(u.role)}</span></td>
                <td class="px-3 py-2.5 font-mono text-xs text-slate-600">${escapeHtml(u.allowed_workspaces_json)}</td>
                <td class="px-3 py-2.5 font-mono text-xs text-slate-600">${escapeHtml(u.l2_arbiter_user_id)}</td>
                <td class="px-3 py-2.5"><span class="${BADGE_BASE} bg-emerald-100 text-emerald-700">${escapeHtml(u.status)}</span></td>
              </tr>`,
                )
                .join('')}
              </tbody>
            </table>
          </div>
          <form method="post" action="/users?tab=access" class="grid grid-cols-1 items-end gap-3 border-t border-slate-100 pt-4 sm:grid-cols-2 lg:grid-cols-6">
            <div class="space-y-1"><label class="block text-xs font-semibold text-slate-600">User ID</label><input name="user_id" placeholder="u_member_01" required class="${INPUT_CLS}" /></div>
            <div class="space-y-1"><label class="block text-xs font-semibold text-slate-600">显示名</label><input name="display_name" placeholder="另一半" required class="${INPUT_CLS}" /></div>
            <div class="space-y-1"><label class="block text-xs font-semibold text-slate-600">角色</label><select name="role" class="${INPUT_CLS}"><option value="member">member</option><option value="admin">admin</option></select></div>
            <div class="space-y-1"><label class="block text-xs font-semibold text-slate-600">工作区（逗号分隔）</label><input name="allowed_workspaces" placeholder="留空或 coding" class="${INPUT_CLS}" /></div>
            <div class="space-y-1"><label class="block text-xs font-semibold text-slate-600">L2 裁决人</label><input name="l2_arbiter_user_id" value="u_admin" required class="${INPUT_CLS}" /></div>
            <button type="submit" class="${BTN_PRIMARY}">保存成员</button>
          </form>
        </div>

        <div class="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <h2 class="mb-4 text-base font-semibold text-slate-900">客户端 Bearer 凭证（${vm.credentials.length}）</h2>
          <div class="mb-5 overflow-x-auto">
            <table class="w-full border-collapse text-left text-sm">
              <thead>
                <tr class="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-500">
                  <th class="px-3 py-2.5">Client ID</th>
                  <th class="px-3 py-2.5">绑定用户</th>
                  <th class="px-3 py-2.5">标签</th>
                  <th class="px-3 py-2.5">允许受众</th>
                  <th class="px-3 py-2.5">管家</th>
                  <th class="px-3 py-2.5">状态 / 操作</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100">
              ${vm.credentials
                .map(
                  (cr) => `<tr class="hover:bg-slate-50/80">
                <td class="px-3 py-2.5 font-mono text-xs text-slate-700">${escapeHtml(cr.client_id)}</td>
                <td class="px-3 py-2.5 font-mono text-xs text-slate-600">${escapeHtml(cr.user_id)}</td>
                <td class="px-3 py-2.5 font-medium text-slate-900">${escapeHtml(cr.label)}</td>
                <td class="px-3 py-2.5 font-mono text-xs text-slate-600">${escapeHtml(cr.allowed_audiences_json)}</td>
                <td class="px-3 py-2.5">${cr.can_curate ? `<span class="${BADGE_BASE} bg-violet-100 text-violet-700">curate</span>` : '<span class="text-slate-400">-</span>'}</td>
                <td class="px-3 py-2.5">${
                  cr.revoked_at
                    ? `<span class="${BADGE_BASE} bg-rose-100 text-rose-700">已吊销</span>`
                    : `<form method="post" action="/credentials/${encodeURIComponent(cr.client_id)}/revoke?tab=access" onsubmit="return confirm('确认立即吊销凭证 ${escapeHtml(cr.client_id)}？')"><button type="submit" class="${BTN_DANGER} px-2.5 py-1 text-xs">吊销</button></form>`
                }</td>
              </tr>`,
                )
                .join('')}
              </tbody>
            </table>
          </div>
          <form method="post" action="/credentials?tab=access" class="grid grid-cols-1 items-end gap-3 border-t border-slate-100 pt-4 sm:grid-cols-2 lg:grid-cols-4">
            <div class="space-y-1"><label class="block text-xs font-semibold text-slate-600">Client ID</label><input name="client_id" placeholder="c_member_wb" required class="${INPUT_CLS}" /></div>
            <div class="space-y-1"><label class="block text-xs font-semibold text-slate-600">绑定 User ID</label><input name="user_id" placeholder="u_member_01" required class="${INPUT_CLS}" /></div>
            <div class="space-y-1"><label class="block text-xs font-semibold text-slate-600">客户端名称</label><input name="label" placeholder="WorkBuddy" required class="${INPUT_CLS}" /></div>
            <div class="space-y-1"><label class="block text-xs font-semibold text-slate-600">允许受众（逗号分隔）</label><input name="allowed_audiences" value="private,family" required class="${INPUT_CLS}" /></div>
            <div class="space-y-1"><label class="block text-xs font-semibold text-slate-600">工作区白名单（空=继承）</label><input name="workspace_whitelist" placeholder="如 coding" class="${INPUT_CLS}" /></div>
            <div class="space-y-1"><label class="block text-xs font-semibold text-slate-600">管家权限</label><select name="can_curate" class="${INPUT_CLS}"><option value="false">否（日常）</option><option value="true">是（can_curate）</option></select></div>
            <div class="lg:col-span-2"><button type="submit" class="${BTN_PRIMARY} w-full sm:w-auto">签发新凭证</button></div>
          </form>
        </div>
      </section>

      <!-- TAB 5: VAULT & GOVERNANCE -->
      <section class="panel space-y-5 ${vm.activeTab === 'governance' ? '' : 'hidden'}" data-panel="governance">
        <div class="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h2 class="text-base font-semibold text-slate-900">L2 非对称密钥环控制</h2>
            <span class="${BADGE_BASE} ${vm.unlocked ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-800'}">${vm.unlocked ? 'UNLOCKED（私钥掩码驻留内存）' : 'LOCKED（仅公钥加密可写）'}</span>
          </div>
          <div class="mt-4 flex flex-wrap items-center gap-2.5">
            <form method="post" action="/vault/unlock?tab=governance" class="flex flex-wrap items-center gap-2">
              <input type="password" name="passphrase" placeholder="输入主口令解锁 L2 私钥" required class="${INPUT_CLS} !w-64" />
              <button type="submit" class="${BTN_PRIMARY}">解锁密钥环</button>
            </form>
            <form method="post" action="/vault/lock?tab=governance">
              <button type="submit" class="${BTN_OUTLINE}">立即锁定并清零内存</button>
            </form>
          </div>
        </div>

        <div class="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h2 class="text-base font-semibold text-slate-900">Dry-Run 自动流转总闸</h2>
            <span class="${BADGE_BASE} ${vm.dryRun ? 'bg-sky-100 text-sky-700' : 'bg-emerald-100 text-emerald-700'}">auto_archive_dry_run = ${vm.dryRun ? 'true' : 'false'}</span>
          </div>
          <p class="mt-2 text-sm text-slate-600">开启时所有常态提案均进入 <code class="${CODE_CLS}">DRY_RUN_AUTO</code> 队列观察；满足 14 天转正四项硬指标后再切为 <code class="${CODE_CLS}">false</code>。</p>
          <form method="post" action="/dry-run?tab=governance" class="mt-4">
            <input type="hidden" name="enabled" value="${vm.dryRun ? 'false' : 'true'}" />
            <button type="submit" class="${vm.dryRun ? BTN_SUCCESS : BTN_OUTLINE}">切换为 ${vm.dryRun ? 'false（正式自动流转）' : 'true（进入 Dry-Run 观察）'}</button>
          </form>
        </div>

        <div class="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <h2 class="mb-4 text-base font-semibold text-slate-900">管家自动合入批次（整批逆序回滚）</h2>
          ${
            vm.recentBatches.length === 0
              ? `<div class="py-8 text-center text-sm text-slate-500">暂无可回滚的管家自动合入批次。</div>`
              : `<div class="overflow-x-auto">
                <table class="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr class="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-500">
                      <th class="px-3 py-2.5">Batch ID</th>
                      <th class="px-3 py-2.5">Client</th>
                      <th class="px-3 py-2.5">提交数</th>
                      <th class="px-3 py-2.5">最后提交时间</th>
                      <th class="px-3 py-2.5">操作</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-100">
                  ${vm.recentBatches
                    .map(
                      (b) => `<tr class="hover:bg-slate-50/80">
                    <td class="px-3 py-2.5 font-mono text-xs text-slate-700">${escapeHtml(b.batch_id)}</td>
                    <td class="px-3 py-2.5 font-mono text-xs text-slate-600">${escapeHtml(b.client_id)}</td>
                    <td class="px-3 py-2.5">${b.cnt}</td>
                    <td class="px-3 py-2.5 font-mono text-xs text-slate-500">${escapeHtml(b.last_at)}</td>
                    <td class="px-3 py-2.5"><form method="post" action="/batches/${encodeURIComponent(b.batch_id)}/rollback?tab=governance" onsubmit="return confirm('确认逆序回滚批次 ${escapeHtml(b.batch_id)}？')"><button type="submit" class="${BTN_DANGER} px-2.5 py-1 text-xs">整批回滚</button></form></td>
                  </tr>`,
                    )
                    .join('')}
                  </tbody>
                </table>
              </div>`
          }
        </div>

        <div class="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <h2 class="mb-4 text-base font-semibold text-slate-900">本月哈希链审计日志（最近 ${vm.recentAudits.length} 条）</h2>
          ${
            vm.recentAudits.length === 0
              ? `<div class="py-8 text-center text-sm text-slate-500">本月尚无审计记录。</div>`
              : `<div class="overflow-x-auto">
                <table class="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr class="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-500">
                      <th class="px-3 py-2.5">#</th>
                      <th class="px-3 py-2.5">时间</th>
                      <th class="px-3 py-2.5">主体</th>
                      <th class="px-3 py-2.5">动作</th>
                      <th class="px-3 py-2.5">结果</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-100">
                  ${vm.recentAudits
                    .map(
                      (a) => `<tr class="hover:bg-slate-50/80">
                    <td class="px-3 py-2.5 font-mono text-xs text-slate-500">${a.seq}</td>
                    <td class="px-3 py-2.5 font-mono text-xs text-slate-500">${escapeHtml(a.timestamp)}</td>
                    <td class="px-3 py-2.5 font-mono text-xs text-slate-600">${escapeHtml(a.actor_user_id)}/${escapeHtml(a.actor_client_id)}</td>
                    <td class="px-3 py-2.5 font-medium text-slate-900">${escapeHtml(a.action)}</td>
                    <td class="px-3 py-2.5 font-mono text-xs text-slate-600">${escapeHtml(a.result)}</td>
                  </tr>`,
                    )
                    .join('')}
                  </tbody>
                </table>
              </div>`
          }
        </div>
      </section>
    </div>
  </main>
</div>

<script>
function switchTab(name) {
  document.querySelectorAll('#sidebar-nav button').forEach(b => {
    b.dataset.active = String(b.dataset.tab === name);
  });
  document.querySelectorAll('.panel').forEach(p => {
    p.classList.toggle('hidden', p.dataset.panel !== name);
  });
  const url = new URL(window.location.href);
  url.searchParams.set('tab', name);
  history.replaceState(null, '', url.toString());
}
document.querySelectorAll('#sidebar-nav button').forEach(btn => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});
function filterEntries(q) {
  const kw = q.trim().toLowerCase();
  document.querySelectorAll('#entries-table tbody tr').forEach(tr => {
    tr.style.display = !kw || tr.textContent.toLowerCase().includes(kw) ? '' : 'none';
  });
}
function copyToken() {
  const el = document.getElementById('minted-token');
  if (!el) return;
  navigator.clipboard?.writeText(el.textContent || '');
  alert('Token 已复制到剪贴板！');
}
</script>
</body>
</html>`;
}
