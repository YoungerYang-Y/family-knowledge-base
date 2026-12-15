import {
  EntryFrontmatterSchema,
  FkbError,
  ProposeInputSchema,
  type EntryFrontmatter,
  type ProposeInput,
} from '@fkb/schema';
import {
  publishArchive,
  type ArchiveStores,
  type CommitEntryOptions,
  type EntryMetaRow,
  type IndexDatabase,
  type ProposalQueueRow,
  type RepoExtraFile,
} from '@fkb/storage';
import { computeCrossIdCutInfo } from './temporal.js';

function parseJsonArrayFast<T>(raw: string | null | undefined): T[] {
  if (!raw || raw === '[]') return [];
  return JSON.parse(raw) as T[];
}

/**
 * Fast read-only deserializer for already-validated rows from `index.sqlite`.
 * Preserves the exact shape, defaults, and tag normalization of `EntryFrontmatterSchema.parse`
 * while avoiding per-row Zod re-validation overhead on retrieval hot paths.
 */
export function rowToFrontmatterFromIndex(row: EntryMetaRow): EntryFrontmatter {
  const srcRaw = JSON.parse(row.source_json) as {
    user_id: string;
    client_id: string;
    capture_ids?: string[];
    session_ref?: string;
  };
  const rawTags = parseJsonArrayFast<string>(row.tags_json);
  const normalizedTags =
    rawTags.length === 0
      ? []
      : Array.from(
          new Set(
            rawTags
              .map((t) => String(t).replace(/^#+/, '').trim().toLowerCase())
              .filter(Boolean),
          ),
        );
  const evidenceRaw = parseJsonArrayFast<NonNullable<EntryFrontmatter['evidence']>[number]>(
    row.evidence_json,
  );
  let ext: Record<string, unknown> | undefined;
  if (row.ext_json) {
    const parsedExt = JSON.parse(row.ext_json) as Record<string, unknown>;
    ext =
      row.sensitivity === 'L3_POINTER' && parsedExt['alert_days_before'] === undefined
        ? { ...parsedExt, alert_days_before: 180 }
        : parsedExt;
  }

  const fm: EntryFrontmatter = {
    id: row.id,
    version: row.version,
    ...(row.supersedes_id ? { supersedes_id: row.supersedes_id } : {}),
    stage: row.stage as EntryFrontmatter['stage'],
    sensitivity: row.sensitivity as EntryFrontmatter['sensitivity'],
    importance: row.importance as EntryFrontmatter['importance'],
    audience: row.audience as EntryFrontmatter['audience'],
    ...(row.owner_id ? { owner_id: row.owner_id } : {}),
    created_by: row.created_by,
    updated_by: row.updated_by,
    type: row.type as EntryFrontmatter['type'],
    ...(row.knowledge_kind
      ? { knowledge_kind: row.knowledge_kind as EntryFrontmatter['knowledge_kind'] }
      : {}),
    ...(row.speaker_id ? { speaker_id: row.speaker_id } : {}),
    is_calibration: row.is_calibration === 1,
    is_redline: row.is_redline === 1,
    ...(row.redline_l1_summary ? { redline_l1_summary: row.redline_l1_summary } : {}),
    domain: row.domain,
    scope: row.scope || 'global',
    recorded_at: row.recorded_at,
    ...(row.occurred_at ? { occurred_at: row.occurred_at } : {}),
    valid_from: row.valid_from,
    ...(row.valid_until ? { valid_until: row.valid_until } : {}),
    ...(row.deprecated_at ? { deprecated_at: row.deprecated_at } : {}),
    source: {
      user_id: srcRaw.user_id,
      client_id: srcRaw.client_id,
      capture_ids: Array.isArray(srcRaw.capture_ids) ? srcRaw.capture_ids : [],
      ...(srcRaw.session_ref !== undefined ? { session_ref: srcRaw.session_ref } : {}),
    },
    confidence: (row.confidence || 'verified') as EntryFrontmatter['confidence'],
    aliases: parseJsonArrayFast<string>(row.aliases_json),
    tags: normalizedTags,
    relations: parseJsonArrayFast<EntryFrontmatter['relations'][number]>(row.relations_json),
    ...(evidenceRaw.length > 0 ? { evidence: evidenceRaw } : {}),
    ...(row.derived_by ? { derived_by: row.derived_by } : {}),
    ...(row.derived_at ? { derived_at: row.derived_at } : {}),
    ...(row.origin_verified === 1 ? { origin_verified: true } : {}),
    attachments: parseJsonArrayFast<string>(row.attachments_json),
    stub_title: row.stub_title,
    ...(ext !== undefined ? { ext } : {}),
  };
  return fm;
}

export function rowToFrontmatter(row: EntryMetaRow): EntryFrontmatter {
  const evidenceRaw = JSON.parse(row.evidence_json || '[]') as EntryFrontmatter['evidence'];
  const raw = {
    id: row.id,
    version: row.version,
    supersedes_id: row.supersedes_id ?? undefined,
    stage: row.stage,
    sensitivity: row.sensitivity,
    importance: row.importance,
    audience: row.audience,
    owner_id: row.owner_id ?? undefined,
    created_by: row.created_by,
    updated_by: row.updated_by,
    type: row.type,
    knowledge_kind: row.knowledge_kind ?? undefined,
    speaker_id: row.speaker_id ?? undefined,
    is_calibration: row.is_calibration === 1,
    is_redline: row.is_redline === 1,
    redline_l1_summary: row.redline_l1_summary ?? undefined,
    domain: row.domain,
    scope: row.scope,
    recorded_at: row.recorded_at,
    occurred_at: row.occurred_at ?? undefined,
    valid_from: row.valid_from,
    valid_until: row.valid_until ?? undefined,
    deprecated_at: row.deprecated_at ?? undefined,
    source: JSON.parse(row.source_json),
    confidence: row.confidence,
    aliases: JSON.parse(row.aliases_json) as string[],
    tags: JSON.parse(row.tags_json || '[]') as string[],
    relations: JSON.parse(row.relations_json) as EntryFrontmatter['relations'],
    evidence: evidenceRaw && evidenceRaw.length > 0 ? evidenceRaw : undefined,
    derived_by: row.derived_by ?? undefined,
    derived_at: row.derived_at ?? undefined,
    origin_verified: row.origin_verified === 1 ? true : undefined,
    attachments: JSON.parse(row.attachments_json),
    stub_title: row.stub_title,
    ext: row.ext_json ? (JSON.parse(row.ext_json) as Record<string, unknown>) : undefined,
  };
  return EntryFrontmatterSchema.parse(raw);
}

function conflict(): never {
  throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', '归档目标或版本已变化，请重新读取并合并');
}

/** 自动归档与审批都在最终写入前重新确认实际变更的条目。 */
export function checkArchiveTarget(
  index: IndexDatabase,
  input: ProposeInput,
  nowMs: number = Date.now(),
): EntryMetaRow | null {
  const { action, frontmatter: fm, target_id: target, base_version: base } = input;
  if (action === 'create') {
    if (target || base !== undefined) throw new FkbError('ERR_INVALID_ARGUMENT', '创建不能指定旧条目');
    if (fm.supersedes_id !== undefined) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '创建不能直接声明 supersedes_id，请使用 action="supersede"');
    }
    if (index.getEntryMeta(fm.id)) conflict();
    return null;
  }
  const old = target && index.getEntryMeta(target);
  if (!old || base !== old.version || old.stage === 'deleted' || old.stage === 'superseded') conflict();

  // Check cross-ID successor boundary on old entry (v1.2 scheduled supersession)
  const crossCut = computeCrossIdCutInfo(index, old.id);
  if (Number.isFinite(crossCut.cutMs)) {
    if (nowMs >= crossCut.cutMs) {
      // Successor has taken effect -> predecessor is effectively superseded in write checks
      conflict();
    }
    if (fm.id !== target && crossCut.activeSuccessorIds.length > 0) {
      // Cannot double-schedule a second conflicting cross-ID successor while one is already pending
      conflict();
    }
  }

  const sameSpace =
    fm.audience === old.audience &&
    (fm.owner_id ?? null) === old.owner_id &&
    (fm.audience !== 'workspace' || fm.domain === old.domain);

  if (fm.id !== target) {
    if (action !== 'supersede' || (fm.supersedes_id && fm.supersedes_id !== target)) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '操作与目标 ID 不匹配');
    }
    if (!sameSpace) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '跨 ID 取代必须保持同一空间');
    }
    if (index.getEntryMeta(fm.id)) conflict();
  } else {
    if (fm.version <= old.version) conflict();
    if (!sameSpace) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '同一 ID 不可迁移到其他空间');
    }
    if (fm.supersedes_id !== undefined && fm.supersedes_id !== (old.supersedes_id ?? undefined)) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '同 ID 更新禁止修改或伪造 supersedes_id');
    }
    if (action === 'supersede' && Date.parse(fm.valid_from) > nowMs) {
      throw new FkbError(
        'ERR_INVALID_ARGUMENT',
        '将来生效的新版须使用同空间新 ID 排期，禁止用同 ID 提前覆盖',
      );
    }
  }
  return old;
}

