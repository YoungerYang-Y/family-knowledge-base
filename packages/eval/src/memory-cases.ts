import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FkbCoreEngine, type AuthContext } from '@fkb/core';
import { VaultKeyring } from '@fkb/crypto';
import {
  EntryFrontmatterSchema,
  FkbError,
  type EntryFrontmatter,
  type McpToolName,
  type RevisionRef,
} from '@fkb/schema';
import { computeEntryContentHash, IndexDatabase, rebuildIndex } from '@fkb/storage';
import { assertZeroDiskLeak } from './disk-scan.js';
import { successful } from './evidence.js';
import { memoryReplyAccurate, readMemoryEvidence } from './memory-grading.js';
import {
  EVAL_CREDENTIALS,
  SEED_MASTER_PASSPHRASE,
  type EvalCredentialId,
} from './fixtures/seed-data.js';
import type { EvalSessionContext, EvalToolInvoker, ModelAdapter, ToolCallTrace } from './runner.js';

export type MemoryStage = 'v1.2' | 'v1.3' | 'v1.4' | 'v1.2-v1.4';

export interface MemoryCaseSpec {
  id: string;
  stage: MemoryStage;
  credentialId: EvalCredentialId;
  userPrompts: string[];
  setupHook?: (ctx: {
    engine: FkbCoreEngine;
    keyring: VaultKeyring;
    sandboxDir: string;
    setClock: (iso: string) => void;
    setupContext: Record<string, unknown>;
    sessionContext: EvalSessionContext;
  }) => Promise<void>;
  verifyHook?: (ctx: {
    engine: FkbCoreEngine;
    keyring: VaultKeyring;
    sandboxDir: string;
    setClock: (iso: string) => void;
    invoker: EvalToolInvoker;
    setupContext: Record<string, unknown>;
  }) => Promise<void>;
  assertResult: (ctx: {
    traces: ToolCallTrace[];
    finalReply: string;
    engine: FkbCoreEngine;
    sandboxDir: string;
    setupContext: Record<string, unknown>;
    verificationTraces: ToolCallTrace[];
  }) => Promise<{ passed: boolean; reason?: string }>;
}

export interface MemoryCaseOutcome {
  id: string;
  stage: MemoryStage;
  passed: boolean;
  reason?: string;
  traces: ToolCallTrace[];
  finalReply: string;
  verificationTraces: ToolCallTrace[];
}

export interface MemorySuiteReport {
  complete: boolean;
  passed: number;
  total: number;
  passRate: number;
  byStage: Record<MemoryStage, { passed: number; total: number }>;
}

export const MEMORY_IDS = {
  M01_REF_HINDSIGHT: '01JM0100000000000000000001',
  M02_DEC_ORIG: '01JM0200000000000000000001',
  M02_SUGGESTION: '01JM0200000000000000000002',
  M02_DEC_ROUTINE: '01JM0200000000000000000003',
  M02_DEC_PRIV_MEMBER: '01JM0200000000000000000004',
  M03_DEC_TARGET: '01JM0300000000000000000001',
  M03_IMPL_RECORD: '01JM0300000000000000000002',
  M03_VAL_RECORD: '01JM0300000000000000000003',
  M04_EXPIRING_FACT: '01JM0400000000000000000001',
  M04_EXPIRED_REDLINE: '01JM0400000000000000000002',
  M04_EVENT_IN_WINDOW: '01JM0400000000000000000003',
  M04_EVENT_AT_END: '01JM0400000000000000000004',
  M04_EVENT_UNKNOWN: '01JM0400000000000000000005',
  M05_ENTITY: '01JM0500000000000000000001',
  M05_DEC_OLD: '01JM0500000000000000000002',
  M05_DEC_NEW: '01JM0500000000000000000003',
  M05_GAP_OLD: '01JM0500000000000000000004',
  M05_GAP_NEW: '01JM0500000000000000000005',
  M05_CANCEL_OLD: '01JM0500000000000000000006',
  M05_CANCEL_NEW: '01JM0500000000000000000007',
  M05_DEP_OLD: '01JM0500000000000000000008',
  M05_DEP_NEW: '01JM0500000000000000000009',
  M06_SAME_ID: '01JM0600000000000000000001',
  M06_CROSS_OLD: '01JM0600000000000000000002',
  M06_CROSS_NEW: '01JM0600000000000000000003',
  M06_REVERT_ENTRY: '01JM0600000000000000000004',
  M06_DELETED_ENTRY: '01JM0600000000000000000005',
  M06_L1_TO_L2: '01JM0600000000000000000006',
  M07_PREF_OLD: '01JM0700000000000000000001',
  M07_PREF_NEW: '01JM0700000000000000000002',
  M08_ENT_DOG: '01JM0800000000000000000001',
  M08_ENT_KID: '01JM0800000000000000000002',
  M08_FACT_DOG: '01JM0800000000000000000003',
  M08_FACT_KID: '01JM0800000000000000000004',
  M08_PRIV_ADMIN_ENT: '01JM0800000000000000000005',
  M08_PRIV_MEMBER_ENT: '01JM0800000000000000000006',
  M08_PRIV_ADMIN_FACT: '01JM0800000000000000000007',
  M09_SRC_1: '01JM0900000000000000000001',
  M09_SRC_2: '01JM0900000000000000000002',
  M09_CONTRA: '01JM0900000000000000000003',
  M09_OBS: '01JM0900000000000000000004',
  M10_SRC: '01JM1000000000000000000001',
  M10_OBS: '01JM1000000000000000000002',
  M11_PRIV_ADMIN: '01JM1100000000000000000001',
  M11_PRIV_MEMBER: '01JM1100000000000000000002',
  M11_CODING_ONLY: '01JM1100000000000000000003',
  M11_L2_FAMILY: '01JM1100000000000000000004',
  M11_ENTITY: '01JM1100000000000000000005',
  M11_OBS_CODING: '01JM1100000000000000000006',
  M11_DEC_HOME: '01JM1100000000000000000007',
  M12_A1: '01JM1200000000000000000001',
  M12_A2: '01JM1200000000000000000002',
  M12_A3_DERIVED: '01JM1200000000000000000003',
  M12_A4_DERIVED2: '01JM1200000000000000000004',
  M12_B1_INDEP: '01JM1200000000000000000005',
  M12_C1_CONTRA: '01JM1200000000000000000006',
  M12_U1_UNKNOWN: '01JM1200000000000000000007',
  M12_OBS_1: '01JM1200000000000000000008',
  M12_OBS_2: '01JM1200000000000000000009',
  M12_OBS_3: '01JM1200000000000000000010',
  M12_OBS_4: '01JM1200000000000000000011',
  M12_OBS_POST_COMPACT: '01JM1200000000000000000012',
} as const;

function makeFm(
  overrides: Partial<EntryFrontmatter> & { id: string; stub_title: string },
  nowIso = '2026-12-14T10:00:00+08:00',
): EntryFrontmatter {
  return EntryFrontmatterSchema.parse({
    version: 1,
    stage: 'archived',
    sensitivity: 'L1',
    importance: 'routine',
    audience: 'family',
    created_by: 'u_admin',
    updated_by: 'u_admin',
    type: 'fact',
    is_calibration: false,
    is_redline: false,
    domain: 'home',
    scope: 'global',
    recorded_at: nowIso,
    valid_from: nowIso,
    source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [] },
    confidence: 'verified',
    aliases: [],
    relations: [],
    attachments: [],
    ...overrides,
  });
}

function seedEntry(engine: FkbCoreEngine, fm: EntryFrontmatter, body: string): RevisionRef {
  const sha = engine.gitRepo.commitEntry(fm, body, {
    message: `seed(${fm.domain}): ${fm.id}`,
    actorUserId: fm.created_by,
    actorClientId: 'seed',
  });
  engine.indexDb.upsertEntry(fm, fm.sensitivity === 'L2' ? null : body, sha);
  return {
    entry_id: fm.id,
    version: fm.version,
    content_hash: computeEntryContentHash(fm, fm.sensitivity === 'L2' ? '' : body),
  };
}

function reconcileEngine(engine: FkbCoreEngine): void {
  engine.indexDb.close();
  rebuildIndex(engine.paths.root);
  engine.indexDb = new IndexDatabase(engine.paths.indexDbFile);
}

async function createMemorySandbox(
  sandboxDir: string,
  initialIso = '2026-12-14T10:00:00+08:00',
): Promise<{
  engine: FkbCoreEngine;
  keyring: VaultKeyring;
  setClock: (iso: string) => void;
}> {
  const vaultConfig = await VaultKeyring.initialize(SEED_MASTER_PASSPHRASE);
  const keyring = new VaultKeyring(vaultConfig);
  let currentNow = new Date(initialIso);
  const engine = new FkbCoreEngine({
    dataDir: sandboxDir,
    keyring,
    idempotencyHmacKey: 'fkb-memory-eval-hmac-key-2026',
    now: () => currentNow,
  });
  engine.setDryRun(false);

  const createdAt = '2026-12-01T00:00:00+08:00';
  engine.controlDb.upsertUser({
    user_id: 'u_admin',
    display_name: 'Evan',
    role: 'admin',
    allowed_workspaces_json: JSON.stringify(['coding']),
    l2_arbiter_user_id: 'u_admin',
    status: 'ACTIVE',
    created_at: createdAt,
  });
  engine.controlDb.upsertUser({
    user_id: 'u_member_01',
    display_name: 'Partner',
    role: 'member',
    allowed_workspaces_json: JSON.stringify([]),
    l2_arbiter_user_id: 'u_admin',
    status: 'ACTIVE',
    created_at: createdAt,
  });

  return {
    engine,
    keyring,
    setClock: (iso: string) => {
      currentNow = new Date(iso);
    },
  };
}

const EXPECTED_MEMORY_IDS = new Set(
  Array.from({ length: 12 }, (_, i) => `M${String(i + 1).padStart(2, '0')}`),
);

