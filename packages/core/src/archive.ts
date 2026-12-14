import { EntryFrontmatterSchema, FkbError, ProposeInputSchema, type EntryFrontmatter, type ProposeInput } from '@fkb/schema';
import { publishArchive, type ArchiveStores, type EntryMetaRow, type IndexDatabase, type CommitEntryOptions, type ProposalQueueRow } from '@fkb/storage';

export function rowToFrontmatter(row: EntryMetaRow): EntryFrontmatter {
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
    is_calibration: row.is_calibration === 1,
    is_redline: row.is_redline === 1,
    redline_l1_summary: row.redline_l1_summary ?? undefined,
    domain: row.domain,
    scope: row.scope,
    recorded_at: row.recorded_at,
    valid_from: row.valid_from,
    valid_until: row.valid_until ?? undefined,
    source: JSON.parse(row.source_json),
    confidence: row.confidence,
    aliases: JSON.parse(row.aliases_json) as string[],
    tags: JSON.parse(row.tags_json || '[]') as string[],
    relations: JSON.parse(row.relations_json) as EntryFrontmatter['relations'],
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
export function checkArchiveTarget(index: IndexDatabase, input: ProposeInput): EntryMetaRow | null {
  const { action, frontmatter: fm, target_id: target, base_version: base } = input;
  if (action === 'create') {
    if (target || base !== undefined) throw new FkbError('ERR_INVALID_ARGUMENT', '创建不能指定旧条目');
    if (index.getEntryMeta(fm.id)) conflict();
    return null;
  }
  const old = target && index.getEntryMeta(target);
  if (!old || base !== old.version || old.stage === 'deleted' || old.stage === 'superseded') conflict();
  if (fm.id !== target) {
    if (action !== 'supersede' || (fm.supersedes_id && fm.supersedes_id !== target)) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '操作与目标 ID 不匹配');
    }
    if (index.getEntryMeta(fm.id)) conflict();
  } else {
    if (fm.version <= old.version) conflict();
    if (fm.audience !== old.audience || (fm.owner_id ?? null) !== old.owner_id ||
        (fm.audience === 'workspace' && fm.domain !== old.domain)) {
      throw new FkbError('ERR_INVALID_ARGUMENT', '同一 ID 不可迁移到其他空间');
    }
  }
  return old;
}

export function applyArchive(
  stores: ArchiveStores, input: ProposeInput, actor: CommitEntryOptions,
  finalize: (sha: string) => void,
  writeSealed?: () => string,
): string {
  const old = checkArchiveTarget(stores.indexDb, input);
  const { action, frontmatter: fm } = input;
  const prior = old ? rowToFrontmatter(old) : undefined;
  const replaces = prior && prior.id !== fm.id;
  const captureIds = new Set([
    ...(prior && !replaces ? prior.source.capture_ids : []),
    ...fm.source.capture_ids, ...input.source_capture_ids,
  ]);
  const stage = action === 'deprecate' ? 'deprecated' : action === 'freeze' ? 'frozen' :
    action === 'unfreeze' ? 'archived' : fm.stage;
  const next = EntryFrontmatterSchema.parse({
    ...fm, stage,
    ...(replaces ? { supersedes_id: prior.id } : {}),
    ...(!replaces && prior ? { created_by: prior.created_by } : {}),
    source: { ...fm.source, capture_ids: [...captureIds] },
  });
  const entries = [{ frontmatter: next, body: input.body }];
  if (replaces) {
    entries.unshift({ frontmatter: { ...prior, stage: 'superseded' }, body: old!.body_plain ?? '' });
  }
  if (next.sensitivity === 'L2' && !writeSealed) {
    throw new FkbError('ERR_INVALID_ARGUMENT', '缺少密文载荷');
  }
  return publishArchive(stores, entries, actor, finalize, writeSealed);
}

/** 兼容归档提案和由 capture 熔断生成的旧格式密文。 */
export function parseQueuedChange(prop: ProposalQueueRow, payload: Record<string, unknown>): ProposeInput {
  const change = payload.frontmatter ? payload : {
    action: 'create',
    body: payload.content,
    frontmatter: {
      id: payload.capture_id, version: 1, stage: 'archived', sensitivity: 'L2', importance: 'high',
      audience: payload.audience, owner_id: payload.owner_id, domain: payload.domain, type: 'fact',
      created_by: prop.proposer_user_id, updated_by: prop.proposer_user_id,
      recorded_at: payload.recorded_at, valid_from: payload.recorded_at,
      source: { user_id: prop.proposer_user_id, client_id: prop.proposer_client_id, capture_ids: [payload.capture_id] },
      stub_title: prop.new_summary_line.slice(0, 100),
    },
  };
  const parsed = ProposeInputSchema.safeParse({
    ...change, change_summary: prop.new_summary_line.slice(0, 80), idempotency_key: prop.proposal_id,
  });
  if (!parsed.success) throw new FkbError('ERR_INVALID_ARGUMENT', '提案载荷无效');
  const input = parsed.data;
  if ((input.target_id ?? input.frontmatter.id) !== prop.target_entry_id ||
      (input.base_version ?? null) !== prop.base_version) conflict();
  return input;
}
