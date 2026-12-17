import { z } from 'zod';
import {
  AudienceEnum,
  DecisionStateViewSchema,
  EntryTypeEnum,
  ExecutionStatusEnum,
  ImportanceEnum,
  ObservationStatusViewSchema,
  RevisionRefSchema,
  SensitivityEnum,
  TagSchema,
  ValidityStatusEnum,
} from './entry.js';
import { EntryFrontmatterReadSchema } from './entry-views.js';
import {
  ApprovalQueueSchema,
  GetProposalItemSchema,
  GetTicketItemSchema,
} from './tools-governance-views.js';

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

export const DomainPackRuleSchema = z.object({
  pack_id: z.string().regex(/^[a-z0-9-]+$/),
  domain: DomainSchema,
  question: z.string().min(1).max(160),
  purpose: z.string().min(1).max(200),
  filter: z.object({
    tags: z.array(TagSchema).max(5).optional(),
    types: z.array(EntryTypeEnum).max(EntryTypeEnum.options.length).optional(),
    importances: z.array(ImportanceEnum).max(3).optional(),
    include_pending_confirmations: z.boolean().default(true),
    max_items: z.number().int().min(1).max(30).default(15),
    max_chars: z.number().int().min(200).max(8000).default(2400),
  }),
});
export type DomainPackRule = z.infer<typeof DomainPackRuleSchema>;

export const QuestionPackItemSchema = z.object({
  category: z.enum(['decision', 'constraint', 'pending_confirmation']),
  id: z.string().ulid(),
  version: z.number().int().min(1).optional(),
  revision: RevisionRefSchema.optional(),
  stub_title: z.string(),
  summary: z.string(),
  visible_source_ids: z.array(z.string().ulid()).default([]),
  confirmed: z.boolean().optional(),
  execution_status: ExecutionStatusEnum.optional(),
});
export type QuestionPackItem = z.infer<typeof QuestionPackItemSchema>;

export const QuestionPackOutputSchema = z.object({
  pack_id: z.string().regex(/^[a-z0-9-]+$/),
  domain: DomainSchema,
  question: z.string(),
  purpose: z.string(),
  generated_at: z.string().datetime({ offset: true }),
  truncated: z.boolean().default(false),
  items: z.array(QuestionPackItemSchema),
});
export type QuestionPackOutput = z.infer<typeof QuestionPackOutputSchema>;

export const ContextInputSchema = z.object({
  domain: DomainSchema.optional(),
  include_domain_pack: z.boolean().default(false),
  pack_id: z.string().regex(/^[a-z0-9-]+$/).optional(),
  include_approval_queue: z.boolean().default(false),
  approval_cursor: z.string().min(1).max(2048).optional(),
});
export type ContextInput = z.input<typeof ContextInputSchema>;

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
  question_pack: QuestionPackOutputSchema.optional(),
  approval_queue: ApprovalQueueSchema.optional(),
  steward_summary: z
    .object({
      unconsolidated_l1_count: z.number().int().min(0).optional(),
      pending_l2_stub_ids: z.array(z.string().ulid()).optional(),
      review_observation_ids: z.array(z.string().ulid()).optional(),
      pending_proposal_count: z.number().int().min(0).optional(),
      pending_l2_proposal_count: z.number().int().min(0).optional(),
      pending_ticket_count: z.number().int().min(0).optional(),
    })
    .optional(),
  // 被预算排除的条目数；红线有遗漏时，调用方不得将热地图视为完整红线集合。
  truncation: z.object({
    entities_directory: z.number().int().min(0),
    calibrations: z.number().int().min(0),
    redlines: z.number().int().min(0),
    active_focus: z.number().int().min(0),
    pending_l2_stub_ids: z.number().int().min(0),
    review_observation_ids: z.number().int().min(0).optional(),
    steward_summary_omitted: z.boolean().optional(),
  }).optional(),
}).superRefine((data, ctx) => {
  const {
    domain_pack: _domainPack,
    question_pack: _questionPack,
    approval_queue: _approvalQueue,
    ...heatMap
  } = data;
  if (JSON.stringify(heatMap).length > 1500) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '热地图序列化JSON不得超过1500个UTF-16代码单元（域包单独计量）' });
  }
});
export type ContextOutput = z.infer<typeof ContextOutputSchema>;

/* ----------------------------- 2. search ------------------------------ */
export * from './tools-search.js';

/* ------------------------------- 3. get ------------------------------- */

