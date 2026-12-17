import { z } from 'zod';
import {
  AudienceEnum,
  EntryTypeEnum,
  ExceptionTypeEnum,
  ProposeActionEnum,
} from './entry.js';
import { EntryFrontmatterReadSchema, ProposalFrontmatterViewSchema } from './entry-views.js';

const DomainSchema = z.string().regex(/^[a-z0-9-]+$/);

export const ProposedActionEnum = z.enum([
  'create',
  'supersede',
  'freeze',
  'unfreeze',
  'deprecate',
  'merge_entity',
  'capture_fuse',
  'unknown',
]);
export type ProposedAction = z.infer<typeof ProposedActionEnum>;

export const MAX_APPROVAL_QUEUE_ITEMS = 20;
export const MAX_APPROVAL_QUEUE_CHARS = 3000;

export const TicketTargetSummarySchema = z.object({
  id: z.string().ulid(),
  stub_title: z.string(),
  type: EntryTypeEnum.nullable(),
  domain: DomainSchema.nullable(),
  audience: AudienceEnum.nullable(),
  deleted: z.boolean().optional(),
  private_masked: z.boolean().optional(),
});
export type TicketTargetSummary = z.infer<typeof TicketTargetSummarySchema>;

export const ApprovalQueueProposalFullSchema = z.object({
  proposal_id: z.string().ulid(),
  exception_type: ExceptionTypeEnum,
  proposed_action: ProposedActionEnum,
  is_l2: z.boolean(),
  is_l2_capture_fuse: z.boolean(),
  target_entry_id: z.string().ulid().nullable(),
  target_audience: AudienceEnum.nullable(),
  target_domain: DomainSchema.nullable(),
  proposer_user_id: z.string(),
  proposer_client_id: z.string(),
  old_summary_line: z.string().nullable(),
  new_summary_line: z.string(),
  created_at: z.string().datetime({ offset: true }),
});

export const ApprovalQueueProposalOmittedSchema = z.object({
  proposal_id: z.string().ulid(),
  summary_omitted: z.literal(true),
});

export const ApprovalQueueProposalItemSchema = z.union([
  ApprovalQueueProposalFullSchema,
  ApprovalQueueProposalOmittedSchema,
]);
export type ApprovalQueueProposalItem = z.infer<typeof ApprovalQueueProposalItemSchema>;

export const ApprovalQueueTicketFullSchema = z.object({
  ticket_id: z.string().ulid(),
  user_id: z.string(),
  client_id: z.string(),
  client_label: z.string(),
  mode: z.enum(['curate', 'consume']),
  intent: z.string(),
  target_count: z.number().int().min(0),
  targets_truncated: z.boolean(),
  target_entries: z.array(TicketTargetSummarySchema).max(5),
  created_at: z.string().datetime({ offset: true }),
});

export const ApprovalQueueTicketOmittedSchema = z.object({
  ticket_id: z.string().ulid(),
  summary_omitted: z.literal(true),
});

export const ApprovalQueueTicketItemSchema = z.union([
  ApprovalQueueTicketFullSchema,
  ApprovalQueueTicketOmittedSchema,
]);
export type ApprovalQueueTicketItem = z.infer<typeof ApprovalQueueTicketItemSchema>;

export const ApprovalQueueSchema = z
  .object({
    proposals: z.array(ApprovalQueueProposalItemSchema),
    tickets: z.array(ApprovalQueueTicketItemSchema),
    omitted_proposals: z.number().int().min(0),
    omitted_tickets: z.number().int().min(0),
    truncated: z.boolean(),
    next_cursor: z.string().min(1).max(2048).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.proposals.length + data.tickets.length > MAX_APPROVAL_QUEUE_ITEMS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `approval_queue total items cannot exceed ${MAX_APPROVAL_QUEUE_ITEMS}`,
      });
    }
    if (JSON.stringify(data).length > MAX_APPROVAL_QUEUE_CHARS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `approval_queue serialized JSON cannot exceed ${MAX_APPROVAL_QUEUE_CHARS} UTF-16 code units`,
      });
    }
  });
export type ApprovalQueue = z.infer<typeof ApprovalQueueSchema>;

/* --------------------- get: proposals & tickets ----------------------- */

export const GetProposalEntrySnapshotSchema = z.object({
  id: z.string().ulid(),
  version: z.number().int().min(1),
  frontmatter: EntryFrontmatterReadSchema,
  body: z.string().nullable(),
  locked_l2: z.boolean(),
});
export type GetProposalEntrySnapshot = z.infer<typeof GetProposalEntrySnapshotSchema>;

export const GetProposalFullFieldSchema = z.object({
  path: z.string().min(1),
  json: z.string(),
});
export type GetProposalFullField = z.infer<typeof GetProposalFullFieldSchema>;

export const GetProposalItemSchema = z.object({
  proposal_id: z.string().ulid(),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']),
  exception_type: ExceptionTypeEnum,
  proposed_action: ProposedActionEnum,
  is_l2: z.boolean(),
  locked_l2: z.boolean(),
  preview_complete: z.boolean(),
  truncated_fields: z.array(z.string()),
  full_fields: z.array(GetProposalFullFieldSchema).optional(),
  review_digest: z.string().regex(/^[a-f0-9]{16}$/).nullable(),
  proposer_user_id: z.string(),
  proposer_client_id: z.string(),
  target_entry_id: z.string().ulid().nullable(),
  target_audience: AudienceEnum.nullable(),
  target_domain: DomainSchema.nullable(),
  old_summary_line: z.string().nullable(),
  new_summary_line: z.string(),
  created_at: z.string().datetime({ offset: true }),
  resolved_at: z.string().datetime({ offset: true }).nullable(),
  proposed_change: z
    .object({
      action: ProposeActionEnum,
      target_id: z.string().ulid().optional(),
      base_version: z.number().int().min(1).optional(),
      merge_source_id: z.string().ulid().optional(),
      merge_source_version: z.number().int().min(1).optional(),
      frontmatter: ProposalFrontmatterViewSchema,
      body: z.string(),
      change_summary: z.string(),
      source_capture_ids: z.array(z.string().ulid()),
    })
    .nullable(),
  capture_payload: z
    .object({
      capture_id: z.string().ulid(),
      domain: DomainSchema,
      audience: AudienceEnum,
      kind: z.enum(['note', 'event']),
      content: z.string(),
      recorded_at: z.string().datetime({ offset: true }),
      occurred_at: z.string().datetime({ offset: true }).optional(),
    })
    .nullable(),
  merge_source: GetProposalEntrySnapshotSchema.optional(),
  current_target: GetProposalEntrySnapshotSchema.nullable(),
});
export type GetProposalItem = z.infer<typeof GetProposalItemSchema>;

export const GetTicketItemSchema = z.object({
  ticket_id: z.string().ulid(),
  user_id: z.string(),
  client_id: z.string(),
  client_label: z.string(),
  mode: z.enum(['curate', 'consume']),
  status: z.enum(['PENDING', 'APPROVED', 'DENIED', 'EXPIRED', 'CONSUMED']),
  intent: z.string(),
  max_reads: z.number().int().min(1),
  used_reads: z.number().int().min(0),
  created_at: z.string().datetime({ offset: true }),
  expires_at: z.string().datetime({ offset: true }).nullable(),
  target_entries: z.array(TicketTargetSummarySchema),
});
export type GetTicketItem = z.infer<typeof GetTicketItemSchema>;
