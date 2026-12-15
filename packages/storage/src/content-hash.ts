import { createHash } from 'node:crypto';
import type { EntryFrontmatter } from '@fkb/schema';

export const L2_TODO_STUB_TITLE_PLACEHOLDER = '[L2 受控待办]';

/**
 * Projects public stub metadata safe to persist in Git / index.sqlite (INV-03).
 * - L2 todos replace `stub_title` with a fixed safe placeholder, clear `tags`, and omit `ext`.
 * - Non-todo L2 entries preserve their manually desensitized `stub_title`/`tags` and omit `ext`.
 * - Non-L2 entries are returned as-is.
 */
export function projectPublicFrontmatter(fm: EntryFrontmatter): EntryFrontmatter {
  if (fm.sensitivity !== 'L2') return fm;
  if (fm.type === 'todo') {
    return {
      ...fm,
      stub_title: L2_TODO_STUB_TITLE_PLACEHOLDER,
      tags: [],
      ext: undefined,
    };
  }
  return { ...fm, ext: undefined };
}

/** Recursively normalizes JSON values by sorting object keys and omitting undefined. */
export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = canonicalizeJson(v);
      }
    }
    return out;
  }
  return value;
}

/**
 * Deterministic SHA-256 content hash binding archive body + normalized business metadata.
 * Excludes derived fields (`deprecated_at`, `derived_by`, `derived_at`, `verified_sources`,
 * `origin_verified`) and normalizes `stage: 'superseded'` to `'archived'` so successor
 * scheduling or cross-ID supersession stage flips never alter a revision's identity hash.
 * For L2 entries, hashes only public stub metadata without `ext` or body (INV-02/INV-03/INV-10).
 */
export function computeEntryContentHash(fm: EntryFrontmatter, body: string): string {
  const pub = projectPublicFrontmatter(fm);
  const isL2 = pub.sensitivity === 'L2';
  const normalized = {
    id: pub.id,
    version: pub.version,
    supersedes_id: pub.supersedes_id ?? null,
    stage: pub.stage === 'superseded' ? 'archived' : pub.stage,
    sensitivity: pub.sensitivity,
    importance: pub.importance,
    audience: pub.audience,
    owner_id: pub.owner_id ?? null,
    created_by: pub.created_by,
    updated_by: pub.updated_by,
    type: pub.type,
    knowledge_kind: pub.knowledge_kind ?? null,
    speaker_id: pub.speaker_id ?? null,
    is_calibration: pub.is_calibration,
    is_redline: pub.is_redline,
    redline_l1_summary: pub.redline_l1_summary ?? null,
    domain: pub.domain,
    scope: pub.scope,
    recorded_at: pub.recorded_at,
    occurred_at: pub.occurred_at ?? null,
    valid_from: pub.valid_from,
    valid_until: pub.valid_until ?? null,
    source: {
      user_id: pub.source.user_id,
      client_id: pub.source.client_id,
      capture_ids: [...pub.source.capture_ids].sort(),
      session_ref: pub.source.session_ref ?? null,
    },
    confidence: pub.confidence,
    aliases: [...pub.aliases],
    tags: [...(pub.tags ?? [])].sort(),
    relations: [...pub.relations]
      .map((r) => ({ target_id: r.target_id, rel: r.rel }))
      .sort((a, b) => a.target_id.localeCompare(b.target_id) || a.rel.localeCompare(b.rel)),
    evidence: [...(pub.evidence ?? [])]
      .map((e) => ({
        entry_id: e.entry_id,
        version: e.version,
        content_hash: e.content_hash,
        role: e.role,
      }))
      .sort(
        (a, b) =>
          a.entry_id.localeCompare(b.entry_id) ||
          a.version - b.version ||
          a.role.localeCompare(b.role),
      ),
    attachments: [...pub.attachments].sort(),
    stub_title: pub.stub_title,
    ext: isL2 ? null : canonicalizeJson(pub.ext ?? null),
    body: isL2 ? '' : body,
  };
  return createHash('sha256').update(JSON.stringify(normalized), 'utf8').digest('hex');
}
