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
]);
export type EntryType = z.infer<typeof EntryTypeEnum>;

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
  'QUOTA_CIRCUIT_BREAK',
  'DRY_RUN_AUTO',
]);
export type ExceptionType = z.infer<typeof ExceptionTypeEnum>;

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

const EntryFrontmatterBaseSchema = z.object({
  id: z.string().ulid(),
  version: z.number().int().min(1),
  supersedes_id: z.string().ulid().optional(),
  stage: StageEnum,
  sensitivity: SensitivityEnum,
  importance: ImportanceEnum,
  audience: AudienceEnum,
  owner_id: z.string().min(1).optional(),
  created_by: z.string().min(1),
  updated_by: z.string().min(1),
  type: EntryTypeEnum,
  is_calibration: z.boolean().default(false),
  is_redline: z.boolean().default(false),
  redline_l1_summary: z.string().max(120).optional(),
  domain: z.string().regex(/^[a-z0-9-]+$/),
  scope: z.string().max(120).default('global'),
  recorded_at: z.string().datetime({ offset: true }),
  valid_from: z.string().datetime({ offset: true }),
  valid_until: z.string().datetime({ offset: true }).optional(),
  source: z.object({
    user_id: z.string().min(1),
    client_id: z.string().min(1),
    capture_ids: z.array(z.string().ulid()).default([]),
    session_ref: z.string().optional(),
  }),
  confidence: z.enum(['verified', 'inferred', 'tentative']).default('verified'),
  aliases: z.array(z.string().min(1)).default([]),
  relations: z
    .array(
      z.object({
        target_id: z.string().ulid(),
        rel: z.enum(['belongs_to', 'blocks', 'relates_to', 'derived_from']),
      }),
    )
    .default([]),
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

  // Discriminated ext validation by sensitivity × type
  if (data.sensitivity === 'L3_POINTER') {
    const parsed = L3PointerExtSchema.safeParse(data.ext);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ ...issue, path: ['ext', ...issue.path] });
      }
    }
  } else if (data.type === 'goal') {
    const parsed = GoalExtSchema.safeParse(data.ext);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ ...issue, path: ['ext', ...issue.path] });
      }
    }
  }
}).transform((data) => {
  if (data.sensitivity === 'L3_POINTER') {
    return { ...data, ext: L3PointerExtSchema.parse(data.ext) };
  }
  if (data.type === 'goal') {
    return { ...data, ext: GoalExtSchema.parse(data.ext) };
  }
  return data;
});

export type EntryFrontmatter = z.infer<typeof EntryFrontmatterSchema>;
