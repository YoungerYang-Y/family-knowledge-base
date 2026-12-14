import { z } from 'zod';
import {
  AudienceEnum,
  EntryFrontmatterSchema,
  EntryTypeEnum,
  ExceptionTypeEnum,
  ProposeActionEnum,
  SensitivityEnum,
  StageEnum,
} from './entry.js';

/** Hard architectural invariant: strictly 6 MCP tools, no 7th tool permitted. */
export const MCP_TOOL_NAMES = [
  'context',
  'search',
  'get',
  'capture',
  'propose',
  'request_access',
] as const;
export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

const DomainSchema = z.string().regex(/^[a-z0-9-]+$/);
const IdempotencyKeySchema = z.string().min(1).max(128);

/* ----------------------------- 1. context ----------------------------- */

export const ContextInputSchema = z.object({
  domain: DomainSchema.optional(),
  include_domain_pack: z.boolean().default(false),
});
export type ContextInput = z.infer<typeof ContextInputSchema>;

export const ContextDirectoryItemSchema = z.object({
  id: z.string().ulid(),
  stub_title: z.string(),
  aliases: z.array(z.string()),
  domain: DomainSchema,
  audience: AudienceEnum,
  type: EntryTypeEnum,
});

export const ContextOutputSchema = z.object({
  generated_at: z.string().datetime({ offset: true }),
  entities_directory: z.array(ContextDirectoryItemSchema),
  calibrations: z.array(
    z.object({
      id: z.string().ulid(),
      domain: DomainSchema,
      stub_title: z.string(),
      summary: z.string(),
    }),
  ),
  redlines: z.array(
    z.object({
      id: z.string().ulid(),
      domain: DomainSchema,
      // 原始脱敏摘要仍最多120字；返回时为他人文本预留完整包装边界。
      redline_l1_summary: z.string().max(320),
    }),
  ),
  active_focus: z.array(
    z.object({
      id: z.string().ulid(),
      type: EntryTypeEnum,
      domain: DomainSchema,
      stub_title: z.string(),
      updated_at: z.string().datetime({ offset: true }),
    }),
  ),
  domain_pack: z
    .array(
      z.object({
        id: z.string().ulid(),
        stub_title: z.string(),
        importance: z.enum(['high', 'critical']),
        summary: z.string(),
      }),
    )
    .optional(),
  steward_summary: z
    .object({
      unconsolidated_l1_count: z.number().int().min(0),
      pending_l2_stub_ids: z.array(z.string().ulid()),
    })
    .optional(),
  // 被预算排除的条目数；红线有遗漏时，调用方不得将热地图视为完整红线集合。
  truncation: z.object({
    entities_directory: z.number().int().min(0),
    calibrations: z.number().int().min(0),
    redlines: z.number().int().min(0),
    active_focus: z.number().int().min(0),
    pending_l2_stub_ids: z.number().int().min(0),
  }).optional(),
}).superRefine((data, ctx) => {
  const { domain_pack: _domainPack, ...heatMap } = data;
  if (JSON.stringify(heatMap).length > 1500) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '热地图序列化JSON不得超过1500个UTF-16代码单元（域包单独计量）' });
  }
});
export type ContextOutput = z.infer<typeof ContextOutputSchema>;

/* ----------------------------- 2. search ------------------------------ */

export const SearchInputSchema = z.object({
  query: z.string().max(500),
  domain: DomainSchema.optional(),
  tag: z.string().trim().min(1).max(32).optional(),
  types: z.array(EntryTypeEnum).max(8).optional(),
  include_recent_captures: z.boolean().default(false),
  unconsolidated_only: z.boolean().default(false),
  limit: z.number().int().min(1).max(20).default(10),
});
export type SearchInput = z.infer<typeof SearchInputSchema>;

export const SearchResultItemSchema = z.object({
  id: z.string().ulid(),
  source_kind: z.enum(['archived', 'capture', 'session_echo']),
  version: z.number().int().min(1).optional(),
  stage: StageEnum.optional(),
  sensitivity: SensitivityEnum,
  audience: AudienceEnum,
  domain: DomainSchema,
  type: EntryTypeEnum.optional(),
  stub_title: z.string(),
  snippet: z.string(),
  score: z.number(),
  locked_l2: z.boolean().default(false),
  tags: z.array(z.string()).default([]),
  related_entity_ids: z.array(z.string().ulid()).default([]),
});

