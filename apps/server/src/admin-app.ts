import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FkbCoreEngine } from '@fkb/core';
import { EntryFrontmatterSchema, type Audience, type EntryFrontmatter } from '@fkb/schema';
import type {
  AccessTicketRow,
  AuditLogRecord,
  ClientCredentialRow,
  EntryMetaRow,
  ProposalQueueRow,
  UserRow,
} from '@fkb/storage';
import { Hono, type Context } from 'hono';
import { escapeHtml, renderAdminDashboard, renderLoginPage } from './admin-ui.js';
import { generateBearerToken, hashBearerToken } from './auth-gateway.js';
import { AdminAttemptGuard, verifyTotpCode } from './totp.js';

export interface AdminAppOptions {
  engine: FkbCoreEngine;
  totpSecret?: string;
  /** Optional global admin login passphrase (recommended if ever exposed beyond 127.0.0.1). */
  adminPassphrase?: string;
  attemptGuard?: AdminAttemptGuard;
}

function prefersHtml(c: Context): boolean {
  const accept = c.req.header('accept') ?? '';
  return accept.includes('text/html') && !accept.includes('application/json');
}

function parseCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return null;
}

interface QueuedProposalPayload {
  action?: string;
  frontmatter?: EntryFrontmatter;
  body?: string;
  source_capture_ids?: string[];
  capture_id?: string;
  user_id?: string;
  client_id?: string;
  audience?: Audience;
  owner_id?: string;
  domain?: string;
  kind?: 'note' | 'event';
  content?: string;
  recorded_at?: string;
}

