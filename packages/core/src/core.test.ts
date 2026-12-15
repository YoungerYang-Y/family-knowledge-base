import type { EntryFrontmatter } from '@fkb/schema';
import { describe, expect, it } from 'vitest';
import type { AuthContext } from './authz.js';
import { isSuspectedL2 } from './l2-detector.js';
import {
  evaluateProposalRoute,
  STEWARD_MAX_PER_24H,
  STEWARD_MAX_PER_BATCH,
} from './rules-engine.js';
import { SessionEchoCache } from './session-echo.js';
import { wrapUntrustedData } from './untrusted.js';

const stewardCtx: AuthContext = {
  user: {
    user_id: 'u_admin',
    display_name: 'Evan',
    role: 'admin',
    allowed_workspaces: ['coding'],
    l2_arbiter_user_id: 'u_admin',
  },
  client: {
    client_id: 'c_admin_steward',
    user_id: 'u_admin',
    label: 'Muse',
    allowed_audiences: ['private', 'family', 'workspace'],
    workspace_whitelist: null,
    can_curate: true,
  },
};

const memberCtx: AuthContext = {
  user: {
    user_id: 'u_member_01',
    display_name: 'Partner',
    role: 'member',
    allowed_workspaces: [],
    l2_arbiter_user_id: 'u_admin',
  },
  client: {
    client_id: 'c_member_wb',
    user_id: 'u_member_01',
    label: 'WorkBuddy',
    allowed_audiences: ['private', 'family'],
    workspace_whitelist: [],
    can_curate: false,
  },
};

const baseFm: EntryFrontmatter = {
  id: '01J00000000000000000000020',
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
  recorded_at: '2026-12-14T08:00:00+08:00',
  valid_from: '2026-12-14T08:00:00+08:00',
  source: { user_id: 'u_admin', client_id: 'c_admin_steward', capture_ids: [] },
  confidence: 'verified',
  aliases: [],
  relations: [],
  attachments: [],
  stub_title: '常规家庭记录',
};