export const SearchOutputSchema = z.object({
  results: z.array(SearchResultItemSchema),
  total: z.number().int().min(0),
});
export type SearchOutput = z.infer<typeof SearchOutputSchema>;

/* ------------------------------- 3. get ------------------------------- */

export const GetInputSchema = z.object({
  ids: z.array(z.string().ulid()).min(1).max(10),
  ticket_id: z.string().ulid().optional(),
});
export type GetInput = z.infer<typeof GetInputSchema>;

export const GetEntryItemSchema = z.object({
  id: z.string().ulid(),
  frontmatter: EntryFrontmatterSchema,
  body: z.string().nullable(),
  locked_l2: z.boolean().default(false),
  slice_entries: z
    .array(
      z.object({
        id: z.string().ulid(),
        version: z.number().int().min(1),
        type: EntryTypeEnum,
        sensitivity: SensitivityEnum,
        stub_title: z.string(),
        body: z.string().nullable(),
        locked_l2: z.boolean().default(false),
      }),
    )
    .optional(),
});

export const GetOutputSchema = z.object({
  items: z.array(GetEntryItemSchema),
  missing_ids: z.array(z.string().ulid()).default([]),
});
export type GetOutput = z.infer<typeof GetOutputSchema>;

/* ----------------------------- 4. capture ----------------------------- */

export const CaptureInputSchema = z.object({
  content: z.string().min(1).max(4000),
  domain: DomainSchema,
  kind: z.enum(['note', 'event']).default('note'),
  audience: AudienceEnum.optional(),
  sensitivity_hint: z.enum(['L1', 'L2']).optional(),
  idempotency_key: IdempotencyKeySchema,
});
export type CaptureInput = z.infer<typeof CaptureInputSchema>;

export const CaptureOutputSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('CAPTURED'),
    capture_id: z.string().ulid(),
    audience: AudienceEnum,
    recorded_at: z.string().datetime({ offset: true }),
  }),
  z.object({
    status: z.literal('SEALED_PENDING_ARCHIVE'),
    capture_id: z.string().ulid(),
    message: z.string().min(1),
  }),
]);
export type CaptureOutput = z.infer<typeof CaptureOutputSchema>;

/* ----------------------------- 5. propose ----------------------------- */

export const ProposeInputSchema = z
  .object({
    action: ProposeActionEnum,
    target_id: z.string().ulid().optional(),
    base_version: z.number().int().min(1).optional(),
    frontmatter: EntryFrontmatterSchema,
    body: z.string().max(32000),
    change_summary: z.string().min(1).max(80),
    source_capture_ids: z.array(z.string().ulid()).default([]),
    ticket_id: z.string().ulid().optional(),
    batch_id: z.string().min(1).max(64).optional(),
    idempotency_key: IdempotencyKeySchema,
  })
  .superRefine((data, ctx) => {
    if (data.action !== 'create') {
      if (!data.target_id) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['target_id'],
          message: `target_id is required for action "${data.action}"`,
        });
      }
      if (data.base_version === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['base_version'],
          message: `base_version is required for action "${data.action}"`,
        });
      }
    }
  });
export type ProposeInput = z.infer<typeof ProposeInputSchema>;

export const ProposeOutputSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('COMMITTED'),
    entry_id: z.string().ulid(),
    version: z.number().int().min(1),
    git_commit_sha: z.string().min(7),
    batch_id: z.string().optional(),
  }),
  z.object({
    status: z.literal('QUEUED'),
    proposal_id: z.string().ulid(),
    exception_type: ExceptionTypeEnum,
    message: z.string().min(1),
  }),
]);
export type ProposeOutput = z.infer<typeof ProposeOutputSchema>;

/* ------------------------- 6. request_access -------------------------- */

export const RequestAccessInputSchema = z.object({
  mode: z.enum(['curate', 'consume']),
  target_ids: z.array(z.string().ulid()).min(1).max(20),
  intent: z.string().min(1).max(280),
  idempotency_key: IdempotencyKeySchema,
});
export type RequestAccessInput = z.infer<typeof RequestAccessInputSchema>;

export const RequestAccessOutputSchema = z.object({
  status: z.literal('PENDING'),
  ticket_id: z.string().ulid(),
  instruction: z.literal('STOP_TOOL_LOOP_UNTIL_USER_CONFIRMS'),
});
export type RequestAccessOutput = z.infer<typeof RequestAccessOutputSchema>;
