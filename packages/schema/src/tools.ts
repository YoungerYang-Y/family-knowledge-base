import { z } from 'zod';
import {
  AudienceEnum,
  DecisionStateViewSchema,
  EntryFrontmatterReadSchema,
  EntryFrontmatterSchema,
  EntryTypeEnum,
  ExceptionTypeEnum,
  ExecutionStatusEnum,
  ImportanceEnum,
  KnowledgeKindEnum,
  ObservationStatusViewSchema,
  ProposeActionEnum,
  RevisionRefSchema,
  SafeActorIdSchema,
  SensitivityEnum,
  StageEnum,
  TagSchema,
  TodoPriorityEnum,
  TodoQuadrantEnum,
  TodoStatusEnum,
  ValidityStatusEnum,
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
  question_pack: QuestionPackOutputSchema.optional(),
  steward_summary: z
    .object({
      unconsolidated_l1_count: z.number().int().min(0),
      pending_l2_stub_ids: z.array(z.string().ulid()),
      review_observation_ids: z.array(z.string().ulid()).optional(),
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
  }).optional(),
}).superRefine((data, ctx) => {
  const { domain_pack: _domainPack, question_pack: _questionPack, ...heatMap } = data;
  if (JSON.stringify(heatMap).length > 1500) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: '热地图序列化JSON不得超过1500个UTF-16代码单元（域包单独计量）' });
  }
});
export type ContextOutput = z.infer<typeof ContextOutputSchema>;

/* ----------------------------- 2. search ------------------------------ */

export const MatchedByChannelEnum = z.enum([
  'fts_bm25',
  'alias_exact',
  'tag_exact',
  'filter_scan',
  'predecessor_guidance',
  'observation_fallback',
  'entity_one_hop',
  'recent_capture',
  'session_echo',
]);
export type MatchedByChannel = z.infer<typeof MatchedByChannelEnum>;

export const SearchItemTraceSchema = z.object({
  matched_by: z.array(MatchedByChannelEnum).min(1),
  fts_rank: z.number().nullable(),
  base_score: z.number(),
  alias_bonus: z.number(),
  hop_bonus: z.number().default(0),
  stage_decay: z.number(),
  final_score: z.number(),
});
export type SearchItemTrace = z.infer<typeof SearchItemTraceSchema>;

export const SearchTraceSummarySchema = z.object({
  as_of: z.string().datetime({ offset: true }),
  returned_count: z.number().int().min(0),
  total_visible_candidates: z.number().int().min(0),
  limit: z.number().int().min(1),
  truncated: z.boolean(),
  truncation_reason: z.enum(['none', 'limit_reached']),
});
export type SearchTraceSummary = z.infer<typeof SearchTraceSummarySchema>;

export const TodoMetaViewSchema = z.object({
  status: TodoStatusEnum,
  quadrant: TodoQuadrantEnum,
  priority: TodoPriorityEnum,
  project_id: z.string().ulid().optional(),
  assignee_id: SafeActorIdSchema.optional(),
  due_at: z.string().datetime({ offset: true }).optional(),
  scheduled_at: z.string().datetime({ offset: true }).optional(),
  completed_at: z.string().datetime({ offset: true }).optional(),
  is_blocked: z.boolean(),
});
export type TodoMetaView = z.infer<typeof TodoMetaViewSchema>;

