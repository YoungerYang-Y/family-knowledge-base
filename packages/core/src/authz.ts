import type { Audience } from '@fkb/schema';

export interface AuthUser {
  user_id: string;
  display_name: string;
  role: 'admin' | 'member';
  allowed_workspaces: string[];
  l2_arbiter_user_id: string;
}

export interface AuthClient {
  client_id: string;
  user_id: string;
  label: string;
  allowed_audiences: Audience[];
  workspace_whitelist: string[] | null;
  can_curate: boolean;
}

export interface AuthContext {
  user: AuthUser;
  client: AuthClient;
}

export interface SpaceTarget {
  audience: Audience;
  owner_id?: string;
  domain?: string;
}

export function canAccessSpace(ctx: AuthContext, target: SpaceTarget): boolean {
  if (ctx.client.user_id !== ctx.user.user_id) {
    return false;
  }
  if (!ctx.client.allowed_audiences.includes(target.audience)) {
    return false;
  }

  switch (target.audience) {
    case 'private':
      return Boolean(target.owner_id && target.owner_id === ctx.user.user_id);
    case 'family':
      return true;
    case 'workspace': {
      if (!target.domain) return false;
      const userAllowed = ctx.user.allowed_workspaces.includes(target.domain);
      const clientAllowed =
        !ctx.client.workspace_whitelist || ctx.client.workspace_whitelist.includes(target.domain);
      return userAllowed && clientAllowed;
    }
  }
}
