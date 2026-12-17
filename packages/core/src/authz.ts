import { FkbError, type Audience } from '@fkb/schema';
import { isEffectiveAdminRow, type ControlDatabase, type UserRow } from '@fkb/storage';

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
  can_arbitrate?: boolean;
  can_read_l2?: boolean;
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

/** 安全解析 JSON 字符串数组（异常或非数组一律返回空数组） */
export function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

/** 基于控制库用户行构造管理面（client_id = 'admin-ui'）鉴权上下文 */
export function buildAdminUserAuthContext(
  user: UserRow,
  opts?: { fallbackWorkspaces?: string[] },
): AuthContext {
  const parsed = parseJsonStringArray(user.allowed_workspaces_json);
  const allowedWorkspaces =
    parsed.length > 0 || !opts?.fallbackWorkspaces ? parsed : opts.fallbackWorkspaces;
  return {
    user: {
      user_id: user.user_id,
      display_name: user.display_name,
      role: user.role,
      allowed_workspaces: allowedWorkspaces,
      l2_arbiter_user_id: user.l2_arbiter_user_id,
    },
    client: {
      client_id: 'admin-ui',
      user_id: user.user_id,
      label: 'Admin Console',
      allowed_audiences: ['private', 'family', 'workspace'],
      workspace_whitelist: null,
      can_curate: false,
      can_arbitrate: false,
      can_read_l2: false,
    },
  };
}

/** 判定活跃用户是否具备目标空间的裁决权限（私有空间仅限本人，管理员不可代批） */
export function canUserArbitrateSpace(
  user: UserRow,
  target: { audience: Audience; owner_id?: string | null; domain: string },
): boolean {
  if (user.status !== 'ACTIVE') return false;
  switch (target.audience) {
    case 'private':
      return Boolean(target.owner_id && user.user_id === target.owner_id);
    case 'family':
      return user.role === 'admin';
    case 'workspace':
      return (
        user.role === 'admin' &&
        parseJsonStringArray(user.allowed_workspaces_json).includes(target.domain)
      );
  }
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

/** 对索引行（audience 为 string、owner_id 可为 null）执行空间权限校验的便捷封装 */
export function canAccessRowSpace(
  ctx: AuthContext,
  row: { audience: string; owner_id: string | null; domain: string },
): boolean {
  return canAccessSpace(ctx, {
    audience: row.audience as Audience,
    owner_id: row.owner_id ?? undefined,
    domain: row.domain,
  });
}

/**
 * 灾备受限态前置门禁（v1.8 §1.2）：
 * 处于灾备待恢复、零有效管理员受限期、账号非 ACTIVE 或 DR_UNVERIFIED 时直接抛 ERR_UNAUTHORIZED。
 */
export function assertNotManagementRestricted(
  controlDb: ControlDatabase,
  userRow: UserRow | null | undefined,
): asserts userRow is UserRow {
  if (
    !userRow ||
    userRow.status !== 'ACTIVE' ||
    userRow.web_state === 'DR_UNVERIFIED' ||
    controlDb.auth.isManagementRestricted()
  ) {
    throw new FkbError(
      'ERR_UNAUTHORIZED',
      'Management operations are temporarily restricted until recovery is completed',
      { reason: 'management_restricted' },
    );
  }
}

/** 非模式 B 治理空间裁决谓词：有效管理员 ∧ can_arbitrate ∧ 双重空间交集。 */
export function canArbitrateProposalSpace(
  ctx: AuthContext,
  userRow: UserRow | null | undefined,
  target: { audience: Audience; owner_id?: string | null; domain: string },
): boolean {
  if (!userRow || !isEffectiveAdminRow(userRow)) return false;
  if (ctx.client.can_arbitrate !== true) return false;
  return (
    canAccessSpace(ctx, {
      audience: target.audience,
      owner_id: target.owner_id ?? undefined,
      domain: target.domain,
    }) && canUserArbitrateSpace(userRow, target)
  );
}

/** 解锁态常驻 L2 读谓词：有效管理员 ∧ can_read_l2 ∧ 双重空间交集（严禁跨读他人 private）。 */
export function canResidentReadL2Space(
  ctx: AuthContext,
  userRow: UserRow | null | undefined,
  target: { audience: Audience; owner_id?: string | null; domain: string },
): boolean {
  if (!userRow || !isEffectiveAdminRow(userRow)) return false;
  if (ctx.client.can_read_l2 !== true) return false;
  return (
    canAccessSpace(ctx, {
      audience: target.audience,
      owner_id: target.owner_id ?? undefined,
      domain: target.domain,
    }) && canUserArbitrateSpace(userRow, target)
  );
}