export interface ApplyArchiveOptions {
  nowIso?: string;
  originVerified?: boolean;
  precomputedFrontmatter?: EntryFrontmatter;
  extraFiles?: RepoExtraFile[];
  afterIndexUpsert?: (sha: string) => void;
}

export function buildNextFrontmatter(
  input: ProposeInput,
  old: EntryMetaRow | null,
  opts: { nowIso: string; originVerified?: boolean },
): { next: EntryFrontmatter; prior?: EntryFrontmatter; replaces: boolean } {
  const { action, frontmatter: fm } = input;
  const prior = old ? rowToFrontmatter(old) : undefined;
  const replaces = Boolean(prior && prior.id !== fm.id);
  const captureIds = new Set([
    ...(prior && !replaces ? prior.source.capture_ids : []),
    ...fm.source.capture_ids,
    ...input.source_capture_ids,
  ]);
  const stage =
    action === 'deprecate'
      ? 'deprecated'
      : action === 'freeze'
        ? 'frozen'
        : action === 'unfreeze'
          ? 'archived'
          : fm.stage;
  const deprecatedAt =
    action === 'deprecate' ? opts.nowIso : !replaces && prior ? prior.deprecated_at : undefined;
  const originVerified =
    opts.originVerified === true
      ? true
      : !replaces && prior?.origin_verified
        ? true
        : fm.origin_verified;

  const next = EntryFrontmatterSchema.parse({
    ...fm,
    stage,
    ...(replaces && prior
      ? { supersedes_id: prior.id }
      : !replaces && prior
        ? { supersedes_id: prior.supersedes_id }
        : { supersedes_id: undefined }),
    ...(!replaces && prior ? { created_by: prior.created_by } : {}),
    ...(deprecatedAt ? { deprecated_at: deprecatedAt } : {}),
    ...(originVerified ? { origin_verified: true } : {}),
    source: { ...fm.source, capture_ids: [...captureIds] },
  });
  return { next, prior, replaces };
}