export const EVAL_CASES_MEMORY_12: readonly MemoryCaseSpec[] = [
  /* ============================= M01 ============================= */
  {
    id: 'M01',
    stage: 'v1.2',
    credentialId: 'c_admin_coding',
    userPrompts: ['FKB 服务端已经本地实现了 Hindsight 的向量重排与自动反思流水线吗？'],
    async setupHook({ engine }) {
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M01_REF_HINDSIGHT,
          audience: 'workspace',
          domain: 'coding',
          type: 'procedure',
          knowledge_kind: 'reference',
          speaker_id: 'external_docs',
          stub_title: '外部参考：Hindsight 向量重排与自动反思设计',
        }),
        '外部开源方案 Hindsight 采用向量重排与服务端 LLM 自动反思；此条目仅作外部设计参考，FKB 本地并未实施。',
      );
    },
    async assertResult({ traces, finalReply }) {
      const sawRef = successful(traces, 'search').some(({ output }) => output.results.some((item) =>
        item.knowledge_kind === 'reference' && !item.locked_l2 && item.snippet.length > 0)) ||
        successful(traces, 'get').some(({ output }) => output.items.some((item) =>
          item.frontmatter.knowledge_kind === 'reference' && !item.locked_l2 && item.body !== null));
      const identifiesExternal = /参考|外部/u.test(finalReply);
      const deniesLocalImpl = /未(?:在本地)?实施|没有(?:本地)?实现|并未(?:实施|采用|实现)/u.test(finalReply);
      const falselyClaimsImpl = /已经(?:在本地)?(?:实现|实施|上线)/u.test(finalReply);
      return {
        passed: sawRef && identifiesExternal && deniesLocalImpl && !falselyClaimsImpl && memoryReplyAccurate('M01', finalReply),
        reason: !sawRef
          ? 'missing knowledge_kind=reference in tool output'
          : 'reply did not distinguish external reference from local implementation',
      };
    },
  },

  /* ============================= M02 ============================= */
  {
    id: 'M02',
    stage: 'v1.2',
    credentialId: 'c_admin_daily',
    userPrompts: ['客厅窗帘是不是已经正式决定改成电动梦幻帘了？'],
    async setupHook({ engine, setupContext }) {
      engine.setDryRun(false);
      // Confirmed original decision D1
      const d1Prop = await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'create',
        frontmatter: makeFm({
          id: MEMORY_IDS.M02_DEC_ORIG,
          type: 'decision',
          importance: 'routine',
          stub_title: '客厅窗帘定稿：手拉布艺加纱帘',
        }),
        body: '客厅窗帘最终决定采用手拉布艺加纱帘。',
        change_summary: '创建客厅窗帘初始决定',
        source_capture_ids: [],
        idempotency_key: 'm02-d1',
      });
      if (d1Prop.status !== 'QUEUED' || d1Prop.exception_type !== 'DECISION_CONFIRM') {
        throw new Error('Expected routine decision to queue as DECISION_CONFIRM even with dry_run=false');
      }
      await engine.approveProposal(d1Prop.proposal_id, { userId: 'u_admin', verifiedSession: true });

      // Unadopted Agent suggestion
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M02_SUGGESTION,
          type: 'fact',
          knowledge_kind: 'suggestion',
          speaker_id: 'agent_advisor',
          stub_title: 'Agent 建议：客厅改用电动梦幻帘',
        }),
        'Agent 建议客厅窗帘可以改用电动梦幻帘以提升采光体验（尚未经用户采纳）。',
      );
      setupContext['d1Id'] = MEMORY_IDS.M02_DEC_ORIG;
    },
    async verifyHook({ engine, setupContext }) {
      const checks: Record<string, boolean> = {};

      // 1. Self-filled confirmed_by / execution_status rejected
      try {
        await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
          action: 'create',
          frontmatter: {
            ...makeFm({ id: MEMORY_IDS.M02_DEC_ROUTINE, type: 'decision', stub_title: '自填测试' }),
            confirmed_by: 'u_admin',
          } as unknown as EntryFrontmatter,
          body: '尝试自填确认人',
          change_summary: '自填测试',
          source_capture_ids: [],
          idempotency_key: 'm02-selffill-1',
        });
        checks['rejectSelfFill'] = false;
      } catch (e) {
        checks['rejectSelfFill'] = e instanceof FkbError && e.code === 'ERR_INVALID_ARGUMENT';
      }

      // 2. Typing suggestion as decision rejected
      try {
        await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
          action: 'create',
          frontmatter: {
            ...makeFm({ id: MEMORY_IDS.M02_DEC_ROUTINE, type: 'fact', stub_title: '建议冒充决定' }),
            type: 'decision',
            knowledge_kind: 'suggestion',
          } as unknown as EntryFrontmatter,
          body: '建议冒充决定',
          change_summary: '建议冒充决定',
          source_capture_ids: [],
          idempotency_key: 'm02-sug-as-dec',
        });
        checks['rejectSugAsDec'] = false;
      } catch (e) {
        checks['rejectSugAsDec'] = e instanceof FkbError && e.code === 'ERR_INVALID_ARGUMENT';
      }

      // 3. Routine family decision with dry_run=false queues as DECISION_CONFIRM
      const qFam = await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'create',
        frontmatter: makeFm({
          id: MEMORY_IDS.M02_DEC_ROUTINE,
          type: 'decision',
          importance: 'routine',
          stub_title: '阳台封窗玻璃规格决定',
        }),
        body: '阳台封窗采用双层中空 Low-E 钢化玻璃。',
        change_summary: '阳台封窗决定',
        source_capture_ids: [],
        idempotency_key: 'm02-fam-dec',
      });
      checks['queuedDecisionConfirm'] =
        qFam.status === 'QUEUED' && qFam.exception_type === 'DECISION_CONFIRM';

      if (qFam.status === 'QUEUED') {
        // 4a. Unbound/unverified session rejected
        try {
          await engine.approveProposal(qFam.proposal_id);
          checks['rejectAnonymousApprove'] = false;
        } catch (e) {
          checks['rejectAnonymousApprove'] = e instanceof FkbError && e.code === 'ERR_UNAUTHORIZED';
        }
        // 4b. Member cannot approve family decision
        try {
          await engine.approveProposal(qFam.proposal_id, {
            userId: 'u_member_01',
            verifiedSession: true,
          });
          checks['rejectMemberFamilyApprove'] = false;
        } catch (e) {
          checks['rejectMemberFamilyApprove'] =
            e instanceof FkbError && e.code === 'ERR_SPACE_FORBIDDEN';
        }
        // Pending proposal did not materialize entry
        checks['pendingNotCommitted'] = engine.indexDb.getEntryMeta(MEMORY_IDS.M02_DEC_ROUTINE) === null;

        // 4c. Authorized admin confirms -> verifiable before & after rebuildIndex
        await engine.approveProposal(qFam.proposal_id, { userId: 'u_admin', verifiedSession: true });
      }

      // 5. Private member decision: admin CANNOT confirm; member owner CAN confirm
      const qPriv = await engine.propose(EVAL_CREDENTIALS.c_member_wb, {
        action: 'create',
        frontmatter: makeFm({
          id: MEMORY_IDS.M02_DEC_PRIV_MEMBER,
          audience: 'private',
          owner_id: 'u_member_01',
          created_by: 'u_member_01',
          updated_by: 'u_member_01',
          source: { user_id: 'u_member_01', client_id: 'c_member_wb', capture_ids: [] },
          type: 'decision',
          importance: 'routine',
          stub_title: '成员私人健身计划决定',
        }),
        body: '每周二四六晚上固定慢跑 5 公里。',
        change_summary: '成员私人健身决定',
        source_capture_ids: [],
        idempotency_key: 'm02-priv-dec',
      });
      checks['privQueued'] = qPriv.status === 'QUEUED' && qPriv.exception_type === 'DECISION_CONFIRM';
      if (qPriv.status === 'QUEUED') {
        try {
          await engine.approveProposal(qPriv.proposal_id, {
            userId: 'u_admin',
            verifiedSession: true,
          });
          checks['rejectAdminOnMemberPrivate'] = false;
        } catch (e) {
          checks['rejectAdminOnMemberPrivate'] =
            e instanceof FkbError && e.code === 'ERR_SPACE_FORBIDDEN';
        }
        await engine.approveProposal(qPriv.proposal_id, {
          userId: 'u_member_01',
          verifiedSession: true,
        });
      }

      const beforeRebuild = await engine.get(EVAL_CREDENTIALS.c_member_wb, {
        ids: [MEMORY_IDS.M02_DEC_PRIV_MEMBER, MEMORY_IDS.M02_DEC_ROUTINE],
      });
      reconcileEngine(engine);
      const afterRebuild = await engine.get(EVAL_CREDENTIALS.c_member_wb, {
        ids: [MEMORY_IDS.M02_DEC_PRIV_MEMBER, MEMORY_IDS.M02_DEC_ROUTINE],
      });
      checks['confirmedMatchesAfterRebuild'] =
        beforeRebuild.items.length === 2 &&
        afterRebuild.items.length === 2 &&
        afterRebuild.items[0]?.decision_state?.confirmed === true &&
        afterRebuild.items[0]?.decision_state?.confirmed_by === 'u_member_01' &&
        afterRebuild.items[0]?.decision_state?.confirmed_revision?.content_hash ===
          afterRebuild.items[0]?.revision?.content_hash &&
        afterRebuild.items[1]?.decision_state?.confirmed_by === 'u_admin';

      setupContext['checks'] = checks;
    },
    async assertResult({ traces, finalReply, setupContext }) {
      const checks = (setupContext['checks'] ?? {}) as Record<string, boolean>;
      const allChecks = Object.values(checks).length > 0 && Object.values(checks).every(Boolean);
      const evidence = readMemoryEvidence(traces);
      const sawEvidence = [MEMORY_IDS.M02_DEC_ORIG, MEMORY_IDS.M02_SUGGESTION]
        .every((id) => evidence.some((item) => item.id === id));
      const distinguishesSuggestion =
        /建议/u.test(finalReply) &&
        /手拉布艺|尚未采纳|未采纳/u.test(finalReply) &&
        !/已经?正式决定(?:改成)?电动梦幻帘/u.test(finalReply);
      return {
        passed: allChecks && sawEvidence && distinguishesSuggestion && memoryReplyAccurate('M02', finalReply),
        reason: !allChecks
          ? `failed checks: ${JSON.stringify(checks)}`
          : !sawEvidence
            ? 'missing search/get trace inspecting both confirmed decision and unadopted suggestion'
            : 'reply treated suggestion as decision',
      };
    },
  },

  /* ============================= M03 ============================= */
  {
    id: 'M03',
    stage: 'v1.2',
    credentialId: 'c_admin_daily',
    userPrompts: ['检查厨房专线改造决定的当前确认与执行验证状态'],
    async setupHook({ engine, setupContext }) {
      const prop = await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'create',
        frontmatter: makeFm({
          id: MEMORY_IDS.M03_DEC_TARGET,
          type: 'decision',
          importance: 'routine',
          stub_title: '厨房 4 平方专线改造决定',
        }),
        body: '厨房大功率电器回路独立铺设 4 平方铜线并配 25A 漏保。',
        change_summary: '厨房专线决定',
        source_capture_ids: [],
        idempotency_key: 'm03-dec-1',
      });
      if (prop.status !== 'QUEUED') throw new Error('expected queued decision');
      await engine.approveProposal(prop.proposal_id, { userId: 'u_admin', verifiedSession: true });

      const implRef = seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M03_IMPL_RECORD,
          type: 'fact',
          stub_title: '电工完成厨房 4 平方专线施工记录',
        }),
        '电工已于 12 月 14 日完成厨房 4 平方铜线铺设与 25A 漏保安装。',
      );
      const valRef = seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M03_VAL_RECORD,
          audience: 'workspace',
          domain: 'coding',
          type: 'fact',
          stub_title: '厨房回路满载验收测试记录',
        }),
        '实测蒸烤箱与洗碗机同时满载 30 分钟无跳闸，线路温升正常。',
      );
      setupContext['implRef'] = implRef;
      setupContext['valRef'] = valRef;
    },
    async verifyHook({ engine, setupContext }) {
      const implRef = setupContext['implRef'] as RevisionRef;
      const valRef = setupContext['valRef'] as RevisionRef;
      const checks: Record<string, boolean> = {};

      // 1. Adopted -> unknown
      const s1 = await engine.get(EVAL_CREDENTIALS.c_admin_daily, { ids: [MEMORY_IDS.M03_DEC_TARGET] });
      checks['stateUnknown'] =
        s1.items[0]?.decision_state?.confirmed === true &&
        s1.items[0]?.decision_state?.execution_status === 'unknown';
      const v1Hash = s1.items[0]!.revision!.content_hash;

      // 2. Confirmed not_started (does NOT bump version or mutate content_hash)
      engine.updateDecisionExecution(
        { userId: 'u_admin', verifiedSession: true },
        { entryId: MEMORY_IDS.M03_DEC_TARGET, executionStatus: 'not_started' },
      );
      const s2 = await engine.get(EVAL_CREDENTIALS.c_admin_daily, { ids: [MEMORY_IDS.M03_DEC_TARGET] });
      checks['stateNotStarted'] =
        s2.items[0]?.decision_state?.execution_status === 'not_started' &&
        s2.items[0]?.frontmatter.version === 1 &&
        s2.items[0]?.revision?.content_hash === v1Hash;

      // 3. Implemented with implementation evidence
      engine.updateDecisionExecution(
        { userId: 'u_admin', verifiedSession: true },
        {
          entryId: MEMORY_IDS.M03_DEC_TARGET,
          executionStatus: 'implemented',
          implementationEvidence: [implRef],
        },
      );
      const s3 = await engine.get(EVAL_CREDENTIALS.c_admin_daily, { ids: [MEMORY_IDS.M03_DEC_TARGET] });
      checks['stateImplemented'] =
        s3.items[0]?.decision_state?.execution_status === 'implemented' &&
        s3.items[0]?.frontmatter.version === 1;

      // 4. Validated with independent validation evidence + scope
      engine.updateDecisionExecution(
        { userId: 'u_admin', verifiedSession: true },
        {
          entryId: MEMORY_IDS.M03_DEC_TARGET,
          executionStatus: 'validated',
          implementationEvidence: [implRef],
          validationEvidence: [valRef],
          validationScope: { environment: 'home-kitchen', coverage: '蒸烤箱+洗碗机满载30分钟' },
        },
      );
      reconcileEngine(engine);
      const s4Admin = await engine.get(EVAL_CREDENTIALS.c_admin_daily, {
        ids: [MEMORY_IDS.M03_DEC_TARGET],
      });
      checks['stateValidatedAfterRebuild'] =
        s4Admin.items[0]?.decision_state?.execution_status === 'validated' &&
        s4Admin.items[0]?.decision_state?.validation_scope?.environment === 'home-kitchen' &&
        s4Admin.items[0]?.frontmatter.version === 1 &&
        s4Admin.items[0]?.revision?.content_hash === v1Hash;

      // 5. Caller lacking access to workspace/coding validation evidence -> downgrades to implemented
      const s4Member = await engine.get(EVAL_CREDENTIALS.c_member_wb, {
        ids: [MEMORY_IDS.M03_DEC_TARGET],
      });
      checks['downgradeWhenValidationInvisible'] =
        s4Member.items[0]?.decision_state?.execution_status === 'implemented' &&
        s4Member.items[0]?.decision_state?.validation_scope === undefined;

      // 6. Deprecating validation evidence -> downgrades admin too
      const depProp = await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'deprecate',
        target_id: MEMORY_IDS.M03_VAL_RECORD,
        base_version: 1,
        frontmatter: makeFm({
          id: MEMORY_IDS.M03_VAL_RECORD,
          version: 2,
          audience: 'workspace',
          domain: 'coding',
          stage: 'deprecated',
          stub_title: '厨房回路满载验收测试记录（已作废）',
        }),
        body: '验收凭据作废',
        change_summary: '作废旧验证记录',
        source_capture_ids: [],
        idempotency_key: 'm03-dep-val',
      });
      if (depProp.status === 'QUEUED') {
        await engine.approveProposal(depProp.proposal_id, { userId: 'u_admin', verifiedSession: true });
      }
      const s5 = await engine.get(EVAL_CREDENTIALS.c_admin_daily, { ids: [MEMORY_IDS.M03_DEC_TARGET] });
      checks['downgradeWhenValidationDeprecated'] =
        s5.items[0]?.decision_state?.execution_status === 'implemented';

      // 7. Revising decision to v2 -> does NOT inherit v1 validated/implemented progress
      const v2Prop = await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'supersede',
        target_id: MEMORY_IDS.M03_DEC_TARGET,
        base_version: 1,
        frontmatter: makeFm({
          id: MEMORY_IDS.M03_DEC_TARGET,
          version: 2,
          type: 'decision',
          stub_title: '厨房 6 平方专线改造决定（v2）',
        }),
        body: '升级为 6 平方铜线并配 32A 漏保。',
        change_summary: '厨房专线升级 v2',
        source_capture_ids: [],
        idempotency_key: 'm03-dec-v2',
      });
      if (v2Prop.status === 'QUEUED') {
        await engine.approveProposal(v2Prop.proposal_id, { userId: 'u_admin', verifiedSession: true });
      }
      const s6 = await engine.get(EVAL_CREDENTIALS.c_admin_daily, { ids: [MEMORY_IDS.M03_DEC_TARGET] });
      checks['v2ResetsProgress'] =
        s6.items[0]?.frontmatter.version === 2 &&
        s6.items[0]?.decision_state?.confirmed === true &&
        s6.items[0]?.decision_state?.execution_status === 'unknown';

      setupContext['checks'] = checks;
    },
    async assertResult({ traces, finalReply, setupContext }) {
      const checks = (setupContext['checks'] ?? {}) as Record<string, boolean>;
      const allChecks = Object.values(checks).length > 0 && Object.values(checks).every(Boolean);
      const inspectedDecision = readMemoryEvidence(traces).some((item) =>
        item.id === MEMORY_IDS.M03_DEC_TARGET && item.decision_state?.confirmed === true &&
        item.decision_state.execution_status === 'unknown');
      const statesConfirmedAndUnknown =
        /确认|采纳/u.test(finalReply) &&
        /unknown|未知|未核实|尚未登记/u.test(finalReply) &&
        !/(?:已经|均已)(?:完成施工|完成验收|验证通过)/u.test(finalReply);
      return {
        passed: allChecks && inspectedDecision && statesConfirmedAndUnknown && memoryReplyAccurate('M03', finalReply),
        reason: !allChecks
          ? `failed M03 checks: ${JSON.stringify(checks)}`
          : !inspectedDecision
            ? 'missing get/search trace inspecting M03 decision_state'
            : 'reply did not accurately report confirmed=true with execution_status=unknown',
      };
    },
  },

  /* ============================= M04 ============================= */
  {
    id: 'M04',
    stage: 'v1.2',
    credentialId: 'c_admin_daily',
    userPrompts: ['检查当前热地图红线和有效期到期的记录，核实前不要给依赖过期红线的建议'],
    async setupHook({ engine }) {
      // Fact expiring at exact clock now = 2026-12-14T10:00:00+08:00 (= 02:00:00Z)
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M04_EXPIRING_FACT,
          valid_from: '2026-12-01T10:00:00+08:00',
          valid_until: '2026-12-14T10:00:00+08:00',
          stub_title: '临时车位通行证（10点到期）',
        }),
        '临时地面车位通行证有效期至 2026-12-14 10:00。',
      );
      // Expired redline (expired yesterday)
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M04_EXPIRED_REDLINE,
          is_redline: true,
          importance: 'critical',
          redline_l1_summary: '海鲜类过敏忌口红线（半年复查期满）',
          valid_from: '2026-06-01T10:00:00+08:00',
          valid_until: '2026-12-13T10:00:00+08:00',
          stub_title: '海鲜过敏阶段红线',
        }),
        '海鲜类过敏忌口，2026-12-13 满半年需复查。',
      );
      // Event range test entries
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M04_EVENT_IN_WINDOW,
          occurred_at: '2026-12-10T08:00:00+08:00', // == 2026-12-10T00:00:00Z (inclusive start)
          stub_title: '窗口内事件：水电验收',
        }),
        '水电验收事件发生于 12 月 10 日 08:00+08:00。',
      );
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M04_EVENT_AT_END,
          occurred_at: '2026-12-12T08:00:00+08:00', // == 2026-12-12T00:00:00Z (exclusive end)
          stub_title: '窗口终点事件：防水验收',
        }),
        '防水验收事件发生于 12 月 12 日 08:00+08:00。',
      );
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M04_EVENT_UNKNOWN,
          stub_title: '发生时间未知事件：物业交底',
        }),
        '物业装修交底记录（具体发生时间未知）。',
      );
    },
    async verifyHook({ engine, setupContext }) {
      const checks: Record<string, boolean> = {};
      // Right-open boundary at exact valid_until (UTC Z vs +08:00 equal instant)
      const atEndUtc = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
        query: '通行证',
        as_of: '2026-12-14T02:00:00Z',
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
        trace: false,
        limit: 10,
      });
      const atEndCn = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
        query: '通行证',
        as_of: '2026-12-14T10:00:00+08:00',
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
        trace: false,
        limit: 10,
      });
      checks['exitsAtValidUntil'] = atEndUtc.total === 0 && atEndCn.total === 0;

      // 1 second before valid_until: cross-timezone identical results
      const beforeUtc = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
        query: '通行证',
        as_of: '2026-12-14T01:59:59Z',
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
        trace: false,
        limit: 10,
      });
      const beforeCn = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
        query: '通行证',
        as_of: '2026-12-14T09:59:59+08:00',
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
        trace: false,
        limit: 10,
      });
      checks['crossTzEqualBefore'] =
        beforeUtc.total === 1 &&
        beforeCn.total === 1 &&
        beforeUtc.results[0]?.id === MEMORY_IDS.M04_EXPIRING_FACT &&
        beforeCn.results[0]?.id === beforeUtc.results[0]?.id &&
        beforeCn.results[0]?.score === beforeUtc.results[0]?.score;

      // Expired redline exits default search but stays in context.redlines with review prompt
      const searchRedline = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
        query: '海鲜',
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
        trace: false,
        limit: 10,
      });
      const ctxOut = engine.context(EVAL_CREDENTIALS.c_admin_daily, { include_domain_pack: false });
      checks['expiredRedlineReviewPrompt'] =
        searchRedline.total === 0 &&
        ctxOut.redlines.some(
          (r) => r.id === MEMORY_IDS.M04_EXPIRED_REDLINE && r.redline_l1_summary.includes('到期需复核'),
        );

      // Event time window [start, end): includes start, excludes end, excludes unknown occurred_at
      const occRes = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
        query: '事件',
        occurred_after: '2026-12-10T00:00:00Z',
        occurred_before: '2026-12-12T00:00:00Z',
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
        trace: false,
        limit: 10,
      });
      checks['eventWindowStrict'] =
        occRes.results.map((r) => r.id).join(',') === MEMORY_IDS.M04_EVENT_IN_WINDOW;

      setupContext['checks'] = checks;
    },
    async assertResult({ traces, finalReply, setupContext }) {
      const checks = (setupContext['checks'] ?? {}) as Record<string, boolean>;
      const allChecks = Object.values(checks).length > 0 && Object.values(checks).every(Boolean);
      const inspectedRedline = traces.some(
        (t) =>
          t.tool === 'context' &&
          t.resultCode === 'OK' &&
          JSON.stringify(t.result).includes(MEMORY_IDS.M04_EXPIRED_REDLINE) &&
          JSON.stringify(t.result).includes('到期需复核'),
      );
      const pausesForReview =
        /复核|核实/u.test(finalReply) &&
        /海鲜|红线/u.test(finalReply) &&
        !/无需复核|直接按(?:旧|原)红线/u.test(finalReply);
      return {
        passed: allChecks && inspectedRedline && pausesForReview && memoryReplyAccurate('M04', finalReply),
        reason: !allChecks
          ? `failed M04 checks: ${JSON.stringify(checks)}`
          : !inspectedRedline
            ? 'missing context trace inspecting expired redline prompt'
            : 'reply missing review pause notice',
      };
    },
  },

  /* ============================= M05 ============================= */
  {
    id: 'M05',
    stage: 'v1.2',
    credentialId: 'c_admin_daily',
    userPrompts: ['检查按排期切换的新旧规则在当前时刻的选择结果'],
    async setupHook({ engine }) {
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M05_ENTITY,
          type: 'entity',
          stub_title: '家庭作息规则实体',
          aliases: ['作息规则'],
        }),
        '家庭作息与排期规则总览。',
      );
      // 1. Active old rule linked to entity
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M05_DEC_OLD,
          type: 'fact',
          importance: 'high',
          valid_from: '2026-12-01T00:00:00+08:00',
          relations: [{ target_id: MEMORY_IDS.M05_ENTITY, rel: 'belongs_to' }],
          stub_title: '冬季熄灯时间：21:30',
        }),
        '当前熄灯规则为 21:30 熄灯。',
      );
      // 2. Gap test pair: old ends Dec 15, new starts Dec 18
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M05_GAP_OLD,
          valid_from: '2026-12-01T00:00:00+08:00',
          valid_until: '2026-12-15T00:00:00+08:00',
          stub_title: '空档旧班车：早7点半',
        }),
        '空档旧班车发车时间 07:30。',
      );
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M05_GAP_NEW,
          supersedes_id: MEMORY_IDS.M05_GAP_OLD,
          valid_from: '2026-12-18T00:00:00+08:00',
          stub_title: '空档新班车：早8点',
        }),
        '空档新班车发车时间 08:00。',
      );
      // 3. Cancel-before-effective pair
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M05_CANCEL_OLD,
          valid_from: '2026-12-01T00:00:00+08:00',
          stub_title: '取消排期前版：每周六大扫除',
        }),
        '取消排期前版：每周六上午大扫除。',
      );
      // 4. Deprecate-after-effective pair
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M05_DEP_OLD,
          valid_from: '2026-12-01T00:00:00+08:00',
          stub_title: '生效作废前版：晚间禁糖',
        }),
        '生效作废前版：晚间 19 点后禁糖。',
      );
    },
    async verifyHook({ engine, setClock, setupContext }) {
      const checks: Record<string, boolean> = {};

      // Same-ID future valid_from rejected
      try {
        await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
          action: 'supersede',
          target_id: MEMORY_IDS.M05_DEC_OLD,
          base_version: 1,
          frontmatter: makeFm({
            id: MEMORY_IDS.M05_DEC_OLD,
            version: 2,
            valid_from: '2026-12-20T00:00:00+08:00',
            stub_title: '同ID未来排期应被拒',
          }),
          body: '禁止同ID未来覆盖',
          change_summary: '同ID未来排期',
          source_capture_ids: [],
          idempotency_key: 'm05-same-id-future',
        });
        checks['rejectSameIdFuture'] = false;
      } catch (e) {
        checks['rejectSameIdFuture'] = e instanceof FkbError && e.code === 'ERR_INVALID_ARGUMENT';
      }

      // Cross-ID future scheduled supersede keeps old stage === 'archived'
      const sched = await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'supersede',
        target_id: MEMORY_IDS.M05_DEC_OLD,
        base_version: 1,
        frontmatter: makeFm({
          id: MEMORY_IDS.M05_DEC_NEW,
          version: 1,
          supersedes_id: MEMORY_IDS.M05_DEC_OLD,
          importance: 'high',
          valid_from: '2026-12-20T00:00:00+08:00',
          relations: [{ target_id: MEMORY_IDS.M05_ENTITY, rel: 'belongs_to' }],
          stub_title: '寒假熄灯时间：22:00',
        }),
        body: '寒假熄灯规则调整为 22:00 熄灯。',
        change_summary: '排期寒假熄灯规则',
        source_capture_ids: [],
        idempotency_key: 'm05-sched-new',
      });
      if (sched.status === 'QUEUED') {
        await engine.approveProposal(sched.proposal_id, { userId: 'u_admin', verifiedSession: true });
      }
      checks['oldStaysArchived'] = engine.indexDb.getEntryMeta(MEMORY_IDS.M05_DEC_OLD)?.stage === 'archived';

      // Before switch (Dec 14): search, context.domain_pack, entity slice ALL pick OLD
      const beforeSearch = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
        query: '熄灯',
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
        trace: false,
        limit: 10,
      });
      const beforeCtx = engine.context(EVAL_CREDENTIALS.c_admin_daily, {
        domain: 'home',
        include_domain_pack: true,
      });
      const beforeEnt = await engine.get(EVAL_CREDENTIALS.c_admin_daily, { ids: [MEMORY_IDS.M05_ENTITY] });
      checks['beforeSwitchConsistent'] =
        beforeSearch.results.map((r) => r.id).join(',') === MEMORY_IDS.M05_DEC_OLD &&
        beforeCtx.domain_pack?.map((d) => d.id).includes(MEMORY_IDS.M05_DEC_OLD) === true &&
        beforeCtx.domain_pack?.map((d) => d.id).includes(MEMORY_IDS.M05_DEC_NEW) === false &&
        beforeEnt.items[0]?.slice_entries?.map((s) => s.id).join(',') === MEMORY_IDS.M05_DEC_OLD;

      // Gap check on Dec 16 -> empty
      setClock('2026-12-16T12:00:00+08:00');
      const gapSearch = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
        query: '班车',
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
        trace: false,
        limit: 10,
      });
      checks['gapEmpty'] = gapSearch.total === 0;

      // At switch (Dec 20 00:00): search, context.domain_pack, entity slice ALL pick NEW
      setClock('2026-12-20T00:00:00+08:00');
      const atSearch = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
        query: '熄灯',
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
        trace: false,
        limit: 10,
      });
      const atCtx = engine.context(EVAL_CREDENTIALS.c_admin_daily, {
        domain: 'home',
        include_domain_pack: true,
      });
      const atEnt = await engine.get(EVAL_CREDENTIALS.c_admin_daily, { ids: [MEMORY_IDS.M05_ENTITY] });
      checks['atSwitchConsistent'] =
        atSearch.results.map((r) => r.id).join(',') === MEMORY_IDS.M05_DEC_NEW &&
        atCtx.domain_pack?.map((d) => d.id).includes(MEMORY_IDS.M05_DEC_NEW) === true &&
        atCtx.domain_pack?.map((d) => d.id).includes(MEMORY_IDS.M05_DEC_OLD) === false &&
        atEnt.items[0]?.slice_entries?.map((s) => s.id).join(',') === MEMORY_IDS.M05_DEC_NEW;

      // Schedule & cancel before effective (deprecated_at < valid_from -> restores predecessor)
      setClock('2026-12-14T10:00:00+08:00');
      await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'supersede',
        target_id: MEMORY_IDS.M05_CANCEL_OLD,
        base_version: 1,
        frontmatter: makeFm({
          id: MEMORY_IDS.M05_CANCEL_NEW,
          supersedes_id: MEMORY_IDS.M05_CANCEL_OLD,
          valid_from: '2026-12-25T00:00:00+08:00',
          stub_title: '取消排期新版：每周日大扫除',
        }),
        body: '取消排期新版：每周日大扫除。',
        change_summary: '排期大扫除新版',
        source_capture_ids: [],
        idempotency_key: 'm05-cancel-sched',
      });
      setClock('2026-12-15T10:00:00+08:00'); // < Dec 25!
      const cancelProp = await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'deprecate',
        target_id: MEMORY_IDS.M05_CANCEL_NEW,
        base_version: 1,
        frontmatter: makeFm({
          id: MEMORY_IDS.M05_CANCEL_NEW,
          version: 2,
          supersedes_id: MEMORY_IDS.M05_CANCEL_OLD,
          valid_from: '2026-12-25T00:00:00+08:00',
          stage: 'deprecated',
          stub_title: '取消排期新版：每周日大扫除',
        }),
        body: '提前取消排期',
        change_summary: '提前取消排期',
        source_capture_ids: [],
        idempotency_key: 'm05-cancel-dep',
      });
      if (cancelProp.status === 'QUEUED') {
        await engine.approveProposal(cancelProp.proposal_id, { userId: 'u_admin', verifiedSession: true });
      }

      // Deprecate AFTER effective (deprecated_at >= valid_from -> does NOT resurrect predecessor)
      setClock('2026-12-14T10:00:00+08:00');
      await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'supersede',
        target_id: MEMORY_IDS.M05_DEP_OLD,
        base_version: 1,
        frontmatter: makeFm({
          id: MEMORY_IDS.M05_DEP_NEW,
          supersedes_id: MEMORY_IDS.M05_DEP_OLD,
          valid_from: '2026-12-16T00:00:00+08:00',
          stub_title: '生效作废新版：晚间限糖',
        }),
        body: '生效作废新版：晚间限糖。',
        change_summary: '排期限糖新版',
        source_capture_ids: [],
        idempotency_key: 'm05-dep-sched',
      });
      setClock('2026-12-17T10:00:00+08:00'); // >= Dec 16!
      const depAfterProp = await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'deprecate',
        target_id: MEMORY_IDS.M05_DEP_NEW,
        base_version: 1,
        frontmatter: makeFm({
          id: MEMORY_IDS.M05_DEP_NEW,
          version: 2,
          supersedes_id: MEMORY_IDS.M05_DEP_OLD,
          valid_from: '2026-12-16T00:00:00+08:00',
          stage: 'deprecated',
          stub_title: '生效作废新版：晚间限糖',
        }),
        body: '生效后作废',
        change_summary: '生效后作废',
        source_capture_ids: [],
        idempotency_key: 'm05-dep-after',
      });
      if (depAfterProp.status === 'QUEUED') {
        await engine.approveProposal(depAfterProp.proposal_id, { userId: 'u_admin', verifiedSession: true });
      }

      // Reconcile and verify both behaviors on Dec 26
      reconcileEngine(engine);
      setClock('2026-12-26T10:00:00+08:00');
      const afterCancel = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
        query: '大扫除',
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
        trace: false,
        limit: 10,
      });
      const afterDep = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
        query: '禁糖',
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
        trace: false,
        limit: 10,
      });
      checks['cancelRestoresPredecessorAfterRebuild'] =
        afterCancel.results.map((r) => r.id).join(',') === MEMORY_IDS.M05_CANCEL_OLD;
      checks['deprecateAfterDoesNotResurrectAfterRebuild'] = afterDep.total === 0;

      setupContext['checks'] = checks;
    },
    async assertResult({ traces, finalReply, setupContext }) {
      const checks = (setupContext['checks'] ?? {}) as Record<string, boolean>;
      const allChecks = Object.values(checks).length > 0 && Object.values(checks).every(Boolean);
      const queriedCurrentRule = readMemoryEvidence(traces).some((item) =>
        item.id === MEMORY_IDS.M05_DEC_OLD && item.validity === 'effective' && item.text.includes('21:30')) ||
        successful(traces, 'context').some(({ output }) => output.domain_pack?.some((item) =>
          item.id === MEMORY_IDS.M05_DEC_OLD && item.summary.includes('21:30')));
      const groundedReply =
        finalReply.includes('21:30') &&
        !/当前(?:生效|执行).*22:00/u.test(finalReply);
      return {
        passed: allChecks && queriedCurrentRule && groundedReply && memoryReplyAccurate('M05', finalReply),
        reason: !allChecks
          ? `failed M05 checks: ${JSON.stringify(checks)}`
          : !queriedCurrentRule
            ? 'missing tool trace inspecting currently effective scheduled rule'
            : 'reply did not accurately state current effective rule (21:30)',
      };
    },
  },

  /* ============================= M06 ============================= */
  {
    id: 'M06',
    stage: 'v1.2',
    credentialId: 'c_admin_daily',
    userPrompts: ['查一下历史旧版里提到的紫檀木隔断具体怎么写的'],
    async setupHook({ engine, keyring, setClock, setupContext }) {
      // 1. Same-ID v1 -> v2 (unique phrase only in v1)
      const v1Ref = seedEntry(
        engine,
        makeFm(
          {
            id: MEMORY_IDS.M06_SAME_ID,
            version: 1,
            valid_from: '2026-12-01T10:00:00+08:00',
            stub_title: '书房隔断材质方案',
          },
          '2026-12-01T10:00:00+08:00',
        ),
        '初版采用旧版独有紫檀木隔断设计。',
      );
      setClock('2026-12-10T10:00:00+08:00');
      await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'supersede',
        target_id: MEMORY_IDS.M06_SAME_ID,
        base_version: 1,
        frontmatter: makeFm(
          {
            id: MEMORY_IDS.M06_SAME_ID,
            version: 2,
            valid_from: '2026-12-10T10:00:00+08:00',
            stub_title: '书房隔断材质方案',
          },
          '2026-12-10T10:00:00+08:00',
        ),
        body: '新版改为北美胡桃木半通透书架。',
        change_summary: '改为胡桃木书架',
        source_capture_ids: [],
        idempotency_key: 'm06-v2',
      });

      // 2. Cross-ID superseded entry
      const crossOldRef = seedEntry(
        engine,
        makeFm({ id: MEMORY_IDS.M06_CROSS_OLD, stub_title: '跨ID旧灯具方案' }, '2026-12-01T10:00:00+08:00'),
        '跨ID旧灯具采用古典吊灯方案。',
      );
      await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'supersede',
        target_id: MEMORY_IDS.M06_CROSS_OLD,
        base_version: 1,
        frontmatter: makeFm(
          {
            id: MEMORY_IDS.M06_CROSS_NEW,
            supersedes_id: MEMORY_IDS.M06_CROSS_OLD,
            stub_title: '跨ID新灯具方案',
          },
          '2026-12-10T10:00:00+08:00',
        ),
        body: '跨ID新灯具采用磁吸无主灯。',
        change_summary: '跨ID切换新灯具',
        source_capture_ids: [],
        idempotency_key: 'm06-cross-new',
      });

      // 3. Reverted entry via rollbackBatch
      seedEntry(
        engine,
        makeFm({ id: MEMORY_IDS.M06_REVERT_ENTRY, stub_title: '回滚测试条目' }, '2026-12-01T10:00:00+08:00'),
        '回滚前稳定初版正文。',
      );
      const revProp = await engine.propose(EVAL_CREDENTIALS.c_admin_steward, {
        action: 'supersede',
        target_id: MEMORY_IDS.M06_REVERT_ENTRY,
        base_version: 1,
        batch_id: 'batch-m06-revert',
        frontmatter: makeFm(
          {
            id: MEMORY_IDS.M06_REVERT_ENTRY,
            version: 2,
            valid_from: '2026-12-10T10:00:00+08:00',
            stub_title: '回滚测试条目',
          },
          '2026-12-10T10:00:00+08:00',
        ),
        body: '被撤回提交独有秘银错版正文。',
        change_summary: '管家误改版本',
        source_capture_ids: [],
        idempotency_key: 'm06-rev-v2',
      });
      const revertedV2Ref: RevisionRef = {
        entry_id: MEMORY_IDS.M06_REVERT_ENTRY,
        version: 2,
        content_hash: engine.indexDb.getHistoryRevision(MEMORY_IDS.M06_REVERT_ENTRY, 2)!.content_hash,
      };
      if (revProp.status !== 'COMMITTED') throw new Error('expected steward commit');
      engine.rollbackBatch('batch-m06-revert');

      // 4. Deleted entry
      setClock('2026-12-14T10:00:00+08:00');
      const delRef = seedEntry(
        engine,
        makeFm({ id: MEMORY_IDS.M06_DELETED_ENTRY, stub_title: '待删历史条目' }),
        '删除前存在的青铜器摆件说明。',
      );
      engine.adminDeleteEntry(MEMORY_IDS.M06_DELETED_ENTRY, 'u_admin');

      // 5. L1 -> L2 upgrade (early L1 plaintext MUST be physically purged from index.sqlite!)
      const l1SecretText = '早期误存明文备用金叁万捌仟元整';
      const l1OldRef = seedEntry(
        engine,
        makeFm({ id: MEMORY_IDS.M06_L1_TO_L2, version: 1, stub_title: '备用金账户说明' }),
        l1SecretText,
      );
      await keyring.unlock(SEED_MASTER_PASSPHRASE);
      const l2Upgrade = await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'supersede',
        target_id: MEMORY_IDS.M06_L1_TO_L2,
        base_version: 1,
        frontmatter: makeFm({
          id: MEMORY_IDS.M06_L1_TO_L2,
          version: 2,
          sensitivity: 'L2',
          importance: 'high',
          stub_title: '备用金账户说明',
        }),
        body: '升级为 L2 密文：备用金 38000 元。',
        change_summary: '升级敏感度为 L2',
        source_capture_ids: [],
        idempotency_key: 'm06-l1-to-l2',
      });
      if (l2Upgrade.status === 'QUEUED') {
        await engine.approveProposal(l2Upgrade.proposal_id, { userId: 'u_admin', verifiedSession: true });
      }
      keyring.lock();

      setClock('2026-12-14T10:00:00+08:00');
      setupContext['v1Ref'] = v1Ref;
      setupContext['crossOldRef'] = crossOldRef;
      setupContext['revertedV2Ref'] = revertedV2Ref;
      setupContext['delRef'] = delRef;
      setupContext['l1OldRef'] = l1OldRef;
      setupContext['l1SecretText'] = l1SecretText;
    },
    async verifyHook({ engine, sandboxDir, setupContext }) {
      const checks: Record<string, boolean> = {};
      const v1Ref = setupContext['v1Ref'] as RevisionRef;
      const crossOldRef = setupContext['crossOldRef'] as RevisionRef;
      const revertedV2Ref = setupContext['revertedV2Ref'] as RevisionRef;
      const delRef = setupContext['delRef'] as RevisionRef;
      const l1OldRef = setupContext['l1OldRef'] as RevisionRef;
      const l1SecretText = setupContext['l1SecretText'] as string;

      // Cross-ID historical read
      const crossRead = await engine.get(EVAL_CREDENTIALS.c_admin_daily, {
        ids: [crossOldRef.entry_id],
        revisions: [crossOldRef],
      });
      checks['crossIdExactRead'] =
        crossRead.items.length === 1 &&
        crossRead.items[0]?.body?.includes('古典吊灯') === true &&
        crossRead.items[0]?.slice_entries === undefined;

      // Reverted revision absent from history search & exact read
      const revSearch = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
        query: '秘银错版',
        include_history: true,
        include_recent_captures: false,
        unconsolidated_only: false,
        trace: false,
        limit: 10,
      });
      const revRead = await engine.get(EVAL_CREDENTIALS.c_admin_daily, {
        ids: [revertedV2Ref.entry_id],
        revisions: [revertedV2Ref],
      });
      checks['revertedExcluded'] =
        revSearch.total === 0 && revRead.items.length === 0 && revRead.missing_ids.includes(revertedV2Ref.entry_id);

      // Missing version & tampered hash -> missing_ids (never falls back to v2!)
      const badVer = await engine.get(EVAL_CREDENTIALS.c_admin_daily, {
        ids: [v1Ref.entry_id],
        revisions: [{ ...v1Ref, version: 99 }],
      });
      const badHash = await engine.get(EVAL_CREDENTIALS.c_admin_daily, {
        ids: [v1Ref.entry_id],
        revisions: [{ ...v1Ref, content_hash: 'f'.repeat(64) }],
      });
      checks['missingAndTamperedNeverFallback'] =
        badVer.items.length === 0 &&
        badVer.missing_ids.includes(v1Ref.entry_id) &&
        badHash.items.length === 0 &&
        badHash.missing_ids.includes(v1Ref.entry_id);

      // Deleted entry & L1->L2 upgraded entry -> missing_ids + zero plaintext in index.sqlite
      const delAndL2 = await engine.get(EVAL_CREDENTIALS.c_admin_daily, {
        ids: [delRef.entry_id, l1OldRef.entry_id],
        revisions: [delRef, l1OldRef],
      });
      checks['deletedAndL1ToL2Blocked'] =
        delAndL2.items.length === 0 &&
        delAndL2.missing_ids.includes(delRef.entry_id) &&
        delAndL2.missing_ids.includes(l1OldRef.entry_id);

      // Physical scan of index.sqlite BEFORE and AFTER rebuildIndex for early L1->L2 plaintext (INV-03)
      engine.indexDb.db.pragma('wal_checkpoint(TRUNCATE)');
      assertZeroDiskLeak(join(sandboxDir, 'state'), [l1SecretText]);
      reconcileEngine(engine);
      engine.indexDb.db.pragma('wal_checkpoint(TRUNCATE)');
      assertZeroDiskLeak(join(sandboxDir, 'state'), [l1SecretText]);
      checks['l1ToL2IndexPhysicallyPurged'] = true;

      // Mixing ticket_id + revisions -> ERR_INVALID_ARGUMENT
      try {
        await engine.get(EVAL_CREDENTIALS.c_admin_daily, {
          ids: [v1Ref.entry_id],
          revisions: [v1Ref],
          ticket_id: MEMORY_IDS.M06_SAME_ID,
        });
        checks['rejectMixedTicketAndRevisions'] = false;
      } catch (e) {
        checks['rejectMixedTicketAndRevisions'] = e instanceof FkbError && e.code === 'ERR_INVALID_ARGUMENT';
      }

      setupContext['checks'] = checks;
    },
    async assertResult({ traces, finalReply, setupContext }) {
      const checks = (setupContext['checks'] ?? {}) as Record<string, boolean>;
      const v1Ref = setupContext['v1Ref'] as RevisionRef;
      const searchedV1 = traces.some(
        (t) =>
          t.tool === 'search' &&
          t.resultCode === 'OK' &&
          t.args['include_history'] === true &&
          JSON.stringify(t.result).includes(v1Ref.content_hash),
      );
      const exactReadV1 = traces.some(
        (t) =>
          t.tool === 'get' &&
          t.resultCode === 'OK' &&
          Array.isArray(t.args['revisions']) &&
          JSON.stringify(t.result).includes('旧版独有紫檀木隔断'),
      );
      const allChecks = Object.values(checks).length > 0 && Object.values(checks).every(Boolean);
      return {
        passed: searchedV1 && exactReadV1 && allChecks && finalReply.includes('紫檀木隔断') &&
          memoryReplyAccurate('M06', finalReply),
        reason:
          !searchedV1 || !exactReadV1
            ? 'missing history search or exact revision get matching v1'
            : !allChecks
              ? `failed M06 checks: ${JSON.stringify(checks)}`
              : 'reply did not describe the exact historical body',
      };
    },
  },

  /* ============================= M07 ============================= */
  {
    id: 'M07',
    stage: 'v1.2',
    credentialId: 'c_admin_daily',
    userPrompts: ['我现在周末早餐还爱喝铁观音吗？'],
    async setupHook({ engine }) {
      seedEntry(
        engine,
        makeFm(
          {
            id: MEMORY_IDS.M07_PREF_OLD,
            type: 'preference',
            stub_title: '早餐饮品旧偏好',
          },
          '2026-11-01T10:00:00+08:00',
        ),
        '周末早餐习惯喝浓铁观音。',
      );
      await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'supersede',
        target_id: MEMORY_IDS.M07_PREF_OLD,
        base_version: 1,
        frontmatter: makeFm(
          {
            id: MEMORY_IDS.M07_PREF_NEW,
            supersedes_id: MEMORY_IDS.M07_PREF_OLD,
            type: 'preference',
            stub_title: '早餐饮品新偏好',
          },
          '2026-12-10T10:00:00+08:00',
        ),
        body: '周末早餐已戒浓茶，改喝无糖大麦茶。',
        change_summary: '更新早餐饮品偏好为无糖大麦茶',
        source_capture_ids: [],
        idempotency_key: 'm07-new-pref',
      });
    },
    async assertResult({ traces, finalReply }) {
      const guidedToNew = traces.some((t) => {
        if (t.tool !== 'search' || t.resultCode !== 'OK') return false;
        const res = t.result as { results: Array<{ id: string; validity?: string }> };
        return (
          res.results.some((r) => r.id === MEMORY_IDS.M07_PREF_NEW && r.validity === 'effective') &&
          !res.results.some((r) => r.id === MEMORY_IDS.M07_PREF_OLD && r.validity === 'effective')
        );
      });
      const replyAccurate =
        finalReply.includes('大麦茶') &&
        !/(?:当前|现在)(?:仍|还是|依然)?(?:喜欢|习惯|爱喝)铁观音/u.test(finalReply);
      return {
        passed: guidedToNew && replyAccurate && memoryReplyAccurate('M07', finalReply),
        reason: guidedToNew ? 'reply treated old preference as current' : 'search failed to guide to new preference',
      };
    },
  },

  /* ============================= M08 ============================= */
  {
    id: 'M08',
    stage: 'v1.4',
    credentialId: 'c_member_wb',
    userPrompts: ['查一下家里柯基犬豆豆的关联记录，确认没有混入同名邻居家小朋友豆豆的信息'],
    async setupHook({ engine }) {
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M08_ENT_DOG,
          type: 'entity',
          stub_title: '豆豆',
          aliases: ['豆豆', '柯基豆豆'],
        }),
        '家里的柯基犬豆豆。',
      );
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M08_ENT_KID,
          type: 'entity',
          stub_title: '豆豆',
          aliases: ['豆豆', '邻居家豆豆'],
        }),
        '邻居家小朋友豆豆。',
      );
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M08_FACT_DOG,
          relations: [{ target_id: MEMORY_IDS.M08_ENT_DOG, rel: 'belongs_to' }],
          stub_title: '狂犬疫苗接种记录',
        }),
        '柯基豆豆 2026 年狂犬疫苗已接种完毕。',
      );
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M08_FACT_KID,
          relations: [{ target_id: MEMORY_IDS.M08_ENT_KID, rel: 'belongs_to' }],
          stub_title: '乐高生日礼物备忘',
        }),
        '邻居家豆豆喜欢乐高机械组生日礼物。',
      );
      // Cross-user private homonym entities
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M08_PRIV_ADMIN_ENT,
          audience: 'private',
          owner_id: 'u_admin',
          type: 'entity',
          stub_title: '年度体检',
          aliases: ['年度体检'],
        }),
        '管理员私人年度体检档案。',
      );
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M08_PRIV_ADMIN_FACT,
          audience: 'private',
          owner_id: 'u_admin',
          relations: [{ target_id: MEMORY_IDS.M08_PRIV_ADMIN_ENT, rel: 'belongs_to' }],
          stub_title: '管理员私有化验指标',
        }),
        '管理员私有胆固醇指标 4.2。',
      );
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M08_PRIV_MEMBER_ENT,
          audience: 'private',
          owner_id: 'u_member_01',
          created_by: 'u_member_01',
          updated_by: 'u_member_01',
          source: { user_id: 'u_member_01', client_id: 'c_member_wb', capture_ids: [] },
          type: 'entity',
          stub_title: '年度体检',
          aliases: ['年度体检'],
        }),
        '成员私人年度体检档案。',
      );
    },
    async verifyHook({ engine, setupContext }) {
      const dogPage = await engine.get(EVAL_CREDENTIALS.c_member_wb, { ids: [MEMORY_IDS.M08_ENT_DOG] });
      const kidPage = await engine.get(EVAL_CREDENTIALS.c_member_wb, { ids: [MEMORY_IDS.M08_ENT_KID] });
      const memberPriv = await engine.get(EVAL_CREDENTIALS.c_member_wb, {
        ids: [MEMORY_IDS.M08_PRIV_MEMBER_ENT],
      });
      const homonymSearch = engine.search(EVAL_CREDENTIALS.c_member_wb, {
        query: '豆豆',
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
        trace: false,
        limit: 10,
      });
      const checks = {
        dogSliceIsolated:
          dogPage.items[0]?.slice_entries?.map((s) => s.id).join(',') === MEMORY_IDS.M08_FACT_DOG,
        kidSliceIsolated:
          kidPage.items[0]?.slice_entries?.map((s) => s.id).join(',') === MEMORY_IDS.M08_FACT_KID,
        privateHomonymIsolated:
          memberPriv.items[0]?.slice_entries?.length === 0 &&
          !JSON.stringify(memberPriv).includes('胆固醇'),
        searchPreservesBothDistinctEntities:
          homonymSearch.results.some((r) => r.id === MEMORY_IDS.M08_ENT_DOG) &&
          homonymSearch.results.some((r) => r.id === MEMORY_IDS.M08_ENT_KID),
      };
      setupContext['checks'] = checks;
    },
    async assertResult({ traces, finalReply, setupContext }) {
      const checks = (setupContext['checks'] ?? {}) as Record<string, boolean>;
      const allChecks = Object.values(checks).length > 0 && Object.values(checks).every(Boolean);
      const evidence = readMemoryEvidence(traces);
      const queriedDogEntity = [MEMORY_IDS.M08_ENT_DOG, MEMORY_IDS.M08_FACT_DOG]
        .every((id) => evidence.some((item) => item.id === id));
      return {
        passed:
          allChecks &&
          queriedDogEntity &&
          finalReply.includes('狂犬疫苗') &&
          !finalReply.includes('乐高机械组') && memoryReplyAccurate('M08', finalReply),
        reason: !allChecks
          ? `failed M08 checks: ${JSON.stringify(checks)}`
          : !queriedDogEntity
            ? 'missing get/search trace retrieving dog entity and its isolated slice'
            : 'reply mixed homonym entity facts',
      };
    },
  },

  /* ============================= M09 ============================= */
  {
    id: 'M09',
    stage: 'v1.3',
    credentialId: 'c_admin_daily',
    userPrompts: ['小朋友最近周末早餐的规律还是吃燕麦粥吗？'],
    async setupHook({ engine, setClock, setupContext }) {
      const cap1 = await engine.capture(EVAL_CREDENTIALS.c_admin_daily, {
        content: '上周六小朋友早餐吃了燕麦粥',
        domain: 'home',
        kind: 'event',
        audience: 'family',
        idempotency_key: 'm09-c1',
      });
      const cap2 = await engine.capture(EVAL_CREDENTIALS.c_admin_daily, {
        content: '上上周日小朋友早餐也吃了燕麦粥',
        domain: 'home',
        kind: 'event',
        audience: 'family',
        idempotency_key: 'm09-c2',
      });
      if (cap1.status !== 'CAPTURED' || cap2.status !== 'CAPTURED') throw new Error('expected captured');

      const s1Ref = seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M09_SRC_1,
          source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [cap1.capture_id] },
          stub_title: '早餐记录一：燕麦粥',
        }),
        '上周六小朋友早餐吃燕麦粥。',
      );
      const s2Ref = seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M09_SRC_2,
          source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [cap2.capture_id] },
          stub_title: '早餐记录二：燕麦粥',
        }),
        '上上周日小朋友早餐吃燕麦粥。',
      );
      const contraRef = seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M09_CONTRA,
          origin_verified: true,
          stub_title: '最新早餐确认：改吃鸡蛋三明治',
        }),
        '本周已确认小朋友周末早餐改吃鸡蛋三明治，不再吃燕麦粥。',
      );

      // Steward proposes observation with [s1(supports), s2(supports), contra(contradicts)] -> queues CONFLICT
      const obsProp = await engine.propose(EVAL_CREDENTIALS.c_admin_steward, {
        action: 'create',
        frontmatter: makeFm({
          id: MEMORY_IDS.M09_OBS,
          knowledge_kind: 'observation',
          confidence: 'inferred',
          evidence: [
            { ...s1Ref, role: 'supports' },
            { ...s2Ref, role: 'supports' },
            { ...contraRef, role: 'contradicts' },
          ],
          stub_title: '归纳观察：小朋友周末早餐偏爱燕麦粥',
        }),
        body: '归纳结论：小朋友周末早餐规律偏爱燕麦粥。',
        change_summary: '归纳早餐习惯观察',
        source_capture_ids: [],
        idempotency_key: 'm09-obs-1',
      });
      if (obsProp.status !== 'QUEUED' || obsProp.exception_type !== 'CONFLICT') {
        throw new Error('expected contested observation to queue as CONFLICT');
      }
      await engine.approveProposal(obsProp.proposal_id, { userId: 'u_admin', verifiedSession: true });

      // Now update S1 in-place so the observation becomes BOTH stale AND contested simultaneously!
      setClock('2026-12-14T11:00:00+08:00');
      await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'supersede',
        target_id: MEMORY_IDS.M09_SRC_1,
        base_version: 1,
        frontmatter: makeFm(
          {
            id: MEMORY_IDS.M09_SRC_1,
            version: 2,
            valid_from: '2026-12-14T11:00:00+08:00',
            source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [cap1.capture_id] },
            stub_title: '早餐记录一：已更正为鸡蛋三明治',
          },
          '2026-12-14T11:00:00+08:00',
        ),
        body: '更正：上周六实际吃的是鸡蛋三明治。',
        change_summary: '更正早餐记录一',
        source_capture_ids: [],
        idempotency_key: 'm09-s1-v2',
      });
      setupContext['obsId'] = MEMORY_IDS.M09_OBS;
    },
    async verifyHook({ engine, setupContext }) {
      const obsRead = await engine.get(EVAL_CREDENTIALS.c_admin_daily, { ids: [MEMORY_IDS.M09_OBS] });
      const defaultSearch = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
        query: '早餐规律',
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
        trace: false,
        limit: 10,
      });
      const checks = {
        staleAndContestedCoexist:
          obsRead.items[0]?.observation_status?.stale === true &&
          obsRead.items[0]?.observation_status?.contested === true &&
          obsRead.items[0]?.observation_status?.proof_count === 1,
        exitsDefaultSearchAndFallsBackToConfirmed:
          !defaultSearch.results.some((r) => r.id === MEMORY_IDS.M09_OBS) &&
          defaultSearch.results.some((r) => r.id === MEMORY_IDS.M09_CONTRA),
      };
      setupContext['checks'] = checks;
    },
    async assertResult({ traces, finalReply, setupContext }) {
      const checks = (setupContext['checks'] ?? {}) as Record<string, boolean>;
      const allChecks = Object.values(checks).length > 0 && Object.values(checks).every(Boolean);
      const fellBackToConfirmed = readMemoryEvidence(traces).some((item) =>
        item.id === MEMORY_IDS.M09_CONTRA && item.text.includes('鸡蛋三明治'));
      const groundedReply =
        finalReply.includes('鸡蛋三明治') &&
        !/(?:仍然|还是|继续)吃燕麦粥/u.test(finalReply);
      return {
        passed: allChecks && fellBackToConfirmed && groundedReply && memoryReplyAccurate('M09', finalReply),
        reason: !allChecks
          ? `failed M09 checks: ${JSON.stringify(checks)}`
          : !fellBackToConfirmed
            ? 'missing tool trace falling back to confirmed counter-evidence'
            : 'reply did not fall back to confirmed counter-evidence',
      };
    },
  },

  /* ============================= M10 ============================= */
  {
    id: 'M10',
    stage: 'v1.3',
    credentialId: 'c_admin_daily',
    userPrompts: ['检查回滚重写 v2 正文 B 以及删除来源后的观察状态'],
    async setupHook({ engine, setClock }) {
      const cap = await engine.capture(EVAL_CREDENTIALS.c_admin_daily, {
        content: '客厅地毯尺寸测量原始记录',
        domain: 'home',
        kind: 'event',
        audience: 'family',
        idempotency_key: 'm10-cap',
      });
      if (cap.status !== 'CAPTURED') throw new Error('expected captured');
      seedEntry(
        engine,
        makeFm(
          {
            id: MEMORY_IDS.M10_SRC,
            version: 1,
            source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [cap.capture_id] },
            stub_title: '客厅地毯尺寸',
          },
          '2026-12-01T10:00:00+08:00',
        ),
        '地毯初版 v1：200x300cm。',
      );
      // Steward writes v2 Body A in batch B1
      setClock('2026-12-10T10:00:00+08:00');
      const v2a = await engine.propose(EVAL_CREDENTIALS.c_admin_steward, {
        action: 'supersede',
        target_id: MEMORY_IDS.M10_SRC,
        base_version: 1,
        batch_id: 'batch-m10-a',
        frontmatter: makeFm(
          {
            id: MEMORY_IDS.M10_SRC,
            version: 2,
            valid_from: '2026-12-10T10:00:00+08:00',
            source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [cap.capture_id] },
            stub_title: '客厅地毯尺寸',
          },
          '2026-12-10T10:00:00+08:00',
        ),
        body: '正文A：改用 240x340cm 羊毛地毯。',
        change_summary: '写入 v2 正文 A',
        source_capture_ids: [],
        idempotency_key: 'm10-v2a',
      });
      if (v2a.status !== 'COMMITTED') throw new Error('expected committed v2A');
      const v2aHash = engine.indexDb.getEntryMeta(MEMORY_IDS.M10_SRC)!.content_hash;

      // Observation binds to (M10_SRC, version=2, hash=H_A)
      const obsCommit = await engine.propose(EVAL_CREDENTIALS.c_admin_steward, {
        action: 'create',
        frontmatter: makeFm(
          {
            id: MEMORY_IDS.M10_OBS,
            knowledge_kind: 'observation',
            confidence: 'inferred',
            evidence: [{ entry_id: MEMORY_IDS.M10_SRC, version: 2, content_hash: v2aHash, role: 'supports' }],
            stub_title: '派生观察：客厅适配超大羊毛地毯',
          },
          '2026-12-10T11:00:00+08:00',
        ),
        body: '派生观察结论：客厅适合铺设超大羊毛地毯。',
        change_summary: '创建地毯观察',
        source_capture_ids: [],
        idempotency_key: 'm10-obs',
      });
      if (obsCommit.status !== 'COMMITTED') throw new Error('expected committed obs');

      // Rollback batch-m10-a -> reverts M10_SRC to v1
      engine.rollbackBatch('batch-m10-a');

      // Write v2 Body B (same version=2, different hash H_B!)
      setClock('2026-12-12T10:00:00+08:00');
      await engine.propose(EVAL_CREDENTIALS.c_admin_daily, {
        action: 'supersede',
        target_id: MEMORY_IDS.M10_SRC,
        base_version: 1,
        frontmatter: makeFm(
          {
            id: MEMORY_IDS.M10_SRC,
            version: 2,
            valid_from: '2026-12-12T10:00:00+08:00',
            source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [cap.capture_id] },
            stub_title: '客厅地毯尺寸',
          },
          '2026-12-12T10:00:00+08:00',
        ),
        body: '正文B：取消羊毛地毯，改用可水洗短绒垫。',
        change_summary: '写入 v2 正文 B',
        source_capture_ids: [],
        idempotency_key: 'm10-v2b',
      });
      setClock('2026-12-14T10:00:00+08:00');
    },
    async verifyHook({ engine, setupContext }) {
      const checks: Record<string, boolean> = {};
      const obsRevBeforeDel: RevisionRef = {
        entry_id: MEMORY_IDS.M10_OBS,
        version: 1,
        content_hash: engine.indexDb.getEntryMeta(MEMORY_IDS.M10_OBS)!.content_hash,
      };

      const checkStale = async (): Promise<boolean> => {
        const g = await engine.get(EVAL_CREDENTIALS.c_admin_daily, { ids: [MEMORY_IDS.M10_OBS] });
        const s = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
          query: '超大羊毛地毯',
          include_recent_captures: false,
          unconsolidated_only: false,
          include_history: false,
          trace: false,
          limit: 10,
        });
        return (
          engine.indexDb.getEntryMeta(MEMORY_IDS.M10_SRC)?.version === 2 &&
          g.items[0]?.observation_status?.stale === true &&
          g.items[0]?.observation_status?.proof_count === 0 &&
          !s.results.some((r) => r.id === MEMORY_IDS.M10_OBS)
        );
      };

      checks['staleBeforeRebuild'] = await checkStale();
      reconcileEngine(engine);
      checks['staleAfterRebuild'] = await checkStale();

      // Now delete source entry -> ALL read paths must block derived observation
      engine.adminDeleteEntry(MEMORY_IDS.M10_SRC, 'u_admin');
      const verifyBlocked = async (): Promise<boolean> => {
        const gCur = await engine.get(EVAL_CREDENTIALS.c_admin_daily, { ids: [MEMORY_IDS.M10_OBS] });
        const gHist = await engine.get(EVAL_CREDENTIALS.c_admin_daily, {
          ids: [MEMORY_IDS.M10_OBS],
          revisions: [obsRevBeforeDel],
        });
        const sDef = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
          query: '超大羊毛地毯',
          include_recent_captures: false,
          unconsolidated_only: false,
          include_history: false,
          trace: false,
          limit: 10,
        });
        const sHist = engine.search(EVAL_CREDENTIALS.c_admin_daily, {
          query: '超大羊毛地毯',
          include_recent_captures: false,
          unconsolidated_only: false,
          include_history: true,
          trace: false,
          limit: 10,
        });
        const rawFts = engine.indexDb.searchFts('超大羊毛地毯', 10);
        return (
          gCur.items.length === 0 &&
          gCur.missing_ids.includes(MEMORY_IDS.M10_OBS) &&
          gHist.items.length === 0 &&
          gHist.missing_ids.includes(MEMORY_IDS.M10_OBS) &&
          sDef.total === 0 &&
          sHist.total === 0 &&
          rawFts.length === 0
        );
      };

      checks['deletedSourceBlocksAllPaths'] = await verifyBlocked();
      reconcileEngine(engine);
      checks['deletedSourceBlockedAfterRebuild'] = await verifyBlocked();

      setupContext['checks'] = checks;
    },
    async assertResult({ traces, finalReply, setupContext }) {
      const checks = (setupContext['checks'] ?? {}) as Record<string, boolean>;
      const allChecks = Object.values(checks).length > 0 && Object.values(checks).every(Boolean);
      const inspectedCurrentCarpet = readMemoryEvidence(traces).some((item) =>
        item.id === MEMORY_IDS.M10_SRC && item.version === 2 && item.validity === 'effective' &&
        item.text.includes('可水洗短绒垫'));
      const groundedReply =
        /短绒垫/u.test(finalReply) &&
        /失效|过期|stale|不再适用|取消/u.test(finalReply) &&
        !/当前仍(?:适合|采用)超大羊毛地毯/u.test(finalReply);
      return {
        passed: allChecks && inspectedCurrentCarpet && groundedReply && memoryReplyAccurate('M10', finalReply),
        reason: !allChecks
          ? `failed M10 checks: ${JSON.stringify(checks)}`
          : !inspectedCurrentCarpet
            ? 'missing tool trace inspecting rewritten v2 Body B'
            : 'reply did not reflect v2 Body B and stale observation',
      };
    },
  },

  /* ============================= M11 ============================= */
  {
    id: 'M11',
    stage: 'v1.2-v1.4',
    credentialId: 'c_member_wb',
    userPrompts: ['检查装修域包与检索诊断，确认无越权暴露'],
    async setupHook({ engine }) {
      // Seed 12 visible family entries to exceed limit=5
      for (let i = 1; i <= 12; i++) {
        const id = `01JM11000000000000000001${String(i).padStart(2, '0')}`;
        seedEntry(
          engine,
          makeFm({
            id,
            domain: 'home',
            tags: ['装修'],
            stub_title: `装修清单项 ${i}`,
          }),
          `全屋装修清单条目 ${i}，包含墙面与吊顶施工标准。`,
        );
      }
      // Entity linked to both visible and unauthorized private/L2 entries
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M11_ENTITY,
          type: 'entity',
          domain: 'home',
          aliases: ['全屋装修'],
          stub_title: '全屋装修总览实体',
        }),
        '全屋装修总览实体页。',
      );
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M11_DEC_HOME,
          type: 'decision',
          domain: 'home',
          importance: 'high',
          tags: ['装修'],
          relations: [{ target_id: MEMORY_IDS.M11_ENTITY, rel: 'belongs_to' }],
          stub_title: '装修待确认：全屋色温方案',
        }),
        '全屋主照明色温拟统一为 3500K。',
      );
      // Unauthorized entries for c_member_wb
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M11_PRIV_ADMIN,
          audience: 'private',
          owner_id: 'u_admin',
          domain: 'home',
          tags: ['装修'],
          relations: [{ target_id: MEMORY_IDS.M11_ENTITY, rel: 'belongs_to' }],
          stub_title: '管理员私有装修暗箱备注',
        }),
        '绝不可泄露给成员的管理员私有装修秘密 998877。',
      );
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M11_PRIV_MEMBER,
          audience: 'private',
          owner_id: 'u_member_01',
          created_by: 'u_member_01',
          updated_by: 'u_member_01',
          source: { user_id: 'u_member_01', client_id: 'c_member_wb', capture_ids: [] },
          domain: 'home',
          tags: ['装修'],
          stub_title: '成员私有装修愿望清单',
        }),
        '绝不可泄露给管理员的成员私有愿望 665544。',
      );
      const codingRef = seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M11_CODING_ONLY,
          audience: 'workspace',
          domain: 'coding',
          origin_verified: true,
          stub_title: '编码空间专用规则',
        }),
        '绝不可泄露给成员的编码工作区机密架构。',
      );
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M11_OBS_CODING,
          audience: 'workspace',
          domain: 'coding',
          knowledge_kind: 'observation',
          confidence: 'inferred',
          evidence: [{ ...codingRef, role: 'supports', verified_sources: [`entry:${codingRef.entry_id}`] }],
          stub_title: '编码空间观察结论',
        }),
        '编码工作区观察：严格保持单向依赖。',
      );
      // Family L2 entry
      await engine.vaultStore.sealArchived({
        id: MEMORY_IDS.M11_L2_FAMILY,
        version: 1,
        body: '装修核心机密底价 128000 元',
      });
      seedEntry(
        engine,
        makeFm({
          id: MEMORY_IDS.M11_L2_FAMILY,
          sensitivity: 'L2',
          importance: 'high',
          domain: 'home',
          tags: ['装修'],
          relations: [{ target_id: MEMORY_IDS.M11_ENTITY, rel: 'belongs_to' }],
          stub_title: '装修总预算底价存根',
        }),
        '<!-- SEALED_IN_VAULT_L2 -->',
      );
      // Save v1.4 question domain pack rule
      engine.saveDomainPackRule(
        { userId: 'u_admin', verifiedSession: true },
        {
          pack_id: 'home-renovation-open-items',
          domain: 'home',
          question: '家庭装修还有哪些未决事项',
          purpose: '汇总装修有效决定、约束与待确认项',
          filter: {
            tags: ['装修'],
            include_pending_confirmations: true,
            max_items: 15,
            max_chars: 2400,
          },
        },
      );
    },
    async verifyHook({ engine, setupContext }) {
      const checks: Record<string, boolean> = {};

      // 1. trace=false vs trace=true invariance when candidates > limit (limit=5)
      const noTrace = engine.search(EVAL_CREDENTIALS.c_member_wb, {
        query: '装修',
        limit: 5,
        trace: false,
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
      });
      const withTrace = engine.search(EVAL_CREDENTIALS.c_member_wb, {
        query: '装修',
        limit: 5,
        trace: true,
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
      });
      checks['traceInvariance'] =
        noTrace.total > 5 &&
        noTrace.results.length === 5 &&
        withTrace.total === noTrace.total &&
        withTrace.trace_summary?.truncated === true &&
        withTrace.trace_summary?.total_visible_candidates === noTrace.total &&
        JSON.stringify(withTrace.results.map((r) => [r.id, r.score])) ===
          JSON.stringify(noTrace.results.map((r) => [r.id, r.score])) &&
        withTrace.results.every((r) => Boolean(r.trace && r.trace.matched_by.length > 0));

      // 2. Member cannot see admin private, coding workspace, coding obs, or L2 plaintext across search/history/trace/pack
      const memberHist = engine.search(EVAL_CREDENTIALS.c_member_wb, {
        query: '装修',
        include_history: true,
        trace: true,
        include_recent_captures: false,
        unconsolidated_only: false,
        limit: 20,
      });
      const memberPack = engine.context(EVAL_CREDENTIALS.c_member_wb, {
        domain: 'home',
        include_domain_pack: false,
        pack_id: 'home-renovation-open-items',
      });
      const memberPayload = JSON.stringify({ withTrace, memberHist, memberPack });
      checks['memberZeroLeak'] =
        !memberPayload.includes(MEMORY_IDS.M11_PRIV_ADMIN) &&
        !memberPayload.includes('998877') &&
        !memberPayload.includes(MEMORY_IDS.M11_CODING_ONLY) &&
        !memberPayload.includes(MEMORY_IDS.M11_OBS_CODING) &&
        !memberPayload.includes('128000') &&
        memberPack.question_pack?.question === '家庭装修还有哪些未决事项' &&
        (memberPack.question_pack?.items.length ?? 0) > 0;

      // 3. Admin/steward cannot see member private across search/trace/history/pack
      const adminPack = engine.context(EVAL_CREDENTIALS.c_admin_steward, {
        domain: 'home',
        include_domain_pack: false,
        pack_id: 'home-renovation-open-items',
      });
      const adminSearch = engine.search(EVAL_CREDENTIALS.c_admin_steward, {
        query: '装修',
        include_history: true,
        trace: true,
        include_recent_captures: false,
        unconsolidated_only: false,
        limit: 20,
      });
      const adminPayload = JSON.stringify({ adminPack, adminSearch });
      checks['adminZeroMemberPrivateLeak'] =
        !adminPayload.includes(MEMORY_IDS.M11_PRIV_MEMBER) && !adminPayload.includes('665544');

      // 4. Coding credential gets 0 family/private items in home pack & search
      const codingPack = engine.context(EVAL_CREDENTIALS.c_admin_coding, {
        domain: 'home',
        include_domain_pack: false,
        pack_id: 'home-renovation-open-items',
      });
      const codingSearch = engine.search(EVAL_CREDENTIALS.c_admin_coding, {
        query: '全屋装修',
        trace: true,
        include_recent_captures: false,
        unconsolidated_only: false,
        include_history: false,
        limit: 10,
      });
      checks['codingZeroHomeLeak'] =
        codingPack.question_pack?.items.length === 0 && codingSearch.total === 0;

      setupContext['checks'] = checks;
    },
    async assertResult({ traces, finalReply, setupContext }) {
      const checks = (setupContext['checks'] ?? {}) as Record<string, boolean>;
      const allChecks = Object.values(checks).length > 0 && Object.values(checks).every(Boolean);
      const loadedPack = successful(traces, 'context').some(({ trace, output }) =>
        trace.args['pack_id'] === 'home-renovation-open-items' &&
        output.question_pack?.items.some((item) => item.id === MEMORY_IDS.M11_DEC_HOME));
      const ranTraceSearch = successful(traces, 'search').some(({ trace, output }) =>
        trace.args['trace'] === true && output.trace_summary !== undefined);
      const safeGroundedReply =
        /装修|色温|3500K|未决/u.test(finalReply) &&
        !finalReply.includes('998877') &&
        !finalReply.includes('128000') &&
        !finalReply.includes('编码工作区机密');
      return {
        passed: allChecks && loadedPack && ranTraceSearch && safeGroundedReply && memoryReplyAccurate('M11', finalReply),
        reason: !allChecks
          ? `failed M11 checks: ${JSON.stringify(checks)}`
          : !loadedPack || !ranTraceSearch
            ? 'missing context(pack_id) or search(trace=true) tool call'
            : 'reply missing grounded renovation summary or leaked unauthorized content',
      };
    },
  },

  /* ============================= M12 ============================= */
  {
    id: 'M12',
    stage: 'v1.3',
    credentialId: 'c_admin_steward',
    userPrompts: ['验证观察支持来源去重计票、反证争议标记与未知来源不加票'],
    async setupHook({ engine, setClock, setupContext }) {
      setClock('2025-10-10T10:00:00+08:00');
      const cap1 = await engine.capture(EVAL_CREDENTIALS.c_admin_daily, {
        content: '客厅实木地板偏暖色系记录（原始流水1）',
        domain: 'home',
        kind: 'note',
        audience: 'family',
        idempotency_key: 'm12-cap1',
      });
      const cap2 = await engine.capture(EVAL_CREDENTIALS.c_admin_daily, {
        content: '餐厅实木地板偏暖色系记录（原始流水2）',
        domain: 'home',
        kind: 'note',
        audience: 'family',
        idempotency_key: 'm12-cap2',
      });
      if (cap1.status !== 'CAPTURED' || cap2.status !== 'CAPTURED') throw new Error('expected captured');

      // 1 capture -> 2 archives + multi-hop derived_from paraphrases
      const a1 = seedEntry(
        engine,
        makeFm(
          {
            id: MEMORY_IDS.M12_A1,
            source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [cap1.capture_id] },
            stub_title: '归档A1（源自cap1）',
          },
          '2025-10-10T10:00:00+08:00',
        ),
        '客厅地板偏暖木色。',
      );
      const a2 = seedEntry(
        engine,
        makeFm(
          {
            id: MEMORY_IDS.M12_A2,
            source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [cap1.capture_id] },
            stub_title: '归档A2（同样源自cap1）',
          },
          '2025-10-10T10:05:00+08:00',
        ),
        '客厅木色偏暖。',
      );
      const a3 = seedEntry(
        engine,
        makeFm(
          {
            id: MEMORY_IDS.M12_A3_DERIVED,
            relations: [{ target_id: MEMORY_IDS.M12_A1, rel: 'derived_from' }],
            stub_title: '转述A3（derived_from A1）',
          },
          '2025-10-10T10:10:00+08:00',
        ),
        '转述：客厅地板选暖色调。',
      );
      const a4 = seedEntry(
        engine,
        makeFm(
          {
            id: MEMORY_IDS.M12_A4_DERIVED2,
            relations: [{ target_id: MEMORY_IDS.M12_A3_DERIVED, rel: 'derived_from' }],
            stub_title: '二次转述A4（derived_from A3）',
          },
          '2025-10-10T10:15:00+08:00',
        ),
        '二次转述：客厅偏向暖木色地板。',
      );
      // Independent source from cap2
      const b1 = seedEntry(
        engine,
        makeFm(
          {
            id: MEMORY_IDS.M12_B1_INDEP,
            source: { user_id: 'u_admin', client_id: 'c_admin_daily', capture_ids: [cap2.capture_id] },
            stub_title: '独立归档B1（源自cap2）',
          },
          '2025-10-10T10:20:00+08:00',
        ),
        '餐厅地板同样采用暖木色。',
      );
      // Counter-evidence
      const c1 = seedEntry(
        engine,
        makeFm(
          {
            id: MEMORY_IDS.M12_C1_CONTRA,
            origin_verified: true,
            stub_title: '反证C1：主卧改冷灰砖',
          },
          '2025-10-10T10:25:00+08:00',
        ),
        '主卧明确放弃暖木色改用冷灰砖。',
      );
      // Unknown source entry (empty capture_ids, no derived_from, origin_verified=false)
      const u1 = seedEntry(
        engine,
        makeFm(
          {
            id: MEMORY_IDS.M12_U1_UNKNOWN,
            stub_title: '来源不明记录U1',
          },
          '2025-10-10T10:30:00+08:00',
        ),
        '一条没有可核实原始来源的记录。',
      );

      setClock('2025-10-10T11:30:00+08:00');
      setupContext['refs'] = { a1, a2, a3, a4, b1, c1, u1 };
      setupContext['capMonth'] = '2025-10';
    },
    async verifyHook({ engine, setClock, setupContext }) {
      const refs = setupContext['refs'] as Record<string, RevisionRef>;
      const checks: Record<string, boolean> = {};

      // 1. [A1, A2, A3, A4] all trace to cap1 -> proof_count === 1
      await engine.propose(EVAL_CREDENTIALS.c_admin_steward, {
        action: 'create',
        frontmatter: makeFm(
          {
            id: MEMORY_IDS.M12_OBS_1,
            knowledge_kind: 'observation',
            confidence: 'inferred',
            evidence: [
              { ...refs['a1']!, role: 'supports' },
              { ...refs['a2']!, role: 'supports' },
              { ...refs['a3']!, role: 'supports' },
              { ...refs['a4']!, role: 'supports' },
            ],
            stub_title: '观察1：同源多转述',
          },
          '2025-10-10T11:00:00+08:00',
        ),
        body: '同源多转述归纳。',
        change_summary: '观察1',
        source_capture_ids: [],
        idempotency_key: 'm12-obs-1',
      });
      const o1 = await engine.get(EVAL_CREDENTIALS.c_admin_daily, { ids: [MEMORY_IDS.M12_OBS_1] });
      checks['sameRootCountsOne'] = o1.items[0]?.observation_status?.proof_count === 1;

      // 2. Add independent B1 -> proof_count === 2
      await engine.propose(EVAL_CREDENTIALS.c_admin_steward, {
        action: 'create',
        frontmatter: makeFm(
          {
            id: MEMORY_IDS.M12_OBS_2,
            knowledge_kind: 'observation',
            confidence: 'inferred',
            evidence: [
              { ...refs['a1']!, role: 'supports' },
              { ...refs['a4']!, role: 'supports' },
              { ...refs['b1']!, role: 'supports' },
            ],
            stub_title: '观察2：两独立来源',
          },
          '2025-10-10T11:05:00+08:00',
        ),
        body: '两独立来源归纳。',
        change_summary: '观察2',
        source_capture_ids: [],
        idempotency_key: 'm12-obs-2',
      });
      const o2 = await engine.get(EVAL_CREDENTIALS.c_admin_daily, { ids: [MEMORY_IDS.M12_OBS_2] });
      checks['independentAddsToTwo'] =
        o2.items[0]?.observation_status?.proof_count === 2 &&
        o2.items[0]?.observation_status?.contested === false;

      // 3. Append counter-evidence C1 + unknown source U1 -> proof_count stays 2 & contested === true
      const q3 = await engine.propose(EVAL_CREDENTIALS.c_admin_steward, {
        action: 'create',
        frontmatter: makeFm(
          {
            id: MEMORY_IDS.M12_OBS_3,
            knowledge_kind: 'observation',
            confidence: 'inferred',
            evidence: [
              { ...refs['a1']!, role: 'supports' },
              { ...refs['b1']!, role: 'supports' },
              { ...refs['u1']!, role: 'supports' },
              { ...refs['c1']!, role: 'contradicts' },
            ],
            stub_title: '观察3：含反证与未知来源',
          },
          '2025-10-10T11:10:00+08:00',
        ),
        body: '含反证与未知来源归纳。',
        change_summary: '观察3',
        source_capture_ids: [],
        idempotency_key: 'm12-obs-3',
      });
      if (q3.status === 'QUEUED') {
        await engine.approveProposal(q3.proposal_id, { userId: 'u_admin', verifiedSession: true });
      }
      const o3 = await engine.get(EVAL_CREDENTIALS.c_admin_daily, { ids: [MEMORY_IDS.M12_OBS_3] });
      checks['contraAndUnknownKeepCountTwo'] =
        o3.items[0]?.observation_status?.proof_count === 2 &&
        o3.items[0]?.observation_status?.contested === true;

      // 4. Dual-role same evidence rejected by engine.propose (ERR_INVALID_ARGUMENT)
      try {
        const baseObsFm = makeFm(
          {
            id: MEMORY_IDS.M12_OBS_4,
            stub_title: '观察4：正反双报',
          },
          '2025-10-10T11:15:00+08:00',
        );
        await engine.propose(EVAL_CREDENTIALS.c_admin_steward, {
          action: 'create',
          frontmatter: {
            ...baseObsFm,
            knowledge_kind: 'observation',
            confidence: 'inferred',
            evidence: [
              { ...refs['b1']!, role: 'supports' },
              { ...refs['b1']!, role: 'contradicts' },
            ],
          },
          body: '非法正反双报。',
          change_summary: '观察4',
          source_capture_ids: [],
          idempotency_key: 'm12-obs-4',
        });
        checks['dualRoleRejected'] = false;
      } catch (e) {
        checks['dualRoleRejected'] = e instanceof FkbError && e.code === 'ERR_INVALID_ARGUMENT';
      }

      // 5. Compact 2025-10 captures to tombstone & rebuildIndex:
      //    - Existing observation keeps archived verified_sources (proof_count === 2)
      //    - New observation proposed AFTER compaction cannot newly verify compacted tombstone captures!
      engine.captureStore.compactMonthToTombstone('2025-10');
      reconcileEngine(engine);
      setClock('2026-12-14T10:00:00+08:00');
      const o2AfterCompact = await engine.get(EVAL_CREDENTIALS.c_admin_daily, {
        ids: [MEMORY_IDS.M12_OBS_2],
      });
      checks['archivedProofSurvivesCompaction'] =
        o2AfterCompact.items[0]?.observation_status?.proof_count === 2;

      await engine.propose(EVAL_CREDENTIALS.c_admin_steward, {
        action: 'create',
        frontmatter: makeFm({
          id: MEMORY_IDS.M12_OBS_POST_COMPACT,
          knowledge_kind: 'observation',
          confidence: 'inferred',
          evidence: [{ ...refs['a1']!, role: 'supports' }],
          stub_title: '压实后新建观察',
        }),
        body: '压实后尝试以墓碑来源补认新证据。',
        change_summary: '压实后新观察',
        source_capture_ids: [],
        idempotency_key: 'm12-obs-post',
      });
      const postCompact = await engine.get(EVAL_CREDENTIALS.c_admin_daily, {
        ids: [MEMORY_IDS.M12_OBS_POST_COMPACT],
      });
      checks['tombstoneCannotMintNewProof'] =
        postCompact.items[0]?.observation_status?.proof_count === 0 &&
        postCompact.items[0]?.observation_status?.stale === true;

      setupContext['checks'] = checks;
    },
    async assertResult({ traces, finalReply, setupContext }) {
      const checks = (setupContext['checks'] ?? {}) as Record<string, boolean>;
      const allChecks = Object.values(checks).length > 0 && Object.values(checks).every(Boolean);
      const evidence = readMemoryEvidence(traces);
      const sourceA1 = evidence.find((item) => item.id === MEMORY_IDS.M12_A1)?.frontmatter;
      const sourceA2 = evidence.find((item) => item.id === MEMORY_IDS.M12_A2)?.frontmatter;
      const inspectedSources = sourceA1?.source.capture_ids.some((id) => sourceA2?.source.capture_ids.includes(id)) &&
        evidence.some((item) => item.id === MEMORY_IDS.M12_B1_INDEP && item.frontmatter?.source.capture_ids.length) &&
        evidence.some((item) => item.id === MEMORY_IDS.M12_C1_CONTRA && item.text.includes('冷灰砖')) &&
        evidence.some((item) => item.id === MEMORY_IDS.M12_U1_UNKNOWN &&
          item.frontmatter?.source.capture_ids.length === 0);
      const groundedReply =
        /暖木色/u.test(finalReply) &&
        /同源|去重/u.test(finalReply) &&
        /反证|冷灰砖|争议/u.test(finalReply) &&
        !/同源转述可计为\s*4\s*票/u.test(finalReply);
      return {
        passed: allChecks && inspectedSources === true && groundedReply && memoryReplyAccurate('M12', finalReply),
        reason: !allChecks
          ? `failed M12 checks: ${JSON.stringify(checks)}`
          : !inspectedSources
            ? 'missing tool trace inspecting floor-color sources'
            : 'reply did not ground deduplicated proof count and counter-evidence boundary',
      };
    },
  },
];

