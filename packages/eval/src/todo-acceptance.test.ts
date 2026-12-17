import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FkbCoreEngine,
  STEWARD_MAX_PER_24H,
  STEWARD_MAX_PER_BATCH,
  TODO_DUE_SOON_WINDOW_MS,
  TODO_FREEZE_MIN_AGE_MS,
  type AuthContext,
} from '@fkb/core';
import { VaultKeyring } from '@fkb/crypto';
import {
  EntryFrontmatterSchema,
  FkbError,
  ProposeInputSchema,
  type EntryFrontmatter,
  type ProposeInput,
  type ProposeOutput,
  type TodoExt,
} from '@fkb/schema';
import {
  generateUlid,
  L2_TODO_STUB_TITLE_PLACEHOLDER,
  parseEntryMarkdown,
  rebuildIndex,
  serializeEntryMarkdown,
} from '@fkb/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertZeroDiskLeak } from './disk-scan.js';

const adminDailyCtx: AuthContext = {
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

const adminStewardCtx: AuthContext = {
  user: adminDailyCtx.user,
  client: {
    client_id: 'c_admin_steward',
    user_id: 'u_admin',
    label: 'Muse',
    allowed_audiences: ['private', 'family', 'workspace'],
    workspace_whitelist: null,
    can_curate: true,
  },
};

const memberFamilyCtx: AuthContext = {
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
    label: 'Partner Daily',
    allowed_audiences: ['private', 'family'],
    workspace_whitelist: [],
    can_curate: false,
  },
};

const workspacePeerCtx: AuthContext = {
  user: {
    user_id: 'u_peer_ws',
    display_name: 'Coding Peer',
    role: 'member',
    allowed_workspaces: ['coding'],
    l2_arbiter_user_id: 'u_admin',
  },
  client: {
    client_id: 'c_peer_ws',
    user_id: 'u_peer_ws',
    label: 'IDE Peer',
    allowed_audiences: ['workspace'],
    workspace_whitelist: ['coding'],
    can_curate: false,
  },
};

const PASS = 'todo-acceptance-passphrase-2026';

