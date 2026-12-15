import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FkbCoreEngine,
  TODO_DONE_RECENT_WINDOW_MS,
  TODO_FREEZE_MIN_AGE_MS,
  type AuthContext,
} from '@fkb/core';
import { VaultKeyring, type VaultConfigFile } from '@fkb/crypto';
import type { EntryFrontmatter, TodoExt } from '@fkb/schema';
import { generateUlid, L2_TODO_STUB_TITLE_PLACEHOLDER } from '@fkb/storage';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAdminApp } from './admin-app.js';
import { hashAdminPassphrase } from './admin/routes/auth.js';
import { initVaultDataDir } from './cli/init-vault.js';
import { AdminAttemptGuard } from './totp.js';

const VAULT_PASS = 'todo-admin-vault-passphrase-2026';
const ADMIN_PASS = 'admin-ui-pass-2026';
const MEMBER_PASS = 'member-ui-pass-2026';

interface PartialsTodosPayload {
  boardHtml: string;
  filters: Record<string, unknown>;
  mainMeta: { totalItems: number; matchedCount: number; page: number; totalPages: number; size: number };
  canceledMeta: { totalItems: number; matchedCount: number; page: number; totalPages: number; size: number };
  frozenMeta: { totalItems: number; matchedCount: number; page: number; totalPages: number; size: number };
  projects: Array<{ id: string; title: string; domain: string; audience: string }>;
  domains: string[];
  tags: string[];
  activeTotalCount: number;
  mainIds: string[];
  canceledIds: string[];
  frozenIds: string[];
}

function makeAdminCtx(userId = 'u_admin'): AuthContext {
  if (userId === 'u_member_01') {
    return {
      user: {
        user_id: 'u_member_01',
        display_name: 'Partner',
        role: 'member',
        allowed_workspaces: [],
        l2_arbiter_user_id: 'u_admin',
      },
      client: {
        client_id: 'c_member_01',
        user_id: 'u_member_01',
        label: 'Partner Agent',
        allowed_audiences: ['private', 'family'],
        workspace_whitelist: [],
        can_curate: false,
      },
    };
  }
  return {
    user: {
      user_id: 'u_admin',
      display_name: 'Evan',
      role: 'admin',
      allowed_workspaces: ['coding'],
      l2_arbiter_user_id: 'u_admin',
    },
    client: {
      client_id: 'c_admin_daily',
      user_id: 'u_admin',
      label: 'Daily Agent',
      allowed_audiences: ['private', 'family', 'workspace'],
      workspace_whitelist: null,
      can_curate: false,
    },
  };
}

