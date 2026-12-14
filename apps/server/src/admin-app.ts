import { existsSync } from 'node:fs';
import type { FkbCoreEngine } from '@fkb/core';
import { EntryFrontmatterSchema, type Audience, type EntryFrontmatter } from '@fkb/schema';
import type { AccessTicketRow, ClientCredentialRow } from '@fkb/storage';
import { Hono } from 'hono';
import { generateBearerToken, hashBearerToken } from './auth-gateway.js';
import { AdminAttemptGuard, verifyTotpCode } from './totp.js';

export interface AdminAppOptions {
  engine: FkbCoreEngine;
  totpSecret?: string;
  attemptGuard?: AdminAttemptGuard;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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
  const { engine, totpSecret } = opts;
  const guard = opts.attemptGuard ?? new AdminAttemptGuard();
  const app = new Hono();

  const getClientIp = (req: Request): string =>
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? '127.0.0.1';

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

  /* -------------------- SSR Dashboard (4 Modules) -------------------- */
  app.get('/', (c) => {
    const unlocked = engine.keyring.isUnlocked;
    const dryRun = engine.dryRun;
    const proposals = engine.controlDb.listPendingProposals();
    const pendingTickets = engine.controlDb.db
      .prepare(`SELECT * FROM access_tickets WHERE status = 'PENDING' ORDER BY created_at ASC`)
      .all() as AccessTicketRow[];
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

    const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>FKB Admin</title>
<style>body{font-family:system-ui,sans-serif;max-width:960px;margin:24px auto;padding:0 16px;line-height:1.5}
section{border:1px solid #ddd;border-radius:8px;padding:16px;margin-bottom:20px}
.card{background:#f9f9f9;padding:12px;border-radius:6px;margin:8px 0}
.badge{padding:2px 8px;border-radius:4px;font-weight:600}
.locked{background:#fee;color:#900}.unlocked{background:#efe;color:#060}</style></head>
<body>
<h1>FKB 管理面（本地独占）</h1>

<section>
<h2>1. L2 密钥环状态</h2>
<p>当前状态：<span class="badge ${unlocked ? 'unlocked' : 'locked'}">${unlocked ? 'UNLOCKED' : 'LOCKED'}</span></p>
<form method="post" action="/vault/unlock">
  <input type="password" name="passphrase" placeholder="输入主口令解锁 L2 私钥" required />
  <button type="submit">解锁密钥环</button>
</form>
<form method="post" action="/vault/lock" style="margin-top:8px">
  <button type="submit">立即锁定并清零内存</button>
</form>
</section>

<section>
<h2>2. 例外审批队列（${proposals.length} 条待裁决）</h2>
${proposals
  .map(
    (p) => `<div class="card">
  <div><strong>[${escapeHtml(p.exception_type)}]</strong> <code>${escapeHtml(p.proposal_id)}</code></div>
  <div>旧内容：${escapeHtml(p.old_summary_line ?? '（新建）')}</div>
  <div>建议修改：${escapeHtml(p.new_summary_line)}</div>
  <div>来源：${escapeHtml(p.source_line)}</div>
  <details><summary>查看载荷引用</summary><pre>${escapeHtml(p.payload_ref)}</pre></details>
  <form method="post" action="/proposals/${encodeURIComponent(p.proposal_id)}/approve" style="display:inline"><button type="submit">同意</button></form>
  <form method="post" action="/proposals/${encodeURIComponent(p.proposal_id)}/reject" style="display:inline"><button type="submit">拒绝</button></form>
</div>`,
  )
  .join('')}
</section>

<section>
<h2>3. L2 访问票据放行台（${pendingTickets.length} 条待审批）</h2>
${pendingTickets
  .map(
    (t) => `<div class="card">
  <div><strong>[${escapeHtml(t.mode)}]</strong> <code>${escapeHtml(t.ticket_id)}</code> — ${escapeHtml(t.user_id)} / ${escapeHtml(t.client_id)}</div>
  <div>意图：${escapeHtml(t.intent)}</div>
  <div>目标存根：<code>${escapeHtml(t.target_ids_json)}</code></div>
  <form method="post" action="/tickets/${encodeURIComponent(t.ticket_id)}/approve" style="display:inline">
    <input name="totp" placeholder="TOTP 6位码" />
    <button type="submit">批准（15分钟/3次）</button>
  </form>
  <form method="post" action="/tickets/${encodeURIComponent(t.ticket_id)}/deny" style="display:inline"><button type="submit">拒绝</button></form>
</div>`,
  )
  .join('')}
</section>

<section>
<h2>4. 凭证与批次治理（dry_run=${dryRun ? 'true' : 'false'}）</h2>
<form method="post" action="/dry-run">
  <input type="hidden" name="enabled" value="${dryRun ? 'false' : 'true'}" />
  <button type="submit">切换 auto_archive_dry_run 为 ${dryRun ? 'false' : 'true'}</button>
</form>
<h3>活跃凭证（${credentials.length}）</h3>
<ul>${credentials
  .map(
    (cr) =>
      `<li><code>${escapeHtml(cr.client_id)}</code> (${escapeHtml(cr.user_id)}, ${escapeHtml(cr.label)}, curate=${cr.can_curate}) ${
        cr.revoked_at
          ? '[已吊销]'
          : `<form method="post" action="/credentials/${encodeURIComponent(cr.client_id)}/revoke" style="display:inline"><button type="submit">吊销</button></form>`
      }</li>`,
  )
  .join('')}</ul>
<h3>管家自动合入批次（整批逆序回滚）</h3>
<ul>${recentBatches
  .map(
    (b) =>
      `<li><code>${escapeHtml(b.batch_id)}</code> (${b.cnt} commits, ${escapeHtml(b.last_at)})
      <form method="post" action="/batches/${encodeURIComponent(b.batch_id)}/rollback" style="display:inline"><button type="submit">整批回滚</button></form></li>`,
  )
  .join('')}</ul>
</section>
</body></html>`;

    return c.html(html);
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
      return c.json({ status: 'UNLOCKED' });
    } catch {
      guard.recordFailure(ip);
      return c.json({ error: 'Invalid master passphrase' }, 401);
    }
  });

  app.post('/vault/lock', (c) => {
    engine.keyring.lock();
    return c.json({ status: 'LOCKED' });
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
      // Archive L2-fused capture into vault_l2/archived + redacted Git stub + index.sqlite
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
      // P3 dedup: remove from ephemeral SessionEchoCache once resolved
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
    return c.json({ status: 'APPROVED', proposal_id: proposalId, entry_id: archivedEntryId });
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
    return c.json({ status: 'REJECTED', proposal_id: proposalId });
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
    return c.json({ status: 'APPROVED', ticket_id: ticketId });
  });

  app.post('/tickets/:id/deny', (c) => {
    const ticketId = c.req.param('id');
    const ticket = engine.controlDb.getAccessTicket(ticketId);
    if (!ticket || ticket.status !== 'PENDING') {
      return c.json({ error: 'Ticket not found or not pending' }, 404);
    }
    engine.controlDb.denyAccessTicket(ticketId);
    return c.json({ status: 'DENIED', ticket_id: ticketId });
  });

  /* ---------------- Module 4: Dry-Run, Revoke, Rollback -------------- */
  app.post('/dry-run', async (c) => {
    const body = await c.req.parseBody();
    const enabled = body['enabled'] === 'true';
    engine.setDryRun(enabled);
    return c.json({ auto_archive_dry_run: enabled });
  });

  app.post('/credentials', async (c) => {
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
    const rawToken = generateBearerToken();
    engine.controlDb.upsertClientCredential({
      client_id: body.client_id,
      user_id: body.user_id,
      label: body.label,
      auth_type: 'bearer',
      secret_hash: hashBearerToken(rawToken),
      allowed_audiences_json: JSON.stringify(body.allowed_audiences),
      workspace_whitelist_json:
        body.workspace_whitelist === undefined || body.workspace_whitelist === null
          ? null
          : JSON.stringify(body.workspace_whitelist),
      can_curate: body.can_curate ? 1 : 0,
      rate_limit_rpm: body.rate_limit_rpm ?? 60,
      daily_write_quota: body.daily_write_quota ?? 300,
      revoked_at: null,
      created_at: new Date().toISOString(),
    });
    return c.json({ client_id: body.client_id, bearer_token: rawToken }, 201);
  });

  app.post('/credentials/:clientId/revoke', (c) => {
    const clientId = c.req.param('clientId');
    engine.controlDb.db
      .prepare('UPDATE client_credentials SET revoked_at = ? WHERE client_id = ?')
      .run(new Date().toISOString(), clientId);
    return c.json({ status: 'REVOKED', client_id: clientId });
  });

  app.post('/batches/:batchId/rollback', (c) => {
    const batchId = c.req.param('batchId');
    const result = engine.rollbackBatch(batchId);
    return c.json({ status: 'ROLLED_BACK', batch_id: batchId, ...result });
  });

  return app;
}