export function createAdminApp(opts: AdminAppOptions): Hono {
  const { engine, totpSecret, adminPassphrase } = opts;
  const guard = opts.attemptGuard ?? new AdminAttemptGuard();
  const sessionSecret = randomBytes(32);
  const app = new Hono();

  const currentDir = dirname(fileURLToPath(import.meta.url));
  const cssCandidates = [
    join(currentDir, 'assets', 'admin.css'),
    join(currentDir, '..', 'dist', 'assets', 'admin.css'),
  ];
  let cachedAdminCss: string | null = null;
  app.get('/assets/admin.css', (c) => {
    if (cachedAdminCss === null) {
      const found = cssCandidates.find((p) => existsSync(p));
      cachedAdminCss = found ? readFileSync(found, 'utf8') : '';
    }
    return c.body(cachedAdminCss, 200, {
      'Content-Type': 'text/css; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    });
  });

  const getClientIp = (req: Request): string =>
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? '127.0.0.1';

  const signSessionCookie = (expiresAtMs: number): string => {
    const expStr = String(expiresAtMs);
    const sig = createHmac('sha256', sessionSecret).update(expStr).digest('hex');
    return `${expStr}.${sig}`;
  };

  const verifySessionCookie = (raw: string | null): boolean => {
    if (!raw) return false;
    const [expStr, sig] = raw.split('.');
    if (!expStr || !sig) return false;
    const expMs = Number(expStr);
    if (!Number.isFinite(expMs) || expMs <= Date.now()) return false;
    const expected = createHmac('sha256', sessionSecret).update(expStr).digest('hex');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const checkTotpIfConfigured = (
    ip: string,
    code: string | undefined,
  ): { ok: true } | { ok: false; status: 401 | 429; error: string } => {
    if (!totpSecret) return { ok: true };
    if (guard.isBanned(ip)) {
      return { ok: false, status: 429, error: 'Too many failed attempts; IP temporarily banned' };
    }
    if (!code || !verifyTotpCode(totpSecret, code)) {
      guard.recordFailure(ip);
      return { ok: false, status: 401, error: 'Invalid TOTP code' };
    }
    guard.recordSuccess(ip);
    return { ok: true };
  };

  const respondOrRedirect = (
    c: Context,
    jsonPayload: Record<string, unknown>,
    flashMessage: string,
    status: 200 | 201 = 200,
    extraParams?: Record<string, string>,
  ) => {
    if (prefersHtml(c)) {
      const params = new URLSearchParams();
      const tab = c.req.query('tab');
      if (tab) params.set('tab', tab);
      params.set('msg', flashMessage);
      if (extraParams) {
        for (const [k, v] of Object.entries(extraParams)) params.set(k, v);
      }
      return c.redirect(`/?${params.toString()}`, 303);
    }
    return c.json(jsonPayload, status);
  };

  /* -------------------- Optional Global Admin Session ---------------- */
  if (adminPassphrase) {
    app.get('/login', (c) => {
      return c.html(renderLoginPage({ error: c.req.query('err'), requireTotp: Boolean(totpSecret) }));
    });

    app.post('/login', async (c) => {
      const ip = getClientIp(c.req.raw);
      if (guard.isBanned(ip)) {
        return c.json({ error: 'IP temporarily banned' }, 429);
      }
      const body = await c.req.parseBody();
      const pass = typeof body['passphrase'] === 'string' ? body['passphrase'] : '';
      const totp = typeof body['totp'] === 'string' ? body['totp'] : undefined;

      const passA = createHmac('sha256', sessionSecret).update(pass).digest();
      const passB = createHmac('sha256', sessionSecret).update(adminPassphrase).digest();
      const passOk = timingSafeEqual(passA, passB);
      const totpOk = !totpSecret || (Boolean(totp) && verifyTotpCode(totpSecret, totp!));

      if (!passOk || !totpOk) {
        guard.recordFailure(ip);
        if (prefersHtml(c)) return c.redirect('/login?err=口令或TOTP错误', 303);
        return c.json({ error: 'Invalid credentials' }, 401);
      }

      guard.recordSuccess(ip);
      const cookieVal = signSessionCookie(Date.now() + 8 * 60 * 60 * 1000);
      c.header('Set-Cookie', `fkb_admin_sess=${cookieVal}; HttpOnly; SameSite=Strict; Path=/`);
      if (prefersHtml(c)) return c.redirect('/', 303);
      return c.json({ status: 'LOGGED_IN' });
    });

    app.post('/logout', (c) => {
      c.header('Set-Cookie', 'fkb_admin_sess=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      if (prefersHtml(c)) return c.redirect('/login', 303);
      return c.json({ status: 'LOGGED_OUT' });
    });

    app.use('*', async (c, next) => {
      if (c.req.path === '/login' || c.req.path === '/assets/admin.css') return next();
      const token = parseCookie(c.req.header('cookie'), 'fkb_admin_sess');
      if (!verifySessionCookie(token)) {
        if (prefersHtml(c)) return c.redirect('/login', 303);
        return c.json({ error: 'Admin authentication required' }, 401);
      }
      return next();
    });
  }

  /* -------------------- Helper: Render Proposal Preview/Diff --------- */
  const renderProposalPreview = async (p: ProposalQueueRow): Promise<string> => {
    const preClass =
      'mt-2 overflow-x-auto whitespace-pre-wrap rounded-lg bg-slate-900 p-3 font-mono text-xs leading-relaxed text-slate-100';
    const isSealed = p.payload_ref.endsWith('.sealed') && existsSync(p.payload_ref);
    if (isSealed) {
      if (!engine.keyring.isUnlocked) {
        return '<p class="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">密钥环已锁定，请先在「密钥环与治理」解锁后查看 L2 密文预览。</p>';
      }
      try {
        const decrypted = await engine.vaultStore.unsealQuarantine<QueuedProposalPayload>(p.proposal_id);
        const text = decrypted.body ?? decrypted.content ?? JSON.stringify(decrypted, null, 2);
        return `<pre class="${preClass}">${escapeHtml(text)}</pre>`;
      } catch {
        return '<p class="mt-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">无法解密隔离区载荷。</p>';
      }
    }

    try {
      const parsed = JSON.parse(p.payload_ref) as QueuedProposalPayload;
      const newBody = parsed.body ?? parsed.content ?? '';
      const oldMeta = p.target_entry_id ? engine.indexDb.getEntryMeta(p.target_entry_id) : null;
      if (oldMeta?.body_plain) {
        return `<div class="mt-2 grid gap-3 md:grid-cols-2"><div><div class="text-xs font-semibold text-slate-500">旧正文</div><pre class="${preClass}">${escapeHtml(oldMeta.body_plain)}</pre></div><div><div class="text-xs font-semibold text-emerald-700">新正文</div><pre class="${preClass}">${escapeHtml(newBody)}</pre></div></div>`;
      }
      return `<pre class="${preClass}">${escapeHtml(newBody || p.payload_ref)}</pre>`;
    } catch {
      return `<pre class="${preClass}">${escapeHtml(p.payload_ref)}</pre>`;
    }
  };

  /* -------------------- SSR Dashboard (5 Tabs) ----------------------- */
  app.get('/', async (c) => {
    const proposalsRaw = engine.controlDb.listPendingProposals();
    const proposalPreviews = await Promise.all(proposalsRaw.map((p) => renderProposalPreview(p)));

    const pendingTickets = engine.controlDb.db
      .prepare(`SELECT * FROM access_tickets WHERE status = 'PENDING' ORDER BY created_at ASC`)
      .all() as AccessTicketRow[];
    const entries = engine.indexDb.db
      .prepare(
        `SELECT * FROM entries_meta WHERE stage != 'deleted' ORDER BY recorded_at DESC LIMIT 100`,
      )
      .all() as EntryMetaRow[];
    const users = engine.controlDb.db
      .prepare(`SELECT * FROM users ORDER BY created_at ASC`)
      .all() as UserRow[];
    const credentials = engine.controlDb.db
      .prepare(`SELECT * FROM client_credentials ORDER BY created_at DESC`)
      .all() as ClientCredentialRow[];
    const recentBatches = engine.controlDb.db
      .prepare(
        `SELECT batch_id, client_id, COUNT(*) AS cnt, MAX(committed_at) AS last_at
         FROM auto_commit_batches WHERE reverted_at IS NULL
         GROUP BY batch_id, client_id ORDER BY last_at DESC LIMIT 20`,
      )
      .all() as Array<{ batch_id: string; client_id: string; cnt: number; last_at: string }>;

    const ym = new Date().toISOString().slice(0, 7);
    const auditFile = join(engine.paths.auditDir, `audit-${ym}.jsonl`);
    let recentAudits: AuditLogRecord[] = [];
    if (existsSync(auditFile)) {
      recentAudits = readFileSync(auditFile, 'utf8')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .slice(-15)
        .reverse()
        .map((l) => JSON.parse(l) as AuditLogRecord);
    }

    const activeTab = c.req.query('tab') ?? 'proposals';
    return c.html(
      renderAdminDashboard({
        unlocked: engine.keyring.isUnlocked,
        dryRun: engine.dryRun,
        flash: c.req.query('msg'),
        mintedToken: c.req.query('minted'),
        activeTab,
        hasSessionAuth: Boolean(adminPassphrase),
        proposals: proposalsRaw.map((row, idx) => ({ row, previewHtml: proposalPreviews[idx] ?? '' })),
        pendingTickets,
        entries,
        users,
        credentials,
        recentBatches,
        recentAudits,
      }),
    );
  });

  /* -------------------- Module 1: Vault Unlock / Lock ---------------- */
  app.post('/vault/unlock', async (c) => {
    const ip = getClientIp(c.req.raw);
    if (guard.isBanned(ip)) {
      return c.json({ error: 'IP temporarily banned due to failed attempts' }, 429);
    }
    const body = await c.req.parseBody();
    const passphrase = typeof body['passphrase'] === 'string' ? body['passphrase'] : '';
    try {
      await engine.keyring.unlock(passphrase);
      guard.recordSuccess(ip);
      return respondOrRedirect(c, { status: 'UNLOCKED' }, 'L2 密钥环已解锁');
    } catch {
      guard.recordFailure(ip);
      return c.json({ error: 'Invalid master passphrase' }, 401);
    }
  });

  app.post('/vault/lock', (c) => {
    engine.keyring.lock();
    return respondOrRedirect(c, { status: 'LOCKED' }, 'L2 密钥环已锁定并清零内存');
  });

  /* -------------------- Module 2: Proposal Approval ------------------ */
  app.post('/proposals/:id/approve', async (c) => {
    const proposalId = c.req.param('id');
    const prop = engine.controlDb.getProposal(proposalId);
    if (!prop || prop.status !== 'PENDING') {
      return c.json({ error: 'Proposal not found or already resolved' }, 404);
    }

    const isSealedRef = prop.payload_ref.endsWith('.sealed') && existsSync(prop.payload_ref);
    let payload: QueuedProposalPayload;
    if (isSealedRef) {
      if (!engine.keyring.isUnlocked) {
        return c.json({ error: 'ERR_VAULT_LOCKED: unlock vault before approving L2 proposal' }, 423);
      }
      payload = await engine.vaultStore.unsealQuarantine<QueuedProposalPayload>(proposalId);
    } else {
      payload = JSON.parse(prop.payload_ref) as QueuedProposalPayload;
    }

    let archivedEntryId: string | null = null;
    if (payload.frontmatter) {
      const parsedFm = EntryFrontmatterSchema.parse(payload.frontmatter);
      const fm: EntryFrontmatter =
        payload.action === 'deprecate'
          ? { ...parsedFm, stage: 'deprecated' }
          : payload.action === 'freeze'
            ? { ...parsedFm, stage: 'frozen' }
            : payload.action === 'unfreeze'
              ? { ...parsedFm, stage: 'archived' }
              : parsedFm;
      const bodyText = payload.body ?? '';
      if (fm.sensitivity === 'L2') {
        await engine.vaultStore.sealArchived({
          id: fm.id,
          version: fm.version,
          body: bodyText,
          ...(fm.ext ? { ext: fm.ext } : {}),
        });
      }
      const commitSha = engine.gitRepo.commitEntry(fm, bodyText, {
        message: `approve(${fm.domain}): ${prop.new_summary_line}`,
        actorUserId: prop.arbiter_user_id,
        actorClientId: 'admin-ui',
      });
      engine.indexDb.upsertEntry(fm, fm.sensitivity === 'L2' ? null : bodyText, commitSha);
      engine.controlDb.setState('last_reconciled_git_head', commitSha);
      if (payload.source_capture_ids?.length) {
        engine.indexDb.markCapturesConsolidated(payload.source_capture_ids);
      }
      archivedEntryId = fm.id;
    } else if (payload.capture_id && payload.content) {
      const audience: Audience = payload.audience ?? 'private';
      const nowIso = payload.recorded_at ?? new Date().toISOString();
      const fm = EntryFrontmatterSchema.parse({
        id: payload.capture_id,
        version: 1,
        stage: 'archived',
        sensitivity: 'L2',
        importance: 'high',
        audience,
        ...(audience === 'private' ? { owner_id: payload.owner_id ?? prop.proposer_user_id } : {}),
        created_by: payload.user_id ?? prop.proposer_user_id,
        updated_by: payload.user_id ?? prop.proposer_user_id,
        type: 'fact',
        is_calibration: false,
        is_redline: false,
        domain: payload.domain ?? 'general',
        scope: 'global',
        recorded_at: nowIso,
        valid_from: nowIso,
        source: {
          user_id: payload.user_id ?? prop.proposer_user_id,
          client_id: payload.client_id ?? prop.proposer_client_id,
          capture_ids: [payload.capture_id],
        },
        confidence: 'verified',
        aliases: [],
        relations: [],
        attachments: [],
        stub_title: prop.new_summary_line.slice(0, 100),
      });
      await engine.vaultStore.sealArchived({
        id: fm.id,
        version: fm.version,
        body: payload.content,
      });
      const commitSha = engine.gitRepo.commitEntry(fm, payload.content, {
        message: `approve-l2(${fm.domain}): ${fm.stub_title}`,
        actorUserId: prop.arbiter_user_id,
        actorClientId: 'admin-ui',
      });
      engine.indexDb.upsertEntry(fm, null, commitSha);
      engine.controlDb.setState('last_reconciled_git_head', commitSha);
      archivedEntryId = fm.id;
    }

    const echoId = payload.capture_id ?? prop.target_entry_id;
    if (echoId) {
      engine.sessionEcho.remove(echoId);
    }
    if (isSealedRef) {
      engine.vaultStore.deleteQuarantine(proposalId);
    }

    engine.controlDb.resolveProposalStatus(proposalId, 'APPROVED');
    engine.auditStore.append({
      timestamp: new Date().toISOString(),
      actor_user_id: prop.arbiter_user_id,
      actor_client_id: 'admin-ui',
      action: 'PROPOSAL_APPROVED',
      target_ids: archivedEntryId ? [archivedEntryId] : [proposalId],
      result: `OK:${proposalId}`,
    });
    return respondOrRedirect(
      c,
      { status: 'APPROVED', proposal_id: proposalId, entry_id: archivedEntryId },
      `提案 ${proposalId} 已批准入库`,
    );
  });

  app.post('/proposals/:id/reject', (c) => {
    const proposalId = c.req.param('id');
    const prop = engine.controlDb.getProposal(proposalId);
    if (!prop || prop.status !== 'PENDING') {
      return c.json({ error: 'Proposal not found or already resolved' }, 404);
    }
    if (prop.target_entry_id) {
      engine.sessionEcho.remove(prop.target_entry_id);
    }
    engine.vaultStore.deleteQuarantine(proposalId);
    engine.controlDb.resolveProposalStatus(proposalId, 'REJECTED');
    engine.auditStore.append({
      timestamp: new Date().toISOString(),
      actor_user_id: prop.arbiter_user_id,
      actor_client_id: 'admin-ui',
      action: 'PROPOSAL_REJECTED',
      target_ids: prop.target_entry_id ? [prop.target_entry_id] : [proposalId],
      result: `REJECTED:${proposalId}`,
    });
    return respondOrRedirect(
      c,
      { status: 'REJECTED', proposal_id: proposalId },
      `提案 ${proposalId} 已拒绝`,
    );
  });

  /* -------------------- Module 3: Ticket TOTP Approval --------------- */
  app.post('/tickets/:id/approve', async (c) => {
    const ticketId = c.req.param('id');
    const ticket = engine.controlDb.getAccessTicket(ticketId);
    if (!ticket || ticket.status !== 'PENDING') {
      return c.json({ error: 'Ticket not found or not pending' }, 404);
    }
    const body = await c.req.parseBody();
    const totp = typeof body['totp'] === 'string' ? body['totp'] : undefined;
    const check = checkTotpIfConfigured(getClientIp(c.req.raw), totp);
    if (!check.ok) {
      return c.json({ error: check.error }, check.status);
    }
    engine.approveTicket(ticketId, 15, 3);
    return respondOrRedirect(
      c,
      { status: 'APPROVED', ticket_id: ticketId },
      `票据 ${ticketId} 已批准（15分钟/3次）`,
    );
  });

  app.post('/tickets/:id/deny', (c) => {
    const ticketId = c.req.param('id');
    const ticket = engine.controlDb.getAccessTicket(ticketId);
    if (!ticket || ticket.status !== 'PENDING') {
      return c.json({ error: 'Ticket not found or not pending' }, 404);
    }
    engine.controlDb.denyAccessTicket(ticketId);
    return respondOrRedirect(
      c,
      { status: 'DENIED', ticket_id: ticketId },
      `票据 ${ticketId} 已拒绝`,
    );
  });

  /* ---------------- Module 4: Users, Credentials, Rollback ----------- */
  app.post('/dry-run', async (c) => {
    const body = await c.req.parseBody();
    const enabled = body['enabled'] === 'true';
    engine.setDryRun(enabled);
    return respondOrRedirect(
      c,
      { auto_archive_dry_run: enabled },
      `auto_archive_dry_run 已切换为 ${enabled}`,
    );
  });

  app.post('/users', async (c) => {
    const isJson = (c.req.header('content-type') ?? '').includes('application/json');
    let userId: string;
    let displayName: string;
    let role: 'admin' | 'member';
    let allowedWorkspaces: string[];
    let arbiterId: string;

    if (isJson) {
      const b = await c.req.json<{
        user_id: string;
        display_name: string;
        role: 'admin' | 'member';
        allowed_workspaces?: string[];
        l2_arbiter_user_id: string;
      }>();
      userId = b.user_id;
      displayName = b.display_name;
      role = b.role;
      allowedWorkspaces = b.allowed_workspaces ?? [];
      arbiterId = b.l2_arbiter_user_id;
    } else {
      const b = await c.req.parseBody();
      userId = String(b['user_id'] ?? '').trim();
      displayName = String(b['display_name'] ?? '').trim();
      role = b['role'] === 'admin' ? 'admin' : 'member';
      const wsRaw = String(b['allowed_workspaces'] ?? '').trim();
      allowedWorkspaces = wsRaw ? wsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
      arbiterId = String(b['l2_arbiter_user_id'] ?? 'u_admin').trim();
    }

    engine.controlDb.upsertUser({
      user_id: userId,
      display_name: displayName,
      role,
      allowed_workspaces_json: JSON.stringify(allowedWorkspaces),
      l2_arbiter_user_id: arbiterId,
      status: 'ACTIVE',
      created_at: new Date().toISOString(),
    });

    return respondOrRedirect(
      c,
      { status: 'SAVED', user_id: userId },
      `成员 ${userId} (${displayName}) 已保存`,
      201,
    );
  });

  app.post('/credentials', async (c) => {
    const isJson = (c.req.header('content-type') ?? '').includes('application/json');
    let clientId: string;
    let userId: string;
    let label: string;
    let allowedAudiences: Audience[];
    let workspaceWhitelist: string[] | null;
    let canCurate: boolean;
    let rateLimitRpm = 60;
    let dailyWriteQuota = 300;

    if (isJson) {
      const body = await c.req.json<{
        client_id: string;
        user_id: string;
        label: string;
        allowed_audiences: Audience[];
        workspace_whitelist?: string[] | null;
        can_curate?: boolean;
        rate_limit_rpm?: number;
        daily_write_quota?: number;
      }>();
      clientId = body.client_id;
      userId = body.user_id;
      label = body.label;
      allowedAudiences = body.allowed_audiences;
      workspaceWhitelist = body.workspace_whitelist ?? null;
      canCurate = Boolean(body.can_curate);
      rateLimitRpm = body.rate_limit_rpm ?? 60;
      dailyWriteQuota = body.daily_write_quota ?? 300;
    } else {
      const b = await c.req.parseBody();
      clientId = String(b['client_id'] ?? '').trim();
      userId = String(b['user_id'] ?? '').trim();
      label = String(b['label'] ?? '').trim();
      allowedAudiences = String(b['allowed_audiences'] ?? 'private')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean) as Audience[];
      const wlRaw = String(b['workspace_whitelist'] ?? '').trim();
      workspaceWhitelist = wlRaw ? wlRaw.split(',').map((s) => s.trim()).filter(Boolean) : null;
      canCurate = b['can_curate'] === 'true';
    }

    const rawToken = generateBearerToken();
    engine.controlDb.upsertClientCredential({
      client_id: clientId,
      user_id: userId,
      label,
      auth_type: 'bearer',
      secret_hash: hashBearerToken(rawToken),
      allowed_audiences_json: JSON.stringify(allowedAudiences),
      workspace_whitelist_json: workspaceWhitelist === null ? null : JSON.stringify(workspaceWhitelist),
      can_curate: canCurate ? 1 : 0,
      rate_limit_rpm: rateLimitRpm,
      daily_write_quota: dailyWriteQuota,
      revoked_at: null,
      created_at: new Date().toISOString(),
    });
    return respondOrRedirect(
      c,
      { client_id: clientId, bearer_token: rawToken },
      `凭证 ${clientId} 已签发`,
      201,
      { minted: rawToken },
    );
  });

  app.post('/credentials/:clientId/revoke', (c) => {
    const clientId = c.req.param('clientId');
    engine.controlDb.db
      .prepare('UPDATE client_credentials SET revoked_at = ? WHERE client_id = ?')
      .run(new Date().toISOString(), clientId);
    return respondOrRedirect(
      c,
      { status: 'REVOKED', client_id: clientId },
      `凭证 ${clientId} 已吊销`,
    );
  });

  app.post('/batches/:batchId/rollback', (c) => {
    const batchId = c.req.param('batchId');
    const result = engine.rollbackBatch(batchId);
    return respondOrRedirect(
      c,
      { status: 'ROLLED_BACK', batch_id: batchId, ...result },
      `批次 ${batchId} 已逆序回滚（${result.revertedShas.length} 个提交）`,
    );
  });

  return app;
}
