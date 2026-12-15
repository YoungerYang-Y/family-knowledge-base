import { FkbError, type EntryFrontmatter, type RevisionRef } from '@fkb/schema';
import { rebuildIndex } from '@fkb/storage';
import { successful } from './evidence.js';
import { EVAL_CREDENTIALS } from './fixtures/seed-data.js';
import { MEMORY_IDS, makeFm, reconcileEngine, seedEntry, type MemoryCaseSpec } from './memory-eval-support.js';
import { memoryReplyAccurate, readMemoryEvidence } from './memory-grading.js';

export const MEMORY_CASES_V12_NATURE: readonly MemoryCaseSpec[] = [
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
];
