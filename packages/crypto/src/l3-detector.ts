const CN_ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2] as const;
const CN_ID_CHECKS = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'] as const;

const SECRET_PATTERNS: ReadonlyArray<{ code: string; regex: RegExp }> = [
  { code: 'PRIVATE_KEY_BLOCK', regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/ },
  { code: 'AGE_SECRET_KEY', regex: /AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}/i },
  { code: 'ALIYUN_ACCESS_KEY', regex: /(?<![0-9A-Za-z])LTAI[A-Za-z0-9]{12,24}(?![0-9A-Za-z])/ },
  {
    code: 'API_BEARER_SECRET',
    regex: /(?<![0-9A-Za-z])(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{36}|fkb_live_[A-Za-z0-9]{32,})(?![0-9A-Za-z])/,
  },
  {
    code: 'TOTP_OTPAUTH_URI',
    regex: /\botpauth:\/\/(?:totp|hotp)\/[^\s"'<>]+/i,
  },
  {
    code: 'FKB_AUTH_SECRET',
    regex: /(?<![0-9A-Za-z])fkb_(?:act|rst|emg|rec|sess|dev|mfa|authkey)_[A-Za-z0-9_-]{16,}(?![0-9A-Za-z])/,
  },
];

// 主流卡组织 BIN：银联 62、Visa 4、Mastercard 51-55 / 2221-2720、Amex 34/37（15 位）、JCB 3528-3589
const MAJOR_CARD_BIN_REGEX =
  /^(?:62\d{14,17}|4\d{15}(?:\d{3})?|5[1-5]\d{14}|2(?:22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720)\d{12}|3[47]\d{13}|35(?:2[89]|[3-8]\d)\d{12,15})$/;

const NON_CARD_CONTEXT_REGEX = /订单|运单|快递|物流|单号|序列号|条码|型号|\bSN\b|\bNO\./i;
const FINANCIAL_ANTI_EXEMPT_REGEX = /银行卡|信用卡|借记卡|储蓄卡|卡号|银联|Visa|Mastercard|Amex|CVV|账单/i;

export function isValidCnResidentId(code: string): boolean {
  if (!/^[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]$/.test(code)) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    sum += Number(code[i]) * CN_ID_WEIGHTS[i]!;
  }
  return CN_ID_CHECKS[sum % 11] === code[17]!.toUpperCase();
}

export function isValidBankCardLuhn(digits: string): boolean {
  if (digits.length < 15 || digits.length > 19) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (shouldDouble) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

interface DigitToken {
  digits: string;
  start: number;
  end: number;
}

/**
 * 内存同步 L3 强特征硬拒检测器（INV-01）。
 * 必须在任何落盘、写库或输出日志之前同步执行。
 */
export function detectL3Violation(rawText: string): string | null {
  const text = rawText.normalize('NFKC');

  for (const { code, regex } of SECRET_PATTERNS) {
    if (regex.test(text)) return code;
  }

  for (const id of text.match(/(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/g) ?? []) {
    if (isValidCnResidentId(id)) return 'CN_RESIDENT_ID';
  }

  // 提取独立数字分段（排除十六进制哈希或 ULID 内部嵌入的数字）
  const digitRegex = /(?<![0-9A-Za-z])\d+(?![0-9A-Za-z])/g;
  const tokens: DigitToken[] = [];
  let match: RegExpExecArray | null;
  while ((match = digitRegex.exec(text)) !== null) {
    tokens.push({
      digits: match[0],
      start: match.index,
      end: match.index + match[0].length,
    });
  }

  // 在空格或短横线分隔的数字段上做滑动窗口拼接，防止前后无关数字吞并卡号
  for (let i = 0; i < tokens.length; i++) {
    let clean = '';
    for (let j = i; j < tokens.length; j++) {
      const tok = tokens[j]!;
      if (j > i) {
        const sep = text.slice(tokens[j - 1]!.end, tok.start);
        if (sep !== ' ' && sep !== '-') break;
      }
      clean += tok.digits;
      if (clean.length > 19) break;
      if (clean.length < 15) continue;

      if (!MAJOR_CARD_BIN_REGEX.test(clean) || !isValidBankCardLuhn(clean)) {
        continue;
      }

      const spanStart = tokens[i]!.start;
      const spanEnd = tok.end;
      const ctx = text.slice(Math.max(0, spanStart - 24), Math.min(text.length, spanEnd + 24));
      if (NON_CARD_CONTEXT_REGEX.test(ctx) && !FINANCIAL_ANTI_EXEMPT_REGEX.test(ctx)) {
        continue;
      }
      return 'BANK_CARD_PAN';
    }
  }

  return null;
}

const STRICT_ULID_REGEX = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const STRICT_HEX_DIGEST_REGEX = /^(?:[a-f0-9]{16}|[a-f0-9]{64})$/;
const STRUCTURED_ID_OR_DIGEST_KEYS = new Set([
  'id',
  'target_id',
  'supersedes_id',
  'merged_into_id',
  'merge_source_id',
  'replaces_proposal_id',
  'proposal_id',
  'ticket_id',
  'entry_id',
  'parent_goal_id',
  'project_id',
  'review_digest',
  'content_hash',
]);
const STRUCTURED_ID_ARRAY_KEYS = new Set([
  'ids',
  'proposal_ids',
  'ticket_ids',
  'target_ids',
  'source_capture_ids',
  'capture_ids',
  'attachments',
]);

function isStrictStructuredToken(value: string): boolean {
  return STRICT_ULID_REGEX.test(value) || STRICT_HEX_DIGEST_REGEX.test(value);
}

function scanPayloadValue(
  value: unknown,
  parentKey: string | null,
  visited: Set<unknown>,
  depth: number,
): string | null {
  if (depth > 32) return null;
  if (typeof value === 'string') {
    if (
      parentKey !== null &&
      (STRUCTURED_ID_OR_DIGEST_KEYS.has(parentKey) || STRUCTURED_ID_ARRAY_KEYS.has(parentKey)) &&
      isStrictStructuredToken(value)
    ) {
      return null;
    }
    return detectL3Violation(value);
  }
  if (!value || typeof value !== 'object') {
    return null;
  }
  if (visited.has(value)) return null;
  visited.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = scanPayloadValue(item, parentKey, visited, depth + 1);
      if (hit) return hit;
    }
    return null;
  }

  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const keyHit = detectL3Violation(k);
    if (keyHit) return keyHit;
    const valHit = scanPayloadValue(v, k, visited, depth + 1);
    if (valHit) return valHit;
  }
  return null;
}

/**
 * 递归同步检测任意原始载荷（字符串值、数组元素与对象键名）中的 L3 高危秘文（INV-01）。
 * 仅对严格匹配 ULID 或 16/64 位小写 hex 的结构化 ID/摘要字段豁免；
 * `totp`、`reason`、`intent`、`validation_scope`、`ext`、`idempotency_key`、`batch_id` 等一律检测。
 */
export function detectL3InPayload(rawValue: unknown): string | null {
  return scanPayloadValue(rawValue, null, new Set<unknown>(), 0);
}
