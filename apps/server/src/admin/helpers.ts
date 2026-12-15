import {
  buildAdminUserAuthContext,
  canAccessSpace,
  evaluateObservationAtRead,
  getCachedEntryMeta,
  parseJsonStringArray,
  rowToFrontmatterFromIndex,
  type AuthContext,
  type FkbCoreEngine,
  type TimelineCache,
} from '@fkb/core';
import {
  EntryFrontmatterSchema,
  FkbError,
  type Audience,
  type EntryFrontmatter,
  type EntryType,
  type Importance,
} from '@fkb/schema';
import type { EntryMetaRow, ProposalQueueRow, UserRow } from '@fkb/storage';
import type { Context } from 'hono';

const LOCAL_TIME_FMT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const LOCAL_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const VALID_ENTRY_TYPES = new Set<EntryType>([
  'fact',
  'preference',
  'decision',
  'ledger',
  'goal',
  'project',
  'entity',
  'procedure',
  'todo',
]);

/** HTML 特殊字符转义 */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 判断客户端是否偏好 HTML 页面跳转响应 */
export function prefersHtml(c: Context): boolean {
  const accept = c.req.header('accept') ?? '';
  return accept.includes('text/html') && !accept.includes('application/json');
}

export function respondIndexUnavailable(c: Context) {
  const message = '索引已停用，请管理员排除故障后重建索引，再核对批次状态。';
  return prefersHtml(c)
    ? c.text(message, 503)
    : c.json({ code: 'ERR_INDEX_RECOVERY_REQUIRED', message }, 503);
}

/** 获取请求来源 IP */
export function getClientIp(req: Request): string {
  return req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? '127.0.0.1';
}

/** 解析单个 Cookie 字段 */
export function parseCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return null;
}

/** 将整数入参限制在合法区间内 */
export function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/** 安全解析 JSON 字符串数组 */
export function parseJsonArray(raw: string): string[] {
  return parseJsonStringArray(raw);
}

