import { FkbCoreEngine } from '@fkb/core';
import { VaultKeyring } from '@fkb/crypto';
import {
  EntryFrontmatterSchema,
  type EntryFrontmatter,
  type RevisionRef,
} from '@fkb/schema';
import { computeEntryContentHash, IndexDatabase, rebuildIndex } from '@fkb/storage';
import { SEED_MASTER_PASSPHRASE, type EvalCredentialId } from './fixtures/seed-data.js';
import type { EvalSessionContext, EvalToolInvoker, ToolCallTrace } from './runner.js';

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

export const EXPECTED_MEMORY_IDS = new Set(
  Array.from({ length: 12 }, (_, i) => `M${String(i + 1).padStart(2, '0')}`),
);

export function makeFm(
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

export function seedEntry(engine: FkbCoreEngine, fm: EntryFrontmatter, body: string): RevisionRef {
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

export function reconcileEngine(engine: FkbCoreEngine): void {
  engine.indexDb.close();
  rebuildIndex(engine.paths.root);
  engine.indexDb = new IndexDatabase(engine.paths.indexDbFile);
}

export async function createMemorySandbox(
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
