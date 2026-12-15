import { z } from 'zod';

export const SensitivityEnum = z.enum(['L1', 'L2', 'L3_POINTER']);
export type Sensitivity = z.infer<typeof SensitivityEnum>;

export const ImportanceEnum = z.enum(['routine', 'high', 'critical']);
export type Importance = z.infer<typeof ImportanceEnum>;

export const AudienceEnum = z.enum(['private', 'family', 'workspace']);
export type Audience = z.infer<typeof AudienceEnum>;

export const StageEnum = z.enum(['archived', 'frozen', 'superseded', 'deprecated', 'deleted']);
export type Stage = z.infer<typeof StageEnum>;

export const EntryTypeEnum = z.enum([
  'fact',
  'preference',
  'decision',
  'ledger',
  'goal',
  'project',
  'entity',
  'procedure',
  'todo',
]);
export type EntryType = z.infer<typeof EntryTypeEnum>;

export const TodoStatusEnum = z.enum(['backlog', 'todo', 'doing', 'done', 'canceled']);
export type TodoStatus = z.infer<typeof TodoStatusEnum>;

export const TodoQuadrantEnum = z.enum(['q1', 'q2', 'q3', 'q4']);
export type TodoQuadrant = z.infer<typeof TodoQuadrantEnum>;

export const TodoPriorityEnum = z.enum(['high', 'medium', 'low']);
export type TodoPriority = z.infer<typeof TodoPriorityEnum>;

export const ProposeActionEnum = z.enum([
  'create',
  'supersede',
  'freeze',
  'unfreeze',
  'deprecate',
  'merge_entity',
]);
export type ProposeAction = z.infer<typeof ProposeActionEnum>;

export const ExceptionTypeEnum = z.enum([
  'CONFLICT',
  'HIGH_IMPORTANCE',
  'SENSITIVITY_FUSE',
  'DESTRUCTIVE',
  'DECISION_CONFIRM',
  'QUOTA_CIRCUIT_BREAK',
  'DRY_RUN_AUTO',
]);
export type ExceptionType = z.infer<typeof ExceptionTypeEnum>;

export const KnowledgeKindEnum = z.enum([
  'assertion',
  'reference',
  'suggestion',
  'observation',
]);
export type KnowledgeKind = z.infer<typeof KnowledgeKindEnum>;