/** 从条目 source_json 中提取来源客户端标识 */
export function parseSourceClientId(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { client_id?: unknown };
    return typeof parsed?.client_id === 'string' && parsed.client_id ? parsed.client_id : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** 规范化逗号或空白分隔的主题标签输入（去重、去前导 #、小写、上限 5 个） */
export function parseTagsInput(raw: unknown): string[] {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  return Array.from(
    new Set(
      text
        .split(/[,，\s]+/)
        .map((s) => s.replace(/^#+/, '').trim().toLowerCase())
        .filter(Boolean),
    ),
  ).slice(0, 5);
}

/** 规范化逗号分隔的文本列表 */
export function parseCommaList(raw: unknown): string[] {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  return text
    .split(/[,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 解析受众空间枚举 */
export function parseAudience(raw: unknown, fallback: Audience = 'family'): Audience {
  const val = String(raw ?? '').trim();
  if (val === 'private' || val === 'family' || val === 'workspace') return val;
  return fallback;
}

/** 解析条目类型枚举 */
export function parseEntryType(raw: unknown, fallback: EntryType = 'fact'): EntryType {
  const val = String(raw ?? '').trim();
  return VALID_ENTRY_TYPES.has(val as EntryType) ? (val as EntryType) : fallback;
}

/** 解析重要度枚举 */
export function parseImportance(raw: unknown): Importance {
  const val = String(raw ?? '').trim();
  return val === 'high' || val === 'critical' ? val : 'routine';
}

/** 转换为北京时间 YYYY-MM-DD 日期键 */
export function toLocalDateKey(date: Date): string {
  const parts = LOCAL_DATE_FMT.formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${d}`;
}

/** 格式化为北京时间 YYYY-MM-DD HH:mm */
export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16).replace('T', ' ');
  const parts = LOCAL_TIME_FMT.formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

/** 格式化为北京时间 MM-DD HH:mm */
export function formatShortTime(iso: string | null | undefined): string {
  const full = formatTime(iso);
  return full.length >= 16 ? full.slice(5) : full;
}

/** 截断展示长 ULID */
export function shortId(id: string): string {
  return id.length > 10 ? `…${id.slice(-8)}` : id;
}

/** 格式化字节体积 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** 依据已登录用户构造管理面鉴权上下文 */
export function buildUserAuthContext(user: UserRow): AuthContext {
  return buildAdminUserAuthContext(user);
}

/** 管理面与 MCP 共用观察读取阻断规则；过期或争议本身不影响人工复核。 */
export function canReadAdminEntry(
  engine: FkbCoreEngine,
  ctx: AuthContext,
  row: EntryMetaRow,
  timelineCache?: TimelineCache,
): boolean {
  if (row.stage === 'deleted' || !canAccessSpace(ctx, {
    audience: row.audience as Audience,
    owner_id: row.owner_id ?? undefined,
    domain: row.domain,
  })) return false;
  return row.knowledge_kind !== 'observation' || !evaluateObservationAtRead(
    engine.indexDb, ctx, rowToFrontmatterFromIndex(row), engine.currentTime().getTime(), timelineCache,
  ).blocked;
}

/** 同时检查提案新观察与 Diff 的旧目标，隐藏正文时也隐藏整条摘要和计数。 */
export function canReadAdminProposalContent(
  engine: FkbCoreEngine,
  ctx: AuthContext,
  proposal: ProposalQueueRow,
  timelineCache?: TimelineCache,
): boolean {
  const target = proposal.target_entry_id
    ? getCachedEntryMeta(engine.indexDb, proposal.target_entry_id, timelineCache)
    : null;
  if (target && !canReadAdminEntry(engine, ctx, target, timelineCache)) return false;
  if (proposal.payload_ref.endsWith('.sealed')) return true;
  try {
    const payload = JSON.parse(proposal.payload_ref) as { frontmatter?: { knowledge_kind?: string } };
    if (payload.frontmatter?.knowledge_kind !== 'observation') return true;
    const parsed = EntryFrontmatterSchema.safeParse(payload.frontmatter);
    return parsed.success && !evaluateObservationAtRead(
      engine.indexDb, ctx, parsed.data, engine.currentTime().getTime(), timelineCache,
    ).blocked;
  } catch {
    return false;
  }
}

/** 兼容读取 JSON 或表单请求载荷 */
export async function readJsonOrFormBody(c: Context): Promise<Record<string, unknown>> {
  const ct = (c.req.header('content-type') ?? '').toLowerCase();
  if (ct.includes('application/json')) {
    const parsed = await c.req.json();
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  }
  const parsed = await c.req.parseBody();
  return parsed as Record<string, unknown>;
}

/** 统一将内核 FkbError 映射为管理面 HTTP 状态码 */
export function mapFkbErrorStatus(err: FkbError): 400 | 401 | 403 | 404 | 409 | 423 | 429 {
  switch (err.code) {
    case 'ERR_UNAUTHORIZED':
      return 401;
    case 'ERR_SPACE_FORBIDDEN':
    case 'ERR_L3_RAW_FORBIDDEN':
      return 403;
    case 'ERR_NOT_FOUND':
      return 404;
    case 'ERR_OPTIMISTIC_LOCK_CONFLICT':
    case 'ERR_IDEMPOTENCY_CONFLICT':
      return 409;
    case 'ERR_VAULT_LOCKED':
      return 423;
    case 'ERR_QUOTA_EXCEEDED':
      return 429;
    default:
      return 400;
  }
}

/** 统一处理并响应 FkbError（浏览器表单走 303 错误提示，API 返回对应状态码 JSON） */
export function respondFkbError(c: Context, err: FkbError, customMessage?: string) {
  return respondError(
    c,
    err.toPayload(),
    customMessage ?? `${err.code}: ${err.message}`,
    mapFkbErrorStatus(err),
  );
}

/**
 * 按白名单剥离服务端治理只读字段后再构造管理端写回 frontmatter，避免回填
 * `origin_verified` / `derived_by` / `derived_at` / `deprecated_at` / `verified_sources` 触发拒收 (P1-10)。
 */
export function pickWritableFrontmatter(
  fm: EntryFrontmatter,
  overrides: Partial<EntryFrontmatter> = {},
): EntryFrontmatter {
  const {
    origin_verified: _originVerified,
    derived_by: _derivedBy,
    derived_at: _derivedAt,
    deprecated_at: _deprecatedAt,
    evidence,
    ext,
    ...writableBase
  } = fm;
  const cleanedEvidence = evidence?.map(({ entry_id, version, content_hash, role }) => ({
    entry_id,
    version,
    content_hash,
    role,
  }));
  let cleanedExt = ext;
  if (ext && typeof ext === 'object' && 'completed_at' in ext) {
    const { completed_at: _completedAt, ...restExt } = ext as Record<string, unknown>;
    cleanedExt = restExt;
  }
  return {
    ...writableBase,
    ...(cleanedExt !== undefined ? { ext: cleanedExt } : {}),
    ...(cleanedEvidence && cleanedEvidence.length > 0 ? { evidence: cleanedEvidence } : {}),
    ...overrides,
  };
}

/** 构造管理控制台专用的管理员鉴权上下文 */
export function buildAdminAuthContext(engine: FkbCoreEngine): AuthContext {
  const adminUser =
    engine.controlDb.getFirstActiveAdmin() ??
    ({
      user_id: 'u_admin',
      display_name: 'Admin',
      role: 'admin',
      allowed_workspaces_json: JSON.stringify(['coding']),
      l2_arbiter_user_id: 'u_admin',
      status: 'ACTIVE',
      created_at: new Date().toISOString(),
    } satisfies UserRow);

  return buildAdminUserAuthContext(adminUser, { fallbackWorkspaces: ['coding'] });
}

/** 成功响应：浏览器表单走 303 重定向，API 请求返回 JSON */
export function respondOrRedirect(
  c: Context,
  jsonPayload: Record<string, unknown>,
  flashMessage: string,
  status: 200 | 201 = 200,
  extraParams?: Record<string, string>,
) {
  if (prefersHtml(c)) {
    const params = new URLSearchParams();
    const tab = c.req.query('tab');
    if (tab) params.set('tab', tab);
    params.set('msg', flashMessage);
    if (extraParams) {
      for (const [k, v] of Object.entries(extraParams)) params.set(k, v);
    }
    return c.redirect(`/?${params.toString()}`, 303);
  }
  return c.json(jsonPayload, status);
}

/** 错误响应：浏览器表单走 303 错误提示，API 请求返回对应状态码 JSON */
export function respondError(
  c: Context,
  payload: Record<string, unknown>,
  message: string,
  status: 400 | 401 | 403 | 404 | 409 | 423 | 429,
) {
  if (prefersHtml(c)) {
    const params = new URLSearchParams();
    const tab = c.req.query('tab');
    if (tab) params.set('tab', tab);
    params.set('err', message);
    return c.redirect(`/?${params.toString()}`, 303);
  }
  return c.json(payload, status);
}