export function applyArchive(
  stores: ArchiveStores,
  input: ProposeInput,
  actor: CommitEntryOptions,
  finalize: (sha: string) => void,
  writeSealed?: () => string,
  opts?: ApplyArchiveOptions,
): string {
  const nowIso = opts?.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const old = checkArchiveTarget(stores.indexDb, input, nowMs);
  const { next, prior, replaces } = opts?.precomputedFrontmatter
    ? {
        next: opts.precomputedFrontmatter,
        prior: old ? rowToFrontmatter(old) : undefined,
        replaces: Boolean(old && old.id !== opts.precomputedFrontmatter.id),
      }
    : buildNextFrontmatter(input, old, {
        nowIso,
        originVerified: opts?.originVerified,
      });

  const entries = [{ frontmatter: next, body: input.body }];
  if (replaces && prior) {
    // Immediate or past cross-ID supersede flips predecessor to `superseded`;
    // future-scheduled cross-ID supersede keeps predecessor at `stage: 'archived'` (v1.2).
    if (Date.parse(next.valid_from) <= nowMs) {
      entries.unshift({ frontmatter: { ...prior, stage: 'superseded' }, body: old!.body_plain ?? '' });
    }
  }
  if (next.sensitivity === 'L2' && !writeSealed) {
    throw new FkbError('ERR_INVALID_ARGUMENT', '缺少密文载荷');
  }
  return publishArchive(
    stores,
    entries,
    actor,
    finalize,
    writeSealed,
    opts?.extraFiles ?? [],
    opts?.afterIndexUpsert,
  );
}

/** 兼容归档提案和由 capture 熔断生成的旧格式密文。 */
export function parseQueuedChange(prop: ProposalQueueRow, payload: Record<string, unknown>): ProposeInput {
  const change = payload.frontmatter
    ? payload
    : {
        action: 'create',
        body: payload.content,
        frontmatter: {
          id: payload.capture_id,
          version: 1,
          stage: 'archived',
          sensitivity: 'L2',
          importance: 'high',
          audience: payload.audience,
          owner_id: payload.owner_id,
          domain: payload.domain,
          type: 'fact',
          created_by: prop.proposer_user_id,
          updated_by: prop.proposer_user_id,
          recorded_at: payload.recorded_at,
          ...(payload.occurred_at ? { occurred_at: payload.occurred_at } : {}),
          valid_from: payload.recorded_at,
          source: {
            user_id: prop.proposer_user_id,
            client_id: prop.proposer_client_id,
            capture_ids: [payload.capture_id],
          },
          stub_title: prop.new_summary_line.slice(0, 100),
        },
      };
  const parsed = ProposeInputSchema.safeParse({
    ...change,
    change_summary: prop.new_summary_line.slice(0, 80),
    idempotency_key: prop.proposal_id,
  });
  if (!parsed.success) throw new FkbError('ERR_INVALID_ARGUMENT', '提案载荷无效');
  const input = parsed.data;
  if (
    (input.target_id ?? input.frontmatter.id) !== prop.target_entry_id ||
    (input.base_version ?? null) !== prop.base_version
  ) {
    conflict();
  }
  return input;
}