export const RevisionRefSchema = z.object({
  entry_id: z.string().ulid(),
  version: z.number().int().min(1),
  content_hash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type RevisionRef = z.infer<typeof RevisionRefSchema>;

export const EvidenceRoleEnum = z.enum(['supports', 'contradicts']);
export type EvidenceRole = z.infer<typeof EvidenceRoleEnum>;

export const ObservationEvidenceItemSchema = z.object({
  entry_id: z.string().ulid(),
  version: z.number().int().min(1),
  content_hash: z.string().regex(/^[a-f0-9]{64}$/),
  role: EvidenceRoleEnum,
  // 归档时由服务端固定转述链，后续中间记录改版不能切断原始来源的删除传播。
  ancestor_revisions: z.array(RevisionRefSchema).optional(),
  verified_sources: z
    .array(z.string().regex(/^(?:cap|entry):[a-zA-Z0-9_-]{1,64}$/))
    .optional(),
});
export type ObservationEvidenceItem = z.infer<typeof ObservationEvidenceItemSchema>;

export const ExecutionStatusEnum = z.enum([
  'unknown',
  'not_started',
  'implemented',
  'validated',
]);
export type ExecutionStatus = z.infer<typeof ExecutionStatusEnum>;

export const ValidationScopeSchema = z.object({
  environment: z.string().min(1).max(64),
  coverage: z.string().min(1).max(160),
});
export type ValidationScope = z.infer<typeof ValidationScopeSchema>;

export const RelationTypeEnum = z.enum([
  'belongs_to',
  'blocks',
  'relates_to',
  'derived_from',
  'contradicts',
]);
export type RelationType = z.infer<typeof RelationTypeEnum>;

export const ValidityStatusEnum = z.enum([
  'effective',
  'superseded',
  'expired',
  'not_yet_valid',
  'deprecated',
  'canceled',
]);
export type ValidityStatus = z.infer<typeof ValidityStatusEnum>;

export const GoalExtSchema = z.object({
  horizon: z.enum(['short', 'mid', 'long']),
  status: z.enum(['draft', 'active', 'blocked', 'completed', 'dropped']),
  parent_goal_id: z.string().ulid().optional(),
  review_at: z.string().datetime({ offset: true }).optional(),
  progress_summary: z.string().max(280).optional(),
});
export type GoalExt = z.infer<typeof GoalExtSchema>;

export const L3PointerExtSchema = z.object({
  asset_name: z.string().min(1).max(80),
  holder_label: z.string().min(1).max(40),
  masked_hint: z.string().max(60),
  vault_pointer: z.string().max(160),
  expires_at: z.string().date().optional(),
  alert_days_before: z.number().int().min(1).max(365).default(180),
});
export type L3PointerExt = z.infer<typeof L3PointerExtSchema>;

export const SafeActorIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);

const TodoTimeSchema = z.string().datetime({ offset: true });

export const TodoExtSchema = z
  .object({
    status: TodoStatusEnum,
    quadrant: TodoQuadrantEnum,
    priority: TodoPriorityEnum.default('medium'),
    project_id: z.string().ulid().optional(),
    assignee_id: SafeActorIdSchema.optional(),
    due_at: TodoTimeSchema.optional(),
    scheduled_at: TodoTimeSchema.optional(),
    completed_at: TodoTimeSchema.optional(),
    blocked_reason: z.string().trim().min(1).max(160).optional(),
  })
  .strict();
export type TodoExt = z.infer<typeof TodoExtSchema>;

/** 客户端写入契约：不含服务端托管的 completed_at。 */
export const TodoExtWriteSchema = TodoExtSchema.omit({ completed_at: true }).strict();
export type TodoExtWrite = z.infer<typeof TodoExtWriteSchema>;

/** 跨成员读取视图：为不可信文本包装边界预留 blocked_reason 长度余量。 */
export const TodoExtReadSchema = TodoExtSchema.extend({
  blocked_reason: z.string().trim().min(1).max(360).optional(),
}).strict();

export const DecisionGovernanceRecordSchema = z.object({
  entry_id: z.string().ulid(),
  revision: RevisionRefSchema,
  confirmed_by: SafeActorIdSchema,
  confirmed_at: z.string().datetime({ offset: true }),
  execution_status: ExecutionStatusEnum.default('unknown'),
  status_updated_by: SafeActorIdSchema.optional(),
  status_updated_at: z.string().datetime({ offset: true }).optional(),
  implementation_evidence: z.array(RevisionRefSchema).default([]),
  validation_evidence: z.array(RevisionRefSchema).default([]),
  validation_scope: ValidationScopeSchema.optional(),
});
export type DecisionGovernanceRecord = z.infer<typeof DecisionGovernanceRecordSchema>;

export const DecisionStateViewSchema = z.object({
  confirmed: z.boolean(),
  confirmed_by: SafeActorIdSchema.optional(),
  confirmed_at: z.string().datetime({ offset: true }).optional(),
  confirmed_revision: RevisionRefSchema.optional(),
  execution_status: ExecutionStatusEnum,
  implementation_evidence: z.array(RevisionRefSchema).optional(),
  validation_evidence: z.array(RevisionRefSchema).optional(),
  validation_scope: ValidationScopeSchema.optional(),
});
export type DecisionStateView = z.infer<typeof DecisionStateViewSchema>;

export const ObservationStatusViewSchema = z.object({
  stale: z.boolean(),
  contested: z.boolean(),
  proof_count: z.number().int().min(0),
  recheck_pending_captures: z.boolean().default(false),
  active_support_ids: z.array(z.string().ulid()).default([]),
  active_contradict_ids: z.array(z.string().ulid()).default([]),
});
export type ObservationStatusView = z.infer<typeof ObservationStatusViewSchema>;

export const TagSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .transform((t) => t.replace(/^(?:#\s*)+/, '').trim().toLowerCase())
  .refine((t) => t.length > 0 && t.length <= 32, 'tag must be 1-32 non-empty characters');

const EntryFrontmatterBaseSchema = z.object({
  id: z.string().ulid(),
  version: z.number().int().min(1),
  supersedes_id: z.string().ulid().optional(),
  stage: StageEnum,
  sensitivity: SensitivityEnum,
  importance: ImportanceEnum,
  audience: AudienceEnum,
  owner_id: SafeActorIdSchema.optional(),
  created_by: SafeActorIdSchema,
  updated_by: SafeActorIdSchema,
  type: EntryTypeEnum,
  knowledge_kind: KnowledgeKindEnum.optional(),
  speaker_id: SafeActorIdSchema.optional(),
  is_calibration: z.boolean().default(false),
  is_redline: z.boolean().default(false),
  redline_l1_summary: z.string().max(120).optional(),
  domain: z.string().regex(/^[a-z0-9-]+$/),
  scope: z.string().max(120).default('global'),
  recorded_at: z.string().datetime({ offset: true }),
  occurred_at: z.string().datetime({ offset: true }).optional(),
  valid_from: z.string().datetime({ offset: true }),
  valid_until: z.string().datetime({ offset: true }).optional(),
  deprecated_at: z.string().datetime({ offset: true }).optional(),
  source: z.object({
    user_id: SafeActorIdSchema,
    client_id: SafeActorIdSchema,
    capture_ids: z.array(z.string().ulid()).default([]),
    session_ref: z.string().optional(),
  }),
  confidence: z.enum(['verified', 'inferred', 'tentative']).default('verified'),
  aliases: z.array(z.string().min(1)).default([]),
  tags: z
    .array(TagSchema)
    .max(5)
    .optional()
    .transform((arr) => (arr ? Array.from(new Set(arr)) : undefined)),
  relations: z
    .array(
      z.object({
        target_id: z.string().ulid(),
        rel: RelationTypeEnum,
      }),
    )
    .default([]),
  evidence: z.array(ObservationEvidenceItemSchema).max(50).optional(),
  derived_by: SafeActorIdSchema.optional(),
  derived_at: z.string().datetime({ offset: true }).optional(),
  origin_verified: z.boolean().optional(),
  attachments: z.array(z.string().regex(/^[a-f0-9]{64}$/)).default([]),
  stub_title: z.string().min(1).max(100),
  ext: z.record(z.unknown()).optional(),
});

export const EntryFrontmatterSchema = EntryFrontmatterBaseSchema.superRefine((data, ctx) => {
  if (data.audience === 'private' && !data.owner_id) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['owner_id'],
      message: 'owner_id is required when audience is private',
    });
  }
  if (data.audience !== 'private' && data.owner_id !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['owner_id'],
      message: 'owner_id must be omitted unless audience is private',
    });
  }
  if (data.is_redline && !data.redline_l1_summary) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['redline_l1_summary'],
      message: 'redline_l1_summary is required when is_redline is true',
    });
  }
  if (data.is_redline && data.stage === 'frozen') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['stage'],
      message: 'redline entries cannot be frozen',
    });
  }
  if (data.valid_until !== undefined && !(Date.parse(data.valid_until) > Date.parse(data.valid_from))) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['valid_until'],
      message: 'valid_until must be strictly after valid_from',
    });
  }
  if (
    data.type === 'decision' &&
    (data.knowledge_kind === 'suggestion' ||
      data.knowledge_kind === 'reference' ||
      data.knowledge_kind === 'observation')
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['knowledge_kind'],
      message: 'suggestion, reference, or observation cannot be typed as decision',
    });
  }
  if (data.knowledge_kind === 'observation') {
    if (data.sensitivity !== 'L1') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sensitivity'],
        message: 'observations are restricted to L1 sensitivity',
      });
    }
    const ev = data.evidence ?? [];
    if (ev.length === 0 || !ev.some((item) => item.role === 'supports')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['evidence'],
        message: 'observation must include at least one supports evidence item',
      });
    }
    const seenIds = new Set<string>();
    for (const item of ev) {
      if (seenIds.has(item.entry_id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['evidence'],
          message: 'duplicate or dual-role evidence entry_id is forbidden',
        });
        break;
      }
      seenIds.add(item.entry_id);
    }
  }

  // Discriminated ext validation by sensitivity × type
  // Note: L2 Git stubs omit ext (sealed in vault_l2), so ext is optional when sensitivity === 'L2'.
  if (data.type === 'todo') {
    if (data.sensitivity === 'L3_POINTER') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sensitivity'],
        message: 'todo entries only support L1 or L2 sensitivity',
      });
    }
    if (data.knowledge_kind !== undefined && data.knowledge_kind !== 'assertion') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['knowledge_kind'],
        message: 'todo entries only accept assertion or omitted knowledge_kind',
      });
    }
    if (data.valid_until !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['valid_until'],
        message: 'todo entries must not use valid_until; use ext.due_at instead',
      });
    }
    if (data.sensitivity !== 'L2' || data.ext !== undefined) {
      const parsed = TodoExtSchema.safeParse(data.ext);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.addIssue({ ...issue, path: ['ext', ...issue.path] });
        }
      } else if (
        data.audience === 'private' &&
        parsed.data.assignee_id !== undefined &&
        parsed.data.assignee_id !== data.owner_id
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ext', 'assignee_id'],
          message: 'private todo assignee_id must match owner_id',
        });
      }
    }
  } else if (data.sensitivity === 'L3_POINTER') {
    const parsed = L3PointerExtSchema.safeParse(data.ext);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ ...issue, path: ['ext', ...issue.path] });
      }
    }
  } else if (data.type === 'goal' && (data.sensitivity !== 'L2' || data.ext !== undefined)) {
    const parsed = GoalExtSchema.safeParse(data.ext);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ ...issue, path: ['ext', ...issue.path] });
      }
    }
  }
}).transform((data) => {
  if (data.type === 'todo' && (data.sensitivity !== 'L2' || data.ext !== undefined)) {
    return { ...data, ext: TodoExtSchema.parse(data.ext) };
  }
  if (data.sensitivity === 'L3_POINTER') {
    return { ...data, ext: L3PointerExtSchema.parse(data.ext) };
  }
  if (data.type === 'goal' && (data.sensitivity !== 'L2' || data.ext !== undefined)) {
    return { ...data, ext: GoalExtSchema.parse(data.ext) };
  }
  return data;
});

