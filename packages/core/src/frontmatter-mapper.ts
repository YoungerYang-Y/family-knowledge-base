import { EntryFrontmatterSchema, type EntryFrontmatter } from '@fkb/schema';
import type { EntryMetaRow } from '@fkb/storage';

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

  return {
    id: row.id,
    version: row.version,
    ...(row.supersedes_id ? { supersedes_id: row.supersedes_id } : {}),
    ...(row.merged_into_id ? { merged_into_id: row.merged_into_id } : {}),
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
}

export function rowToFrontmatter(row: EntryMetaRow): EntryFrontmatter {
  const evidenceRaw = JSON.parse(row.evidence_json || '[]') as EntryFrontmatter['evidence'];
  const raw = {
    id: row.id,
    version: row.version,
    supersedes_id: row.supersedes_id ?? undefined,
    merged_into_id: row.merged_into_id ?? undefined,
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
