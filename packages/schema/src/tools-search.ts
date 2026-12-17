import { z } from 'zod';
import {
  AudienceEnum,
  DecisionStateViewSchema,
  EntryTypeEnum,
  KnowledgeKindEnum,
  ObservationStatusViewSchema,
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

const DomainSchema = z.string().regex(/^[a-z0-9-]+$/);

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