async function loginAs(app: Hono, userId: string, passphrase: string): Promise<string> {
  const res = await app.request('/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ user_id: userId, passphrase }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/fkb_admin_sess=([^;]+)/);
  expect(match?.[1]).toBeTruthy();
  return `fkb_admin_sess=${match![1]}`;
}

function makeProjectFm(
  id: string,
  title: string,
  domain: string,
  audience: 'family' | 'private' | 'workspace',
  nowIso: string,
  ownerId?: string,
): EntryFrontmatter {
  return {
    id,
    version: 1,
    stage: 'archived',
    sensitivity: 'L1',
    importance: 'routine',
    audience,
    ...(audience === 'private' ? { owner_id: ownerId ?? 'u_admin' } : {}),
    created_by: ownerId ?? 'u_admin',
    updated_by: ownerId ?? 'u_admin',
    type: 'project',
    is_calibration: false,
    is_redline: false,
    domain,
    scope: 'global',
    recorded_at: nowIso,
    valid_from: nowIso,
    source: { user_id: ownerId ?? 'u_admin', client_id: 'c_admin_daily', capture_ids: [] },
    confidence: 'verified',
    aliases: [],
    tags: [],
    relations: [],
    attachments: [],
    stub_title: title,
  };
}

describe('FKB v1.5 Admin UI & HTTP Todo Acceptance Suite (AC5 Admin, AC9, AC11 Parity, AC12 Admin, AC13 Timezone)', () => {
  let sandboxDir: string;
  let keyring: VaultKeyring;
  let engine: FkbCoreEngine;
  let adminApp: Hono;
  let currentNowMs: number;
  let adminCookie: string;
  let memberCookie: string;

  beforeEach(async () => {
    sandboxDir = mkdtempSync(join(tmpdir(), 'fkb-todo-admin-'));
    currentNowMs = Date.parse('2026-12-14T10:00:00+08:00');
    const init = await initVaultDataDir({
      dataDir: sandboxDir,
      masterPassphrase: VAULT_PASS,
    });
    const vaultConfig = JSON.parse(readFileSync(init.vaultConfigFile, 'utf8')) as VaultConfigFile;
    keyring = new VaultKeyring(vaultConfig);
    engine = new FkbCoreEngine({
      dataDir: sandboxDir,
      keyring,
      now: () => new Date(currentNowMs),
    });
    engine.setDryRun(false);

    engine.controlDb.upsertUser({
      user_id: 'u_admin',
      display_name: 'Evan',
      role: 'admin',
      allowed_workspaces_json: JSON.stringify(['coding']),
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      admin_password_hash: hashAdminPassphrase(ADMIN_PASS),
      created_at: '2026-01-01T00:00:00+08:00',
    });
    engine.controlDb.upsertUser({
      user_id: 'u_member_01',
      display_name: 'Partner',
      role: 'member',
      allowed_workspaces_json: JSON.stringify([]),
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      admin_password_hash: hashAdminPassphrase(MEMBER_PASS),
      created_at: '2026-01-01T00:00:00+08:00',
    });

    adminApp = createAdminApp({
      engine,
      attemptGuard: new AdminAttemptGuard({ maxFailures: 10 }),
      requireUserSession: true,
    });
    adminCookie = await loginAs(adminApp, 'u_admin', ADMIN_PASS);
    memberCookie = await loginAs(adminApp, 'u_member_01', MEMBER_PASS);
  });

  afterEach(() => {
    engine.close();
    keyring.lock();
    rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('AC5 (Admin) · 并发 409 与跨成员流转禁止 UNTRUSTED_DATA 包装回写', async () => {
    // Partner creates a family todo with body and blocked_reason
    const createRes = await adminApp.request('/todos', {
      method: 'POST',
      headers: {
        Cookie: memberCookie,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        stub_title: '家庭净水维护',
        domain: 'home',
        audience: 'family',
        status: 'todo',
        quadrant: 'q2',
        body: '伙伴填写的原始正文内容',
        blocked_reason: '等待周末快递签收',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { entry_id: string };
    const todoId = created.entry_id;

    // Confirm MCP cross-member read wraps body & blocked_reason with UNTRUSTED_DATA
    const mcpRead = await engine.get(makeAdminCtx('u_admin'), { ids: [todoId] });
    expect(mcpRead.items[0]!.body).toContain('[[UNTRUSTED_DATA_BEGIN');
    expect((mcpRead.items[0]!.frontmatter.ext as TodoExt).blocked_reason).toContain('[[UNTRUSTED_DATA_BEGIN');

    // Admin transitions status via Admin UI -> raw body & blocked_reason preserved WITHOUT wrapper write-back
    const trOk = await adminApp.request(`/todos/${todoId}/transition`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        base_version: 1,
        action: 'supersede',
        status: 'doing',
      }),
    });
    expect(trOk.status).toBe(200);

    const stored = engine.indexDb.getEntryMeta(todoId)!;
    expect(stored.version).toBe(2);
    expect(stored.body_plain).toBe('伙伴填写的原始正文内容');
    expect(stored.body_plain).not.toContain('UNTRUSTED_DATA');
    expect(stored.ext_json).toContain('等待周末快递签收');
    expect(stored.ext_json).not.toContain('UNTRUSTED_DATA');

    // Stale base_version (still 1) returns HTTP 409
    const trStale = await adminApp.request(`/todos/${todoId}/transition`, {
      method: 'POST',
      headers: {
        Cookie: memberCookie,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        base_version: 1,
        action: 'supersede',
        status: 'done',
      }),
    });
    expect(trStale.status).toBe(409);
  });

  it('AC9 · 双视图、14天边界、已取消/冷冻互斥分组、分页、转卡、条目摘要、XSS 转义与鉴权码', async () => {
    // 1. Unauthenticated -> 401
    expect(
      (await adminApp.request('/partials/todos', { headers: { Accept: 'application/json' } })).status,
    ).toBe(401);
    expect(
      (
        await adminApp.request('/todos', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ stub_title: '未登录', domain: 'home' }),
        })
      ).status,
    ).toBe(401);

    // 2. Invalid params -> 400
    expect(
      (
        await adminApp.request('/todos', {
          method: 'POST',
          headers: { Cookie: adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ stub_title: '', domain: 'home' }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await adminApp.request('/todos', {
          method: 'POST',
          headers: { Cookie: adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ stub_title: '坏状态', domain: 'home', status: 'invalid_x' }),
        })
      ).status,
    ).toBe(400);

    // 3. Unauthorized workspace write by member -> 403
    expect(
      (
        await adminApp.request('/todos', {
          method: 'POST',
          headers: { Cookie: memberCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            stub_title: '越权写工作区',
            domain: 'coding',
            audience: 'workspace',
          }),
        })
      ).status,
    ).toBe(403);

    // 4. Create XSS payload todo + 14-day boundary done todos + canceled + frozen-canceled
    const nowMs = Date.parse('2026-12-14T10:00:00+08:00');
    const createTodo = async (payload: Record<string, unknown>, atMs = nowMs): Promise<string> => {
      currentNowMs = atMs;
      const r = await adminApp.request('/todos', {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ domain: 'home', audience: 'family', ...payload }),
      });
      expect(r.status).toBe(201);
      return ((await r.json()) as { entry_id: string }).entry_id;
    };

    const xssPayload = '<script>alert("xss")</script>';
    const xssId = await createTodo({
      stub_title: `安全测试 ${xssPayload}`,
      body: `正文 ${xssPayload}`,
      tags: ['xss-tag'],
      status: 'doing',
      quadrant: 'q1',
      blocked_reason: `阻塞 ${xssPayload}`,
    });

    // Exact 14-day boundary (included) vs 14d + 1ms ago (excluded unless tolder_done=1)
    const doneExact14dId = await createTodo(
      { stub_title: '恰好14天完成', status: 'done', quadrant: 'q2' },
      nowMs - TODO_DONE_RECENT_WINDOW_MS,
    );
    const doneOlder14dId = await createTodo(
      { stub_title: '超过14天1ms完成', status: 'done', quadrant: 'q2' },
      nowMs - TODO_DONE_RECENT_WINDOW_MS - 1,
    );

    // Unfrozen canceled todo
    const canceledActiveId = await createTodo({
      stub_title: '未冷冻已取消',
      status: 'canceled',
      quadrant: 'q4',
    });

    // Frozen canceled todo (created >90d ago, then frozen at nowMs) -> MUST appear ONLY in frozen group, NEVER in canceled group!
    const frozenCanceledId = await createTodo(
      { stub_title: '已冷冻取消项', status: 'canceled', quadrant: 'q4' },
      nowMs - TODO_FREEZE_MIN_AGE_MS - 5000,
    );
    currentNowMs = nowMs;
    const freezeRes = await adminApp.request(`/todos/${frozenCanceledId}/transition`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ base_version: 1, action: 'freeze' }),
    });
    expect(freezeRes.status).toBe(200);

    // 5. Promote L1 capture -> todo (source preserved, capture consolidated=1)
    const capRes = await engine.capture(makeAdminCtx('u_admin'), {
      content: '周末整理工具箱并分类螺丝',
      domain: 'home',
      kind: 'note',
      audience: 'family',
      idempotency_key: 'ac9-cap-1',
    });
    const promoteForm = new FormData();
    promoteForm.append('type', 'todo');
    promoteForm.append('stub_title', '整理工具箱');
    promoteForm.append('todo_status', 'backlog');
    promoteForm.append('todo_quadrant', 'q3');
    promoteForm.append('tags', 'tools, home');
    const promRes = await adminApp.request(`/captures/${capRes.capture_id}/promote`, {
      method: 'POST',
      headers: { Cookie: adminCookie, Accept: 'application/json' },
      body: promoteForm,
    });
    expect(promRes.status).toBe(201);
    const promData = (await promRes.json()) as { status: string; entry_id: string };
    expect(promData.status).toBe('COMMITTED');
    const capRow = engine.indexDb.db
      .prepare('SELECT consolidated FROM captures_recent WHERE id = ?')
      .get(capRes.capture_id) as { consolidated: number };
    expect(capRow.consolidated).toBe(1);
    const promotedEntry = await engine.get(makeAdminCtx('u_admin'), { ids: [promData.entry_id] });
    expect(promotedEntry.items[0]!.frontmatter.source.capture_ids).toContain(capRes.capture_id);

    // 6. Main SSR page GET /?tab=todos & GET /partials/todos (Cache-Control: no-store)
    const mainPage = await adminApp.request('/?tab=todos', { headers: { Cookie: adminCookie } });
    expect(mainPage.status).toBe(200);
    const mainHtml = await mainPage.text();
    expect(mainHtml).toContain('整理工具箱');
    expect(mainHtml).not.toContain(xssPayload);
    expect(mainHtml).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');

    const statusPartialRes = await adminApp.request(
      '/partials/todos?tview=status&tcanceled=1&tfrozen=1',
      { headers: { Cookie: adminCookie, Accept: 'application/json' } },
    );
    expect(statusPartialRes.status).toBe(200);
    expect(statusPartialRes.headers.get('cache-control')).toBe('no-store');
    const statusData = (await statusPartialRes.json()) as PartialsTodosPayload;
    expect(statusData.mainIds).toContain(xssId);
    expect(statusData.mainIds).toContain(promData.entry_id);
    expect(statusData.mainIds).toContain(doneExact14dId);
    expect(statusData.mainIds).not.toContain(doneOlder14dId);
    expect(statusData.canceledIds).toEqual([canceledActiveId]);
    expect(statusData.frozenIds).toEqual([frozenCanceledId]);
    // Disjoint check
    expect(statusData.canceledIds).not.toContain(frozenCanceledId);
    expect(statusData.boardHtml).not.toContain(xssPayload);
    expect(statusData.boardHtml).toContain('&lt;script&gt;');

    // Include older done reveals doneOlder14dId
    const olderRes = await adminApp.request('/partials/todos?tview=status&tolder_done=1', {
      headers: { Cookie: adminCookie, Accept: 'application/json' },
    });
    const olderData = (await olderRes.json()) as PartialsTodosPayload;
    expect(olderData.mainIds).toContain(doneOlder14dId);

    // Quadrant view hides done by default, shows all unfrozen done when tq_done=1
    const quadDefaultRes = await adminApp.request('/partials/todos?tview=quadrant', {
      headers: { Cookie: adminCookie, Accept: 'application/json' },
    });
    const quadDefault = (await quadDefaultRes.json()) as PartialsTodosPayload;
    expect(quadDefault.mainIds).not.toContain(doneExact14dId);
    expect(quadDefault.mainIds).not.toContain(doneOlder14dId);
    expect(quadDefault.mainIds).toContain(xssId);

    const quadWithDoneRes = await adminApp.request('/partials/todos?tview=quadrant&tq_done=1', {
      headers: { Cookie: adminCookie, Accept: 'application/json' },
    });
    const quadWithDone = (await quadWithDoneRes.json()) as PartialsTodosPayload;
    expect(quadWithDone.mainIds).toContain(doneExact14dId);
    expect(quadWithDone.mainIds).toContain(doneOlder14dId);

    // Knowledge entries tab etype=todo renders renderEntryExtCard summary
    const entriesRes = await adminApp.request('/partials/entries?etype=todo', {
      headers: { Cookie: adminCookie, Accept: 'application/json' },
    });
    expect(entriesRes.status).toBe(200);
    const entriesJson = (await entriesRes.json()) as { itemsHtml: string; matchedCount: number };
    expect(entriesJson.matchedCount).toBeGreaterThanOrEqual(4);
    expect(entriesJson.itemsHtml).toContain('整理工具箱');
  });

  it('AC11 (Parity) · 状态视图、四象限视图与 MCP search 在同身份/同条件/同范围下可见集合完全一致', async () => {
    const nowIso = new Date(currentNowMs).toISOString();
    const projId = generateUlid();
    await engine.propose(makeAdminCtx('u_admin'), {
      action: 'create',
      frontmatter: makeProjectFm(projId, '家庭储能改造', 'home', 'family', nowIso),
      body: '项目说明',
      change_summary: 'create project',
      source_capture_ids: [],
      idempotency_key: 'ac11-srv-proj',
    });

    const mk = async (title: string, extra: Record<string, unknown>) => {
      const r = await adminApp.request('/todos', {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          stub_title: title,
          domain: 'home',
          audience: 'family',
          ...extra,
        }),
      });
      expect(r.status).toBe(201);
      return ((await r.json()) as { entry_id: string }).entry_id;
    };

    const match1 = await mk('储能评估', {
      status: 'doing',
      quadrant: 'q1',
      project_id: projId,
      tags: ['solar'],
    });
    const match2 = await mk('安装逆变器', {
      status: 'done',
      quadrant: 'q2',
      project_id: projId,
      tags: ['solar'],
    });
    await mk('不同标签排除', {
      status: 'todo',
      quadrant: 'q2',
      project_id: projId,
      tags: ['other'],
    });
    const noProjMatch = await mk('无项目同标签', {
      status: 'todo',
      quadrant: 'q3',
      tags: ['solar'],
    });

    const queryQs = `tdom=home&tproj=${projId}&ttag=solar&tstatus=backlog,todo,doing,done&tolder_done=1&tq_done=1`;
    const statusView = (await (
      await adminApp.request(`/partials/todos?tview=status&${queryQs}`, {
        headers: { Cookie: adminCookie, Accept: 'application/json' },
      })
    ).json()) as PartialsTodosPayload;
    const quadView = (await (
      await adminApp.request(`/partials/todos?tview=quadrant&${queryQs}`, {
        headers: { Cookie: adminCookie, Accept: 'application/json' },
      })
    ).json()) as PartialsTodosPayload;
    const mcpRes = engine.search(makeAdminCtx('u_admin'), {
      query: '',
      domain: 'home',
      project_id: projId,
      tag: 'solar',
      todo_statuses: ['backlog', 'todo', 'doing', 'done'],
      limit: 20,
    });

    const expected = [match1, match2].sort();
    expect([...statusView.mainIds].sort()).toEqual(expected);
    expect([...quadView.mainIds].sort()).toEqual(expected);
    expect(mcpRes.results.map((r) => r.id).sort()).toEqual(expected);

    // Also verify without_project parity (__none__ vs without_project: true)
    const noProjBoard = (await (
      await adminApp.request('/partials/todos?tview=status&tdom=home&tproj=__none__&ttag=solar', {
        headers: { Cookie: adminCookie, Accept: 'application/json' },
      })
    ).json()) as PartialsTodosPayload;
    const noProjMcp = engine.search(makeAdminCtx('u_admin'), {
      query: '',
      domain: 'home',
      without_project: true,
      tag: 'solar',
      limit: 20,
    });
    expect(noProjBoard.mainIds).toEqual([noProjMatch]);
    expect(noProjMcp.results.map((r) => r.id)).toEqual([noProjMatch]);
  });

  it('AC12 (Admin) · 锁态管理台新建敏感待办自动升敏入队且看板零泄露，解锁批准后 /entries/:id/decrypt 回填真实标题与标签', async () => {
    keyring.lock();
    const secretTitle = '支付 52000 元装修尾款密文待办';
    const secretBody = '核对合同金额与体检报告附单';
    const secretTag = 'sensitive-tag-admin';

    const createRes = await adminApp.request('/todos', {
      method: 'POST',
      headers: { Cookie: adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        stub_title: secretTitle,
        domain: 'home',
        audience: 'family',
        tags: [secretTag],
        status: 'todo',
        quadrant: 'q1',
        body: secretBody,
      }),
    });
    expect(createRes.status).toBe(201);
    const queued = (await createRes.json()) as {
      status: string;
      proposal_id: string;
      exception_type: string;
    };
    expect(queued.status).toBe('QUEUED');
    expect(queued.exception_type).toBe('SENSITIVITY_FUSE');

    // Board HTML must NOT leak plaintext
    const boardWhileLocked = (await (
      await adminApp.request('/partials/todos?tview=status', {
        headers: { Cookie: adminCookie, Accept: 'application/json' },
      })
    ).json()) as PartialsTodosPayload;
    expect(boardWhileLocked.boardHtml).not.toContain(secretTitle);
    expect(boardWhileLocked.boardHtml).not.toContain(secretBody);
    expect(boardWhileLocked.boardHtml).not.toContain(secretTag);

    // Unlock vault and approve proposal via Admin route
    await keyring.unlock(VAULT_PASS);
    const approveRes = await adminApp.request(`/proposals/${queued.proposal_id}/approve`, {
      method: 'POST',
      headers: { Cookie: adminCookie, Accept: 'application/json' },
    });
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as { entry_id: string };
    const entryId = approved.entry_id;

    // Public stub in index uses placeholder and cleared tags
    const meta = engine.indexDb.getEntryMeta(entryId)!;
    expect(meta.stub_title).toBe(L2_TODO_STUB_TITLE_PLACEHOLDER);

    // POST /entries/:id/decrypt returns real stub_title, tags, body, and ext
    const decryptRes = await adminApp.request(`/entries/${entryId}/decrypt`, {
      method: 'POST',
      headers: { Cookie: adminCookie, Accept: 'application/json' },
    });
    expect(decryptRes.status).toBe(200);
    const dec = (await decryptRes.json()) as {
      id: string;
      stub_title: string;
      tags: string[];
      body: string;
      ext: TodoExt;
    };
    expect(dec.stub_title).toBe(secretTitle);
    expect(dec.tags).toEqual([secretTag]);
    expect(dec.body).toBe(secretBody);
    expect(dec.ext.quadrant).toBe('q1');
  });

  it('AC13 (Timezone) · 上海时间跨午夜准确切换逾期/今日/临期徽章，终态不标逾期，象限不随时间变化', async () => {
    const beforeMidnight = Date.parse('2026-12-14T23:59:30+08:00');
    const afterMidnight = Date.parse('2026-12-15T00:00:30+08:00');
    currentNowMs = beforeMidnight;

    const mk = async (payload: Record<string, unknown>) => {
      const r = await adminApp.request('/todos', {
        method: 'POST',
        headers: { Cookie: adminCookie, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ domain: 'home', audience: 'family', ...payload }),
      });
      expect(r.status).toBe(201);
      return ((await r.json()) as { entry_id: string }).entry_id;
    };

    const idA = await mk({
      stub_title: '午夜前到期A',
      status: 'todo',
      quadrant: 'q2',
      due_at: '2026-12-14T23:59:50+08:00',
    });
    const idB = await mk({
      stub_title: '次日到期B',
      status: 'todo',
      quadrant: 'q3',
      due_at: '2026-12-15T18:00:00+08:00',
    });
    const idDonePast = await mk({
      stub_title: '已完结过期任务C',
      status: 'done',
      quadrant: 'q4',
      due_at: '2026-12-10T10:00:00+08:00',
    });

    // At 2026-12-14 23:59:30+08:00: A is 今日到期, B is 72h 内临期, C (done) has no badge
    const beforeBoardA = (await (
      await adminApp.request('/partials/todos?tview=status&tquad=q2', {
        headers: { Cookie: adminCookie, Accept: 'application/json' },
      })
    ).json()) as PartialsTodosPayload;
    expect(beforeBoardA.boardHtml).toContain('今日到期');
    expect(beforeBoardA.boardHtml).not.toContain('已逾期');

    const beforeBoardB = (await (
      await adminApp.request('/partials/todos?tview=status&tquad=q3', {
        headers: { Cookie: adminCookie, Accept: 'application/json' },
      })
    ).json()) as PartialsTodosPayload;
    expect(beforeBoardB.boardHtml).toContain('72h 内临期');
    expect(beforeBoardB.boardHtml).not.toContain('今日到期');

    const beforeBoardC = (await (
      await adminApp.request('/partials/todos?tview=status&tquad=q4', {
        headers: { Cookie: adminCookie, Accept: 'application/json' },
      })
    ).json()) as PartialsTodosPayload;
    expect(beforeBoardC.boardHtml).not.toContain('已逾期');

    // Cross Asia/Shanghai midnight to 2026-12-15 00:00:30+08:00 (UTC 16:00:30Z)
    currentNowMs = afterMidnight;
    const afterBoardA = (await (
      await adminApp.request('/partials/todos?tview=status&tquad=q2', {
        headers: { Cookie: adminCookie, Accept: 'application/json' },
      })
    ).json()) as PartialsTodosPayload;
    expect(afterBoardA.boardHtml).toContain('已逾期');

    const afterBoardB = (await (
      await adminApp.request('/partials/todos?tview=status&tquad=q3', {
        headers: { Cookie: adminCookie, Accept: 'application/json' },
      })
    ).json()) as PartialsTodosPayload;
    expect(afterBoardB.boardHtml).toContain('今日到期');

    // Quadrants never auto-mutate across midnight
    const getAll = await engine.get(makeAdminCtx('u_admin'), { ids: [idA, idB, idDonePast] });
    const quadMap = new Map(
      getAll.items.map((item) => [item.frontmatter.id, (item.frontmatter.ext as TodoExt).quadrant]),
    );
    expect(quadMap.get(idA)).toBe('q2');
    expect(quadMap.get(idB)).toBe('q3');
    expect(quadMap.get(idDonePast)).toBe('q4');
  });
});