export const SearchInputSchema = z
  .object({
    query: z.string().max(500),
    domain: DomainSchema.optional(),
    tag: TagSchema.optional(),
    types: z.array(EntryTypeEnum).max(EntryTypeEnum.options.length).optional(),
    todo_statuses: z
      .array(TodoStatusEnum)
      .min(1)
      .max(TodoStatusEnum.options.length)
      .transform((arr) => Array.from(new Set(arr)))
      .optional(),
    todo_quadrants: z
      .array(TodoQuadrantEnum)
      .min(1)
      .max(TodoQuadrantEnum.options.length)
      .transform((arr) => Array.from(new Set(arr)))
      .optional(),
    project_id: z.string().ulid().optional(),
    without_project: z.boolean().optional(),
    assignee_id: SafeActorIdSchema.optional(),
    unassigned: z.boolean().optional(),
    due_after: z.string().datetime({ offset: true }).optional(),
    due_before: z.string().datetime({ offset: true }).optional(),
    include_recent_captures: z.boolean().default(false),
    unconsolidated_only: z.boolean().default(false),
    limit: z.number().int().min(1).max(20).default(10),
    as_of: z.string().datetime({ offset: true }).optional(),
    include_history: z.boolean().default(false),
    occurred_after: z.string().datetime({ offset: true }).optional(),
    occurred_before: z.string().datetime({ offset: true }).optional(),
    trace: z.boolean().default(false),
  })
  .superRefine((data, ctx) => {
    if (
      data.occurred_after !== undefined &&
      data.occurred_before !== undefined &&
      !(Date.parse(data.occurred_before) > Date.parse(data.occurred_after))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['occurred_before'],
        message: 'occurred_before must be strictly after occurred_after',
      });
    }
    if (data.project_id !== undefined && data.without_project === true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['without_project'],
        message: 'project_id and without_project are mutually exclusive',
      });
    }
    if (data.assignee_id !== undefined && data.unassigned === true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['unassigned'],
        message: 'assignee_id and unassigned are mutually exclusive',
      });
    }
    if (
      data.due_after !== undefined &&
      data.due_before !== undefined &&
      !(Date.parse(data.due_before) > Date.parse(data.due_after))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['due_before'],
        message: 'due_before must be strictly after due_after',
      });
    }
    const hasTodoSpecificFilter = Boolean(
      data.todo_statuses?.length ||
        data.todo_quadrants?.length ||
        data.project_id !== undefined ||
        data.without_project === true ||
        data.assignee_id !== undefined ||
        data.unassigned === true ||
        data.due_after !== undefined ||
        data.due_before !== undefined,
    );
    const isTodoOnlyTypes = Boolean(
      data.types && data.types.length === 1 && data.types[0] === 'todo',
    );
    if (hasTodoSpecificFilter && data.types && !data.types.includes('todo')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['types'],
        message: 'todo filters cannot be combined with types excluding "todo"',
      });
    }
    if ((hasTodoSpecificFilter || isTodoOnlyTypes) && data.unconsolidated_only) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['unconsolidated_only'],
        message: 'todo-scoped search cannot be combined with unconsolidated_only=true',
      });
    }
  });
export type SearchInput = z.input<typeof SearchInputSchema>;

export const SearchResultItemSchema = z.object({
  id: z.string().ulid(),
  source_kind: z.enum(['archived', 'capture', 'session_echo']),
  version: z.number().int().min(1).optional(),
  stage: StageEnum.optional(),
  validity: ValidityStatusEnum.optional(),
  revision: RevisionRefSchema.optional(),
  superseded_by_id: z.string().ulid().optional(),
  sensitivity: SensitivityEnum,
  audience: AudienceEnum,
  domain: DomainSchema,
  type: EntryTypeEnum.optional(),
  knowledge_kind: KnowledgeKindEnum.optional(),
  speaker_id: z.string().optional(),
  occurred_at: z.string().datetime({ offset: true }).optional(),
  stub_title: z.string(),
  snippet: z.string(),
  score: z.number(),
  locked_l2: z.boolean().default(false),
  tags: z.array(z.string()).default([]),
  related_entity_ids: z.array(z.string().ulid()).default([]),
  decision_state: DecisionStateViewSchema.optional(),
  observation_status: ObservationStatusViewSchema.optional(),
  todo_meta: TodoMetaViewSchema.optional(),
  trace: SearchItemTraceSchema.optional(),
});

export const SearchOutputSchema = z.object({
  results: z.array(SearchResultItemSchema),
  total: z.number().int().min(0),
  trace_summary: SearchTraceSummarySchema.optional(),
});
export type SearchOutput = z.infer<typeof SearchOutputSchema>;

/* ------------------------------- 3. get ------------------------------- */

export const GetInputSchema = z
  .object({
    ids: z.array(z.string().ulid()).min(1).max(10),
    ticket_id: z.string().ulid().optional(),
    revisions: z.array(RevisionRefSchema).min(1).max(10).optional(),
    // 偏移仅针对每个实体当次可见的、按 ID 升序排列的切片。
    slice_offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.revisions !== undefined) {
      if (data.ticket_id !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ticket_id'],
          message: 'revisions cannot be combined with ticket_id',
        });
      }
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
        if (data.ids[idx] !== rev.entry_id) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['revisions', idx, 'entry_id'],
            message: 'revisions[i].entry_id must equal ids[i]',
          });
        }
      });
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
    if (data.frontmatter.type === 'todo') {
      if (data.frontmatter.ext === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['frontmatter', 'ext'],
          message: 'ext is required for todo proposals',
        });
      }
      if (data.action === 'merge_entity') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['action'],
          message: 'todo entries do not support merge_entity',
        });
      }
      if (data.frontmatter.stage === 'deleted' || data.frontmatter.stage === 'superseded') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['frontmatter', 'stage'],
          message: 'client cannot specify deleted or superseded stage for todo entries',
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
