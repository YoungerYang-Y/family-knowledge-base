import { describe, expect, it } from 'vitest';
import { canAccessSpace, type AuthContext } from './authz.js';

const adminCodingCtx: AuthContext = {
  user: {
    user_id: 'u_admin',
    display_name: 'Evan',
    role: 'admin',
    allowed_workspaces: ['coding', 'ops'],
    l2_arbiter_user_id: 'u_admin',
  },
  client: {
    client_id: 'c_admin_coding',
    user_id: 'u_admin',
    label: 'IDE Agent',
    allowed_audiences: ['workspace'],
    workspace_whitelist: ['coding'],
    can_curate: false,
  },
};

const memberCtx: AuthContext = {
  user: {
    user_id: 'u_member_01',
    display_name: 'Partner',
    role: 'member',
    allowed_workspaces: [],
    l2_arbiter_user_id: 'u_admin',
  },
  client: {
    client_id: 'c_member_wb',
    user_id: 'u_member_01',
    label: 'WorkBuddy',
    allowed_audiences: ['private', 'family'],
    workspace_whitelist: null,
    can_curate: false,
  },
};

describe('canAccessSpace (INV-04)', () => {
  it('restricts coding credential strictly to workspace:coding', () => {
    expect(canAccessSpace(adminCodingCtx, { audience: 'workspace', domain: 'coding' })).toBe(true);
    expect(canAccessSpace(adminCodingCtx, { audience: 'workspace', domain: 'ops' })).toBe(false);
    expect(canAccessSpace(adminCodingCtx, { audience: 'family' })).toBe(false);
    expect(
      canAccessSpace(adminCodingCtx, { audience: 'private', owner_id: 'u_admin' }),
    ).toBe(false);
  });

  it('prevents cross-user private access', () => {
    expect(
      canAccessSpace(memberCtx, { audience: 'private', owner_id: 'u_member_01' }),
    ).toBe(true);
    expect(canAccessSpace(memberCtx, { audience: 'private', owner_id: 'u_admin' })).toBe(false);
    expect(canAccessSpace(memberCtx, { audience: 'family' })).toBe(true);
  });

  it('denies mismatched user/client context and distinguishes empty vs null workspace_whitelist', () => {
    const mismatched: AuthContext = { user: memberCtx.user, client: adminCodingCtx.client };
    expect(canAccessSpace(mismatched, { audience: 'workspace', domain: 'coding' })).toBe(false);

    const emptyWhitelist: AuthContext = {
      user: adminCodingCtx.user,
      client: { ...adminCodingCtx.client, workspace_whitelist: [] },
    };
    expect(canAccessSpace(emptyWhitelist, { audience: 'workspace', domain: 'coding' })).toBe(false);

    const nullWhitelist: AuthContext = {
      user: adminCodingCtx.user,
      client: { ...adminCodingCtx.client, workspace_whitelist: null },
    };
    expect(canAccessSpace(nullWhitelist, { audience: 'workspace', domain: 'ops' })).toBe(true);
  });
});
