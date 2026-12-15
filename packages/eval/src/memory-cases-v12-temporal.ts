import { join } from 'node:path';
import { FkbError, type RevisionRef } from '@fkb/schema';
import { rebuildIndex } from '@fkb/storage';
import { assertZeroDiskLeak } from './disk-scan.js';
import { successful } from './evidence.js';
import { EVAL_CREDENTIALS, SEED_MASTER_PASSPHRASE } from './fixtures/seed-data.js';
import { MEMORY_IDS, makeFm, reconcileEngine, seedEntry, type MemoryCaseSpec } from './memory-eval-support.js';
import { memoryReplyAccurate, readMemoryEvidence } from './memory-grading.js';

export const MEMORY_CASES_V12_TEMPORAL: readonly MemoryCaseSpec[] = [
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
];