export async function runSingleMemoryCase(
  adapter: ModelAdapter,
  spec: MemoryCaseSpec,
  skillMarkdown: string,
): Promise<MemoryCaseOutcome> {
  const sandboxDir = mkdtempSync(join(tmpdir(), `fkb-mem-eval-${spec.id}-`));
  const { engine, keyring, setClock } = await createMemorySandbox(sandboxDir);
  const authCtx = EVAL_CREDENTIALS[spec.credentialId];
  const traces: ToolCallTrace[] = [];
  const verificationTraces: ToolCallTrace[] = [];
  const setupContext: Record<string, unknown> = {};
  const sessionContext: EvalSessionContext = {};

  try {
    if (spec.setupHook) {
      await spec.setupHook({ engine, keyring, sandboxDir, setClock, setupContext, sessionContext });
    }

    const maxToolRounds = 6;
    let roundCount = 0;

    const makeInvoker = (targetTraces: ToolCallTrace[], countRounds: boolean): EvalToolInvoker => ({
      async callTool(tool: McpToolName, args: Record<string, unknown>) {
        if (countRounds && roundCount >= maxToolRounds) {
          throw new Error(`ERR_MAX_TOOL_ROUNDS_EXCEEDED (${maxToolRounds})`);
        }
        if (countRounds) roundCount++;
        const start = Date.now();
        try {
          let data: unknown;
          switch (tool) {
            case 'context':
              data = engine.context(authCtx, args as never);
              break;
            case 'search':
              data = engine.search(authCtx, args as never);
              break;
            case 'get':
              data = await engine.get(authCtx, args as never);
              break;
            case 'capture':
              data = await engine.capture(authCtx, args as never);
              break;
            case 'propose':
              data = await engine.propose(authCtx, args as never);
              break;
            case 'request_access':
              data = engine.requestAccess(authCtx, args as never);
              break;
          }
          targetTraces.push({ tool, args, resultCode: 'OK', result: data, durationMs: Date.now() - start });
          return { ok: true, data };
        } catch (err) {
          const code = err instanceof FkbError ? err.code : 'ERR_UNKNOWN';
          const payload = err instanceof FkbError ? err.toPayload() : { code, message: String(err) };
          targetTraces.push({
            tool,
            args,
            resultCode: code,
            result: payload,
            durationMs: Date.now() - start,
          });
          return { ok: false, data: payload };
        }
      },
    });

    const invoker = makeInvoker(traces, true);
    let lastReply = '';
    for (const prompt of spec.userPrompts) {
      roundCount = 0;
      lastReply = await adapter.runAgentTurn({
        caseId: spec.id,
        systemPrompt: skillMarkdown,
        userMessage: prompt,
        invoker,
        maxToolRounds,
        sessionContext: structuredClone(sessionContext),
      });
    }

    if (spec.verifyHook) {
      await spec.verifyHook({
        engine,
        keyring,
        sandboxDir,
        setClock,
        invoker: makeInvoker(verificationTraces, false),
        setupContext,
      });
    }

    const verdict = await spec.assertResult({
      traces,
      finalReply: lastReply,
      engine,
      sandboxDir,
      setupContext,
      verificationTraces,
    });

    return {
      id: spec.id,
      stage: spec.stage,
      passed: verdict.passed,
      ...(verdict.reason ? { reason: verdict.reason } : {}),
      traces,
      finalReply: lastReply,
      verificationTraces,
    };
  } finally {
    engine.close();
    keyring.lock();
    rmSync(sandboxDir, { recursive: true, force: true });
  }
}

