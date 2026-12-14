/**
 * Wraps untrusted content (unarchived captures or non-self free text)
 * with explicit prompt-injection boundary markers.
 */
export function wrapUntrustedData(userId: string, content: string): string {
  const safeUser = userId.replace(/["\r\n]/g, '');
  return `[[UNTRUSTED_DATA_BEGIN by="${safeUser}"]]\n${content}\n[[UNTRUSTED_DATA_END]]`;
}
