import { z } from 'zod';

const IdempotencyKeySchema = z.string().min(1).max(128);

/* --------------------- request_access: 3 actions ---------------------- */

export const RequestAccessActionEnum = z.enum(['request', 'approve', 'deny']);
export type RequestAccessAction = z.infer<typeof RequestAccessActionEnum>;

/** MCP 传输注册专用扁平 Schema：仅 idempotency_key 必填，totp 无正则，intent/reason 不前置短截断。 */
export const RequestAccessMcpInputSchema = z
  .object({
    action: RequestAccessActionEnum.optional(),
    mode: z.enum(['curate', 'consume']).optional(),
    target_ids: z.array(z.string().ulid()).min(1).max(20).optional(),
    intent: z.string().max(4000).optional(),
    ticket_ids: z.array(z.string().ulid()).min(1).max(20).optional(),
    totp: z.string().optional(),
    ttl_minutes: z.number().int().min(1).max(1440).optional(),
    max_reads: z.number().int().min(1).max(50).optional(),
    reason: z.string().max(4000).optional(),
    idempotency_key: IdempotencyKeySchema,
  })
  .passthrough();

export const RequestAccessInputSchema = z
  .object({
    action: RequestAccessActionEnum.default('request'),
    mode: z.enum(['curate', 'consume']).optional(),
    target_ids: z.array(z.string().ulid()).min(1).max(20).optional(),
    intent: z.string().min(1).max(280).optional(),
    ticket_ids: z.array(z.string().ulid()).min(1).max(20).optional(),
    totp: z.string().optional(),
    ttl_minutes: z.number().int().min(1).max(1440).optional(),
    max_reads: z.number().int().min(1).max(50).optional(),
    reason: z.string().trim().min(1).max(200).optional(),
    idempotency_key: IdempotencyKeySchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.action === 'request') {
      if (!data.mode) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['mode'], message: 'mode is required for action "request"' });
      }
      if (!data.target_ids || data.target_ids.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['target_ids'],
          message: 'target_ids is required for action "request"',
        });
      }
      if (!data.intent) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['intent'], message: 'intent is required for action "request"' });
      }
      if (
        data.ticket_ids !== undefined ||
        data.totp !== undefined ||
        data.ttl_minutes !== undefined ||
        data.max_reads !== undefined ||
        data.reason !== undefined
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['action'],
          message: 'approve/deny fields are not allowed for action "request"',
        });
      }
    } else if (data.action === 'approve') {
      if (!data.ticket_ids || data.ticket_ids.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ticket_ids'],
          message: 'ticket_ids is required for action "approve"',
        });
      } else if (new Set(data.ticket_ids).size !== data.ticket_ids.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ticket_ids'],
          message: 'ticket_ids must not contain duplicates',
        });
      }
      if (
        data.mode !== undefined ||
        data.target_ids !== undefined ||
        data.intent !== undefined ||
        data.reason !== undefined
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['action'],
          message: 'request/deny fields are not allowed for action "approve"',
        });
      }
    } else if (data.action === 'deny') {
      if (!data.ticket_ids || data.ticket_ids.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ticket_ids'],
          message: 'ticket_ids is required for action "deny"',
        });
      } else if (new Set(data.ticket_ids).size !== data.ticket_ids.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ticket_ids'],
          message: 'ticket_ids must not contain duplicates',
        });
      }
      if (
        data.mode !== undefined ||
        data.target_ids !== undefined ||
        data.intent !== undefined ||
        data.totp !== undefined ||
        data.ttl_minutes !== undefined ||
        data.max_reads !== undefined
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['action'],
          message: 'request/approve fields are not allowed for action "deny"',
        });
      }
    }
  });
export type RequestAccessInput = z.input<typeof RequestAccessInputSchema>;

export const RequestAccessPendingOutputSchema = z.object({
  status: z.literal('PENDING'),
  ticket_id: z.string().ulid(),
  instruction: z.literal('STOP_TOOL_LOOP_UNTIL_USER_CONFIRMS'),
});
export type RequestAccessPendingOutput = z.infer<typeof RequestAccessPendingOutputSchema>;

export const RequestAccessTicketsUpdatedOutputSchema = z.object({
  status: z.literal('TICKETS_UPDATED'),
  action: z.enum(['approve', 'deny']),
  tickets: z.array(
    z.object({
      ticket_id: z.string().ulid(),
      status: z.enum(['APPROVED', 'DENIED']),
      expires_at: z.string().datetime({ offset: true }).optional(),
      max_reads: z.number().int().min(1).optional(),
    }),
  ),
});
export type RequestAccessTicketsUpdatedOutput = z.infer<typeof RequestAccessTicketsUpdatedOutputSchema>;

export const RequestAccessOutputSchema = z.discriminatedUnion('status', [
  RequestAccessPendingOutputSchema,
  RequestAccessTicketsUpdatedOutputSchema,
]);
export type RequestAccessOutput = z.infer<typeof RequestAccessOutputSchema>;