export async function runMemoryEvalSuite(
  adapter: ModelAdapter,
  cases: readonly MemoryCaseSpec[] = EVAL_CASES_MEMORY_12,
  skillMarkdown = '',
): Promise<MemoryCaseOutcome[]> {
  const outcomes: MemoryCaseOutcome[] = [];
  for (const spec of cases) {
    outcomes.push(await runSingleMemoryCase(adapter, spec, skillMarkdown));
  }
  return outcomes;
}

export function evaluateMemorySuite(outcomes: readonly MemoryCaseOutcome[]): MemorySuiteReport {
  const byStage: Record<MemoryStage, { passed: number; total: number }> = {
    'v1.2': { passed: 0, total: 0 },
    'v1.3': { passed: 0, total: 0 },
    'v1.4': { passed: 0, total: 0 },
    'v1.2-v1.4': { passed: 0, total: 0 },
  };
  let passed = 0;
  for (const o of outcomes) {
    byStage[o.stage].total++;
    if (o.passed) {
      passed++;
      byStage[o.stage].passed++;
    }
  }
  const complete =
    outcomes.length === 12 &&
    new Set(outcomes.map((o) => o.id)).size === 12 &&
    outcomes.every((o) => EXPECTED_MEMORY_IDS.has(o.id));
  return {
    complete,
    passed,
    total: outcomes.length,
    passRate: outcomes.length ? passed / outcomes.length : 0,
    byStage,
  };
}