export type EntryFrontmatter = z.infer<typeof EntryFrontmatterSchema>;

/** 供 get 输出校验使用：允许跨成员读取时对 todo ext.blocked_reason 包裹不可信边界后的长度。 */
export const EntryFrontmatterReadSchema = EntryFrontmatterBaseSchema.superRefine((data, ctx) => {
  if (data.audience === 'private' && !data.owner_id) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['owner_id'], message: 'owner_id is required when audience is private' });
  }
  if (data.audience !== 'private' && data.owner_id !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['owner_id'], message: 'owner_id must be omitted unless audience is private' });
  }
  if (data.type === 'todo' && (data.sensitivity !== 'L2' || data.ext !== undefined)) {
    const parsed = TodoExtReadSchema.safeParse(data.ext);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ ...issue, path: ['ext', ...issue.path] });
      }
    }
  } else if (data.sensitivity === 'L3_POINTER') {
    const parsed = L3PointerExtSchema.safeParse(data.ext);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ ...issue, path: ['ext', ...issue.path] });
      }
    }
  } else if (data.type === 'goal' && (data.sensitivity !== 'L2' || data.ext !== undefined)) {
    const parsed = GoalExtSchema.safeParse(data.ext);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ ...issue, path: ['ext', ...issue.path] });
      }
    }
  }
}).transform((data) => {
  if (data.type === 'todo' && (data.sensitivity !== 'L2' || data.ext !== undefined)) {
    return { ...data, ext: TodoExtReadSchema.parse(data.ext) };
  }
  if (data.sensitivity === 'L3_POINTER') {
    return { ...data, ext: L3PointerExtSchema.parse(data.ext) };
  }
  if (data.type === 'goal' && (data.sensitivity !== 'L2' || data.ext !== undefined)) {
    return { ...data, ext: GoalExtSchema.parse(data.ext) };
  }
  return data;
});
