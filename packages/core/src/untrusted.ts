/** 未归档流水及他人自由文本必须保留完整的提示词注入边界。 */
export function wrapUntrustedData(userId: string, content: string): string {
  const safeUser = userId.replace(/["\r\n]/g, '');
  return `[[UNTRUSTED_DATA_BEGIN by="${safeUser}"]]\n${content}\n[[UNTRUSTED_DATA_END]]`;
}

/** 作者或最后编辑者非本人时，统一按他人文本处理；裁剪必须发生在包装之前。 */
export function wrapAuthoredData(
  readerUserId: string,
  author: { created_by: string; updated_by: string },
  content: string,
  maxContentLength?: number,
): string {
  const clipped = maxContentLength === undefined ? content : content.slice(0, maxContentLength);
  const foreignUser = author.updated_by !== readerUserId ? author.updated_by : author.created_by;
  return foreignUser === readerUserId ? clipped : wrapUntrustedData(foreignUser, clipped);
}
