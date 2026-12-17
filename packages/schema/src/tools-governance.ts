import { z } from 'zod';
import {
  EntryFrontmatterBaseSchema,
  EntryFrontmatterSchema,
  ExceptionTypeEnum,
  ExecutionStatusEnum,
  ProposeActionEnum,
  RevisionRefSchema,
  ValidationScopeSchema,
} from './entry.js';

export * from './tools-governance-views.js';
export * from './tools-request-access.js';

const IdempotencyKeySchema = z.string().min(1).max(128);

/* --------------------- propose: 10 actions & MCP ---------------------- */

export const ProposeGovernanceActionEnum = z.enum([
  'withdraw',
  'approve_proposals',
  'reject_proposals',
  'update_decision_execution',
]);
export type ProposeGovernanceAction = z.infer<typeof ProposeGovernanceActionEnum>;

export const ProposeToolActionEnum = z.enum([
  ...ProposeActionEnum.options,
  ...ProposeGovernanceActionEnum.options,
]);
export type ProposeToolAction = z.infer<typeof ProposeToolActionEnum>;

export const ProposeContentInputSchema = z
  .object({
    action: ProposeActionEnum,
    target_id: z.string().ulid().optional(),
    base_version: z.number().int().min(1).optional(),
    merge_source_id: z.string().ulid().optional(),
    merge_source_version: z.number().int().min(1).optional(),
    replaces_proposal_id: z.string().ulid().optional(),
    frontmatter: EntryFrontmatterSchema,
    body: z.string().max(32000),
    change_summary: z.string().min(1).max(80),
    source_capture_ids: z.array(z.string().ulid()).default([]),
    ticket_id: z.string().ulid().optional(),
    batch_id: z.string().min(1).max(64).optional(),
    idempotency_key: IdempotencyKeySchema,
  })
  .superRefine((data, ctx) => {
    if (data.batch_id?.startsWith('approve-batch-')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['batch_id'],
        message: 'batch_id cannot use reserved approve-batch- prefix',
      });
    }
    if (data.frontmatter.merged_into_id !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['frontmatter', 'merged_into_id'],
        message: 'client cannot specify server-managed merged_into_id',
      });
    }
    if (data.frontmatter.stage === 'deleted' || data.frontmatter.stage === 'superseded') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['frontmatter', 'stage'],
        message: 'client cannot specify deleted or superseded stage',
      });
    }
    if (data.frontmatter.stage === 'deprecated' && data.action !== 'deprecate') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['frontmatter', 'stage'],
        message: 'stage "deprecated" is only permitted with action "deprecate"',
      });
    }
    if (data.frontmatter.stage === 'frozen' && data.action !== 'freeze') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['frontmatter', 'stage'],
        message: 'stage "frozen" is only permitted with action "freeze"',
      });
    }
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
    if (data.action === 'merge_entity') {
      if (data.frontmatter.type !== 'entity') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['frontmatter', 'type'],
          message: 'merge_entity requires frontmatter.type === "entity"',
        });
      }
      if (data.target_id && data.frontmatter.id !== data.target_id) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['frontmatter', 'id'],
          message: 'merge_entity requires frontmatter.id to match target_id',
        });
      }
      if (!data.merge_source_id) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['merge_source_id'],
          message: 'merge_source_id is required for merge_entity',
        });
      } else if (data.target_id && data.merge_source_id === data.target_id) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['merge_source_id'],
          message: 'merge_source_id must differ from target_id',
        });
      }
      if (data.merge_source_version === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['merge_source_version'],
          message: 'merge_source_version is required for merge_entity',
        });
      }
    } else {
      if (data.merge_source_id !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['merge_source_id'],
          message: 'merge_source_id is only allowed for merge_entity',
        });
      }
      if (data.merge_source_version !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['merge_source_version'],
          message: 'merge_source_version is only allowed for merge_entity',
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
    }
  });
export type ProposeContentInput = z.infer<typeof ProposeContentInputSchema>;

/** 向后兼容别名：保持既有调用点与测试零编译破坏。 */
export const ProposeInputSchema = ProposeContentInputSchema;
export type ProposeInput = ProposeContentInput;

export const ProposeWithdrawInputSchema = z
  .object({
    action: z.literal('withdraw'),
    proposal_ids: z.array(z.string().ulid()).min(1).max(20),
    idempotency_key: IdempotencyKeySchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    if (new Set(data.proposal_ids).size !== data.proposal_ids.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['proposal_ids'],
        message: 'proposal_ids must not contain duplicates',
      });
    }
  });
export type ProposeWithdrawInput = z.infer<typeof ProposeWithdrawInputSchema>;

export const ProposeApproveInputSchema = z
  .object({
    action: z.literal('approve_proposals'),
    approvals: z
      .array(
        z
          .object({
            proposal_id: z.string().ulid(),
            review_digest: z.string().regex(/^[a-f0-9]{16}$/),
          })
          .strict(),
      )
      .min(1)
      .max(20),
    totp: z.string().optional(),
    idempotency_key: IdempotencyKeySchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < data.approvals.length; i++) {
      const pid = data.approvals[i]!.proposal_id;
      if (seen.has(pid)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['approvals', i, 'proposal_id'],
          message: 'approvals must not contain duplicate proposal_id',
        });
      }
      seen.add(pid);
    }
  });
export type ProposeApproveInput = z.infer<typeof ProposeApproveInputSchema>;

