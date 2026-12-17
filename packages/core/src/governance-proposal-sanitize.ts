import { createHash } from 'node:crypto';
import {
  SafeActorIdSchema,
  TodoPriorityEnum,
  TodoQuadrantEnum,
  TodoStatusEnum,
  type EntryFrontmatter,
  type GetProposalFullField,
  type ProposalFrontmatterView,
} from '@fkb/schema';
import type { ProposalQueueRow } from '@fkb/storage';
import { wrapUntrustedData } from './untrusted.js';

const IDENTIFIER_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ULID_REGEX = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const ISO_DATETIME_OFFSET_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const GOAL_HORIZONS = new Set(['short', 'mid', 'long']);
const GOAL_STATUSES = new Set(['draft', 'active', 'blocked', 'completed', 'dropped']);

const isValidIsoDatetimeWithOffset = (v: unknown): boolean =>
  typeof v === 'string' && ISO_DATETIME_OFFSET_REGEX.test(v) && Number.isFinite(Date.parse(v));

const isValidIsoDate = (v: unknown): boolean =>
  typeof v === 'string' && ISO_DATE_REGEX.test(v) && Number.isFinite(Date.parse(`${v}T00:00:00Z`));

const EXT_TOP_LEVEL_VALIDATORS: Record<string, (v: unknown) => boolean> = {
  horizon: (v) => typeof v === 'string' && GOAL_HORIZONS.has(v),
  status: (v) =>
    typeof v === 'string' && (TodoStatusEnum.safeParse(v).success || GOAL_STATUSES.has(v)),
  quadrant: (v) => TodoQuadrantEnum.safeParse(v).success,
  priority: (v) => TodoPriorityEnum.safeParse(v).success,
  parent_goal_id: (v) => typeof v === 'string' && ULID_REGEX.test(v),
  project_id: (v) => typeof v === 'string' && ULID_REGEX.test(v),
  assignee_id: (v) => SafeActorIdSchema.safeParse(v).success,
  review_at: isValidIsoDatetimeWithOffset,
  due_at: isValidIsoDatetimeWithOffset,
  scheduled_at: isValidIsoDatetimeWithOffset,
  completed_at: isValidIsoDatetimeWithOffset,
  expires_at: isValidIsoDate,
  alert_days_before: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 365,
};

function escapeJsonPointerSegment(seg: string): string {
  return seg.replace(/~/g, '~0').replace(/\//g, '~1');
}

function appendPointer(base: string, seg: string): string {
  return `${base}/${escapeJsonPointerSegment(seg)}`;
}

/** 计算待审提案 16 位十六进制防盲批摘要（v1.8 §2）。 */
export function computeProposalReviewDigest(
  proposalId: string,
  status: ProposalQueueRow['status'],
  baseVersion: number | null,
  rawPayloadUtf8: string,
): string {
  const payloadSha256 = createHash('sha256').update(rawPayloadUtf8, 'utf8').digest('hex');
  return createHash('sha256')
    .update(JSON.stringify([proposalId, status, baseVersion ?? null, payloadSha256]), 'utf8')
    .digest('hex')
    .slice(0, 16);
}

export interface SanitizeExtResult {
  sanitized: Record<string, unknown>;
  truncatedPaths: string[];
  needsFullField: boolean;
}

/**
 * 对未决提案 `frontmatter.ext` 执行最大深度 6 的递归防注入清洗（v1.8 §3.2）：
 * - 顶层 13 个真实结构化白名单键在值通过精确校验时保留原值；
 * - 其余字符串值与非标识符键名无条件 wrapUntrustedData（summary 模式超 280 字截断并记录指针）；
 * - 深度 >= 6 且仍为对象或数组时 fail-closed 序列化截断包裹，绝不原样透传。
 */
export function sanitizeProposalExt(
  rawExt: Record<string, unknown>,
  proposerUserId: string,
  view: 'summary' | 'full',
): SanitizeExtResult {
  const truncatedPaths: string[] = [];
  let needsFullField = false;
  const basePtr = '/proposed_change/frontmatter/ext';

  const walk = (node: unknown, depth: number, ptr: string): unknown => {
    if (node === null || typeof node === 'boolean' || typeof node === 'number') {
      return node;
    }
    if (typeof node === 'string') {
      if (view === 'summary' && node.length > 280) {
        truncatedPaths.push(ptr);
        return wrapUntrustedData(proposerUserId, node.slice(0, 280));
      }
      return wrapUntrustedData(proposerUserId, node);
    }
    if (typeof node !== 'object') {
      const asStr = String(node);
      if (view === 'summary' && asStr.length > 280) {
        truncatedPaths.push(ptr);
        return wrapUntrustedData(proposerUserId, asStr.slice(0, 280));
      }
      return wrapUntrustedData(proposerUserId, asStr);
    }

    // Fail-closed fold at depth >= 6 for any remaining object or array
    if (depth >= 6) {
      truncatedPaths.push(ptr);
      needsFullField = true;
      const serialized = JSON.stringify(node) ?? String(node);
      return wrapUntrustedData(proposerUserId, serialized.slice(0, 280));
    }

    if (Array.isArray(node)) {
      return node.map((item, idx) => walk(item, depth + 1, appendPointer(ptr, String(idx))));
    }

    const obj = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [rawKey, rawVal] of Object.entries(obj)) {
      const childPtr = appendPointer(ptr, rawKey);
      let outKey = rawKey;
      if (!IDENTIFIER_KEY_REGEX.test(rawKey)) {
        let keyText = rawKey;
        if (view === 'summary' && rawKey.length > 280) {
          keyText = rawKey.slice(0, 280);
          truncatedPaths.push(childPtr);
        }
        outKey = wrapUntrustedData(proposerUserId, keyText);
      }
      if (Object.prototype.hasOwnProperty.call(out, outKey)) {
        truncatedPaths.push(childPtr);
        needsFullField = true;
      }

      if (depth === 0 && IDENTIFIER_KEY_REGEX.test(rawKey) && EXT_TOP_LEVEL_VALIDATORS[rawKey]) {
        const validator = EXT_TOP_LEVEL_VALIDATORS[rawKey]!;
        if (validator(rawVal)) {
          out[outKey] = rawVal;
          continue;
        }
      }
      out[outKey] = walk(rawVal, depth + 1, childPtr);
    }
    return out;
  };

  const sanitized = walk(rawExt, 0, basePtr) as Record<string, unknown>;
  return { sanitized, truncatedPaths, needsFullField };
}

