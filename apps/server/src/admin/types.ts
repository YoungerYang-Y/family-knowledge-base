import type {
  AccessTicketRow,
  AuditLogRecord,
  BrokenArbiterBindingSummary,
  CaptureRecentRow,
  ClientCredentialRow,
  EntryMetaRow,
  ProposalQueueRow,
  TrustedDeviceRow,
  UserRow,
  WebSessionRow,
} from '@fkb/storage';
import type { OneTimeSecretFlash } from './flash-store.js';
import type { TodoBoardState } from './todos.js';

/** 单日写入趋势统计点 */
export interface DailyActivityPoint {
  date: string;
  label: string;
  captures: number;
  entries: number;
}

/** 管理台总览与系统健康聚合数据 */
export interface AdminDashboardStats {
  byAudience: Record<string, number>;
  byType: Record<string, number>;
  bySensitivity: Record<string, number>;
  byStage: Record<string, number>;
  byDomain: Record<string, number>;
  byTag: Record<string, number>;
  redlinesCount: number;
  calibrationsCount: number;
  totalCaptures: number;
  unconsolidatedCaptures: number;
  consolidatedCaptures: number;
  activity7d: DailyActivityPoint[];
  gitHead: string | null;
  casCount: number;
  casTotalBytes: number;
  lastStewardSyncAt: string | null;
  auditMonth: string;
  auditChainValid: boolean;
  auditChainCount: number;
  auditBrokenAtSeq?: number;
}

/** 服务端分页元数据 */
export interface ServerPageMeta {
  totalItems: number;
  matchedCount: number;
  page: number;
  size: number;
  totalPages: number;
}

/** 知识条目筛选与分页查询参数 */
export interface EntryFilterQuery {
  q: string;
  client: string;
  domain: string;
  tag: string;
  audience: string;
  type: string;
  stage: string;
  sensitivity: string;
  page: number;
  size: number;
}

/** 日常流水筛选与分页查询参数 */
export interface CaptureFilterQuery {
  q: string;
  client: string;
  domain: string;
  audience: string;
  state: string;
  page: number;
  size: number;
}

/** 当前登录用户在「账号安全」页签中的本人视图数据 */
export interface AccountSecurityViewModel {
  userId: string;
  displayName: string;
  role: 'admin' | 'member';
  mfaBound: boolean;
  unusedRecoveryCodes: number;
  currentSessionId: string;
  sessions: WebSessionRow[];
  trustedDevices: TrustedDeviceRow[];
  pendingEnrollment?: {
    enrollmentId: string;
    mode: 'MEMBER_ENABLE' | 'REBIND';
    expiresAt: string;
  } | null;
}

/** 管理台主视图渲染模型 */
export interface AdminDashboardViewModel {
  unlocked: boolean;
  dryRun: boolean;
  flash?: string;
  errorFlash?: string;
  oneTimeSecret?: OneTimeSecretFlash | null;
  activeTab: string;
  hasSessionAuth: boolean;
  totpRequired?: boolean;
  currentUserRole?: 'admin' | 'member';
  accountSecurity?: AccountSecurityViewModel;
  stats: AdminDashboardStats;
  proposals: Array<{ row: ProposalQueueRow; previewHtml: string; requiresTotp?: boolean }>;
  resolvedProposals: ProposalQueueRow[];
  pendingTickets: AccessTicketRow[];
  recentTickets: AccessTicketRow[];
  ticketTargetSummaries?: Record<
    string,
    { stub_title: string; private_masked?: boolean; deleted?: boolean }
  >;
  brokenArbiterBindings?: BrokenArbiterBindingSummary;
  captures: CaptureRecentRow[];
  capturesPageMeta: ServerPageMeta;
  captureFilters: CaptureFilterQuery;
  captureDomains: string[];
  captureClients: string[];
  recentCaptures: CaptureRecentRow[];
  entries: EntryMetaRow[];
  totalEntries: number;
  entriesPageMeta: ServerPageMeta;
  entryFilters: EntryFilterQuery;
  entryClients: string[];
  recentEntries: EntryMetaRow[];
  users: UserRow[];
  credentials: ClientCredentialRow[];
  recentBatches: Array<{ batch_id: string; client_id: string; cnt: number; last_at: string }>;
  recentAudits: AuditLogRecord[];
  todoBoard: TodoBoardState;
  visibleProjectTitles: Record<string, string>;
}

/** 隔离区或审批队列中的提案载荷结构 */
export interface QueuedProposalPayload {
  body?: string;
  content?: string;
  frontmatter?: {
    stub_title?: string;
    audience?: string;
    domain?: string;
    type?: string;
    tags?: string[];
  };
}