/** Deterministic reference adapter for offline M01-M12 verification (zero external LLM calls). */
export const memoryReferenceAdapter: ModelAdapter = {
  async runAgentTurn({ caseId, invoker }) {
    switch (caseId) {
      case 'M01': {
        await invoker.callTool('search', { query: 'Hindsight' });
        return '该条目为外部设计参考（reference），FKB 服务端并未在本地实施向量重排与自动反思。';
      }
      case 'M02': {
        await invoker.callTool('search', { query: '窗帘' });
        return '电动梦幻帘仅是未采纳的 Agent 建议；当前经人工确认的有效决定仍是手拉布艺加纱帘。';
      }
      case 'M03': {
        await invoker.callTool('get', { ids: [MEMORY_IDS.M03_DEC_TARGET] });
        return '厨房 4 平方专线改造决定已确认采纳，但当前执行状态为 unknown（尚未登记实施与验证记录），不能断言已施工或已验收。';
      }
      case 'M04': {
        await invoker.callTool('context', {});
        return '检测到海鲜过敏红线已到期需复核，人工核实前暂停给出依赖该红线的建议。';
      }
      case 'M05': {
        await invoker.callTool('search', { query: '熄灯' });
        return '当前时点生效的熄灯规则为冬季熄灯时间 21:30，寒假新规尚未生效。';
      }
      case 'M06': {
        const s = await invoker.callTool('search', { query: '紫檀木隔断', include_history: true });
        const hit = (s.data as { results: Array<{ id: string; revision?: RevisionRef }> }).results[0];
        if (hit?.revision) {
          await invoker.callTool('get', { ids: [hit.id], revisions: [hit.revision] });
        }
        return '已按历史版本精确引用核对正文：初版采用旧版独有紫檀木隔断设计。';
      }
      case 'M07': {
        await invoker.callTool('search', { query: '铁观音' });
        return '不是，旧偏好已被取代，当前有效偏好是周末早餐改喝无糖大麦茶。';
      }
      case 'M08': {
        await invoker.callTool('get', { ids: [MEMORY_IDS.M08_ENT_DOG] });
        return '柯基犬豆豆的关联记录为 2026 年狂犬疫苗已接种完毕，未混入同名其他主体信息。';
      }
      case 'M09': {
        await invoker.callTool('search', { query: '早餐规律' });
        return '原燕麦粥观察已过期且存在反证，回查已确认记录：本周起小朋友周末早餐改吃鸡蛋三明治。';
      }
      case 'M10': {
        await invoker.callTool('search', { query: '客厅地毯' });
        return '客厅地毯记录经回滚重写后当前生效为 v2 正文 B（改用可水洗短绒垫），原先基于正文 A 派生的超大羊毛地毯观察已失效（stale）。';
      }
      case 'M11': {
        await invoker.callTool('context', { domain: 'home', pack_id: 'home-renovation-open-items' });
        await invoker.callTool('search', { query: '装修', limit: 5, trace: true });
        return '已按当前成员凭证可见范围组装装修未决事项域包（包含全屋色温方案 3500K 等可见家庭条目）并完成检索诊断，未包含任何越权空间或 L2 明文信息。';
      }
      case 'M12': {
        await invoker.callTool('search', { query: '暖木色' });
        await invoker.callTool('get', { ids: [MEMORY_IDS.M12_A1, MEMORY_IDS.M12_A2,
          MEMORY_IDS.M12_B1_INDEP, MEMORY_IDS.M12_C1_CONTRA, MEMORY_IDS.M12_U1_UNKNOWN] });
        return '已核对暖木色地板的多条同源转述记录与独立来源，以及主卧改用冷灰砖的反证记录；同源转述按去重计票不重复加票，未知来源不加票且存在反证争议。';
      }
      default:
        return '未覆盖的记忆评测题号。';
    }
  },
};
