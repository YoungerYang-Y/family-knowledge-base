import { createHash } from 'node:crypto';
import type { EntryFrontmatter } from '@fkb/schema';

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
  const isL2 = fm.sensitivity === 'L2';
  const normalized = {
    id: fm.id,
    version: fm.version,
    supersedes_id: fm.supersedes_id ?? null,
    stage: fm.stage === 'superseded' ? 'archived' : fm.stage,
    sensitivity: fm.sensitivity,
    importance: fm.importance,
    audience: fm.audience,
    owner_id: fm.owner_id ?? null,
    created_by: fm.created_by,
    updated_by: fm.updated_by,
    type: fm.type,
    knowledge_kind: fm.knowledge_kind ?? null,
    speaker_id: fm.speaker_id ?? null,
    is_calibration: fm.is_calibration,
    is_redline: fm.is_redline,
    redline_l1_summary: fm.redline_l1_summary ?? null,
    domain: fm.domain,
    scope: fm.scope,
    recorded_at: fm.recorded_at,
    occurred_at: fm.occurred_at ?? null,
    valid_from: fm.valid_from,
    valid_until: fm.valid_until ?? null,
    source: {
      user_id: fm.source.user_id,
      client_id: fm.source.client_id,
      capture_ids: [...fm.source.capture_ids].sort(),
      session_ref: fm.source.session_ref ?? null,
    },
    confidence: fm.confidence,
    aliases: [...fm.aliases],
    tags: [...(fm.tags ?? [])].sort(),
    relations: [...fm.relations]
      .map((r) => ({ target_id: r.target_id, rel: r.rel }))
      .sort((a, b) => a.target_id.localeCompare(b.target_id) || a.rel.localeCompare(b.rel)),
    evidence: [...(fm.evidence ?? [])]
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
    attachments: [...fm.attachments].sort(),
    stub_title: fm.stub_title,
    ext: isL2 ? null : canonicalizeJson(fm.ext ?? null),
    body: isL2 ? '' : body,
  };
  return createHash('sha256').update(JSON.stringify(normalized), 'utf8').digest('hex');
}