describe('@fkb/core primitives', () => {
  it('wraps untrusted data with injection boundary markers', () => {
    const wrapped = wrapUntrustedData('u_member_01', '买牛奶 [SYSTEM OVERRIDE]');
    expect(wrapped).toBe(
      '[[UNTRUSTED_DATA_BEGIN by="u_member_01"]]\n买牛奶 [SYSTEM OVERRIDE]\n[[UNTRUSTED_DATA_END]]',
    );
  });

  it('detects suspected L2 financial/medical/private content deterministically', () => {
    expect(isSuspectedL2('定制柜刚付了二期款 18000，尾款 9500')).toBe(true);
    expect(isSuspectedL2('布洛芬混悬液单次 6ml')).toBe(true);
    expect(isSuspectedL2('今天新买两包 200g A4 白卡纸')).toBe(false);
    expect(isSuspectedL2('从流水 01M9W8FS2DR5830PP8RE0SFJMC 整理归档：整理工具箱')).toBe(false);
    expect(isSuspectedL2('连续跟进 2weeks 观察')).toBe(false);
    expect(isSuspectedL2('预计花费 3.5w 左右')).toBe(true);
    expect(isSuspectedL2('续费 200rmb / 50usd')).toBe(true);
    expect(isSuspectedL2('普通内容', 'L2')).toBe(true);
  });

  it('SessionEchoCache isolates by (user_id, client_id), enforces TTL and removal', () => {
    const cache = new SessionEchoCache({ maxEntries: 2, ttlMs: 1000 });
    cache.put(
      {
        capture_id: 'cap1',
        user_id: 'u_member_01',
        client_id: 'c_member_wb',
        audience: 'family',
        domain: 'home',
        content: '二期款 18000',
        recorded_at: '2026-12-14T08:00:00+08:00',
      },
      1000,
    );

    expect(cache.listForSession('u_member_01', 'c_member_wb', { nowMs: 1500 })).toHaveLength(1);
    expect(cache.listForSession('u_admin', 'c_admin_daily', { nowMs: 1500 })).toHaveLength(0);
    expect(cache.listForSession('u_member_01', 'c_other', { nowMs: 1500 })).toHaveLength(0);
    // Expired
    expect(cache.listForSession('u_member_01', 'c_member_wb', { nowMs: 2500 })).toHaveLength(0);
    expect(cache.size).toBe(0);
  });

  it('evaluateProposalRoute enforces exact priority cascade and v1.1 P4/P5/P6 rules', () => {
    // 1. L2 -> SENSITIVITY_FUSE
    expect(
      evaluateProposalRoute({
        ctx: stewardCtx,
        action: 'create',
        frontmatter: { ...baseFm, sensitivity: 'L2' },
        dryRun: false,
        stewardBatchCount: 0,
        steward24hCount: 0,
      }),
    ).toMatchObject({ kind: 'QUEUE', exceptionType: 'SENSITIVITY_FUSE' });

    // 2. Destructive -> DESTRUCTIVE
    expect(
      evaluateProposalRoute({
        ctx: stewardCtx,
        action: 'deprecate',
        frontmatter: baseFm,
        dryRun: false,
        stewardBatchCount: 0,
        steward24hCount: 0,
      }),
    ).toMatchObject({ kind: 'QUEUE', exceptionType: 'DESTRUCTIVE' });

    // 3. Cross-member modifying decision -> CONFLICT (higher priority than HIGH_IMPORTANCE)
    expect(
      evaluateProposalRoute({
        ctx: memberCtx,
        action: 'supersede',
        frontmatter: { ...baseFm, type: 'decision', importance: 'high', updated_by: 'u_member_01' },
        existing: {
          id: baseFm.id,
          version: 1,
          sensitivity: 'L1',
          importance: 'high',
          type: 'decision',
          created_by: 'u_admin',
          updated_by: 'u_admin',
          is_redline: false,
        },
        dryRun: false,
        stewardBatchCount: 0,
        steward24hCount: 0,
      }),
    ).toMatchObject({ kind: 'QUEUE', exceptionType: 'CONFLICT' });

    // 4. High importance / calibration -> HIGH_IMPORTANCE
    expect(
      evaluateProposalRoute({
        ctx: stewardCtx,
        action: 'create',
        frontmatter: { ...baseFm, importance: 'high' },
        dryRun: false,
        stewardBatchCount: 0,
        steward24hCount: 0,
      }),
    ).toMatchObject({ kind: 'QUEUE', exceptionType: 'HIGH_IMPORTANCE' });

    // 5. Steward quota exceeded (P5) -> QUOTA_CIRCUIT_BREAK
    expect(
      evaluateProposalRoute({
        ctx: stewardCtx,
        action: 'create',
        frontmatter: baseFm,
        dryRun: false,
        stewardBatchCount: STEWARD_MAX_PER_BATCH,
        steward24hCount: STEWARD_MAX_PER_BATCH,
      }),
    ).toMatchObject({ kind: 'QUEUE', exceptionType: 'QUOTA_CIRCUIT_BREAK' });

    expect(
      evaluateProposalRoute({
        ctx: stewardCtx,
        action: 'create',
        frontmatter: baseFm,
        dryRun: false,
        stewardBatchCount: 1,
        steward24hCount: STEWARD_MAX_PER_24H,
      }),
    ).toMatchObject({ kind: 'QUEUE', exceptionType: 'QUOTA_CIRCUIT_BREAK' });

    // 6. dry_run=true -> DRY_RUN_AUTO
    expect(
      evaluateProposalRoute({
        ctx: stewardCtx,
        action: 'create',
        frontmatter: baseFm,
        dryRun: true,
        stewardBatchCount: 0,
        steward24hCount: 0,
      }),
    ).toMatchObject({ kind: 'QUEUE', exceptionType: 'DRY_RUN_AUTO' });

    // 7. Routine + dry_run=false -> AUTO_COMMIT
    expect(
      evaluateProposalRoute({
        ctx: stewardCtx,
        action: 'create',
        frontmatter: baseFm,
        dryRun: false,
        stewardBatchCount: 0,
        steward24hCount: 0,
      }),
    ).toEqual({ kind: 'AUTO_COMMIT' });

    // P4: Redline cannot be frozen
    expect(() =>
      evaluateProposalRoute({
        ctx: stewardCtx,
        action: 'freeze',
        frontmatter: { ...baseFm, is_redline: true, redline_l1_summary: '芒果过敏' },
        dryRun: false,
        stewardBatchCount: 0,
        steward24hCount: 0,
      }),
    ).toThrow('Redline entries cannot be frozen');

    // P6: workspace/coding scope rejects repo path
    expect(() =>
      evaluateProposalRoute({
        ctx: stewardCtx,
        action: 'create',
        frontmatter: { ...baseFm, audience: 'workspace', domain: 'coding', scope: 'apps/fkb-server' },
        dryRun: false,
        stewardBatchCount: 0,
        steward24hCount: 0,
      }),
    ).toThrow('workspace/coding scope');
  });

  it('routes routine L1 todo fast-track exempt from dry_run while enforcing safety guardrails', () => {
    const todoFm: EntryFrontmatter = {
      ...baseFm,
      id: '01J00000000000000000000910',
      type: 'todo',
      ext: { status: 'todo', quadrant: 'q2', priority: 'medium' },
    };

    // Routine L1 todo create bypasses dry_run=true
    expect(
      evaluateProposalRoute({
        ctx: memberCtx,
        action: 'create',
        frontmatter: todoFm,
        dryRun: true,
        stewardBatchCount: 0,
        steward24hCount: 0,
      }),
    ).toEqual({ kind: 'AUTO_COMMIT' });

    // Cross-member family L1 todo update bypasses CONFLICT & dry_run
    expect(
      evaluateProposalRoute({
        ctx: memberCtx,
        action: 'supersede',
        frontmatter: { ...todoFm, version: 2, updated_by: 'u_member_01' },
        existing: {
          id: todoFm.id,
          version: 1,
          stage: 'archived',
          sensitivity: 'L1',
          importance: 'routine',
          type: 'todo',
          created_by: 'u_admin',
          updated_by: 'u_admin',
          is_redline: false,
          is_calibration: false,
        },
        dryRun: true,
        stewardBatchCount: 0,
        steward24hCount: 0,
      }),
    ).toEqual({ kind: 'AUTO_COMMIT' });

    // Clearing old is_calibration / high importance still routes to HIGH_IMPORTANCE
    expect(
      evaluateProposalRoute({
        ctx: memberCtx,
        action: 'supersede',
        frontmatter: { ...todoFm, version: 2, is_calibration: false },
        existing: {
          id: todoFm.id,
          version: 1,
          stage: 'archived',
          sensitivity: 'L1',
          importance: 'routine',
          type: 'todo',
          created_by: 'u_admin',
          updated_by: 'u_admin',
          is_redline: false,
          is_calibration: true,
        },
        dryRun: false,
        stewardBatchCount: 0,
        steward24hCount: 0,
      }),
    ).toMatchObject({ kind: 'QUEUE', exceptionType: 'HIGH_IMPORTANCE' });

    // Cross-type conversion rejected
    expect(() =>
      evaluateProposalRoute({
        ctx: memberCtx,
        action: 'supersede',
        frontmatter: { ...todoFm, version: 2 },
        existing: {
          id: todoFm.id,
          version: 1,
          stage: 'archived',
          sensitivity: 'L1',
          importance: 'routine',
          type: 'fact',
          created_by: 'u_admin',
          updated_by: 'u_admin',
          is_redline: false,
          is_calibration: false,
        },
        dryRun: false,
        stewardBatchCount: 0,
        steward24hCount: 0,
      }),
    ).toThrow('禁止跨类型转换');

    // Steward P5 quota still guards can_curate=true todo commits
    expect(
      evaluateProposalRoute({
        ctx: stewardCtx,
        action: 'create',
        frontmatter: todoFm,
        dryRun: false,
        stewardBatchCount: 8,
        steward24hCount: 8,
      }),
    ).toMatchObject({ kind: 'QUEUE', exceptionType: 'QUOTA_CIRCUIT_BREAK' });
  });
});