export function buildProposalFrontmatterView(
  rawFm: EntryFrontmatter,
  proposerUserId: string,
  view: 'summary' | 'full',
): {
  viewFm: ProposalFrontmatterView;
  truncatedFields: string[];
  fullFields: GetProposalFullField[];
} {
  const truncatedFields: string[] = [];
  const fullFields: GetProposalFullField[] = [];

  const wrapPlain = (val: string, ptr: string, maxSummaryLen?: number): string => {
    if (view === 'summary' && maxSummaryLen !== undefined && val.length > maxSummaryLen) {
      truncatedFields.push(ptr);
      return wrapUntrustedData(proposerUserId, val.slice(0, maxSummaryLen));
    }
    return wrapUntrustedData(proposerUserId, val);
  };

  const wrappedTags = rawFm.tags
    ? rawFm.tags.map((tag, idx) =>
        wrapPlain(tag, `/proposed_change/frontmatter/tags/${idx}`, 32),
      )
    : undefined;

  const wrappedAliases = (rawFm.aliases ?? []).map((alias, idx) =>
    wrapPlain(alias, `/proposed_change/frontmatter/aliases/${idx}`),
  );

  const wrappedSessionRef =
    rawFm.source.session_ref !== undefined
      ? wrapPlain(
          rawFm.source.session_ref,
          '/proposed_change/frontmatter/source/session_ref',
          200,
        )
      : undefined;

  let wrappedExt: Record<string, unknown> | undefined;
  if (rawFm.ext !== undefined) {
    const extRes = sanitizeProposalExt(rawFm.ext, proposerUserId, view);
    wrappedExt = extRes.sanitized;
    if (view === 'full' && extRes.needsFullField) {
      fullFields.push({
        path: '/proposed_change/frontmatter/ext',
        json: wrapUntrustedData(proposerUserId, JSON.stringify(rawFm.ext)),
      });
    } else {
      truncatedFields.push(...extRes.truncatedPaths);
    }
  }

  const viewFm: ProposalFrontmatterView = {
    ...rawFm,
    stub_title: wrapUntrustedData(proposerUserId, rawFm.stub_title),
    ...(rawFm.redline_l1_summary !== undefined
      ? { redline_l1_summary: wrapUntrustedData(proposerUserId, rawFm.redline_l1_summary) }
      : {}),
    scope: wrapUntrustedData(proposerUserId, rawFm.scope),
    source: {
      ...rawFm.source,
      ...(wrappedSessionRef !== undefined ? { session_ref: wrappedSessionRef } : {}),
    },
    aliases: wrappedAliases,
    ...(wrappedTags !== undefined ? { tags: wrappedTags } : {}),
    ...(wrappedExt !== undefined ? { ext: wrappedExt } : {}),
  };

  return { viewFm, truncatedFields, fullFields };
}
