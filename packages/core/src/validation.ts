import { FkbError } from '@fkb/schema';

/** 统一校验 Zod schema，失败时抛出 ERR_INVALID_ARGUMENT */
export function parseSchemaOrThrow<T>(
  schema: {
    safeParse: (
      v: unknown,
    ) => { success: true; data: T } | { success: false; error: { issues: Array<{ message: string }> } };
  },
  raw: unknown,
  fallbackMessage = 'Invalid input payload',
): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      parsed.error.issues[0]?.message ?? fallbackMessage,
    );
  }
  return parsed.data;
}