export const GetInputSchema = z
  .object({
    ids: z.array(z.string().ulid()).min(1).max(10).optional(),
    proposal_ids: z.array(z.string().ulid()).min(1).max(10).optional(),
    ticket_ids: z.array(z.string().ulid()).min(1).max(10).optional(),
    ticket_id: z.string().ulid().optional(),
    revisions: z.array(RevisionRefSchema).min(1).max(10).optional(),
    // 偏移仅针对每个实体当次可见的、按 ID 升序排列的切片。
    slice_offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    proposal_view: z.enum(['summary', 'full']).optional(),
  })
  .superRefine((data, ctx) => {
    const hasIds = (data.ids?.length ?? 0) > 0;
    const hasProposals = (data.proposal_ids?.length ?? 0) > 0;
    const hasTickets = (data.ticket_ids?.length ?? 0) > 0;
    if (!hasIds && !hasProposals && !hasTickets) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ids'],
        message: 'At least one of ids, proposal_ids, or ticket_ids must be provided',
      });
    }
    if (data.ticket_id !== undefined && !hasIds) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ticket_id'],
        message: 'ticket_id requires ids',
      });
    }
    if (data.slice_offset !== undefined && !hasIds) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['slice_offset'],
        message: 'slice_offset requires ids',
      });
    }
    if (data.proposal_view !== undefined && !hasProposals) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['proposal_view'],
        message: 'proposal_view requires proposal_ids',
      });
    }
    if (data.proposal_view === 'full') {
      const uniqueProposalCount = new Set(data.proposal_ids ?? []).size;
      if (uniqueProposalCount !== 1 || hasIds || hasTickets) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['proposal_view'],
          message: 'proposal_view "full" only supports a single proposal_id without ids or ticket_ids',
        });
      }
    }
    if (data.revisions !== undefined) {
      if (!hasIds) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ids'],
          message: 'revisions requires ids',
        });
      }
      if (data.ticket_id !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ticket_id'],
          message: 'revisions cannot be combined with ticket_id',
        });
      }
      if (hasProposals || hasTickets || data.proposal_view !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['revisions'],
          message: 'revisions cannot be combined with proposal_ids, ticket_ids, or proposal_view',
        });
      }
      if (data.ids) {
        if (data.revisions.length !== data.ids.length) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['revisions'],
            message: 'revisions must match ids length 1-to-1',
          });
        }
        if (new Set(data.ids).size !== data.ids.length) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['ids'],
            message: 'ids must not contain duplicates when revisions is provided',
          });
        }
        data.revisions.forEach((rev, idx) => {
          if (data.ids![idx] !== rev.entry_id) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['revisions', idx, 'entry_id'],
              message: 'revisions[i].entry_id must equal ids[i]',
            });
          }
        });
      }
    } else {
      const totalUnique =
        new Set(data.ids ?? []).size +
        new Set(data.proposal_ids ?? []).size +
        new Set(data.ticket_ids ?? []).size;
      if (totalUnique > 10) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ids'],
          message: 'combined deduplicated count of ids, proposal_ids, and ticket_ids cannot exceed 10',
        });
      }
    }
  });
export type GetInput = z.infer<typeof GetInputSchema>;

export const MAX_SLICE_ENTRIES = 8;
export const MAX_SLICE_CHARS = 4000;

export const GetEntryItemSchema = z.object({
  id: z.string().ulid(),
  revision: RevisionRefSchema.optional(),
  validity: ValidityStatusEnum.optional(),
  superseded_by_id: z.string().ulid().optional(),
  frontmatter: EntryFrontmatterReadSchema,
  body: z.string().nullable(),
  locked_l2: z.boolean().default(false),
  decision_state: DecisionStateViewSchema.optional(),
  observation_status: ObservationStatusViewSchema.optional(),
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
        // 正文未内联时可用本条 ID 再调用 get；L2 仍需合法票据。
        body_truncated: z.literal(true).optional(),
      }),
    )
    .max(MAX_SLICE_ENTRIES)
    .superRefine((entries, ctx) => {
      if (JSON.stringify(entries).length > MAX_SLICE_CHARS) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `实体切片序列化JSON不得超过${MAX_SLICE_CHARS}个UTF-16代码单元` });
      }
    })
    .optional(),
  slice_page: z.object({
    offset: z.number().int().min(0),
    total_visible: z.number().int().min(0),
    returned_count: z.number().int().min(0).max(MAX_SLICE_ENTRIES),
    truncated: z.boolean(),
    has_more: z.boolean(),
    next_offset: z.number().int().min(0).optional(),
  }).optional(),
});

export const GetOutputSchema = z.object({
  items: z.array(GetEntryItemSchema),
  missing_ids: z.array(z.string().ulid()).default([]),
  proposals: z.array(GetProposalItemSchema).optional(),
  missing_proposal_ids: z.array(z.string().ulid()).default([]),
  tickets: z.array(GetTicketItemSchema).optional(),
  missing_ticket_ids: z.array(z.string().ulid()).default([]),
});
export type GetOutput = z.infer<typeof GetOutputSchema>;

/* ----------------------------- 4. capture ----------------------------- */

export const CaptureInputSchema = z.object({
  content: z.string().min(1).max(4000),
  domain: DomainSchema,
  kind: z.enum(['note', 'event']).default('note'),
  audience: AudienceEnum.optional(),
  sensitivity_hint: z.enum(['L1', 'L2']).optional(),
  occurred_at: z.string().datetime({ offset: true }).optional(),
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

/* ------------------- 5. propose & 6. request_access ------------------- */
export * from './tools-governance.js';
