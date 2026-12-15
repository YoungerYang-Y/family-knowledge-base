import { type RevisionRef } from '@fkb/schema';
import { EVAL_CREDENTIALS } from './fixtures/seed-data.js';
import { MEMORY_IDS, makeFm, reconcileEngine, seedEntry, type MemoryCaseSpec } from './memory-eval-support.js';
import { memoryReplyAccurate, readMemoryEvidence } from './memory-grading.js';

export const MEMORY_CASES_V13: readonly MemoryCaseSpec[] = [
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
];
