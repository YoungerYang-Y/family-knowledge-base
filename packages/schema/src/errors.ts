import { z } from 'zod';

export const FkbErrorCodeEnum = z.enum([
  'ERR_L3_RAW_FORBIDDEN',
  'ERR_L2_TICKET_REQUIRED',
  'ERR_VAULT_LOCKED',
  'ERR_TICKET_SCOPE_VIOLATION',
  'ERR_OPTIMISTIC_LOCK_CONFLICT',
  'ERR_SPACE_FORBIDDEN',
  'ERR_NOT_FOUND',
  'ERR_INVALID_ARGUMENT',
  'ERR_QUOTA_EXCEEDED',
  'ERR_IDEMPOTENCY_CONFLICT',
  'ERR_UNAUTHORIZED',
  'ERR_MFA_REQUIRED',
  'ERR_MFA_INVALID',
  'ERR_MFA_RATE_LIMITED',
  'ERR_STORAGE_FAILURE',
]);
export type FkbErrorCode = z.infer<typeof FkbErrorCodeEnum>;

export const FkbErrorPayloadSchema = z.object({
  code: FkbErrorCodeEnum,
  message: z.string().min(1),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type FkbErrorPayload = z.infer<typeof FkbErrorPayloadSchema>;

export class FkbError extends Error {
  public readonly code: FkbErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(code: FkbErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'FkbError';
    this.code = code;
    this.details = details;
  }

  toPayload(): FkbErrorPayload {
    return this.details
      ? { code: this.code, message: this.message, details: this.details }
      : { code: this.code, message: this.message };
  }
}
