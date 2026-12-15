import { describe, expect, it } from 'vitest';
import { EntryFrontmatterSchema } from './entry.js';

const baseEntry = {
  id: '01J00000000000000000000001',
  version: 1,
  stage: 'archived' as const,
  sensitivity: 'L1' as const,
  importance: 'routine' as const,
  audience: 'family' as const,
  created_by: 'u_admin',
  updated_by: 'u_admin',
  type: 'fact' as const,
  domain: 'home',
  recorded_at: '2026-12-13T10:00:00+08:00',
  valid_from: '2026-12-13T10:00:00+08:00',
  source: { user_id: 'u_admin', client_id: 'c_admin_daily' },
  stub_title: '全屋定制柜体说明',
};

describe('EntryFrontmatterSchema', () => {
  it('accepts valid family L1 entry', () => {
    const parsed = EntryFrontmatterSchema.parse(baseEntry);
    expect(parsed.scope).toBe('global');
    expect(parsed.confidence).toBe('verified');
  });

  it('keeps tag normalization stable when MCP and core validate the same entry', () => {
    const parsed = EntryFrontmatterSchema.parse({ ...baseEntry, tags: ['# #周末', '周末', '## HOME'] });
    expect(parsed.tags).toEqual(['周末', 'home']);
    expect(EntryFrontmatterSchema.parse(parsed)).toEqual(parsed);
  });

  it('requires owner_id only when audience is private', () => {
    expect(
      EntryFrontmatterSchema.safeParse({ ...baseEntry, audience: 'private' }).success,
    ).toBe(false);
    expect(
      EntryFrontmatterSchema.safeParse({
        ...baseEntry,
        audience: 'private',
        owner_id: 'u_admin',
      }).success,
    ).toBe(true);
    expect(
      EntryFrontmatterSchema.safeParse({ ...baseEntry, owner_id: 'u_admin' }).success,
    ).toBe(false);
  });

  it('enforces discriminated ext validation for L3_POINTER and goal', () => {
    expect(
      EntryFrontmatterSchema.safeParse({
        ...baseEntry,
        sensitivity: 'L3_POINTER',
        type: 'ledger',
        ext: { invalid: true },
      }).success,
    ).toBe(false);

    const l3Parsed = EntryFrontmatterSchema.parse({
      ...baseEntry,
      sensitivity: 'L3_POINTER',
      type: 'ledger',
      ext: {
        asset_name: '护照',
        holder_label: 'Evan',
        masked_hint: '尾号 8821',
        vault_pointer: '1Password://Family/Passport',
        expires_at: '2027-04-15',
      },
    });
    expect(l3Parsed.ext).toMatchObject({ alert_days_before: 180 });

    expect(
      EntryFrontmatterSchema.safeParse({
        ...baseEntry,
        type: 'goal',
        ext: { horizon: 'short', status: 'active' },
      }).success,
    ).toBe(true);
  });

  it('forbids freezing redline entries', () => {
    expect(
      EntryFrontmatterSchema.safeParse({
        ...baseEntry,
        is_redline: true,
        redline_l1_summary: '芒果过敏红线',
        stage: 'frozen',
      }).success,
    ).toBe(false);
  });

  it('rejects path-traversal characters in owner_id and actor fields', () => {
    expect(
      EntryFrontmatterSchema.safeParse({
        ...baseEntry,
        audience: 'private',
        owner_id: '../family',
      }).success,
    ).toBe(false);
  });

  it('enforces valid_until > valid_from, decision vs knowledge_kind, and observation evidence rules', () => {
    // valid_until <= valid_from -> rejected
    expect(
      EntryFrontmatterSchema.safeParse({
        ...baseEntry,
        valid_until: baseEntry.valid_from,
      }).success,
    ).toBe(false);
    expect(
      EntryFrontmatterSchema.safeParse({
        ...baseEntry,
        valid_until: '2026-12-14T10:00:00+08:00',
      }).success,
    ).toBe(true);

    // suggestion/reference/observation cannot be typed as decision
    for (const kind of ['suggestion', 'reference', 'observation'] as const) {
      expect(
        EntryFrontmatterSchema.safeParse({
          ...baseEntry,
          type: 'decision',
          knowledge_kind: kind,
        }).success,
      ).toBe(false);
    }

    const hash = 'a'.repeat(64);
    const srcId = '01J00000000000000000000002';
    // observation requires L1, >= 1 supports, and no duplicate/dual-role entry_id
    expect(
      EntryFrontmatterSchema.safeParse({
        ...baseEntry,
        knowledge_kind: 'observation',
        evidence: [],
      }).success,
    ).toBe(false);
    expect(
      EntryFrontmatterSchema.safeParse({
        ...baseEntry,
        sensitivity: 'L2',
        knowledge_kind: 'observation',
        evidence: [{ entry_id: srcId, version: 1, content_hash: hash, role: 'supports' }],
      }).success,
    ).toBe(false);
    expect(
      EntryFrontmatterSchema.safeParse({
        ...baseEntry,
        knowledge_kind: 'observation',
        evidence: [
          { entry_id: srcId, version: 1, content_hash: hash, role: 'supports' },
          { entry_id: srcId, version: 1, content_hash: hash, role: 'contradicts' },
        ],
      }).success,
    ).toBe(false);
    expect(
      EntryFrontmatterSchema.safeParse({
        ...baseEntry,
        knowledge_kind: 'observation',
        evidence: [{ entry_id: srcId, version: 1, content_hash: hash, role: 'supports' }],
      }).success,
    ).toBe(true);
  });

  it('validates v1.5 todo ext contract, private assignee, sensitivity, and L2 stub omission', () => {
    const todoParsed = EntryFrontmatterSchema.parse({
      ...baseEntry,
      type: 'todo',
      ext: { status: 'todo', quadrant: 'q2' },
    });
    expect(todoParsed.ext).toEqual({ status: 'todo', quadrant: 'q2', priority: 'medium' });

    // L1 todo requires ext
    expect(EntryFrontmatterSchema.safeParse({ ...baseEntry, type: 'todo' }).success).toBe(false);

    // L2 Git stub may omit ext
    expect(
      EntryFrontmatterSchema.safeParse({ ...baseEntry, type: 'todo', sensitivity: 'L2' }).success,
    ).toBe(true);

    // L3_POINTER rejected for todo
    expect(
      EntryFrontmatterSchema.safeParse({
        ...baseEntry,
        type: 'todo',
        sensitivity: 'L3_POINTER',
        ext: {
          asset_name: '护照',
          holder_label: 'Evan',
          masked_hint: '8821',
          vault_pointer: '1Password://x',
        },
      }).success,
    ).toBe(false);

    // Private todo cannot assign to another user
    expect(
      EntryFrontmatterSchema.safeParse({
        ...baseEntry,
        type: 'todo',
        audience: 'private',
        owner_id: 'u_admin',
        ext: { status: 'todo', quadrant: 'q1', assignee_id: 'u_member_01' },
      }).success,
    ).toBe(false);
    expect(
      EntryFrontmatterSchema.safeParse({
        ...baseEntry,
        type: 'todo',
        audience: 'private',
        owner_id: 'u_admin',
        ext: { status: 'todo', quadrant: 'q1', assignee_id: 'u_admin' },
      }).success,
    ).toBe(true);

    // Non-assertion knowledge_kind and valid_until rejected for todo
    for (const kind of ['observation', 'suggestion', 'reference'] as const) {
      expect(
        EntryFrontmatterSchema.safeParse({
          ...baseEntry,
          type: 'todo',
          knowledge_kind: kind,
          ext: { status: 'todo', quadrant: 'q2' },
        }).success,
      ).toBe(false);
    }
    expect(
      EntryFrontmatterSchema.safeParse({
        ...baseEntry,
        type: 'todo',
        valid_until: '2026-12-20T10:00:00+08:00',
        ext: { status: 'todo', quadrant: 'q2' },
      }).success,
    ).toBe(false);
  });
});
