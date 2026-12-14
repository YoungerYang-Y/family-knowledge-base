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
});
