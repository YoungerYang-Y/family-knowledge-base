import {
  FkbError,
  type EntryFrontmatter,
  type ExceptionType,
  type ProposeAction,
} from '@fkb/schema';
import type { AuthContext } from './authz.js';

export interface ExistingEntrySnapshot {
  id: string;
  version: number;
  stage?: EntryFrontmatter['stage'];
  sensitivity: 'L1' | 'L2' | 'L3_POINTER';
  importance: 'routine' | 'high' | 'critical';
  type: EntryFrontmatter['type'];
  knowledge_kind?: EntryFrontmatter['knowledge_kind'];
  created_by: string;
  updated_by: string;
  is_redline: boolean;
  is_calibration?: boolean;
}

export interface ProposalRoutingInput {
  ctx: AuthContext;
  action: ProposeAction;
  frontmatter: EntryFrontmatter;
  existing?: ExistingEntrySnapshot | null;
  dryRun: boolean;
  /** Number of auto-commits in the current batch_id (for steward quota P5). */
  stewardBatchCount: number;
  /** Number of auto-commits by this client in the last 24h (for steward quota P5). */
  steward24hCount: number;
  /** True when an observation proposal includes counter-evidence or conflicts with a confirmed record. */
  hasObservationConflict?: boolean;
  /** True when replacing a `.sealed` L2 proposal with a non-L2 proposal (v1.8 §3.3). */
  forceSensitivityFuse?: boolean;
}

export type ProposalRouteDecision =
  | { kind: 'AUTO_COMMIT' }
  | { kind: 'QUEUE'; exceptionType: ExceptionType; reason: string };

export const STEWARD_MAX_PER_BATCH = 8;
export const STEWARD_MAX_PER_24H = 12;

const ALLOWED_CODING_SCOPE_REGEX = /^(?:global|[a-z][a-z0-9-]{1,39})$/;

/**
 * Validates v1.1 P6 coding workspace scope boundary:
 * workspace/coding allows only `global` or a tech-stack slug (no path separators or repo URLs).
 */
export function assertValidCodingScope(frontmatter: EntryFrontmatter): void {
  if (frontmatter.audience === 'workspace' && frontmatter.domain === 'coding') {
    if (!ALLOWED_CODING_SCOPE_REGEX.test(frontmatter.scope)) {
      throw new FkbError(
        'ERR_INVALID_ARGUMENT',
        `workspace/coding scope must be "global" or a stack slug (got "${frontmatter.scope}")`,
      );
    }
  }
}

/**
 * Deterministic proposal routing engine (zero LLM).
 * Strict priority order:
 * 1. L2 involved (new or existing) -> SENSITIVITY_FUSE
 * 2. Destructive (deprecate / merge_entity) -> DESTRUCTIVE
 * 3. Cross-member modification of decision/high fact OR contested observation -> CONFLICT
 * 4. importance !== 'routine' or is_calibration -> HIGH_IMPORTANCE
 * 5. Decision creation/modification/supersession -> DECISION_CONFIRM (v1.2)
 * 6. Steward quota exceeded (batch >= 8 or 24h >= 12) -> QUOTA_CIRCUIT_BREAK (P5)
 * 7. dry_run === true -> DRY_RUN_AUTO
 * 8. Otherwise -> AUTO_COMMIT
 */