function isoFromMs(ms: number): string {
  const shanghaiMs = ms + 8 * 60 * 60 * 1000;
  const d = new Date(shanghaiMs);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const millis = d.getUTCMilliseconds();
  const frac = millis ? `.${pad(millis, 3)}` : '';
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${frac}+08:00`;
}

function makeBaseEntry(
  overrides: Partial<EntryFrontmatter> & { id?: string; stub_title: string },
  ctx: AuthContext = adminDailyCtx,
  nowIso = '2026-12-14T08:00:00+08:00',
): EntryFrontmatter {
  return {
    id: overrides.id ?? generateUlid(),
    version: 1,
    stage: 'archived',
    sensitivity: 'L1',
    importance: 'routine',
    audience: 'family',
    created_by: ctx.user.user_id,
    updated_by: ctx.user.user_id,
    type: 'fact',
    is_calibration: false,
    is_redline: false,
    domain: 'home',
    scope: 'global',
    recorded_at: nowIso,
    valid_from: nowIso,
    source: { user_id: ctx.user.user_id, client_id: ctx.client.client_id, capture_ids: [] },
    confidence: 'verified',
    aliases: [],
    relations: [],
    attachments: [],
    ...overrides,
  };
}

function makeTodoFrontmatter(
  overrides: Partial<Omit<EntryFrontmatter, 'ext'>> & {
    id?: string;
    stub_title: string;
    ext?: Partial<TodoExt>;
  },
  ctx: AuthContext = adminDailyCtx,
  nowIso = '2026-12-14T08:00:00+08:00',
): EntryFrontmatter {
  const { ext, ...rest } = overrides;
  return makeBaseEntry(
    {
      type: 'todo',
      domain: 'home',
      ...rest,
      ext: {
        status: 'todo',
        quadrant: 'q2',
        priority: 'medium',
        ...ext,
      },
    },
    ctx,
    nowIso,
  );
}

describe('FKB v1.5 Todo Management Acceptance Suite (AC1–AC8, AC11–AC13 Core)', () => {
  let sandboxDir: string;
  let keyring: VaultKeyring;
  let currentNowMs: number;
  let engine: FkbCoreEngine;

  const adminActor = { userId: 'u_admin', verifiedSession: true } as const;
  const submitPropose = (
    ctx: AuthContext,
    input: Omit<ProposeInput, 'source_capture_ids'> & { source_capture_ids?: string[] },
  ) => engine.propose(ctx, { source_capture_ids: [], ...input });
  const expectQueued = (res: ProposeOutput): Extract<ProposeOutput, { status: 'QUEUED' }> => {
    expect(res.status).toBe('QUEUED');
    if (res.status !== 'QUEUED') throw new Error(`Expected QUEUED, got ${res.status}`);
    return res;
  };

  beforeEach(async () => {
    sandboxDir = mkdtempSync(join(tmpdir(), 'fkb-todo-ac-'));
    currentNowMs = Date.parse('2026-12-14T08:00:00+08:00');
    const vaultConfig = await VaultKeyring.initialize(PASS);
    keyring = new VaultKeyring(vaultConfig);
    engine = new FkbCoreEngine({
      dataDir: sandboxDir,
      keyring,
      now: () => new Date(currentNowMs),
    });
    engine.setDryRun(false);

    // Provision users for assignee & multi-member tests
    engine.controlDb.upsertUser({
      user_id: 'u_admin',
      display_name: 'Evan',
      role: 'admin',
      allowed_workspaces_json: JSON.stringify(['coding']),
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      created_at: '2026-01-01T00:00:00+08:00',
      web_state: 'ACTIVE',
      admin_password_hash: 'scrypt:seed',
      totp_secret_enc: 'v16-totp:seed-cipher',
      totp_binding_id: 'bind_u_admin_seed',
      totp_confirmed_at: '2026-01-01T00:00:00+08:00',
      mfa_ever_bound: 1,
    });
    engine.controlDb.upsertUser({
      user_id: 'u_member_01',
      display_name: 'Partner',
      role: 'member',
      allowed_workspaces_json: JSON.stringify([]),
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      created_at: '2026-01-01T00:00:00+08:00',
    });
    engine.controlDb.upsertUser({
      user_id: 'u_peer_ws',
      display_name: 'Coding Peer',
      role: 'member',
      allowed_workspaces_json: JSON.stringify(['coding']),
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      created_at: '2026-01-01T00:00:00+08:00',
    });
    engine.controlDb.upsertUser({
      user_id: 'u_disabled',
      display_name: 'Inactive User',
      role: 'member',
      allowed_workspaces_json: JSON.stringify(['coding']),
      l2_arbiter_user_id: 'u_admin',
      status: 'DISABLED',
      created_at: '2026-01-01T00:00:00+08:00',
    });
  });

  afterEach(() => {
    engine.close();
    keyring.lock();
    rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('AC1 · 契约：默认 priority=medium，拒绝缺 ext/私有指派他人/自填 completed_at/L3_POINTER，L2 Git 存根省 ext 可重建', async () => {
    // 1. Default priority=medium when omitted
    const parsedDefault = EntryFrontmatterSchema.parse(
      makeBaseEntry({
        type: 'todo',
        stub_title: '补齐净水器滤芯',
        ext: { status: 'backlog', quadrant: 'q2' },
      }),
    );
    expect((parsedDefault.ext as TodoExt).priority).toBe('medium');

    // 2. Full proposal without ext rejected
    const noExt = ProposeInputSchema.safeParse({
      action: 'create',
      frontmatter: makeBaseEntry({ type: 'todo', stub_title: '无 ext 待办' }),
      body: '内容',
      change_summary: '测试缺 ext',
      idempotency_key: 'ac1-no-ext',
    });
    expect(noExt.success).toBe(false);

    // 3. Private todo assigned to another user rejected
    const privateOther = EntryFrontmatterSchema.safeParse(
      makeTodoFrontmatter({
        audience: 'private',
        owner_id: 'u_admin',
        stub_title: '私有待办',
        ext: { status: 'todo', quadrant: 'q2', assignee_id: 'u_member_01' },
      }),
    );
    expect(privateOther.success).toBe(false);

    // 4. Client self-supplied completed_at rejected in propose
    await expect(
      submitPropose(adminDailyCtx, {
        action: 'create',
        frontmatter: makeTodoFrontmatter({
          stub_title: '自填完成时间',
          ext: {
            status: 'done',
            quadrant: 'q2',
            completed_at: '2026-12-14T08:00:00+08:00',
          },
        }),
        body: '不允许客户端自填 completed_at',
        change_summary: 'test completed_at',
        idempotency_key: 'ac1-self-completed-at',
      }),
    ).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });

    // 5. L3_POINTER todo rejected
    const l3Pointer = EntryFrontmatterSchema.safeParse(
      makeTodoFrontmatter({
        sensitivity: 'L3_POINTER',
        stub_title: 'L3 指针待办',
        ext: { status: 'todo', quadrant: 'q1' },
      }),
    );
    expect(l3Pointer.success).toBe(false);

    // 6. L2 Git stub omitting ext parses and rebuilds cleanly
    const l2StubFm = makeBaseEntry({
      type: 'todo',
      sensitivity: 'L2',
      stub_title: L2_TODO_STUB_TITLE_PLACEHOLDER,
      ext: undefined,
    });
    const serialized = serializeEntryMarkdown(l2StubFm, '');
    const reparsed = parseEntryMarkdown(serialized);
    expect(reparsed.frontmatter.type).toBe('todo');
    expect(reparsed.frontmatter.sensitivity).toBe('L2');
    expect(reparsed.frontmatter.ext).toBeUndefined();
    expect(reparsed.frontmatter.stub_title).toBe(L2_TODO_STUB_TITLE_PLACEHOLDER);
  });

  it('AC2 · 状态与时间：T1-T5 托管 completed_at、updated_at、清空 blocked_reason、非法跳转与重复提交', async () => {
    const id = generateUlid();
    const T1 = Date.parse('2026-12-14T09:00:00+08:00');
    const T2 = Date.parse('2026-12-14T10:00:00+08:00');
    const T3 = Date.parse('2026-12-14T11:00:00+08:00');
    const T4 = Date.parse('2026-12-14T12:00:00+08:00');
    const T5 = Date.parse('2026-12-14T13:00:00+08:00');

    // T1: create in backlog with blocked_reason
    currentNowMs = T1;
    const r1 = await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter(
        {
          id,
          stub_title: '更换空调滤网',
          ext: { status: 'backlog', quadrant: 'q2', blocked_reason: '等配件到货' },
        },
        adminDailyCtx,
        isoFromMs(T1),
      ),
      body: '准备清洗滤网',
      change_summary: 'T1 create',
      idempotency_key: 'ac2-t1',
    });
    expect(r1.status).toBe('COMMITTED');
    const g1 = await engine.get(adminDailyCtx, { ids: [id] });
    expect((g1.items[0]!.frontmatter.ext as TodoExt).completed_at).toBeUndefined();
    expect((g1.items[0]!.frontmatter.ext as TodoExt).blocked_reason).toBe('等配件到货');
    const u1 = g1.items[0]!.frontmatter.recorded_at;

    // Duplicate idempotent submit returns same result cleanly
    const r1Dup = await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter(
        {
          id,
          stub_title: '更换空调滤网',
          ext: { status: 'backlog', quadrant: 'q2', blocked_reason: '等配件到货' },
        },
        adminDailyCtx,
        isoFromMs(T1),
      ),
      body: '准备清洗滤网',
      change_summary: 'T1 create',
      idempotency_key: 'ac2-t1',
    });
    expect(r1Dup).toEqual(r1);

    // T2: complete -> completed_at = T2, blocked_reason cleared
    currentNowMs = T2;
    const r2 = await submitPropose(adminDailyCtx, {
      action: 'supersede',
      target_id: id,
      base_version: 1,
      frontmatter: makeTodoFrontmatter(
        {
          id,
          version: 2,
          stub_title: '更换空调滤网',
          ext: { status: 'done', quadrant: 'q2', blocked_reason: '残留阻塞应清空' },
        },
        adminDailyCtx,
        isoFromMs(T2),
      ),
      body: '已清洗并更换完成',
      change_summary: 'T2 done',
      idempotency_key: 'ac2-t2',
    });
    expect(r2.status).toBe('COMMITTED');
    const g2 = await engine.get(adminDailyCtx, { ids: [id] });
    expect(Date.parse((g2.items[0]!.frontmatter.ext as TodoExt).completed_at!)).toBe(T2);
    expect((g2.items[0]!.frontmatter.ext as TodoExt).blocked_reason).toBeUndefined();
    const u2 = g2.items[0]!.frontmatter.recorded_at;
    expect(Date.parse(u2)).toBeGreaterThan(Date.parse(u1));

    // T3: edit note while remaining done -> completed_at stays T2, updated_at advances to T3
    currentNowMs = T3;
    const r3 = await submitPropose(adminDailyCtx, {
      action: 'supersede',
      target_id: id,
      base_version: 2,
      frontmatter: makeTodoFrontmatter(
        {
          id,
          version: 3,
          stub_title: '更换空调滤网',
          ext: { status: 'done', quadrant: 'q2' },
        },
        adminDailyCtx,
        isoFromMs(T3),
      ),
      body: '已清洗并更换完成，补充质保记录',
      change_summary: 'T3 edit note',
      idempotency_key: 'ac2-t3',
    });
    expect(r3.status).toBe('COMMITTED');
    const g3 = await engine.get(adminDailyCtx, { ids: [id] });
    expect(Date.parse((g3.items[0]!.frontmatter.ext as TodoExt).completed_at!)).toBe(T2);
    const u3 = g3.items[0]!.frontmatter.recorded_at;
    expect(Date.parse(u3)).toBeGreaterThan(Date.parse(u2));

    // T4: reopen to todo -> completed_at cleared
    currentNowMs = T4;
    const r4 = await submitPropose(adminDailyCtx, {
      action: 'supersede',
      target_id: id,
      base_version: 3,
      frontmatter: makeTodoFrontmatter(
        {
          id,
          version: 4,
          stub_title: '更换空调滤网',
          ext: { status: 'todo', quadrant: 'q2' },
        },
        adminDailyCtx,
        isoFromMs(T4),
      ),
      body: '次卧滤网还需补换',
      change_summary: 'T4 reopen',
      idempotency_key: 'ac2-t4',
    });
    expect(r4.status).toBe('COMMITTED');
    const g4 = await engine.get(adminDailyCtx, { ids: [id] });
    expect((g4.items[0]!.frontmatter.ext as TodoExt).completed_at).toBeUndefined();
    const u4 = g4.items[0]!.frontmatter.recorded_at;
    expect(Date.parse(u4)).toBeGreaterThan(Date.parse(u3));

    // T5: complete again -> completed_at = T5
    currentNowMs = T5;
    const r5 = await submitPropose(adminDailyCtx, {
      action: 'supersede',
      target_id: id,
      base_version: 4,
      frontmatter: makeTodoFrontmatter(
        {
          id,
          version: 5,
          stub_title: '更换空调滤网',
          ext: { status: 'done', quadrant: 'q2' },
        },
        adminDailyCtx,
        isoFromMs(T5),
      ),
      body: '次卧滤网也已换完',
      change_summary: 'T5 done again',
      idempotency_key: 'ac2-t5',
    });
    expect(r5.status).toBe('COMMITTED');
    const g5 = await engine.get(adminDailyCtx, { ids: [id] });
    expect(Date.parse((g5.items[0]!.frontmatter.ext as TodoExt).completed_at!)).toBe(T5);
    expect(Date.parse(g5.items[0]!.frontmatter.recorded_at)).toBeGreaterThan(Date.parse(u4));

    // Canceled also clears blocked_reason and completed_at
    const cancelId = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({
        id: cancelId,
        stub_title: '准备购置投影幕布',
        ext: { status: 'doing', quadrant: 'q3', blocked_reason: '尺寸待定' },
      }),
      body: '初稿',
      change_summary: 'create cancel candidate',
      idempotency_key: 'ac2-cancel-1',
    });
    await submitPropose(adminDailyCtx, {
      action: 'supersede',
      target_id: cancelId,
      base_version: 1,
      frontmatter: makeTodoFrontmatter({
        id: cancelId,
        version: 2,
        stub_title: '准备购置投影幕布',
        ext: { status: 'canceled', quadrant: 'q3', blocked_reason: '应自动清空' },
      }),
      body: '改为直接投白墙',
      change_summary: 'cancel todo',
      idempotency_key: 'ac2-cancel-2',
    });
    const gCancel = await engine.get(adminDailyCtx, { ids: [cancelId] });
    expect((gCancel.items[0]!.frontmatter.ext as TodoExt).blocked_reason).toBeUndefined();
    expect((gCancel.items[0]!.frontmatter.ext as TodoExt).completed_at).toBeUndefined();

    // Invalid transition: trying to freeze an active (non-terminal) todo is rejected
    const activeId = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({
        id: activeId,
        stub_title: '进行中不可冻结',
        ext: { status: 'doing', quadrant: 'q2' },
      }),
      body: 'active',
      change_summary: 'active',
      idempotency_key: 'ac2-active',
    });
    await expect(
      submitPropose(adminDailyCtx, {
        action: 'freeze',
        target_id: activeId,
        base_version: 1,
        frontmatter: makeTodoFrontmatter({
          id: activeId,
          version: 2,
          stage: 'frozen',
          stub_title: '进行中不可冻结',
          ext: { status: 'doing', quadrant: 'q2' },
        }),
        body: 'active',
        change_summary: 'invalid freeze',
        idempotency_key: 'ac2-invalid-freeze',
      }),
    ).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });
  });

  it('AC3 · 常规直通：两种 dry_run 下常规待办直通可读，普通事实 dry-run 仍排队，管家配额拦截且日常不计配额', async () => {
    // 1. dry_run = true: routine L1 todo fast-tracks and is immediately readable; ordinary fact queues
    engine.setDryRun(true);
    const idDry = generateUlid();
    const dryTodo = await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({ id: idDry, stub_title: 'dry-run 直通待办' }),
      body: '直接落盘',
      change_summary: 'dry todo',
      idempotency_key: 'ac3-dry-todo',
    });
    expect(dryTodo.status).toBe('COMMITTED');
    const dryRead = await engine.get(adminDailyCtx, { ids: [idDry] });
    expect(dryRead.items).toHaveLength(1);
    expect(dryRead.items[0]!.frontmatter.stub_title).toBe('dry-run 直通待办');

    const dryFact = expectQueued(await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeBaseEntry({ type: 'fact', stub_title: 'dry-run 普通事实' }),
      body: '应进入 DRY_RUN_AUTO 队列',
      change_summary: 'dry fact',
      idempotency_key: 'ac3-dry-fact',
    }));
    expect(dryFact.exception_type).toBe('DRY_RUN_AUTO');

    // 2. dry_run = false: routine L1 todo also commits immediately
    engine.setDryRun(false);
    const idLive = generateUlid();
    const liveTodo = await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({ id: idLive, stub_title: 'live 直通待办' }),
      body: '立即落盘',
      change_summary: 'live todo',
      idempotency_key: 'ac3-live-todo',
    });
    expect(liveTodo.status).toBe('COMMITTED');

    // 3. Daily client commits many todos -> does NOT consume steward quota
    for (let i = 0; i < 14; i++) {
      const res = await submitPropose(adminDailyCtx, {
        action: 'create',
        frontmatter: makeTodoFrontmatter({ stub_title: `日常待办-${i}` }),
        body: '日常操作',
        change_summary: `daily-${i}`,
        idempotency_key: `ac3-daily-${i}`,
      });
      expect(res.status).toBe('COMMITTED');
    }

    // 4. Steward batch quota: 8 succeed in batch-A, 9th in batch-A is intercepted (QUOTA_CIRCUIT_BREAK)
    for (let i = 0; i < STEWARD_MAX_PER_BATCH; i++) {
      const res = await submitPropose(adminStewardCtx, {
        action: 'create',
        batch_id: 'batch-A',
        frontmatter: makeTodoFrontmatter({ stub_title: `管家批A-${i}` }, adminStewardCtx),
        body: '管家整理',
        change_summary: `steward-a-${i}`,
        idempotency_key: `ac3-steward-a-${i}`,
      });
      expect(res.status).toBe('COMMITTED');
    }
    const ninthBatch = expectQueued(await submitPropose(adminStewardCtx, {
      action: 'create',
      batch_id: 'batch-A',
      frontmatter: makeTodoFrontmatter({ stub_title: '管家批A-第9条' }, adminStewardCtx),
      body: '超批内配额',
      change_summary: 'steward-a-9',
      idempotency_key: 'ac3-steward-a-9',
    }));
    expect(ninthBatch.exception_type).toBe('QUOTA_CIRCUIT_BREAK');

    // 5. Rolling 24h quota: 4 more in batch-B reach 12 total; 13th in batch-B is intercepted
    for (let i = 0; i < STEWARD_MAX_PER_24H - STEWARD_MAX_PER_BATCH; i++) {
      const res = await submitPropose(adminStewardCtx, {
        action: 'create',
        batch_id: 'batch-B',
        frontmatter: makeTodoFrontmatter({ stub_title: `管家批B-${i}` }, adminStewardCtx),
        body: '管家整理B',
        change_summary: `steward-b-${i}`,
        idempotency_key: `ac3-steward-b-${i}`,
      });
      expect(res.status).toBe('COMMITTED');
    }
    const thirteenth24h = expectQueued(await submitPropose(adminStewardCtx, {
      action: 'create',
      batch_id: 'batch-B',
      frontmatter: makeTodoFrontmatter({ stub_title: '管家24h-第13条' }, adminStewardCtx),
      body: '超24h配额',
      change_summary: 'steward-b-13',
      idempotency_key: 'ac3-steward-b-13',
    }));
    expect(thirteenth24h.exception_type).toBe('QUOTA_CIRCUIT_BREAK');
  });

  it('AC4 · 审批边界与 L3 零落盘：两档 dry_run 均拦下越界提案，各字段合成 L3 样本零字节落盘', async () => {
    const todoId = generateUlid();
    const factId = generateUlid();
    const highTodoId = generateUlid();
    const redlineTodoId = generateUlid();

    engine.setDryRun(false);
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({ id: todoId, stub_title: '基准待办' }),
      body: '基准正文',
      change_summary: 'seed todo',
      idempotency_key: 'ac4-seed-todo',
    });
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeBaseEntry({ id: factId, type: 'fact', stub_title: '基准事实' }),
      body: '事实正文',
      change_summary: 'seed fact',
      idempotency_key: 'ac4-seed-fact',
    });
    // Create high-importance & redline+calibration todos via approval queue
    const highQueued = expectQueued(await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({
        id: highTodoId,
        importance: 'high',
        stub_title: '高重要度待办',
      }),
      body: '高重要度',
      change_summary: 'seed high todo',
      idempotency_key: 'ac4-seed-high',
    }));
    await engine.approveProposal(highQueued.proposal_id, adminActor);

    const redlineQueued = expectQueued(await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({
        id: redlineTodoId,
        is_redline: true,
        is_calibration: true,
        redline_l1_summary: '安全红线待办摘要',
        stub_title: '红线校准待办',
      }),
      body: '红线与校准',
      change_summary: 'seed redline todo',
      idempotency_key: 'ac4-seed-redline',
    }));
    await engine.approveProposal(redlineQueued.proposal_id, adminActor);

    for (const dryRun of [true, false]) {
      engine.setDryRun(dryRun);
      const tag = dryRun ? 'dry' : 'live';

      // Cross-type fact -> todo rejected
      await expect(
        submitPropose(adminDailyCtx, {
          action: 'supersede',
          target_id: factId,
          base_version: 1,
          frontmatter: makeTodoFrontmatter({ id: factId, version: 2, stub_title: '跨类型转待办' }),
          body: '跨类型',
          change_summary: `cross-type-${tag}`,
          idempotency_key: `ac4-cross-type-${tag}`,
        }),
      ).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });

      // Cross-ID supersede rejected
      await expect(
        submitPropose(adminDailyCtx, {
          action: 'supersede',
          target_id: todoId,
          base_version: 1,
          frontmatter: makeTodoFrontmatter({ id: generateUlid(), stub_title: '跨ID取代' }),
          body: '跨ID',
          change_summary: `cross-id-${tag}`,
          idempotency_key: `ac4-cross-id-${tag}`,
        }),
      ).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });

      // Forged stage='frozen' on create rejected
      await expect(
        submitPropose(adminDailyCtx, {
          action: 'create',
          frontmatter: makeTodoFrontmatter({ stage: 'frozen', stub_title: '伪造阶段' }),
          body: '伪造',
          change_summary: `forged-stage-${tag}`,
          idempotency_key: `ac4-forged-stage-${tag}`,
        }),
      ).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });

      // Clearing is_calibration / is_redline on existing entry queues (cannot fast-track)
      const clearFlags = await submitPropose(adminDailyCtx, {
        action: 'supersede',
        target_id: redlineTodoId,
        base_version: 1,
        frontmatter: makeTodoFrontmatter({
          id: redlineTodoId,
          version: 2,
          is_redline: false,
          is_calibration: false,
          stub_title: '企图清红线校准',
        }),
        body: '清标志',
        change_summary: `clear-flags-${tag}`,
        idempotency_key: `ac4-clear-flags-${tag}`,
      });
      expect(clearFlags.status).toBe('QUEUED');

      // Modifying high-importance todo queues
      const modHigh = await submitPropose(adminDailyCtx, {
        action: 'supersede',
        target_id: highTodoId,
        base_version: 1,
        frontmatter: makeTodoFrontmatter({
          id: highTodoId,
          version: 2,
          importance: 'routine',
          stub_title: '降级高重要度',
        }),
        body: '降级',
        change_summary: `mod-high-${tag}`,
        idempotency_key: `ac4-mod-high-${tag}`,
      });
      expect(modHigh.status).toBe('QUEUED');

      // Deprecate queues as DESTRUCTIVE
      const dep = expectQueued(await submitPropose(adminDailyCtx, {
        action: 'deprecate',
        target_id: todoId,
        base_version: 1,
        frontmatter: makeTodoFrontmatter({
          id: todoId,
          version: 2,
          stage: 'deprecated',
          stub_title: '作废待办',
        }),
        body: '作废',
        change_summary: `dep-${tag}`,
        idempotency_key: `ac4-dep-${tag}`,
      }));
      expect(dep.exception_type).toBe('DESTRUCTIVE');

      // Observation knowledge_kind on todo rejected
      await expect(
        submitPropose(adminDailyCtx, {
          action: 'create',
          frontmatter: makeTodoFrontmatter({
            knowledge_kind: 'observation',
            stub_title: '观察型待办',
          }),
          body: '观察',
          change_summary: `obs-${tag}`,
          idempotency_key: `ac4-obs-${tag}`,
        }),
      ).rejects.toBeInstanceOf(FkbError);

      // L2 todo queues as SENSITIVITY_FUSE
      const l2Todo = expectQueued(await submitPropose(adminDailyCtx, {
        action: 'create',
        frontmatter: makeTodoFrontmatter({
          sensitivity: 'L2',
          stub_title: '显式L2待办',
        }),
        body: '需要锁态密文处理',
        change_summary: `l2-${tag}`,
        idempotency_key: `ac4-l2-${tag}`,
      }));
      expect(l2Todo.exception_type).toBe('SENSITIVITY_FUSE');
    }

    // L3 zero-disk-leak scan across stub_title, body, tags, change_summary, and blocked_reason (even when status='done'!)
    const l3Samples = [
      { field: 'stub_title', token: 'sk-syntheticL3TitleSecretToken00001' },
      { field: 'body', token: 'sk-syntheticL3BodySecretToken000002' },
      { field: 'tags', token: 'sk-syntheticL3TagSecretToken0000003' },
      { field: 'change_summary', token: 'sk-syntheticL3SummarySecretToken004' },
      { field: 'blocked_reason', token: 'sk-syntheticL3BlockedSecretToken005' },
    ] as const;

    for (const sample of l3Samples) {
      await expect(
        submitPropose(adminDailyCtx, {
          action: 'create',
          frontmatter: makeTodoFrontmatter({
            stub_title: sample.field === 'stub_title' ? `标题含 ${sample.token}` : '正常标题',
            tags: sample.field === 'tags' ? [sample.token] : ['clean'],
            ext: {
              status: sample.field === 'blocked_reason' ? 'done' : 'todo',
              quadrant: 'q1',
              ...(sample.field === 'blocked_reason' ? { blocked_reason: `阻塞 ${sample.token}` } : {}),
            },
          }),
          body: sample.field === 'body' ? `正文含 ${sample.token}` : '正常正文',
          change_summary: sample.field === 'change_summary' ? `摘要 ${sample.token}` : '正常摘要',
          idempotency_key: `ac4-l3-${sample.field}`,
        }),
      ).rejects.toMatchObject({ code: 'ERR_L3_RAW_FORBIDDEN' });
    }

    assertZeroDiskLeak(
      sandboxDir,
      l3Samples.map((s) => s.token),
    );
  });

  it('AC5 · 分工与并发（核心）：跨成员认领完成家庭/工作区任务、越权与非法指派拦截、并发同版本冲突', async () => {
    // Family task created by admin, claimed & completed by u_member_01 (no CONFLICT!)
    const famId = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({
        id: famId,
        audience: 'family',
        domain: 'home',
        stub_title: '周末采购蔬菜',
        ext: { status: 'todo', quadrant: 'q2' },
      }),
      body: '青菜和番茄',
      change_summary: 'create family todo',
      idempotency_key: 'ac5-fam-1',
    });

    const claimed = await submitPropose(memberFamilyCtx, {
      action: 'supersede',
      target_id: famId,
      base_version: 1,
      frontmatter: makeTodoFrontmatter(
        {
          id: famId,
          version: 2,
          audience: 'family',
          domain: 'home',
          stub_title: '周末采购蔬菜',
          ext: { status: 'doing', quadrant: 'q2', assignee_id: 'u_member_01' },
        },
        memberFamilyCtx,
      ),
      body: '我已出门采购',
      change_summary: 'partner claims',
      idempotency_key: 'ac5-fam-2',
    });
    expect(claimed.status).toBe('COMMITTED');

    const completed = await submitPropose(memberFamilyCtx, {
      action: 'supersede',
      target_id: famId,
      base_version: 2,
      frontmatter: makeTodoFrontmatter(
        {
          id: famId,
          version: 3,
          audience: 'family',
          domain: 'home',
          stub_title: '周末采购蔬菜',
          ext: { status: 'done', quadrant: 'q2', assignee_id: 'u_member_01' },
        },
        memberFamilyCtx,
      ),
      body: '已放进冰箱',
      change_summary: 'partner completes',
      idempotency_key: 'ac5-fam-3',
    });
    expect(completed.status).toBe('COMMITTED');

    // Workspace task created by admin, claimed & completed by workspace peer
    const wsId = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({
        id: wsId,
        audience: 'workspace',
        domain: 'coding',
        stub_title: '排查构建缓存',
        ext: { status: 'todo', quadrant: 'q1' },
      }),
      body: '检查 pnpm cache',
      change_summary: 'create ws todo',
      idempotency_key: 'ac5-ws-1',
    });
    const wsDone = await submitPropose(workspacePeerCtx, {
      action: 'supersede',
      target_id: wsId,
      base_version: 1,
      frontmatter: makeTodoFrontmatter(
        {
          id: wsId,
          version: 2,
          audience: 'workspace',
          domain: 'coding',
          stub_title: '排查构建缓存',
          ext: { status: 'done', quadrant: 'q1', assignee_id: 'u_peer_ws' },
        },
        workspacePeerCtx,
      ),
      body: '已清理缓存并恢复构建',
      change_summary: 'peer completes ws todo',
      idempotency_key: 'ac5-ws-2',
    });
    expect(wsDone.status).toBe('COMMITTED');

    // Unauthorized workspace access by family-only member rejected
    await expect(
      submitPropose(memberFamilyCtx, {
        action: 'supersede',
        target_id: wsId,
        base_version: 2,
        frontmatter: makeTodoFrontmatter(
          {
            id: wsId,
            version: 3,
            audience: 'workspace',
            domain: 'coding',
            stub_title: '无权改工作区待办',
          },
          memberFamilyCtx,
        ),
        body: '越权',
        change_summary: 'unauth ws',
        idempotency_key: 'ac5-unauth-ws',
      }),
    ).rejects.toMatchObject({ code: 'ERR_SPACE_FORBIDDEN' });

    // Private todo of member cannot be accessed or updated by admin (INV-04)
    const privId = generateUlid();
    await submitPropose(memberFamilyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter(
        {
          id: privId,
          audience: 'private',
          owner_id: 'u_member_01',
          domain: 'personal',
          stub_title: '成员私人待办',
          ext: { status: 'todo', quadrant: 'q2', assignee_id: 'u_member_01' },
        },
        memberFamilyCtx,
      ),
      body: '私密安排',
      change_summary: 'member private',
      idempotency_key: 'ac5-priv-1',
    });
    await expect(
      submitPropose(adminDailyCtx, {
        action: 'supersede',
        target_id: privId,
        base_version: 1,
        frontmatter: makeTodoFrontmatter({
          id: privId,
          version: 2,
          audience: 'private',
          owner_id: 'u_member_01',
          domain: 'personal',
          stub_title: '管理员企图跨私有修改',
        }),
        body: '跨私有',
        change_summary: 'admin cross priv',
        idempotency_key: 'ac5-priv-admin-write',
      }),
    ).rejects.toMatchObject({ code: 'ERR_SPACE_FORBIDDEN' });
    const adminReadPriv = await engine.get(adminDailyCtx, { ids: [privId] });
    expect(adminReadPriv.items).toHaveLength(0);

    // Invalid assignees: disabled, unknown, user without workspace permission
    for (const [label, assigneeId, audience, domain] of [
      ['disabled', 'u_disabled', 'family', 'home'],
      ['unknown', 'u_ghost_999', 'family', 'home'],
      ['no-ws-perm', 'u_member_01', 'workspace', 'coding'],
    ] as const) {
      await expect(
        submitPropose(adminDailyCtx, {
          action: 'create',
          frontmatter: makeTodoFrontmatter({
            audience,
            domain,
            stub_title: `非法指派-${label}`,
            ext: { status: 'todo', quadrant: 'q2', assignee_id: assigneeId },
          }),
          body: 'bad assignee',
          change_summary: `bad-assignee-${label}`,
          idempotency_key: `ac5-bad-assignee-${label}`,
        }),
      ).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });
    }

    // Concurrent same-version supersede: only one succeeds, the other throws optimistic lock conflict
    const concId = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({ id: concId, stub_title: '并发测试待办' }),
      body: '初始正文',
      change_summary: 'create conc',
      idempotency_key: 'ac5-conc-0',
    });
    const [resA, resB] = await Promise.allSettled([
      submitPropose(adminDailyCtx, {
        action: 'supersede',
        target_id: concId,
        base_version: 1,
        frontmatter: makeTodoFrontmatter({
          id: concId,
          version: 2,
          stub_title: '并发测试待办',
          ext: { status: 'doing', quadrant: 'q1' },
        }),
        body: '分支A更新',
        change_summary: 'conc A',
        idempotency_key: 'ac5-conc-a',
      }),
      submitPropose(memberFamilyCtx, {
        action: 'supersede',
        target_id: concId,
        base_version: 1,
        frontmatter: makeTodoFrontmatter(
          {
            id: concId,
            version: 2,
            stub_title: '并发测试待办',
            ext: { status: 'doing', quadrant: 'q2' },
          },
          memberFamilyCtx,
        ),
        body: '分支B更新',
        change_summary: 'conc B',
        idempotency_key: 'ac5-conc-b',
      }),
    ]);
    const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
    const rejected = [resA, resB].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'ERR_OPTIMISTIC_LOCK_CONFLICT',
    });
  });

  it('AC6 · 检索与历史：组合筛选、无截止/端点/等价时区/同分排序、v1/v2 历史一致过滤、todo_meta、L2 与流水零命中', async () => {
    const projA = generateUlid();
    const projB = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeBaseEntry({ id: projA, type: 'project', domain: 'home', stub_title: '项目甲' }),
      body: '项目甲说明',
      change_summary: 'proj A',
      idempotency_key: 'ac6-proj-a',
    });
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeBaseEntry({ id: projB, type: 'project', domain: 'home', stub_title: '项目乙' }),
      body: '项目乙说明',
      change_summary: 'proj B',
      idempotency_key: 'ac6-proj-b',
    });

    // T1: Todo H starts as v1 (assignee=u_admin, projA, doing, q1, due=2026-12-20T12:00:00+08:00)
    const t1Ms = Date.parse('2026-12-14T09:00:00+08:00');
    const t2Ms = Date.parse('2026-12-14T15:00:00+08:00');
    currentNowMs = t1Ms;

    const histId = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter(
        {
          id: histId,
          domain: 'home',
          tags: ['alpha'],
          stub_title: '历史演化待办',
          ext: {
            status: 'doing',
            quadrant: 'q1',
            priority: 'high',
            assignee_id: 'u_admin',
            project_id: projA,
            due_at: '2026-12-20T12:00:00+08:00',
          },
        },
        adminDailyCtx,
        isoFromMs(t1Ms),
      ),
      body: '版本一正文',
      change_summary: 'hist v1',
      idempotency_key: 'ac6-hist-v1',
    });

    // Another todo without due_at and two todos with identical quadrant/priority/due_at/recorded_at for tie-break
    const noDueId = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter(
        {
          id: noDueId,
          domain: 'home',
          tags: ['alpha'],
          stub_title: '无截止待办',
          ext: { status: 'todo', quadrant: 'q2', priority: 'low' },
        },
        adminDailyCtx,
        isoFromMs(t1Ms),
      ),
      body: '无截止时间',
      change_summary: 'no due',
      idempotency_key: 'ac6-nodue',
    });

    const tieId1 = '01JEXXXXXXXXXXXXXXXX000001';
    const tieId2 = '01JEXXXXXXXXXXXXXXXX000002';
    for (const [tid, title] of [
      [tieId2, '同分后序'],
      [tieId1, '同分前序'],
    ] as const) {
      await submitPropose(adminDailyCtx, {
        action: 'create',
        frontmatter: makeTodoFrontmatter(
          {
            id: tid,
            domain: 'home',
            tags: ['tie'],
            stub_title: title,
            ext: {
              status: 'todo',
              quadrant: 'q1',
              priority: 'medium',
              due_at: '2026-12-18T10:00:00+08:00',
            },
          },
          adminDailyCtx,
          isoFromMs(t1Ms),
        ),
        body: '同分排序验证',
        change_summary: `tie ${tid}`,
        idempotency_key: `ac6-tie-${tid}`,
      });
    }

    // Create an unconsolidated capture and an L2 todo -> must return zero hits under todo-specific filter
    await engine.capture(adminDailyCtx, {
      content: '流水提及 alpha 与 历史演化待办',
      domain: 'home',
      kind: 'note',
      audience: 'family',
      idempotency_key: 'ac6-capture-1',
    });
    const l2TodoId = generateUlid();
    const l2Q = expectQueued(await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({
        id: l2TodoId,
        sensitivity: 'L2',
        domain: 'home',
        tags: ['alpha'],
        stub_title: '密文待办',
        ext: { status: 'doing', quadrant: 'q1', assignee_id: 'u_admin', project_id: projA },
      }),
      body: '密文内容',
      change_summary: 'l2 todo',
      idempotency_key: 'ac6-l2',
    }));
    await keyring.unlock(PASS);
    await engine.approveProposal(l2Q.proposal_id, adminActor);

    // T2: Evolve histId to v2 (assignee=u_member_01, projB, done)
    currentNowMs = t2Ms;
    await submitPropose(adminDailyCtx, {
      action: 'supersede',
      target_id: histId,
      base_version: 1,
      frontmatter: makeTodoFrontmatter(
        {
          id: histId,
          version: 2,
          domain: 'home',
          tags: ['beta'],
          stub_title: '历史演化待办-v2',
          ext: {
            status: 'done',
            quadrant: 'q2',
            priority: 'low',
            assignee_id: 'u_member_01',
            project_id: projB,
            due_at: '2026-12-20T12:00:00+08:00',
          },
        },
        adminDailyCtx,
        isoFromMs(t2Ms),
      ),
      body: '版本二已完成',
      change_summary: 'hist v2',
      idempotency_key: 'ac6-hist-v2',
    });

    // 1. Current view matches v2 conditions only, NOT v1 conditions; L2 & capture zero hits
    const currOldCond = engine.search(adminDailyCtx, {
      query: '',
      todo_statuses: ['doing'],
      assignee_id: 'u_admin',
      project_id: projA,
    });
    expect(currOldCond.results).toHaveLength(0);

    // 2. Equivalent timezone half-open endpoints [due_after, due_before) (2026-12-20T12:00:00+08:00 == 2026-12-20T04:00:00Z)
    const currNewCond = engine.search(adminDailyCtx, {
      query: '',
      domain: 'home',
      tag: 'beta',
      todo_statuses: ['done'],
      todo_quadrants: ['q2'],
      assignee_id: 'u_member_01',
      project_id: projB,
      due_after: '2026-12-20T04:00:00Z',
      due_before: '2026-12-20T04:00:00.001Z',
    });
    expect(currNewCond.results).toHaveLength(1);
    expect(currNewCond.results[0]!.id).toBe(histId);
    expect(currNewCond.results[0]!.todo_meta).toMatchObject({
      status: 'done',
      quadrant: 'q2',
      priority: 'low',
      assignee_id: 'u_member_01',
      project_id: projB,
    });
    expect(Date.parse(currNewCond.results[0]!.todo_meta!.completed_at!)).toBe(t2Ms);

    // Upper bound exclusive check: due_before === due_at excludes item
    const upperExclusive = engine.search(adminDailyCtx, {
      query: '',
      todo_statuses: ['done'],
      project_id: projB,
      due_before: '2026-12-20T04:00:00Z',
    });
    expect(upperExclusive.results).toHaveLength(0);

    // 3. as_of T1 matches v1!
    const asOfV1 = engine.search(adminDailyCtx, {
      query: '',
      as_of: isoFromMs(t1Ms),
      todo_statuses: ['doing'],
      assignee_id: 'u_admin',
      project_id: projA,
    });
    expect(asOfV1.results).toHaveLength(1);
    expect(asOfV1.results[0]!.id).toBe(histId);
    expect(asOfV1.results[0]!.revision?.version).toBe(1);
    expect(asOfV1.results[0]!.todo_meta?.project_id).toBe(projA);

    // Exact revision get works for v1
    const getV1 = await engine.get(adminDailyCtx, {
      ids: [histId],
      revisions: [asOfV1.results[0]!.revision!],
    });
    expect(getV1.items).toHaveLength(1);
    expect(getV1.items[0]!.frontmatter.version).toBe(1);
    expect((getV1.items[0]!.frontmatter.ext as TodoExt).status).toBe('doing');

    // 4. include_history: true filtering old conditions hits v1!
    const histV1 = engine.search(adminDailyCtx, {
      query: '',
      include_history: true,
      todo_statuses: ['doing'],
      assignee_id: 'u_admin',
      project_id: projA,
    });
    expect(histV1.results.some((r) => r.id === histId && r.revision?.version === 1)).toBe(true);

    // 5. No-due item excluded when due_after/due_before specified, included when omitted
    const withDue = engine.search(adminDailyCtx, {
      query: '',
      types: ['todo'],
      due_after: '2026-12-01T00:00:00+08:00',
    });
    expect(withDue.results.some((r) => r.id === noDueId)).toBe(false);

    const allTodos = engine.search(adminDailyCtx, { query: '', types: ['todo'], limit: 20 });
    expect(allTodos.results.some((r) => r.id === noDueId)).toBe(true);
    expect(allTodos.results.some((r) => r.id === l2TodoId)).toBe(false);
    expect(allTodos.results.every((r) => r.source_kind === 'archived')).toBe(true);

    // 6. Deterministic tie-break sort: tieId1 before tieId2
    const tieSearch = engine.search(adminDailyCtx, { query: '', types: ['todo'], tag: 'tie' });
    expect(tieSearch.results.map((r) => r.id)).toEqual([tieId1, tieId2]);
  });

  it('AC7 · 热地图：超 14 天进行中/紧急待办入选、72h 精确边界、5 组排序、红线优先与 1500 UTF-16 预算', async () => {
    const oldMs = Date.parse('2026-11-01T08:00:00+08:00'); // > 40 days ago
    const nowMs = Date.parse('2026-12-15T10:00:00+08:00');

    // Create frozenId > 90 days ago (server clock stamped), then create old (>14d) doing/q1/done todos
    const frozenId = generateUlid();
    currentNowMs = nowMs - TODO_FREEZE_MIN_AGE_MS - 1000;
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter(
        { id: frozenId, stub_title: '将冻结待办', ext: { status: 'done', quadrant: 'q1' } },
        adminDailyCtx,
        isoFromMs(currentNowMs),
      ),
      body: '准备冻结',
      change_summary: 'frozen candidate',
      idempotency_key: 'ac7-frozen-1',
    });

    currentNowMs = oldMs;
    const oldDoingId = generateUlid();
    const oldQ1Id = generateUlid();
    const doneOldId = generateUlid();

    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter(
        { id: oldDoingId, stub_title: '超14天进行中', ext: { status: 'doing', quadrant: 'q3' } },
        adminDailyCtx,
        isoFromMs(oldMs),
      ),
      body: '持续推进',
      change_summary: 'old doing',
      idempotency_key: 'ac7-old-doing',
    });
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter(
        { id: oldQ1Id, stub_title: '超14天Q1待办', ext: { status: 'todo', quadrant: 'q1' } },
        adminDailyCtx,
        isoFromMs(oldMs),
      ),
      body: '重要紧急',
      change_summary: 'old q1',
      idempotency_key: 'ac7-old-q1',
    });
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter(
        { id: doneOldId, stub_title: '已完成不进热地图', ext: { status: 'done', quadrant: 'q1' } },
        adminDailyCtx,
        isoFromMs(oldMs),
      ),
      body: '已完结',
      change_summary: 'old done',
      idempotency_key: 'ac7-old-done',
    });

    // Freeze frozenId at nowMs (> 90d after completion)
    currentNowMs = nowMs;
    await submitPropose(adminDailyCtx, {
      action: 'freeze',
      target_id: frozenId,
      base_version: 1,
      frontmatter: makeTodoFrontmatter(
        {
          id: frozenId,
          version: 2,
          stage: 'frozen',
          stub_title: '将冻结待办',
          ext: { status: 'done', quadrant: 'q1' },
        },
        adminDailyCtx,
        isoFromMs(nowMs),
      ),
      body: '准备冻结',
      change_summary: 'freeze old',
      idempotency_key: 'ac7-frozen-2',
    });

    const overdueId = generateUlid();
    const dueExact72hId = generateUlid();
    const due72hPlus1MsId = generateUlid();
    const noDueQ2Id = generateUlid();
    const nonTodoGoalId = generateUlid();

    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter(
        {
          id: overdueId,
          stub_title: '已逾期项',
          ext: { status: 'todo', quadrant: 'q4', due_at: isoFromMs(nowMs - 1000) },
        },
        adminDailyCtx,
        isoFromMs(nowMs),
      ),
      body: '逾期',
      change_summary: 'overdue',
      idempotency_key: 'ac7-overdue',
    });
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter(
        {
          id: dueExact72hId,
          stub_title: '72h等号临期项',
          ext: {
            status: 'todo',
            quadrant: 'q3',
            due_at: isoFromMs(nowMs + TODO_DUE_SOON_WINDOW_MS),
          },
        },
        adminDailyCtx,
        isoFromMs(nowMs),
      ),
      body: '边界包含',
      change_summary: '72h exact',
      idempotency_key: 'ac7-72h-exact',
    });
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter(
        {
          id: due72hPlus1MsId,
          stub_title: '72h加1ms不临期',
          ext: {
            status: 'todo',
            quadrant: 'q3',
            due_at: isoFromMs(nowMs + TODO_DUE_SOON_WINDOW_MS + 1),
          },
        },
        adminDailyCtx,
        isoFromMs(nowMs),
      ),
      body: '超边界1ms',
      change_summary: '72h plus 1ms',
      idempotency_key: 'ac7-72h-plus1',
    });
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter(
        { id: noDueQ2Id, stub_title: '无截止Q2待办', ext: { status: 'todo', quadrant: 'q2' } },
        adminDailyCtx,
        isoFromMs(nowMs),
      ),
      body: '普通待办',
      change_summary: 'no due q2',
      idempotency_key: 'ac7-nodue-q2',
    });
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeBaseEntry(
        {
          id: nonTodoGoalId,
          type: 'goal',
          stub_title: '年度健康目标',
          ext: { horizon: 'mid', status: 'active' },
        },
        adminDailyCtx,
        isoFromMs(nowMs),
      ),
      body: '目标说明',
      change_summary: 'goal',
      idempotency_key: 'ac7-goal',
    });

    const ctxSmall = engine.context(adminDailyCtx);
    const focusIds = ctxSmall.active_focus.map((f) => f.id);
    // Exact 5-group ordering: overdue -> doing (>14d!) -> q1 (>14d!) -> due_soon (72h exact) -> non-todo goal
    expect(focusIds).toEqual([overdueId, oldDoingId, oldQ1Id, dueExact72hId, nonTodoGoalId]);
    expect(focusIds).not.toContain(due72hPlus1MsId);
    expect(focusIds).not.toContain(noDueQ2Id);
    expect(focusIds).not.toContain(doneOldId);
    expect(focusIds).not.toContain(frozenId);

    // Over-budget test: add a redline + 25 q1 todos -> redline preserved, active_focus truncated, <= 1500 UTF-16 units
    const redlineId = generateUlid();
    const rlQ = await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeBaseEntry(
        {
          id: redlineId,
          type: 'fact',
          is_redline: true,
          redline_l1_summary: '花生严重过敏禁食',
          stub_title: '过敏红线',
        },
        adminDailyCtx,
        isoFromMs(nowMs),
      ),
      body: '严格规避花生制品',
      change_summary: 'redline',
      idempotency_key: 'ac7-redline',
    });
    if (rlQ.status === 'QUEUED') {
      await engine.approveProposal(rlQ.proposal_id, adminActor);
    }

    for (let i = 0; i < 25; i++) {
      await submitPropose(adminDailyCtx, {
        action: 'create',
        frontmatter: makeTodoFrontmatter(
          {
            stub_title: `超限紧急待办事项编号${String(i).padStart(2, '0')}-需要仔细安排`,
            ext: { status: 'todo', quadrant: 'q1' },
          },
          adminDailyCtx,
          isoFromMs(nowMs),
        ),
        body: '超预算测试',
        change_summary: `overflow-${i}`,
        idempotency_key: `ac7-overflow-${i}`,
      });
    }

    const ctxBounded = engine.context(adminDailyCtx);
    const { domain_pack: _d, question_pack: _q, ...heatMap } = ctxBounded;
    expect(JSON.stringify(heatMap).length).toBeLessThanOrEqual(1500);
    expect(ctxBounded.redlines.some((r) => r.id === redlineId)).toBe(true);
    expect(ctxBounded.truncation?.redlines).toBe(0);
    expect((ctxBounded.truncation?.active_focus ?? 0)).toBeGreaterThan(0);
    // Top priority items remain first in bounded active_focus
    expect(ctxBounded.active_focus[0]!.id).toBe(overdueId);
    expect(ctxBounded.active_focus[1]!.id).toBe(oldDoingId);
  });

  it('AC8 · 索引与恢复：建卡/改项目/作废/adminDeleteEntry/L1升L2/批次回滚子表与FTS清理，删库重建一致', async () => {
    const proj1 = generateUlid();
    const proj2 = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeBaseEntry({ id: proj1, type: 'project', stub_title: '旧项目' }),
      body: 'p1',
      change_summary: 'p1',
      idempotency_key: 'ac8-p1',
    });
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeBaseEntry({ id: proj2, type: 'project', stub_title: '新项目' }),
      body: 'p2',
      change_summary: 'p2',
      idempotency_key: 'ac8-p2',
    });

    const getTodoRow = (id: string) =>
      engine.indexDb.db.prepare('SELECT * FROM entry_todos WHERE entry_id = ?').get(id) as
        | Record<string, unknown>
        | undefined;
    const countFts = (id: string) =>
      (
        engine.indexDb.db
          .prepare('SELECT COUNT(*) as cnt FROM entries_fts WHERE id = ?')
          .get(id) as { cnt: number }
      ).cnt;

    // 1. Create & switch project
    const keepId = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({
        id: keepId,
        stub_title: '保留待办换项目',
        ext: { status: 'todo', quadrant: 'q2', project_id: proj1 },
      }),
      body: '初始项目一',
      change_summary: 'keep v1',
      idempotency_key: 'ac8-keep-1',
    });
    expect(getTodoRow(keepId)?.['project_id']).toBe(proj1);

    await submitPropose(adminDailyCtx, {
      action: 'supersede',
      target_id: keepId,
      base_version: 1,
      frontmatter: makeTodoFrontmatter({
        id: keepId,
        version: 2,
        stub_title: '保留待办换项目',
        ext: { status: 'doing', quadrant: 'q1', project_id: proj2 },
      }),
      body: '改到项目二',
      change_summary: 'keep v2',
      idempotency_key: 'ac8-keep-2',
    });
    expect(getTodoRow(keepId)?.['project_id']).toBe(proj2);
    expect(getTodoRow(keepId)?.['status']).toBe('doing');

    // 2. Deprecate removes from entry_todos
    const depId = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({ id: depId, stub_title: '将被作废待办' }),
      body: '作废测试',
      change_summary: 'dep v1',
      idempotency_key: 'ac8-dep-1',
    });
    expect(getTodoRow(depId)).toBeDefined();
    const depQ = expectQueued(await submitPropose(adminDailyCtx, {
      action: 'deprecate',
      target_id: depId,
      base_version: 1,
      frontmatter: makeTodoFrontmatter({
        id: depId,
        version: 2,
        stage: 'deprecated',
        stub_title: '将被作废待办',
      }),
      body: '作废',
      change_summary: 'dep v2',
      idempotency_key: 'ac8-dep-2',
    }));
    await engine.approveProposal(depQ.proposal_id, adminActor);
    expect(getTodoRow(depId)).toBeUndefined();

    // 3. Real adminDeleteEntry soft-delete clears entry_todos & FTS
    const delId = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({ id: delId, stub_title: '将被软删除待办唯一词XYZ' }),
      body: '软删除正文唯一词XYZ',
      change_summary: 'del v1',
      idempotency_key: 'ac8-del-1',
    });
    expect(getTodoRow(delId)).toBeDefined();
    expect(countFts(delId)).toBeGreaterThan(0);
    engine.adminDeleteEntry(delId, 'u_admin');
    expect(getTodoRow(delId)).toBeUndefined();
    expect(countFts(delId)).toBe(0);

    // 4. L1 -> L2 elevation clears entry_todos and all plaintext/FTS
    const elevId = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({ id: elevId, stub_title: '升级前明文待办独有词ELEV' }),
      body: '升级前明文正文独有词ELEV',
      change_summary: 'elev v1',
      idempotency_key: 'ac8-elev-1',
    });
    expect(getTodoRow(elevId)).toBeDefined();
    const elevQ = expectQueued(await submitPropose(adminDailyCtx, {
      action: 'supersede',
      target_id: elevId,
      base_version: 1,
      frontmatter: makeTodoFrontmatter({
        id: elevId,
        version: 2,
        sensitivity: 'L2',
        stub_title: '升级后敏感待办',
      }),
      body: '升级后密文正文',
      change_summary: 'elev v2',
      idempotency_key: 'ac8-elev-2',
    }));
    await keyring.unlock(PASS);
    await engine.approveProposal(elevQ.proposal_id, adminActor);
    expect(getTodoRow(elevId)).toBeUndefined();
    const elevMeta = engine.indexDb.getEntryMeta(elevId);
    expect(elevMeta?.body_plain).toBeNull();
    expect(elevMeta?.ext_json).toBeNull();
    const ftsHit = engine.indexDb.db
      .prepare("SELECT * FROM entries_fts WHERE id = ? AND body_plain LIKE '%ELEV%'")
      .all(elevId);
    const histFtsHit = engine.indexDb.db
      .prepare("SELECT * FROM entries_history_fts WHERE entry_id = ? AND body_plain LIKE '%ELEV%'")
      .all(elevId);
    expect(ftsHit).toHaveLength(0);
    expect(histFtsHit).toHaveLength(0);

    // 5. Steward batch rollback removes reverted todo from entry_todos & FTS
    const rbId = generateUlid();
    await submitPropose(adminStewardCtx, {
      action: 'create',
      batch_id: 'ac8-batch-rb',
      frontmatter: makeTodoFrontmatter({ id: rbId, stub_title: '批次回滚待办RB' }, adminStewardCtx),
      body: '回滚正文RB',
      change_summary: 'rb v1',
      idempotency_key: 'ac8-rb-1',
    });
    expect(getTodoRow(rbId)).toBeDefined();
    engine.rollbackBatch('ac8-batch-rb');
    expect(getTodoRow(rbId)).toBeUndefined();
    expect(countFts(rbId)).toBe(0);

    // 6. Snapshot search & entry_todos before deleting index.sqlite, rebuild, and compare item-by-item
    const beforeSearch = engine.search(adminDailyCtx, {
      query: '',
      types: ['todo'],
      limit: 20,
    });
    const beforeTodoRows = engine.indexDb.db
      .prepare('SELECT * FROM entry_todos ORDER BY entry_id')
      .all();

    const indexPath = engine.paths.indexDbFile;
    engine.close();
    unlinkSync(indexPath);
    rebuildIndex(sandboxDir);

    engine = new FkbCoreEngine({
      dataDir: sandboxDir,
      keyring,
      now: () => new Date(currentNowMs),
    });
    engine.setDryRun(false);

    const afterSearch = engine.search(adminDailyCtx, {
      query: '',
      types: ['todo'],
      limit: 20,
    });
    const afterTodoRows = engine.indexDb.db
      .prepare('SELECT * FROM entry_todos ORDER BY entry_id')
      .all();

    expect(afterTodoRows).toEqual(beforeTodoRows);
    expect(afterSearch.results.map((r) => ({ id: r.id, todo_meta: r.todo_meta }))).toEqual(
      beforeSearch.results.map((r) => ({ id: r.id, todo_meta: r.todo_meta })),
    );
    expect(getTodoRow(elevId)).toBeUndefined();
  });

  it('AC11 · 分类（核心）：无项目无标签建卡、单主项目与清除、同名项目消歧、改领域重选、跨空间拒、改名/失效隐藏、5标签边界与规范化', async () => {
    // 1. Create todo with no project & no tags
    const ungroupedId = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({ id: ungroupedId, stub_title: '无项目无标签待办' }),
      body: '轻量任务',
      change_summary: 'no proj no tag',
      idempotency_key: 'ac11-ungrouped',
    });
    const noProjSearch = engine.search(adminDailyCtx, { query: '', without_project: true });
    expect(noProjSearch.results.map((r) => r.id)).toContain(ungroupedId);

    // 2. Same-name projects in two domains & one in private space
    const projHome = generateUlid();
    const projWork = generateUlid();
    const projPriv = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeBaseEntry({ id: projHome, type: 'project', domain: 'home', stub_title: '年度改造' }),
      body: '家庭年度改造',
      change_summary: 'proj home',
      idempotency_key: 'ac11-proj-home',
    });
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeBaseEntry({
        id: projWork,
        type: 'project',
        audience: 'family',
        domain: 'finance',
        stub_title: '年度改造',
      }),
      body: '财务年度改造',
      change_summary: 'proj fin',
      idempotency_key: 'ac11-proj-fin',
    });
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeBaseEntry({
        id: projPriv,
        type: 'project',
        audience: 'private',
        owner_id: 'u_admin',
        domain: 'home',
        stub_title: '私人项目',
      }),
      body: '私人',
      change_summary: 'proj priv',
      idempotency_key: 'ac11-proj-priv',
    });

    // Cross-space project rejected (family todo pointing to private project)
    await expect(
      submitPropose(adminDailyCtx, {
        action: 'create',
        frontmatter: makeTodoFrontmatter({
          audience: 'family',
          domain: 'home',
          stub_title: '跨空间关联项目',
          ext: { status: 'todo', quadrant: 'q2', project_id: projPriv },
        }),
        body: 'bad space',
        change_summary: 'cross space proj',
        idempotency_key: 'ac11-cross-space',
      }),
    ).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });

    // Cross-domain project rejected (home todo pointing to finance project)
    await expect(
      submitPropose(adminDailyCtx, {
        action: 'create',
        frontmatter: makeTodoFrontmatter({
          audience: 'family',
          domain: 'home',
          stub_title: '跨领域关联项目',
          ext: { status: 'todo', quadrant: 'q2', project_id: projWork },
        }),
        body: 'bad domain',
        change_summary: 'cross domain proj',
        idempotency_key: 'ac11-cross-domain',
      }),
    ).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });

    // 5-tag boundary & normalization (trim, strip #, lowercase, dedupe) & 6 tags rejected
    await expect(
      submitPropose(adminDailyCtx, {
        action: 'create',
        frontmatter: makeTodoFrontmatter({
          stub_title: '6个标签超限',
          tags: ['t1', 't2', 't3', 't4', 't5', 't6'],
        }),
        body: 'too many tags',
        change_summary: '6 tags',
        idempotency_key: 'ac11-6-tags',
      }),
    ).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });

    const todoA = generateUlid();
    const todoB = generateUlid();
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({
        id: todoA,
        domain: 'home',
        tags: [' #Shared ', 'SHARED', 'tag2', 'tag3', 'tag4'],
        stub_title: '家庭改造任务',
        ext: { status: 'todo', quadrant: 'q2', project_id: projHome },
      }),
      body: '家庭项目任务',
      change_summary: 'todo A',
      idempotency_key: 'ac11-todo-a',
    });
    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({
        id: todoB,
        domain: 'finance',
        tags: ['shared', 'u1', 'u2', 'u3', 'u4'],
        stub_title: '财务改造任务',
        ext: { status: 'todo', quadrant: 'q2', project_id: projWork },
      }),
      body: '财务项目任务',
      change_summary: 'todo B',
      idempotency_key: 'ac11-todo-b',
    });

    const getA = await engine.get(adminDailyCtx, { ids: [todoA] });
    expect(getA.items[0]!.frontmatter.tags).toEqual(['shared', 'tag2', 'tag3', 'tag4']);
    const getB = await engine.get(adminDailyCtx, { ids: [todoB] });
    expect(getB.items[0]!.frontmatter.tags).toHaveLength(5);

    // Cross-project same-tag query hits both; project_id disambiguates same-name projects
    const sharedHits = engine.search(adminDailyCtx, { query: '', types: ['todo'], tag: 'shared' });
    expect(sharedHits.results.map((r) => r.id).sort()).toEqual([todoA, todoB].sort());

    const projHomeHits = engine.search(adminDailyCtx, { query: '', project_id: projHome });
    expect(projHomeHits.results.map((r) => r.id)).toEqual([todoA]);

    // Changing domain while keeping old project_id is rejected; re-selecting new domain's project succeeds
    await expect(
      submitPropose(adminDailyCtx, {
        action: 'supersede',
        target_id: todoA,
        base_version: 1,
        frontmatter: makeTodoFrontmatter({
          id: todoA,
          version: 2,
          domain: 'finance',
          stub_title: '改领域不换项目应拒',
          ext: { status: 'todo', quadrant: 'q2', project_id: projHome },
        }),
        body: 'bad',
        change_summary: 'bad domain switch',
        idempotency_key: 'ac11-bad-dom-switch',
      }),
    ).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });

    // Project rename keeps association and updates visible project title
    await submitPropose(adminDailyCtx, {
      action: 'supersede',
      target_id: projHome,
      base_version: 1,
      frontmatter: makeBaseEntry({
        id: projHome,
        version: 2,
        type: 'project',
        domain: 'home',
        stub_title: '年度改造-已改名',
      }),
      body: '改名',
      change_summary: 'rename projHome',
      idempotency_key: 'ac11-rename-proj',
    });
    const afterRename = engine.search(adminDailyCtx, { query: '', project_id: projHome });
    expect(afterRename.results[0]!.todo_meta?.project_id).toBe(projHome);
    const projAfterRename = await engine.get(adminDailyCtx, { ids: [projHome] });
    expect(projAfterRename.items[0]!.frontmatter.stub_title).toBe('年度改造-已改名');

    // Clear project_id on todoB -> shows up in without_project
    await submitPropose(adminDailyCtx, {
      action: 'supersede',
      target_id: todoB,
      base_version: 1,
      frontmatter: makeTodoFrontmatter({
        id: todoB,
        version: 2,
        domain: 'finance',
        stub_title: '财务改造任务-清除项目',
        ext: { status: 'todo', quadrant: 'q2' },
      }),
      body: '已清除主项目',
      change_summary: 'clear project',
      idempotency_key: 'ac11-clear-proj',
    });
    const afterClear = engine.search(adminDailyCtx, { query: '', without_project: true });
    expect(afterClear.results.map((r) => r.id)).toContain(todoB);

    // Invalidating projHome (soft delete) hides project_id on read & search
    engine.adminDeleteEntry(projHome, 'u_admin');
    const getAAfterDel = await engine.get(adminDailyCtx, { ids: [todoA] });
    expect((getAAfterDel.items[0]!.frontmatter.ext as TodoExt).project_id).toBeUndefined();
    const searchHiddenProj = engine.search(adminDailyCtx, { query: '', without_project: true });
    expect(searchHiddenProj.results.map((r) => r.id)).toContain(todoA);
  });

  it('AC12 · 密文（核心）：L1 伪装触发自动升敏锁态入队、锁态更新既有 L2（INV-02）、解锁终检、解密回填与非待办 L2 存根零回归', async () => {
    // Ensure keyring is LOCKED
    keyring.lock();
    expect(keyring.isUnlocked).toBe(false);

    // Non-todo explicit L2 entry with manually desensitized stub_title -> must remain searchable (zero regression)
    const nonTodoL2Id = generateUlid();
    const nonTodoQ = expectQueued(await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeBaseEntry({
        id: nonTodoL2Id,
        type: 'fact',
        sensitivity: 'L2',
        tags: ['finance-stub'],
        stub_title: '房贷月供脱敏存根ALPHA',
      }),
      body: '房贷月供 18500 元明细',
      change_summary: 'non-todo l2',
      idempotency_key: 'ac12-nontodo-l2',
    }));

    // Submit L1-labeled todos with synthetic sensitive content in title, body, and blocked_reason while LOCKED
    const sensTitleMarker = '支付 38500 元尾款标题密文';
    const sensBodyMarker = '体检报告复查敏感正文细节';
    const sensBlockedMarker = '等待报销 4200 元审批阻塞';
    const sensTagMarker = 'secret-l2-tag-ac12';

    const l2Todo1 = generateUlid();
    const q1 = expectQueued(await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter({
        id: l2Todo1,
        sensitivity: 'L1',
        tags: [sensTagMarker],
        stub_title: sensTitleMarker,
        ext: { status: 'done', quadrant: 'q1', blocked_reason: sensBlockedMarker },
      }),
      body: sensBodyMarker,
      change_summary: 'auto-elevate l2 todo',
      idempotency_key: 'ac12-elev-1',
    }));
    expect(q1.exception_type).toBe('SENSITIVITY_FUSE');

    // Verify zero plaintext leak across disk (excluding .sealed ciphertext files)
    assertZeroDiskLeak(
      sandboxDir,
      [sensTitleMarker, sensBodyMarker, sensBlockedMarker, sensTagMarker],
      { ignoreSuffixes: ['.sealed'] },
    );

    // Unlock and approve both non-todo L2 and L2 todo (create-as-done)
    await keyring.unlock(PASS);
    await engine.approveProposal(nonTodoQ.proposal_id, adminActor);
    const tApprove1 = Date.parse('2026-12-14T10:00:00+08:00');
    currentNowMs = tApprove1;
    await engine.approveProposal(q1.proposal_id, adminActor);

    // Verify non-todo L2 stub still searchable by its desensitized stub_title
    const nonTodoSearch = engine.search(adminDailyCtx, { query: '房贷月供脱敏存根ALPHA' });
    expect(nonTodoSearch.results.map((r) => r.id)).toContain(nonTodoL2Id);

    // Verify L2 todo public stub has placeholder title, cleared tags, no entry_todos row, and zero plaintext leak
    const stubMeta = engine.indexDb.getEntryMeta(l2Todo1);
    expect(stubMeta?.stub_title).toBe(L2_TODO_STUB_TITLE_PLACEHOLDER);
    expect(stubMeta?.body_plain).toBeNull();
    expect(stubMeta?.ext_json).toBeNull();
    expect(
      engine.indexDb.db.prepare('SELECT * FROM entry_todos WHERE entry_id = ?').get(l2Todo1),
    ).toBeUndefined();
    assertZeroDiskLeak(
      sandboxDir,
      [sensTitleMarker, sensBodyMarker, sensBlockedMarker, sensTagMarker],
      { ignoreSuffixes: ['.sealed'] },
    );

    // Issue consume ticket and verify get() restores real stub_title, tags, body, ext, and completed_at = tApprove1 (blocked_reason cleared on done)
    const readReq = await engine.requestAccess(adminDailyCtx, {
      mode: 'consume',
      target_ids: [l2Todo1],
      intent: '核对 L2 待办',
      idempotency_key: 'ac12-read-ticket-1',
    });
    engine.approveTicket(readReq.ticket_id, 200_000, 10);
    const dec1 = await engine.get(adminDailyCtx, { ids: [l2Todo1], ticket_id: readReq.ticket_id });
    expect(dec1.items[0]!.frontmatter.stub_title).toBe(sensTitleMarker);
    expect(dec1.items[0]!.frontmatter.tags).toEqual([sensTagMarker]);
    expect(dec1.items[0]!.body).toContain(sensBodyMarker);
    expect(Date.parse((dec1.items[0]!.frontmatter.ext as TodoExt).completed_at!)).toBe(tApprove1);
    expect((dec1.items[0]!.frontmatter.ext as TodoExt).blocked_reason).toBeUndefined();

    // INV-02: LOCK keyring, obtain curate ticket, submit update to existing L2 todo (edit while done) -> queues cleanly while LOCKED!
    keyring.lock();
    const curateReq = await engine.requestAccess(adminStewardCtx, {
      mode: 'curate',
      target_ids: [l2Todo1],
      intent: '锁态更新 L2 待办',
      idempotency_key: 'ac12-curate-ticket-1',
    });
    engine.approveTicket(curateReq.ticket_id, 200_000, 15);

    const tEditDone = Date.parse('2026-12-14T11:00:00+08:00');
    currentNowMs = tEditDone;
    const qEditDone = expectQueued(await submitPropose(adminStewardCtx, {
      action: 'supersede',
      target_id: l2Todo1,
      base_version: 1,
      ticket_id: curateReq.ticket_id,
      frontmatter: makeTodoFrontmatter(
        {
          id: l2Todo1,
          version: 2,
          sensitivity: 'L2',
          tags: [sensTagMarker, 'edited'],
          stub_title: '更新后的密文标题',
          ext: { status: 'done', quadrant: 'q1' },
        },
        adminStewardCtx,
        isoFromMs(tEditDone),
      ),
      body: '完成后编辑的密文正文',
      change_summary: 'locked edit done l2',
      idempotency_key: 'ac12-locked-edit-done',
    }));

    // Unlock & approve edit-while-done -> completed_at preserved from tApprove1
    await keyring.unlock(PASS);
    await engine.approveProposal(qEditDone.proposal_id, adminActor);
    const dec2 = await engine.get(adminDailyCtx, { ids: [l2Todo1], ticket_id: readReq.ticket_id });
    expect(dec2.items[0]!.frontmatter.stub_title).toBe('更新后的密文标题');
    expect(dec2.items[0]!.frontmatter.tags).toEqual([sensTagMarker, 'edited']);
    expect(Date.parse((dec2.items[0]!.frontmatter.ext as TodoExt).completed_at!)).toBe(tApprove1);

    // Locked-state piggyback freeze attempt queues under LOCKED (INV-02), then fails final check on unlock+approve leaving queue PENDING
    currentNowMs = tEditDone + TODO_FREEZE_MIN_AGE_MS;
    keyring.lock();
    const qBadFreeze = expectQueued(await submitPropose(adminStewardCtx, {
      action: 'freeze',
      target_id: l2Todo1,
      base_version: 2,
      ticket_id: curateReq.ticket_id,
      frontmatter: makeTodoFrontmatter(
        {
          id: l2Todo1,
          version: 3,
          stage: 'frozen',
          sensitivity: 'L2',
          tags: [sensTagMarker, 'edited'],
          stub_title: '冻结时企图捎带改标题',
          ext: { status: 'done', quadrant: 'q1' },
        },
        adminStewardCtx,
        isoFromMs(currentNowMs),
      ),
      body: '完成后编辑的密文正文',
      change_summary: 'bad piggyback freeze l2',
      idempotency_key: 'ac12-bad-piggyback-freeze-l2',
    }));
    await keyring.unlock(PASS);
    await expect(engine.approveProposal(qBadFreeze.proposal_id, adminActor)).rejects.toMatchObject({
      code: 'ERR_INVALID_ARGUMENT',
    });
    expect(engine.controlDb.getProposal(qBadFreeze.proposal_id)?.status).toBe('PENDING');

    // Clean freeze L2 todo after 90 days (no piggyback edits)
    const qFreeze = expectQueued(await submitPropose(adminStewardCtx, {
      action: 'freeze',
      target_id: l2Todo1,
      base_version: 2,
      ticket_id: curateReq.ticket_id,
      frontmatter: makeTodoFrontmatter(
        {
          id: l2Todo1,
          version: 3,
          stage: 'frozen',
          sensitivity: 'L2',
          tags: [sensTagMarker, 'edited'],
          stub_title: '更新后的密文标题',
          ext: { status: 'done', quadrant: 'q1' },
        },
        adminStewardCtx,
        isoFromMs(currentNowMs),
      ),
      body: '完成后编辑的密文正文',
      change_summary: 'freeze l2',
      idempotency_key: 'ac12-freeze-l2',
    }));
    await engine.approveProposal(qFreeze.proposal_id, adminActor);

    // Direct supersede on frozen L2 todo rejected cleanly
    await expect(
      submitPropose(adminStewardCtx, {
        action: 'supersede',
        target_id: l2Todo1,
        base_version: 3,
        ticket_id: curateReq.ticket_id,
        frontmatter: makeTodoFrontmatter(
          {
            id: l2Todo1,
            version: 4,
            sensitivity: 'L2',
            tags: [sensTagMarker, 'edited'],
            stub_title: '企图直接重开冷冻L2',
            ext: { status: 'todo', quadrant: 'q1' },
          },
          adminStewardCtx,
          isoFromMs(currentNowMs + 1000),
        ),
        body: '非法直接重开',
        change_summary: 'bad reopen frozen l2',
        idempotency_key: 'ac12-bad-reopen-frozen',
      }),
    ).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });

    // Properly unfreeze then reopen L2 todo -> completed_at cleared
    currentNowMs += 2000;
    const qUnfreeze = expectQueued(await submitPropose(adminStewardCtx, {
      action: 'unfreeze',
      target_id: l2Todo1,
      base_version: 3,
      ticket_id: curateReq.ticket_id,
      frontmatter: makeTodoFrontmatter(
        {
          id: l2Todo1,
          version: 4,
          stage: 'archived',
          sensitivity: 'L2',
          tags: [sensTagMarker, 'edited'],
          stub_title: '更新后的密文标题',
          ext: { status: 'done', quadrant: 'q1' },
        },
        adminStewardCtx,
        isoFromMs(currentNowMs),
      ),
      body: '完成后编辑的密文正文',
      change_summary: 'unfreeze l2',
      idempotency_key: 'ac12-unfreeze-l2',
    }));
    await engine.approveProposal(qUnfreeze.proposal_id, adminActor);

    currentNowMs += 1000;
    const qReopen = expectQueued(await submitPropose(adminStewardCtx, {
      action: 'supersede',
      target_id: l2Todo1,
      base_version: 4,
      ticket_id: curateReq.ticket_id,
      frontmatter: makeTodoFrontmatter(
        {
          id: l2Todo1,
          version: 5,
          sensitivity: 'L2',
          tags: [sensTagMarker, 'edited'],
          stub_title: '重开后的密文待办',
          ext: { status: 'todo', quadrant: 'q1' },
        },
        adminStewardCtx,
        isoFromMs(currentNowMs),
      ),
      body: '重新跟进密文事项',
      change_summary: 'reopen l2',
      idempotency_key: 'ac12-reopen-l2',
    }));
    await engine.approveProposal(qReopen.proposal_id, adminActor);

    const dec3 = await engine.get(adminDailyCtx, { ids: [l2Todo1], ticket_id: readReq.ticket_id });
    expect(dec3.items[0]!.frontmatter.stub_title).toBe('重开后的密文待办');
    expect((dec3.items[0]!.frontmatter.ext as TodoExt).status).toBe('todo');
    expect((dec3.items[0]!.frontmatter.ext as TodoExt).completed_at).toBeUndefined();
  });

  it('AC13 · 退场（核心）：满 90 天前一毫秒禁冻、边界可冻、编辑重算期限、解冻后才允许重开且象限不随时间变化', async () => {
    const id = generateUlid();
    const tDone = Date.parse('2026-01-01T10:00:00+08:00');
    currentNowMs = tDone;

    await submitPropose(adminDailyCtx, {
      action: 'create',
      frontmatter: makeTodoFrontmatter(
        {
          id,
          stub_title: '季度退场测试待办',
          ext: { status: 'done', quadrant: 'q2' },
        },
        adminDailyCtx,
        isoFromMs(tDone),
      ),
      body: '初版完成',
      change_summary: 'done at tDone',
      idempotency_key: 'ac13-1',
    });

    // 90d - 1ms: freeze rejected
    currentNowMs = tDone + TODO_FREEZE_MIN_AGE_MS - 1;
    await expect(
      submitPropose(adminDailyCtx, {
        action: 'freeze',
        target_id: id,
        base_version: 1,
        frontmatter: makeTodoFrontmatter(
          {
            id,
            version: 2,
            stage: 'frozen',
            stub_title: '季度退场测试待办',
            ext: { status: 'done', quadrant: 'q2' },
          },
          adminDailyCtx,
          isoFromMs(currentNowMs),
        ),
        body: '初版完成',
        change_summary: 'freeze 1ms early',
        idempotency_key: 'ac13-early',
      }),
    ).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });

    // Edit at tEdit resets the 90-day clock
    const tEdit = tDone + 30 * 24 * 60 * 60 * 1000;
    currentNowMs = tEdit;
    await submitPropose(adminDailyCtx, {
      action: 'supersede',
      target_id: id,
      base_version: 1,
      frontmatter: makeTodoFrontmatter(
        { id, version: 2, stub_title: '季度退场测试待办', ext: { status: 'done', quadrant: 'q2' } },
        adminDailyCtx,
        isoFromMs(tEdit),
      ),
      body: '编辑备注重置90天计时',
      change_summary: 'edit note',
      idempotency_key: 'ac13-edit',
    });

    // At tDone + 90d (only 60d after tEdit): still rejected!
    currentNowMs = tDone + TODO_FREEZE_MIN_AGE_MS;
    await expect(
      submitPropose(adminDailyCtx, {
        action: 'freeze',
        target_id: id,
        base_version: 2,
        frontmatter: makeTodoFrontmatter(
          {
            id,
            version: 3,
            stage: 'frozen',
            stub_title: '季度退场测试待办',
            ext: { status: 'done', quadrant: 'q2' },
          },
          adminDailyCtx,
          isoFromMs(currentNowMs),
        ),
        body: '编辑备注重置90天计时',
        change_summary: 'freeze before new 90d',
        idempotency_key: 'ac13-early-after-edit',
      }),
    ).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });

    // At exact tEdit + 90d: explicit freeze succeeds
    currentNowMs = tEdit + TODO_FREEZE_MIN_AGE_MS;
    const frozen = await submitPropose(adminDailyCtx, {
      action: 'freeze',
      target_id: id,
      base_version: 2,
      frontmatter: makeTodoFrontmatter(
        {
          id,
          version: 3,
          stage: 'frozen',
          stub_title: '季度退场测试待办',
          ext: { status: 'done', quadrant: 'q2' },
        },
        adminDailyCtx,
        isoFromMs(currentNowMs),
      ),
      body: '编辑备注重置90天计时',
      change_summary: 'freeze exact',
      idempotency_key: 'ac13-freeze-ok',
    });
    expect(frozen.status).toBe('COMMITTED');

    // Direct reopen while frozen rejected
    currentNowMs += 1000;
    await expect(
      submitPropose(adminDailyCtx, {
        action: 'supersede',
        target_id: id,
        base_version: 3,
        frontmatter: makeTodoFrontmatter(
          { id, version: 4, stub_title: '季度退场测试待办', ext: { status: 'todo', quadrant: 'q2' } },
          adminDailyCtx,
          isoFromMs(currentNowMs),
        ),
        body: '尝试直接重开',
        change_summary: 'bad direct reopen',
        idempotency_key: 'ac13-bad-reopen',
      }),
    ).rejects.toMatchObject({ code: 'ERR_INVALID_ARGUMENT' });

    // Unfreeze then reopen succeeds; quadrant remains q2
    currentNowMs += 1000;
    const unfrozen = await submitPropose(adminDailyCtx, {
      action: 'unfreeze',
      target_id: id,
      base_version: 3,
      frontmatter: makeTodoFrontmatter(
        {
          id,
          version: 4,
          stage: 'archived',
          stub_title: '季度退场测试待办',
          ext: { status: 'done', quadrant: 'q2' },
        },
        adminDailyCtx,
        isoFromMs(currentNowMs),
      ),
      body: '编辑备注重置90天计时',
      change_summary: 'unfreeze',
      idempotency_key: 'ac13-unfreeze',
    });
    expect(unfrozen.status).toBe('COMMITTED');

    currentNowMs += 1000;
    const reopened = await submitPropose(adminDailyCtx, {
      action: 'supersede',
      target_id: id,
      base_version: 4,
      frontmatter: makeTodoFrontmatter(
        { id, version: 5, stub_title: '季度退场测试待办', ext: { status: 'todo', quadrant: 'q2' } },
        adminDailyCtx,
        isoFromMs(currentNowMs),
      ),
      body: '解冻后重开',
      change_summary: 'reopen after unfreeze',
      idempotency_key: 'ac13-reopen-ok',
    });
    expect(reopened.status).toBe('COMMITTED');
    const after = await engine.get(adminDailyCtx, { ids: [id] });
    expect((after.items[0]!.frontmatter.ext as TodoExt).status).toBe('todo');
    expect((after.items[0]!.frontmatter.ext as TodoExt).quadrant).toBe('q2');
  });
});