export const ProposeRejectInputSchema = z
  .object({
    action: z.literal('reject_proposals'),
    proposal_ids: z.array(z.string().ulid()).min(1).max(20),
    reason: z.string().trim().min(1).max(200).optional(),
    idempotency_key: IdempotencyKeySchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    if (new Set(data.proposal_ids).size !== data.proposal_ids.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['proposal_ids'],
        message: 'proposal_ids must not contain duplicates',
      });
    }
  });
export type ProposeRejectInput = z.infer<typeof ProposeRejectInputSchema>;

export const ProposeDecisionExecInputSchema = z
  .object({
    action: z.literal('update_decision_execution'),
    target_id: z.string().ulid(),
    execution_status: ExecutionStatusEnum,
    implementation_evidence: z.array(RevisionRefSchema).max(20).optional(),
    validation_evidence: z.array(RevisionRefSchema).max(20).optional(),
    validation_scope: ValidationScopeSchema.optional(),
    idempotency_key: IdempotencyKeySchema,
  })
  .strict();
export type ProposeDecisionExecInput = z.infer<typeof ProposeDecisionExecInputSchema>;

/**
 * MCP 传输注册专用扁平 Schema（v1.8 §2.1 / §3.3）：
 * 顶层仅 action 与 idempotency_key 必填；totp 无正则无长度约束；
 * review_digest 为纯 string；reason/validation_scope 不做前置短截断，
 * 确保 L3 秘文与篡改摘要均能进入核心 Step 1/2 而非被 MCP SDK 提前拒为 -32602。
 */
export const ProposeMcpInputSchema = z
  .object({
    action: ProposeToolActionEnum,
    idempotency_key: IdempotencyKeySchema,
    target_id: z.string().ulid().optional(),
    base_version: z.number().int().min(1).optional(),
    merge_source_id: z.string().ulid().optional(),
    merge_source_version: z.number().int().min(1).optional(),
    replaces_proposal_id: z.string().ulid().optional(),
    frontmatter: EntryFrontmatterBaseSchema.passthrough().optional(),
    body: z.string().max(32000).optional(),
    change_summary: z.string().max(4000).optional(),
    source_capture_ids: z.array(z.string().ulid()).optional(),
    ticket_id: z.string().ulid().optional(),
    batch_id: z.string().max(4000).optional(),
    proposal_ids: z.array(z.string().ulid()).min(1).max(20).optional(),
    approvals: z
      .array(
        z
          .object({
            proposal_id: z.string().ulid(),
            review_digest: z.string(),
          })
          .passthrough(),
      )
      .min(1)
      .max(20)
      .optional(),
    totp: z.string().optional(),
    reason: z.string().max(4000).optional(),
    execution_status: ExecutionStatusEnum.optional(),
    implementation_evidence: z.array(RevisionRefSchema).max(20).optional(),
    validation_evidence: z.array(RevisionRefSchema).max(20).optional(),
    validation_scope: z
      .object({
        environment: z.string(),
        coverage: z.string(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const ProposeToolInputSchema = z.union([
  ProposeContentInputSchema,
  ProposeWithdrawInputSchema,
  ProposeApproveInputSchema,
  ProposeRejectInputSchema,
  ProposeDecisionExecInputSchema,
]);
export type ProposeToolInput = z.input<typeof ProposeToolInputSchema>;

export const ProposeCommittedOutputSchema = z.object({
  status: z.literal('COMMITTED'),
  entry_id: z.string().ulid(),
  version: z.number().int().min(1),
  git_commit_sha: z.string().min(7),
  batch_id: z.string().optional(),
  replaced_proposal_id: z.string().ulid().optional(),
});

export const ProposeQueuedOutputSchema = z.object({
  status: z.literal('QUEUED'),
  proposal_id: z.string().ulid(),
  exception_type: ExceptionTypeEnum,
  message: z.string().min(1),
  replaced_proposal_id: z.string().ulid().optional(),
});

export const ProposeContentOutputSchema = z.discriminatedUnion('status', [
  ProposeCommittedOutputSchema,
  ProposeQueuedOutputSchema,
]);
export type ProposeContentOutput = z.infer<typeof ProposeContentOutputSchema>;

export const ProposeApproveOutputSchema = z.object({
  status: z.literal('GOVERNANCE_APPLIED'),
  operation: z.literal('approve_proposals'),
  batch_id: z.string().min(1),
  rollback_proposal_ids: z.array(z.string().ulid()),
  results: z.array(
    z.object({
      proposal_id: z.string().ulid(),
      entry_id: z.string().ulid(),
      version: z.number().int().min(1),
      git_commit_sha: z.string().min(7),
      merged_source: z
        .object({
          id: z.string().ulid(),
          version: z.number().int().min(1),
        })
        .optional(),
    }),
  ),
});

export const ProposeRejectWithdrawOutputSchema = z.object({
  status: z.literal('GOVERNANCE_APPLIED'),
  operation: z.enum(['reject_proposals', 'withdraw']),
  proposal_ids: z.array(z.string().ulid()),
  resolved_at: z.string().datetime({ offset: true }),
});

export const ProposeDecisionExecOutputSchema = z.object({
  status: z.literal('GOVERNANCE_APPLIED'),
  operation: z.literal('update_decision_execution'),
  entry_id: z.string().ulid(),
  execution_status: ExecutionStatusEnum,
  status_updated_at: z.string().datetime({ offset: true }),
});

export const ProposeOutputSchema = z.union([
  ProposeCommittedOutputSchema,
  ProposeQueuedOutputSchema,
  ProposeApproveOutputSchema,
  ProposeRejectWithdrawOutputSchema,
  ProposeDecisionExecOutputSchema,
]);
export type ProposeOutput = z.infer<typeof ProposeOutputSchema>;