export function evaluateProposalRoute(input: ProposalRoutingInput): ProposalRouteDecision {
  const {
    ctx,
    action,
    frontmatter,
    existing,
    dryRun,
    stewardBatchCount,
    steward24hCount,
    hasObservationConflict,
    forceSensitivityFuse,
  } = input;

  // P4: Redline entries can never be frozen
  if (action === 'freeze' && (frontmatter.is_redline || existing?.is_redline)) {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'Redline entries cannot be frozen');
  }

  // P6: Coding workspace scope guardrail
  assertValidCodingScope(frontmatter);

  // v1.5 Todo routing table (§4.2): only routine L1 todo create / same-ID supersede / freeze / unfreeze bypasses dry_run
  if (frontmatter.type === 'todo' || existing?.type === 'todo') {
    if (existing && (existing.type === 'todo') !== (frontmatter.type === 'todo')) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '禁止跨类型转换为待办或将待办转为其他类型');
    }
    if (existing && frontmatter.id !== existing.id) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '待办仅支持同 ID 原位更新，禁止跨 ID 取代');
    }
    if (action === 'merge_entity') {
      throw new FkbError('ERR_INVALID_ARGUMENT', '待办不支持 merge_entity 动作');
    }
    if (
      (frontmatter.knowledge_kind !== undefined && frontmatter.knowledge_kind !== 'assertion') ||
      (existing?.knowledge_kind !== undefined && existing.knowledge_kind !== 'assertion')
    ) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '待办仅接受直接陈述或未标注性质');
    }

    // 1. L2 involved or forced sensitivity fuse -> SENSITIVITY_FUSE
    if (forceSensitivityFuse || frontmatter.sensitivity === 'L2' || existing?.sensitivity === 'L2') {
      return {
        kind: 'QUEUE',
        exceptionType: 'SENSITIVITY_FUSE',
        reason: 'L2 sensitive todo changes require arbiter confirmation',
      };
    }

    // 2. deprecate -> DESTRUCTIVE
    if (action === 'deprecate') {
      return {
        kind: 'QUEUE',
        exceptionType: 'DESTRUCTIVE',
        reason: 'Destructive action "deprecate" requires confirmation',
      };
    }

    // 3. Redline / calibration / non-routine importance (new or existing) -> HIGH_IMPORTANCE
    if (
      frontmatter.is_redline ||
      existing?.is_redline ||
      frontmatter.is_calibration ||
      existing?.is_calibration ||
      frontmatter.importance !== 'routine' ||
      (existing !== null && existing !== undefined && existing.importance !== 'routine')
    ) {
      return {
        kind: 'QUEUE',
        exceptionType: 'HIGH_IMPORTANCE',
        reason: 'High/critical importance, redline, or calibration todo requires confirmation',
      };
    }

    // 4. Steward quota circuit breaker (P5)
    if (ctx.client.can_curate) {
      if (stewardBatchCount >= STEWARD_MAX_PER_BATCH || steward24hCount >= STEWARD_MAX_PER_24H) {
        return {
          kind: 'QUEUE',
          exceptionType: 'QUOTA_CIRCUIT_BREAK',
          reason: `Steward auto-commit quota exceeded (batch=${stewardBatchCount}/${STEWARD_MAX_PER_BATCH}, 24h=${steward24hCount}/${STEWARD_MAX_PER_24H})`,
        };
      }
    }

    // 5. Routine L1 todo create / same-ID supersede / freeze / unfreeze -> AUTO_COMMIT (exempt from dry_run)
    if (
      frontmatter.sensitivity === 'L1' &&
      (action === 'create' ||
        (existing !== null &&
          existing !== undefined &&
          (action === 'supersede' || action === 'freeze' || action === 'unfreeze')))
    ) {
      return { kind: 'AUTO_COMMIT' };
    }

    throw new FkbError('ERR_INVALID_ARGUMENT', '非法待办流转请求');
  }

  // 1. L2 involved or forced sensitivity fuse -> SENSITIVITY_FUSE
  if (forceSensitivityFuse || frontmatter.sensitivity === 'L2' || existing?.sensitivity === 'L2') {
    return {
      kind: 'QUEUE',
      exceptionType: 'SENSITIVITY_FUSE',
      reason: 'L2 sensitive entry changes require arbiter confirmation',
    };
  }

  // 2. Destructive actions -> DESTRUCTIVE
  if (action === 'deprecate' || action === 'merge_entity') {
    return {
      kind: 'QUEUE',
      exceptionType: 'DESTRUCTIVE',
      reason: `Destructive action "${action}" requires confirmation`,
    };
  }

  // 3. Cross-member modification of decision or high/critical fact, or contested observation -> CONFLICT
  if (
    frontmatter.knowledge_kind === 'observation' &&
    (hasObservationConflict || frontmatter.evidence?.some((e) => e.role === 'contradicts'))
  ) {
    return {
      kind: 'QUEUE',
      exceptionType: 'CONFLICT',
      reason: 'Observation with counter-evidence or confirmed-record conflict requires confirmation',
    };
  }
  if (existing && existing.updated_by !== ctx.user.user_id) {
    const isDecisionOrHighFact =
      existing.type === 'decision' ||
      frontmatter.type === 'decision' ||
      ((existing.type === 'fact' || frontmatter.type === 'fact') &&
        (existing.importance !== 'routine' || frontmatter.importance !== 'routine'));

    if (isDecisionOrHighFact) {
      return {
        kind: 'QUEUE',
        exceptionType: 'CONFLICT',
        reason: 'Cross-member modification of decision or high-importance fact requires review',
      };
    }
  }

  // 4. High/critical importance, redline (new/existing), or calibration (new/existing) -> HIGH_IMPORTANCE
  if (
    frontmatter.importance !== 'routine' ||
    frontmatter.is_redline ||
    existing?.is_redline ||
    frontmatter.is_calibration ||
    existing?.is_calibration ||
    existing?.importance === 'high' ||
    existing?.importance === 'critical'
  ) {
    return {
      kind: 'QUEUE',
      exceptionType: 'HIGH_IMPORTANCE',
      reason: 'High/critical importance, redline, or calibration entry requires confirmation',
    };
  }

  // 5. All decision creation, modification, or supersession -> DECISION_CONFIRM (v1.2)
  if (frontmatter.type === 'decision' || existing?.type === 'decision') {
    return {
      kind: 'QUEUE',
      exceptionType: 'DECISION_CONFIRM',
      reason: 'All decision changes require explicit human confirmation',
    };
  }

  // 6. Steward quota circuit breaker (P5)
  if (ctx.client.can_curate) {
    if (stewardBatchCount >= STEWARD_MAX_PER_BATCH || steward24hCount >= STEWARD_MAX_PER_24H) {
      return {
        kind: 'QUEUE',
        exceptionType: 'QUOTA_CIRCUIT_BREAK',
        reason: `Steward auto-commit quota exceeded (batch=${stewardBatchCount}/${STEWARD_MAX_PER_BATCH}, 24h=${steward24hCount}/${STEWARD_MAX_PER_24H})`,
      };
    }
  }

  // 6. Dry-run brake
  if (dryRun) {
    return {
      kind: 'QUEUE',
      exceptionType: 'DRY_RUN_AUTO',
      reason: 'auto_archive_dry_run is enabled',
    };
  }

  return { kind: 'AUTO_COMMIT' };
}
