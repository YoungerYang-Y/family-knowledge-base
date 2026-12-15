import { detectL3Violation } from '@fkb/crypto';
import { FkbError } from '@fkb/schema';
import type { CasAttachmentStore, CasStoreResult } from '@fkb/storage';

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MB
export const MAX_ATTACHMENT_MULTIPART_BYTES = MAX_ATTACHMENT_BYTES + 256 * 1024; // 20 MB + multipart boundary overhead

/**
 * 流式读取并校验 multipart 附件请求体上限，防止超大请求在进入 20MB 业务校验前撑爆 2C2G 堆内存。
 */
export async function parseBoundedAttachmentUpload(
  rawRequest: Request,
  maxMultipartBytes = MAX_ATTACHMENT_MULTIPART_BYTES,
): Promise<AttachmentUploadInput> {
  const rawContentLength = rawRequest.headers.get('content-length');
  if (rawContentLength !== null) {
    const parsedLength = Number(rawContentLength.trim());
    if (Number.isFinite(parsedLength) && parsedLength > maxMultipartBytes) {
      await rawRequest.body?.cancel().catch(() => {});
      throw new FkbError('ERR_INVALID_ARGUMENT', 'Attachment exceeds 20MB limit', { tooLarge: true });
    }
  }

  if (!rawRequest.body) {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'Missing multipart field "file"');
  }

  const reader = rawRequest.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxMultipartBytes) {
        await reader.cancel().catch(() => {});
        throw new FkbError('ERR_INVALID_ARGUMENT', 'Attachment exceeds 20MB limit', { tooLarge: true });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bodyBuf = Buffer.concat(chunks, totalBytes);
  const contentType = rawRequest.headers.get('content-type');
  const form = await new Response(bodyBuf, {
    headers: contentType ? { 'content-type': contentType } : {},
  }).formData();
  const file = form.get('file');
  if (!(file instanceof File)) {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'Missing multipart field "file"');
  }
  return {
    filename: file.name,
    mimeType: file.type || 'application/octet-stream',
    content: Buffer.from(await file.arrayBuffer()),
  };
}

const ALLOWED_MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
};

function matchesMagicBytes(mime: string, buf: Buffer): boolean {
  switch (mime) {
    case 'image/png':
      return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    case 'image/jpeg':
      return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case 'image/webp':
      return (
        buf.length >= 12 &&
        buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buf.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    case 'application/pdf':
      return buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-';
    default:
      return true;
  }
}

const FORBIDDEN_FILENAME_KEYWORDS =
  /身份证|护照|户口本|驾照|银行卡|信用卡|私钥|助记词|病历|化验单|id[_-]?card|passport|private[_-]?key|seed[_-]?phrase/i;

export interface AttachmentUploadInput {
  filename: string;
  mimeType: string;
  content: Buffer;
}

/**
 * Validates and stores an uploaded attachment in CAS with strict L3 hard-blocking (INV-01).
 * Rejects executables/HTML/oversized files and scans filename + text/PDF content before touching disk.
 */
export function ingestAttachment(
  casStore: CasAttachmentStore,
  input: AttachmentUploadInput,
): CasStoreResult {
  if (input.content.length === 0) {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'Attachment file is empty');
  }
  if (input.content.length > MAX_ATTACHMENT_BYTES) {
    throw new FkbError('ERR_INVALID_ARGUMENT', 'Attachment exceeds 20MB limit');
  }

  const normalizedMime = input.mimeType.split(';')[0]!.trim().toLowerCase();
  const ext = ALLOWED_MIME_TO_EXT[normalizedMime];
  if (!ext) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      `Unsupported or forbidden attachment MIME type: "${normalizedMime}"`,
    );
  }
  if (!matchesMagicBytes(normalizedMime, input.content)) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      `File content signature does not match declared MIME type "${normalizedMime}"`,
    );
  }

  // INV-01: Scan filename for L3 patterns & sensitive document keywords
  const filenameL3 = detectL3Violation(input.filename);
  if (filenameL3 || FORBIDDEN_FILENAME_KEYWORDS.test(input.filename)) {
    throw new FkbError(
      'ERR_L3_RAW_FORBIDDEN',
      'Attachment filename indicates forbidden L3 high-risk document/secret',
      { rule: filenameL3 ?? 'SENSITIVE_DOCUMENT_FILENAME' },
    );
  }

  // INV-01: Scan UTF-8 / Latin1 text stream for L3 raw secrets in text/markdown/PDF payloads
  if (normalizedMime.startsWith('text/') || normalizedMime === 'application/pdf') {
    const textSample = input.content.toString('utf8');
    const contentL3 = detectL3Violation(textSample);
    if (contentL3) {
      throw new FkbError(
        'ERR_L3_RAW_FORBIDDEN',
        `Attachment content triggered L3 hard-block (${contentL3})`,
        { rule: contentL3 },
      );
    }
  }

  return casStore.put(input.content, ext);
}
