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
import { rowToFrontmatter, rowToFrontmatterFromIndex } from './frontmatter-mapper.js';
import { computeCrossIdCutInfo } from './temporal.js';

export { rowToFrontmatter, rowToFrontmatterFromIndex };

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
  if (old.merged_into_id !== null) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      '已合并作废的源实体禁止再作为独立当前条目修改，请改在保留实体上操作',
    );
  }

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
  mergedSourceEntry?: { frontmatter: EntryFrontmatter; body: string };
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
  if (opts?.mergedSourceEntry) {
    entries.unshift(opts.mergedSourceEntry);
  } else if (replaces && prior) {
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
    change_summary:
      typeof (change as { change_summary?: unknown }).change_summary === 'string' &&
      (change as { change_summary: string }).change_summary.trim().length > 0
        ? (change as { change_summary: string }).change_summary
        : prop.new_summary_line.slice(0, 80),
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
