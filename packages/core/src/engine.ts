import {
  applyArchive,
  buildNextFrontmatter,
  checkArchiveTarget,
  parseQueuedChange,
  rowToFrontmatter,
  rowToFrontmatterFromIndex,
} from './archive.js';
import { buildContext, searchEntries } from './retrieval.js';
import { detectL3Violation, VaultKeyring } from '@fkb/crypto';
import {
  CaptureInputSchema,
  DecisionGovernanceRecordSchema,
  DomainPackRuleSchema,
  ExecutionStatusEnum,
  FkbError,
  GetInputSchema,
  ProposeInputSchema,
  RequestAccessInputSchema,
  RevisionRefSchema,
  TodoExtSchema,
  ValidationScopeSchema,
  type Audience,
  type CaptureInput,
  type CaptureOutput,
  type ContextInput,
  type ContextOutput,
  type DecisionGovernanceRecord,
  type DomainPackRule,
  type EntryFrontmatter,
  type ExecutionStatus,
  type GetInput,
  type GetOutput,
  type ProposeInput,
  type ProposeOutput,
  type RequestAccessInput,
  type RequestAccessOutput,
  type RevisionRef,
  type SearchInput,
  type SearchOutput,
  type TodoExt,
  type ValidationScope,
} from '@fkb/schema';
import {
  AuditStreamStore,
  CaptureStreamStore,
  computeEntryContentHash,
  computeIdempotencyHmac,
  ControlDatabase,
  ensureDataLayout,
  generateUlid,
  GitArchiveRepo,
  IndexDatabase,
  publishArchive,
  rebuildIndex,
  VaultL2Store,
  type EntryMetaRow,
  type FkbDataPaths,
  type ProposalQueueRow,
  type RevertBatchResult,
  type SealedArchivedL2Payload,
  type UserRow,
} from '@fkb/storage';
import { canAccessSpace, type AuthContext } from './authz.js';
import { isSuspectedL2 } from './l2-detector.js';
import { evaluateObservationAtRead, verifyObservationProposal } from './observations.js';
import { evaluateProposalRoute, type ExistingEntrySnapshot } from './rules-engine.js';
import { SessionEchoCache } from './session-echo.js';
import { completeEntitySlice, describeSlicePage, planEntitySlice } from './slice.js';
import {
  createTimelineCache,
  evaluateDecisionState,
  getCachedEntryMeta,
  getEffectiveVersionAt,
  isEvidenceRefVerifiableForCaller,
  preloadTimelineForRows,
  resolveEntryTimeline,
  type TimelineCache,
} from './temporal.js';
import {
  extractTodoExt,
  resolveVisibleActiveTodoProject,
  validateAndNormalizeTodoSnapshot,
  validateTodoMetadataAndStage,
} from './todo-governance.js';
import { wrapAuthoredData } from './untrusted.js';

export interface FkbCoreEngineOptions {
  dataDir: string;
  keyring: VaultKeyring;
  idempotencyHmacKey?: string;
  now?: () => Date;
}

export interface GovernanceActor {
  userId: string;
  verifiedSession: boolean;
}

export interface UpdateDecisionExecutionInput {
  entryId: string;
  executionStatus: ExecutionStatus;
  implementationEvidence?: RevisionRef[];
  validationEvidence?: RevisionRef[];
  validationScope?: ValidationScope;
}

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

const FORBIDDEN_CLIENT_GOVERNANCE_KEYS = new Set([
  'confirmed_by',
  'confirmed_at',
  'confirmed_revision',
  'execution_status',
  'implementation_evidence',
  'validation_evidence',
  'validation_scope',
  'derived_by',
  'derived_at',
  'proof_count',
  'origin_verified',
  'deprecated_at',
  'completed_at',
]);

function collectStringsDeep(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringsDeep(item, out);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'idempotency_key' || key === 'ticket_id' || key === 'batch_id') continue;
      collectStringsDeep(v, out);
    }
  }
}

function collectRawProposalL3Surface(rawInput: unknown): string {
  const parts: string[] = [];
  collectStringsDeep(rawInput, parts);
  return parts.join('\n');
}

function buildTodoL2ScanSurface(input: ProposeInput): string {
  const fm = input.frontmatter;
  const rawBlocked =
    fm.ext && typeof fm.ext === 'object' && typeof (fm.ext as Record<string, unknown>)['blocked_reason'] === 'string'
      ? String((fm.ext as Record<string, unknown>)['blocked_reason'])
      : '';
  return [
    fm.stub_title,
    input.body,
    input.change_summary,
    (fm.tags ?? []).join(' '),
    fm.aliases.join(' '),
    rawBlocked,
  ].join('\n');
}

function formatIsoWithOffset(date: Date): string {
  return date.toISOString();
}

function buildAutoBatchId(clientId: string, now: Date): string {
  const iso = now.toISOString().slice(0, 13).replace(/[-:T]/g, '');
  return `batch-${iso}-${clientId}`;
}

function parseSchemaOrInvalid<T>(
  schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: { issues: Array<{ message: string }> } } },
  raw: unknown,
): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      parsed.error.issues[0]?.message ?? 'Invalid input payload',
    );
  }
  return parsed.data;
}

function parseWorkspacesJson(raw: string): string[] {
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

export function canUserArbitrateSpace(
  user: UserRow,
  target: { audience: Audience; owner_id?: string | null; domain: string },
): boolean {
  if (user.status !== 'ACTIVE') return false;
  switch (target.audience) {
    case 'private':
      // Private space arbitration is strictly owner-only; admin cannot substitute.
      return Boolean(target.owner_id && user.user_id === target.owner_id);
    case 'family':
      return user.role === 'admin';
    case 'workspace':
      return user.role === 'admin' && parseWorkspacesJson(user.allowed_workspaces_json).includes(target.domain);
  }
}

function assertNoClientSelfFilledGovernanceFields(rawInput: unknown): void {
  if (!rawInput || typeof rawInput !== 'object') return;
  const top = rawInput as Record<string, unknown>;
  for (const key of FORBIDDEN_CLIENT_GOVERNANCE_KEYS) {
    if (top[key] !== undefined) {
      throw new FkbError('ERR_INVALID_ARGUMENT', `禁止客户端自填服务端治理字段 "${key}"`);
    }
  }
  const fm = top['frontmatter'];
  if (fm && typeof fm === 'object') {
    const fmRec = fm as Record<string, unknown>;
    for (const key of FORBIDDEN_CLIENT_GOVERNANCE_KEYS) {
      if (fmRec[key] !== undefined) {
        throw new FkbError('ERR_INVALID_ARGUMENT', `禁止客户端自填服务端治理字段 "frontmatter.${key}"`);
      }
    }
    const ext = fmRec['ext'];
    if (ext && typeof ext === 'object') {
      const extRec = ext as Record<string, unknown>;
      for (const key of FORBIDDEN_CLIENT_GOVERNANCE_KEYS) {
        if (extRec[key] !== undefined) {
          throw new FkbError('ERR_INVALID_ARGUMENT', `禁止客户端自填服务端治理字段 "frontmatter.ext.${key}"`);
        }
      }
    }
    const evidence = fmRec['evidence'];
    if (Array.isArray(evidence)) {
      for (const item of evidence) {
        if (item && typeof item === 'object' && ('verified_sources' in item || 'ancestor_revisions' in item)) {
          throw new FkbError(
            'ERR_INVALID_ARGUMENT',
            '禁止客户端自填 evidence[].verified_sources 或 ancestor_revisions',
          );
        }
      }
    }
  }
}

export class FkbCoreEngine {
  public readonly paths: FkbDataPaths;
  public readonly controlDb: ControlDatabase;
  public indexDb: IndexDatabase;
  public readonly gitRepo: GitArchiveRepo;
  public readonly vaultStore: VaultL2Store;
  public readonly captureStore: CaptureStreamStore;
  public readonly auditStore: AuditStreamStore;
  public readonly keyring: VaultKeyring;
  public readonly sessionEcho: SessionEchoCache;
  private readonly idempotencyHmacKey: string;
  private readonly inFlightIdempotency = new Map<
    string,
    { reqHash: string; promise: Promise<unknown> }
  >();
  private readonly now: () => Date;

  constructor(opts: FkbCoreEngineOptions) {
    this.paths = ensureDataLayout(opts.dataDir);
    this.keyring = opts.keyring;
    this.controlDb = new ControlDatabase(this.paths.controlDbFile);
    try {
      this.idempotencyHmacKey = this.controlDb.resolveIdempotencyKey(
        this.paths.configDir,
        opts.idempotencyHmacKey,
      );
      this.indexDb = new IndexDatabase(this.paths.indexDbFile);
    } catch (err) {
      this.controlDb.close();
      throw err;
    }
    this.gitRepo = new GitArchiveRepo(this.paths.repoDir);
    this.gitRepo.init();
    this.vaultStore = new VaultL2Store(this.paths.vaultL2Dir, this.keyring);
    this.captureStore = new CaptureStreamStore(this.paths.capturesDir);
    this.auditStore = new AuditStreamStore(this.paths.auditDir);
    this.sessionEcho = new SessionEchoCache();
    this.now = opts.now ?? (() => new Date());
  }

  close(): void {
    this.sessionEcho.clear();
    this.indexDb.close();
    this.controlDb.close();
  }

  currentTime(): Date {
    return this.now();
  }

  get dryRun(): boolean {
    const val = this.controlDb.getState('auto_archive_dry_run');
    return val === null ? true : val === 'true';
  }

  setDryRun(enabled: boolean): void {
    this.controlDb.setState('auto_archive_dry_run', enabled ? 'true' : 'false', formatIsoWithOffset(this.now()));
  }

  canUserArbitrateSpace(
    user: UserRow,
    target: { audience: Audience; owner_id?: string | null; domain: string },
  ): boolean {
    return canUserArbitrateSpace(user, target);
  }

  private assertSpaceAccess(
    ctx: AuthContext,
    target: { audience: Audience; owner_id?: string; domain?: string },
  ): void {
    if (!canAccessSpace(ctx, target)) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', 'Access denied for target space');
    }
  }

  private checkIdempotency<T>(
    clientId: string,
    toolName: string,
    idemKey: string,
    payload: unknown,
  ): { hit: true; response: T } | { hit: false; reqHash: string } {
    const reqHash = computeIdempotencyHmac(this.idempotencyHmacKey, { toolName, payload });
    const existing = this.controlDb.getIdempotency(idemKey, clientId);
    if (!existing) {
      return { hit: false, reqHash };
    }
    if (existing.req_hash !== reqHash || existing.tool_name !== toolName) {
      throw new FkbError(
        'ERR_IDEMPOTENCY_CONFLICT',
        `idempotency_key "${idemKey}" already used with a different payload`,
      );
    }
    return { hit: true, response: JSON.parse(existing.response_json) as T };
  }

  private saveIdempotency(
    clientId: string,
    toolName: string,
    idemKey: string,
    reqHash: string,
    response: unknown,
  ): void {
    this.controlDb.putIdempotency({
      idem_key: idemKey,
      client_id: clientId,
      tool_name: toolName,
      req_hash: reqHash,
      response_json: JSON.stringify(response),
      created_at: formatIsoWithOffset(this.now()),
    });
  }

  private async runIdempotent<T>(
    clientId: string,
    toolName: string,
    idemKey: string,
    payload: unknown,
    fn: (save: (result: T) => void) => Promise<T>,
  ): Promise<T> {
    const check = this.checkIdempotency<T>(clientId, toolName, idemKey, payload);
    if (check.hit) {
      return check.response;
    }

    const flightKey = `${clientId}:${idemKey}`;
    const existingFlight = this.inFlightIdempotency.get(flightKey);
    if (existingFlight) {
      if (existingFlight.reqHash !== check.reqHash) {
        throw new FkbError(
          'ERR_IDEMPOTENCY_CONFLICT',
          `idempotency_key "${idemKey}" already in flight with a different payload`,
        );
      }
      return (await existingFlight.promise) as T;
    }

    const promise = (async () => {
      let saved = false;
      const save = (result: T) => {
        this.saveIdempotency(clientId, toolName, idemKey, check.reqHash, result);
        saved = true;
      };
      const response = await fn(save);
      if (!saved) save(response);
      return response;
    })().finally(() => {
      this.inFlightIdempotency.delete(flightKey);
    });

    this.inFlightIdempotency.set(flightKey, { reqHash: check.reqHash, promise });
    return await promise;
  }

  /* ============================ 1. context ============================ */

  context(ctx: AuthContext, rawInput: ContextInput = { include_domain_pack: false }): ContextOutput {
    return buildContext(this.indexDb, ctx, rawInput, this.now(), this.controlDb);
  }

  /* ============================ 2. search ============================= */

  search(ctx: AuthContext, rawInput: SearchInput): SearchOutput {
    return searchEntries(this.indexDb, this.sessionEcho, ctx, rawInput, this.now());
  }

  /* ============================== 3. get ============================== */

  private validateTicketForTargets(
    ctx: AuthContext,
    ticketId: string,
    requiredL2Ids: string[],
    requiredMode?: 'curate' | 'consume',
    reserveRead = false,
  ): void {
    const ticket = this.controlDb.getAccessTicket(ticketId);
    const nowIso = formatIsoWithOffset(this.now());

    const rejectAndAudit = (reason: string): never => {
      this.auditStore.append({
        timestamp: nowIso,
        actor_user_id: ctx.user.user_id,
        actor_client_id: ctx.client.client_id,
        action: 'TICKET_SCOPE_VIOLATION',
        target_ids: requiredL2Ids,
        result: `DENIED:${reason}`,
      });
      throw new FkbError('ERR_TICKET_SCOPE_VIOLATION', reason);
    };

    if (!ticket) return rejectAndAudit('ticket_not_found');
    if (ticket.client_id !== ctx.client.client_id || ticket.user_id !== ctx.user.user_id) {
      rejectAndAudit('ticket_client_mismatch');
    }
    if (requiredMode && ticket.mode !== requiredMode) {
      rejectAndAudit('ticket_mode_mismatch');
    }
    if (ticket.status !== 'APPROVED') {
      rejectAndAudit(`ticket_status_${ticket.status}`);
    }
    if (!ticket.expires_at || !(Date.parse(ticket.expires_at) > Date.parse(nowIso))) {
      this.controlDb.markAccessTicketExpired(ticketId);
      rejectAndAudit('ticket_expired');
    }
    if (ticket.used_reads >= ticket.max_reads) {
      rejectAndAudit('ticket_reads_exhausted');
    }

    const allowedIds = new Set(JSON.parse(ticket.target_ids_json) as string[]);
    for (const id of requiredL2Ids) {
      if (!allowedIds.has(id)) {
        rejectAndAudit(`unauthorized_target_id:${id}`);
      }
    }
    if (reserveRead) {
      if (!this.keyring.isUnlocked) throw new FkbError('ERR_VAULT_LOCKED', 'Vault keyring is locked');
      if (!this.controlDb.consumeAccessTicketRead(ticketId, nowIso)) rejectAndAudit('ticket_reads_exhausted');
    }
  }

  async get(ctx: AuthContext, rawInput: GetInput): Promise<GetOutput> {
    const input = parseSchemaOrInvalid(GetInputSchema, rawInput);
    const asOfMs = this.now().getTime();
    const timelineCache = createTimelineCache(this.indexDb, false);

    // Exact Historical L1 Read branch (`revisions` provided — M06)
    if (input.revisions !== undefined) {
      const items: GetOutput['items'] = [];
      const missingIds: string[] = [];

      for (const rev of input.revisions) {
        const current = this.indexDb.getEntryMeta(rev.entry_id);
        if (
          !current ||
          current.stage === 'deleted' ||
          current.sensitivity !== 'L1' ||
          !canAccessSpace(ctx, {
            audience: current.audience as Audience,
            owner_id: current.owner_id ?? undefined,
            domain: current.domain,
          })
        ) {
          missingIds.push(rev.entry_id);
          continue;
        }

        const hist = this.indexDb.getHistoryRevision(rev.entry_id, rev.version);
        if (!hist || hist.content_hash !== rev.content_hash) {
          missingIds.push(rev.entry_id);
          continue;
        }

        const histFm = JSON.parse(hist.frontmatter_json) as EntryFrontmatter;
        if (
          histFm.sensitivity !== 'L1' ||
          histFm.stage === 'deleted' ||
          !canAccessSpace(ctx, {
            audience: histFm.audience,
            owner_id: histFm.owner_id,
            domain: histFm.domain,
          })
        ) {
          missingIds.push(rev.entry_id);
          continue;
        }

        // Recompute canonical SHA-256 to reject any tampering or mismatch
        const recomputedHash = computeEntryContentHash(histFm, hist.body_plain);
        if (recomputedHash !== rev.content_hash) {
          missingIds.push(rev.entry_id);
          continue;
        }

        let obsStatus: GetOutput['items'][number]['observation_status'];
        if (histFm.knowledge_kind === 'observation') {
          const obsEval = evaluateObservationAtRead(this.indexDb, ctx, histFm, asOfMs, timelineCache);
          if (obsEval.blocked) {
            missingIds.push(rev.entry_id);
            continue;
          }
          obsStatus = obsEval.status;
        }

        const timeline = resolveEntryTimeline(this.indexDb, current, asOfMs, timelineCache);
        const matchedRev = timeline.find(
          (r) => r.version === rev.version && r.contentHash === rev.content_hash,
        );
        const safeSupersededBy =
          matchedRev?.supersededById &&
          (() => {
            const s = this.indexDb.getEntryMeta(matchedRev.supersededById!);
            return s &&
              s.stage !== 'deleted' &&
              canAccessSpace(ctx, {
                audience: s.audience as Audience,
                owner_id: s.owner_id ?? undefined,
                domain: s.domain,
              })
              ? matchedRev.supersededById
              : undefined;
          })();
        const decisionState = evaluateDecisionState(
          this.indexDb,
          ctx,
          histFm,
          rev.content_hash,
          asOfMs,
          timelineCache,
        );

        items.push({
          id: rev.entry_id,
          revision: rev,
          ...(matchedRev ? { validity: matchedRev.validity } : {}),
          ...(safeSupersededBy ? { superseded_by_id: safeSupersededBy } : {}),
          frontmatter: this.projectTodoFrontmatterForRead(histFm, ctx, asOfMs, timelineCache),
          body: wrapAuthoredData(ctx.user.user_id, histFm, hist.body_plain),
          locked_l2: false,
          ...(decisionState ? { decision_state: decisionState } : {}),
          ...(obsStatus ? { observation_status: obsStatus } : {}),
        });
      }

      return { items, missing_ids: missingIds };
    }

    // Current Snapshot Read branch
    const visibleRows: EntryMetaRow[] = [];
    const missingIds: string[] = [];
    const obsStatusById = new Map<string, NonNullable<GetOutput['items'][number]['observation_status']>>();

    for (const id of input.ids) {
      const row = getCachedEntryMeta(this.indexDb, id, timelineCache);
      if (
        !row ||
        row.stage === 'deleted' ||
        !canAccessSpace(ctx, {
          audience: row.audience as Audience,
          owner_id: row.owner_id ?? undefined,
          domain: row.domain,
        })
      ) {
        missingIds.push(id);
        continue;
      }
      if (row.knowledge_kind === 'observation') {
        const obsEval = evaluateObservationAtRead(
          this.indexDb,
          ctx,
          rowToFrontmatterFromIndex(row),
          asOfMs,
          timelineCache,
        );
        if (obsEval.blocked) {
          missingIds.push(id);
          continue;
        }
        obsStatusById.set(id, obsEval.status);
      }
      visibleRows.push(row);
    }

    preloadTimelineForRows(this.indexDb, timelineCache, visibleRows);

    const entityIds = visibleRows
      .filter(
        (r) =>
          r.type === 'entity' &&
          r.sensitivity !== 'L2' &&
          getEffectiveVersionAt(this.indexDb, r, asOfMs, timelineCache) !== null,
      )
      .map((r) => r.id);
    const related = new Map(entityIds.map((id) => [id, [] as EntryMetaRow[]]));
    const ticket = input.ticket_id ? this.controlDb.getAccessTicket(input.ticket_id) : null;
    const allowed = new Set<string>(ticket ? JSON.parse(ticket.target_ids_json) : []);
    const targets = new Set(visibleRows.filter((r) => r.sensitivity === 'L2').map((r) => r.id));
    const relatedL2Targets = new Set<string>();

    const relatedRows = this.indexDb.listRelatedEntries(entityIds, { edgeOrigin: 'relation' });
    preloadTimelineForRows(this.indexDb, timelineCache, relatedRows);

    for (const row of relatedRows) {
      if (
        !canAccessSpace(ctx, {
          audience: row.audience as Audience,
          owner_id: row.owner_id ?? undefined,
          domain: row.domain,
        })
      ) {
        continue;
      }
      // Both ends of entity slice edge must pass temporal effectiveness at now (v1.2 & v1.4)
      if (!getEffectiveVersionAt(this.indexDb, row, asOfMs, timelineCache)) continue;
      if (row.knowledge_kind === 'observation') {
        const obsEval = evaluateObservationAtRead(
          this.indexDb,
          ctx,
          rowToFrontmatterFromIndex(row),
          asOfMs,
          timelineCache,
        );
        if (obsEval.blocked || obsEval.exitsDefaultAnswer) continue;
      }
      if (row.sensitivity === 'L2' && (!this.keyring.isUnlocked || !allowed.has(row.id))) continue;
      const relations = JSON.parse(row.relations_json) as EntryFrontmatter['relations'];
      for (const id of new Set(relations.filter((r) => r.rel !== 'contradicts').map((r) => r.target_id))) {
        if (id === row.id || !related.has(id)) continue;
        related.get(id)!.push(row);
        if (row.sensitivity === 'L2') relatedL2Targets.add(row.id);
      }
    }

    const sliceOffset = input.slice_offset ?? 0;
    const slicePlans = new Map([...related].map(([id, rows]) => [id, planEntitySlice(rows, sliceOffset, ctx.user.user_id)]));
    for (const plan of slicePlans.values()) {
      for (const row of plan.rows) if (row.sensitivity === 'L2') targets.add(row.id);
    }

    // 一整单只占用一次额度，直接读取和切片共用同一批解密结果。
    const decrypted = new Map<string, SealedArchivedL2Payload>();
    if (targets.size) {
      const ids = [...targets];
      if (!input.ticket_id) {
        throw new FkbError(
          'ERR_L2_TICKET_REQUIRED',
          'Accessing L2 entries requires an approved access ticket',
          { target_ids: ids },
        );
      }
      this.validateTicketForTargets(ctx, input.ticket_id, ids, undefined, true);
      let success = false;
      try {
        for (const id of ids) decrypted.set(id, await this.vaultStore.unsealArchived(id));
        if (!this.keyring.isUnlocked) throw new FkbError('ERR_VAULT_LOCKED', 'Vault keyring is locked');
        success = true;
      } finally {
        this.auditStore.append({
          timestamp: this.now().toISOString(),
          actor_user_id: ctx.user.user_id,
          actor_client_id: ctx.client.client_id,
          action: 'TICKET_CONSUME',
          target_ids: ids,
          result: `${success ? 'OK' : 'DECRYPT_FAILED'}:${input.ticket_id}`,
        });
      }
    } else if (input.ticket_id && relatedL2Targets.size) {
      // 页外 L2 也影响可见计数；先验票而不解密、不扣次，防止失效票据泄露计数。
      this.validateTicketForTargets(ctx, input.ticket_id, [...relatedL2Targets]);
    }

    const bodyFor = (row: EntryMetaRow) =>
      wrapAuthoredData(ctx.user.user_id, row, decrypted.get(row.id)?.body ?? row.body_plain ?? '');

    const items = visibleRows.map((row): GetOutput['items'][number] => {
      const fm = rowToFrontmatterFromIndex(row);
      const dec = decrypted.get(row.id);
      const restoredFm: EntryFrontmatter = dec
        ? {
            ...fm,
            ...(dec.stub_title !== undefined ? { stub_title: dec.stub_title } : {}),
            ...(dec.tags !== undefined ? { tags: dec.tags } : {}),
            ...(dec.ext !== undefined ? { ext: dec.ext } : {}),
          }
        : fm;
      const contentHash = row.content_hash || computeEntryContentHash(fm, row.body_plain ?? '');
      const timeline = resolveEntryTimeline(this.indexDb, row, asOfMs, timelineCache);
      const currentRev = timeline[timeline.length - 1];
      const safeSupersededBy =
        currentRev?.supersededById &&
        (() => {
          const s = getCachedEntryMeta(this.indexDb, currentRev.supersededById!, timelineCache);
          return s &&
            s.stage !== 'deleted' &&
            canAccessSpace(ctx, {
              audience: s.audience as Audience,
              owner_id: s.owner_id ?? undefined,
              domain: s.domain,
            })
            ? currentRev.supersededById
            : undefined;
        })();
      const decisionState = evaluateDecisionState(
        this.indexDb,
        ctx,
        fm,
        contentHash,
        asOfMs,
        timelineCache,
      );
      const obsStatus = obsStatusById.get(row.id);

      const slicePlan = slicePlans.get(row.id);
      const slice = slicePlan
        ? completeEntitySlice(
            slicePlan,
            bodyFor,
            (sRow) => decrypted.get(sRow.id)?.stub_title ?? sRow.stub_title,
          )
        : undefined;
      return {
        id: row.id,
        ...(row.sensitivity === 'L1'
          ? { revision: { entry_id: row.id, version: fm.version, content_hash: contentHash } }
          : {}),
        ...(currentRev ? { validity: currentRev.validity } : {}),
        ...(safeSupersededBy ? { superseded_by_id: safeSupersededBy } : {}),
        frontmatter: this.projectTodoFrontmatterForRead(restoredFm, ctx, asOfMs, timelineCache),
        body: bodyFor(row),
        locked_l2: false,
        ...(decisionState ? { decision_state: decisionState } : {}),
        ...(obsStatus ? { observation_status: obsStatus } : {}),
        ...(slice ? {
          slice_entries: slice,
          slice_page: describeSlicePage(slice, related.get(row.id)!.length, sliceOffset),
        } : {}),
      };
    });
    return { items, missing_ids: missingIds };
  }

  private projectTodoFrontmatterForRead(
    fm: EntryFrontmatter,
    ctx: AuthContext,
    asOfMs: number,
    timelineCache: TimelineCache,
  ): EntryFrontmatter {
    if (fm.type !== 'todo' || !fm.ext) return fm;
    const ext: Record<string, unknown> = { ...fm.ext };
    if (fm.sensitivity === 'L1' && typeof ext['project_id'] === 'string') {
      const visibleProj = resolveVisibleActiveTodoProject(
        this.indexDb,
        ctx,
        ext['project_id'],
        { audience: fm.audience, owner_id: fm.owner_id ?? null, domain: fm.domain },
        asOfMs,
        timelineCache,
      );
      if (!visibleProj) {
        delete ext['project_id'];
      }
    }
    if (typeof ext['blocked_reason'] === 'string' && ext['blocked_reason'].length > 0) {
      ext['blocked_reason'] = wrapAuthoredData(ctx.user.user_id, fm, ext['blocked_reason'], 160);
    }
    return { ...fm, ext };
  }

  /* ============================ 4. capture ============================ */

  async capture(ctx: AuthContext, rawInput: CaptureInput): Promise<CaptureOutput> {
    const input = parseSchemaOrInvalid(CaptureInputSchema, rawInput);

    // INV-01: Synchronous L3 hard-block BEFORE any disk write, SQLite insert, or log
    const l3Violation = detectL3Violation(input.content);
    if (l3Violation) {
      throw new FkbError(
        'ERR_L3_RAW_FORBIDDEN',
        `Detected forbidden L3 sensitive pattern (${l3Violation}). Store raw secrets in external vault and propose an L3_POINTER card instead.`,
        { rule: l3Violation },
      );
    }

    // INV-09: Coalesced async idempotency (prevents concurrent L2 duplicate writes)
    return this.runIdempotent<CaptureOutput>(
      ctx.client.client_id,
      'capture',
      input.idempotency_key,
      input,
      async () => {
        const audience: Audience =
          input.audience ??
          (ctx.client.allowed_audiences.length === 1 &&
          ctx.client.allowed_audiences[0] === 'workspace'
            ? 'workspace'
            : 'private');
        const ownerId = audience === 'private' ? ctx.user.user_id : undefined;

        this.assertSpaceAccess(ctx, { audience, owner_id: ownerId, domain: input.domain });

        const nowIso = formatIsoWithOffset(this.now());
        const captureId = generateUlid();

        // L2 sensitivity fuse -> seal to quarantine (works when LOCKED: INV-02), skip JSONL & index.sqlite
        if (isSuspectedL2(input.content, input.sensitivity_hint)) {
          const proposalId = generateUlid();
          const sealedPath = await this.vaultStore.sealQuarantine(proposalId, {
            capture_id: captureId,
            user_id: ctx.user.user_id,
            client_id: ctx.client.client_id,
            audience,
            owner_id: ownerId,
            domain: input.domain,
            kind: input.kind,
            content: input.content,
            recorded_at: nowIso,
            ...(input.occurred_at ? { occurred_at: input.occurred_at } : {}),
          });

          this.controlDb.insertProposal({
            proposal_id: proposalId,
            proposer_user_id: ctx.user.user_id,
            proposer_client_id: ctx.client.client_id,
            exception_type: 'SENSITIVITY_FUSE',
            target_entry_id: captureId,
            target_audience: audience,
            target_owner_id: ownerId ?? null,
            target_domain: input.domain,
            base_version: null,
            old_summary_line: null,
            new_summary_line: `[L2 熔断捕获] ${input.domain} (${input.kind})`,
            source_line: `${ctx.user.user_id}/${ctx.client.client_id} @ ${nowIso}`,
            payload_ref: sealedPath,
            arbiter_user_id: ctx.user.l2_arbiter_user_id,
            created_at: nowIso,
          });

          // v1.1 P3: Ephemeral encrypted session echo cache (never hits disk)
          this.sessionEcho.put(
            {
              capture_id: captureId,
              user_id: ctx.user.user_id,
              client_id: ctx.client.client_id,
              audience,
              domain: input.domain,
              content: input.content,
              recorded_at: nowIso,
            },
            this.now().getTime(),
          );

          return {
            status: 'SEALED_PENDING_ARCHIVE',
            capture_id: captureId,
            message: '已按隐私保护级别加密暂存，归档入库后即可跨会话长期检索。',
          };
        }

        // L1 capture -> monthly JSONL + captures_recent (read-your-own-writes: INV-09)
        this.captureStore.appendCapture({
          id: captureId,
          recorded_at: nowIso,
          ...(input.occurred_at ? { occurred_at: input.occurred_at } : {}),
          user_id: ctx.user.user_id,
          client_id: ctx.client.client_id,
          audience,
          ...(ownerId ? { owner_id: ownerId } : {}),
          domain: input.domain,
          kind: input.kind,
          content: input.content,
        });

        this.indexDb.upsertCaptureRecent({
          id: captureId,
          user_id: ctx.user.user_id,
          client_id: ctx.client.client_id,
          audience,
          owner_id: ownerId ?? null,
          domain: input.domain,
          kind: input.kind,
          content_l1: input.content,
          recorded_at: nowIso,
          occurred_at: input.occurred_at ?? null,
          consolidated: 0,
        });

        if (ctx.client.can_curate) {
          this.controlDb.setState('last_steward_sync_at', nowIso, nowIso);
        }

        return {
          status: 'CAPTURED',
          capture_id: captureId,
          audience,
          recorded_at: nowIso,
        };
      },
    );
  }

  /* ============================ 5. propose ============================ */

  async propose(ctx: AuthContext, rawInput: ProposeInput): Promise<ProposeOutput> {
    // INV-01 (§4.1.1): Sync L3 check on raw payload BEFORE field stripping, Zod parse, or any write/log
    const rawL3Violation = detectL3Violation(collectRawProposalL3Surface(rawInput));
    if (rawL3Violation) {
      throw new FkbError(
        'ERR_L3_RAW_FORBIDDEN',
        `Detected forbidden L3 sensitive pattern (${rawL3Violation}) in propose payload.`,
        { rule: rawL3Violation },
      );
    }

    // Reject client self-filling of server-governed fields BEFORE Zod strips unknown keys (M02 / v1.5)
    assertNoClientSelfFilledGovernanceFields(rawInput);
    const input = parseSchemaOrInvalid(ProposeInputSchema, rawInput);

    // INV-01: Sync L3 check across parsed fields as defense-in-depth
    const l3ScanSurface = [
      input.body,
      input.change_summary,
      input.frontmatter.stub_title,
      input.frontmatter.speaker_id ?? '',
      input.frontmatter.source.session_ref ?? '',
      input.frontmatter.redline_l1_summary ?? '',
      input.frontmatter.aliases.join(' '),
      (input.frontmatter.tags ?? []).join(' '),
      input.frontmatter.ext ? JSON.stringify(input.frontmatter.ext) : '',
    ].join('\n');
    const l3Violation = detectL3Violation(l3ScanSurface);
    if (l3Violation) {
      throw new FkbError(
        'ERR_L3_RAW_FORBIDDEN',
        `Detected forbidden L3 sensitive pattern (${l3Violation}) in propose payload.`,
        { rule: l3Violation },
      );
    }

    // INV-09: Coalesced async idempotency
    return this.runIdempotent<ProposeOutput>(
      ctx.client.client_id,
      'propose',
      input.idempotency_key,
      input,
      async (save) => {
        this.assertSpaceAccess(ctx, {
          audience: input.frontmatter.audience,
          owner_id: input.frontmatter.owner_id,
          domain: input.frontmatter.domain,
        });

        const sourceIds = [...new Set([...input.frontmatter.source.capture_ids, ...input.source_capture_ids])];
        if (sourceIds.length) {
          const sources = this.indexDb.db
            .prepare(
              'SELECT audience, owner_id, domain FROM captures_recent WHERE id IN (SELECT value FROM json_each(?))',
            )
            .all(JSON.stringify(sourceIds)) as Array<{
            audience: Audience;
            owner_id: string | null;
            domain: string;
          }>;
          for (const source of sources) {
            this.assertSpaceAccess(ctx, { ...source, owner_id: source.owner_id ?? undefined });
          }
        }

        const nowDate = this.now();
        const nowIso = formatIsoWithOffset(nowDate);
        const nowMs = nowDate.getTime();
        const existingRow = checkArchiveTarget(this.indexDb, input, nowMs);
        let existingSnapshot: ExistingEntrySnapshot | null = null;
        if (existingRow) {
          this.assertSpaceAccess(ctx, {
            audience: existingRow.audience as Audience,
            owner_id: existingRow.owner_id ?? undefined,
            domain: existingRow.domain,
          });
          existingSnapshot = {
            id: existingRow.id,
            version: existingRow.version,
            stage: existingRow.stage as ExistingEntrySnapshot['stage'],
            sensitivity: existingRow.sensitivity as ExistingEntrySnapshot['sensitivity'],
            importance: existingRow.importance as ExistingEntrySnapshot['importance'],
            type: existingRow.type as ExistingEntrySnapshot['type'],
            ...(existingRow.knowledge_kind
              ? { knowledge_kind: existingRow.knowledge_kind as ExistingEntrySnapshot['knowledge_kind'] }
              : {}),
            created_by: existingRow.created_by,
            updated_by: existingRow.updated_by,
            is_redline: existingRow.is_redline === 1,
            is_calibration: existingRow.is_calibration === 1,
          };

          if (existingRow.sensitivity === 'L2') {
            if (!ctx.client.can_curate || !input.ticket_id) {
              throw new FkbError(
                'ERR_L2_TICKET_REQUIRED',
                'Curating existing L2 entry requires a curate ticket',
              );
            }
            this.validateTicketForTargets(ctx, input.ticket_id, [existingRow.id], 'curate');
          }
        }

        // v1.3 Observation validation & server-managed stamping
        let workingInput = input;
        let hasObservationConflict = false;
        const isTodoProposal =
          input.frontmatter.type === 'todo' || existingRow?.type === 'todo';

        if (isTodoProposal) {
          // §4.1.2: 校验不依赖旧密文的待办规则（保持 INV-02 锁态可写）
          validateTodoMetadataAndStage({
            input: workingInput,
            existingRow,
            indexDb: this.indexDb,
            nowMs,
          });
          // §4.1.3: 待办统一接入 isSuspectedL2；新旧任一触及 L2 时在生成摘要/选存储前统一升敏为 L2
          const todoL2Triggered =
            workingInput.frontmatter.sensitivity === 'L2' ||
            existingRow?.sensitivity === 'L2' ||
            isSuspectedL2(buildTodoL2ScanSurface(workingInput));
          if (todoL2Triggered && workingInput.frontmatter.sensitivity !== 'L2') {
            workingInput = {
              ...workingInput,
              frontmatter: {
                ...workingInput.frontmatter,
                sensitivity: 'L2',
              },
            };
          }
        }

        if (workingInput.frontmatter.knowledge_kind === 'observation') {
          if (!ctx.client.can_curate) {
            throw new FkbError(
              'ERR_SPACE_FORBIDDEN',
              'Only steward credentials (can_curate=true) may submit observations',
            );
          }
          const obsCheck = verifyObservationProposal(
            this.indexDb,
            this.captureStore,
            ctx,
            workingInput.frontmatter,
            nowMs,
            'propose',
          );
          hasObservationConflict = obsCheck.hasConflict;
          workingInput = {
            ...workingInput,
            frontmatter: {
              ...workingInput.frontmatter,
              confidence: 'inferred',
              derived_by: ctx.user.user_id,
              derived_at: nowIso,
              evidence: obsCheck.stampedEvidence,
            },
          };
        }

        // 非旧 L2 待办（新建或旧 L1 待办）在入队/直通前执行完整依赖旧 ext 的校验，并生成单一发布快照
        let normalizedTodoForAutoCommit: EntryFrontmatter | undefined;
        if (isTodoProposal && (!existingRow || existingRow.sensitivity === 'L1')) {
          const oldFm = existingRow ? rowToFrontmatter(existingRow) : undefined;
          const oldExt = oldFm?.ext ? (extractTodoExt(oldFm.ext) ?? undefined) : undefined;
          const oldBody = existingRow ? (existingRow.body_plain ?? '') : undefined;
          const { normalizedFrontmatter } = validateAndNormalizeTodoSnapshot({
            input: workingInput,
            existingRow,
            oldFm,
            oldExt,
            oldBody,
            ctx,
            indexDb: this.indexDb,
            controlDb: this.controlDb,
            nowIso,
            nowMs,
          });
          normalizedTodoForAutoCommit = normalizedFrontmatter;
        }

        const batchId = workingInput.batch_id ?? buildAutoBatchId(ctx.client.client_id, nowDate);
        const since24hIso = new Date(nowMs - TWENTY_FOUR_HOURS_MS).toISOString();

        const stewardBatchCount = ctx.client.can_curate
          ? this.controlDb.listBatchCommits(batchId).filter((r) => r.reverted_at === null).length
          : 0;
        const steward24hCount = ctx.client.can_curate
          ? this.controlDb.countAutoCommitsSince(ctx.client.client_id, since24hIso)
          : 0;

        const decision = evaluateProposalRoute({
          ctx,
          action: workingInput.action,
          frontmatter: workingInput.frontmatter,
          existing: existingSnapshot,
          dryRun: this.dryRun,
          stewardBatchCount,
          steward24hCount,
          hasObservationConflict,
        });

        if (decision.kind === 'QUEUE') {
          const proposalId = generateUlid();
          const involvesL2 =
            workingInput.frontmatter.sensitivity === 'L2' || existingSnapshot?.sensitivity === 'L2';

          let payloadRef: string;
          if (involvesL2) {
            // INV-02 & INV-03: Encrypt L2 proposal payload to quarantine (works when LOCKED)
            payloadRef = await this.vaultStore.sealQuarantine(proposalId, {
              action: workingInput.action,
              target_id: workingInput.target_id,
              base_version: workingInput.base_version,
              frontmatter: workingInput.frontmatter,
              body: workingInput.body,
              change_summary: workingInput.change_summary,
              source_capture_ids: workingInput.source_capture_ids,
            });
          } else {
            payloadRef = JSON.stringify({
              action: workingInput.action,
              target_id: workingInput.target_id,
              base_version: workingInput.base_version,
              frontmatter: workingInput.frontmatter,
              body: workingInput.body,
              source_capture_ids: workingInput.source_capture_ids,
            });
          }

          const arbiterUserId =
            workingInput.frontmatter.audience === 'private' && workingInput.frontmatter.owner_id
              ? workingInput.frontmatter.owner_id
              : ctx.user.l2_arbiter_user_id;

          // §4.1.4: L2 待办审批摘要严禁复制原始 change_summary、标题、标签或业务扩展信息
          const safeSummaryLine =
            involvesL2 && workingInput.frontmatter.type === 'todo'
              ? `[L2 敏感待办] ${workingInput.action} (${workingInput.frontmatter.domain})`
              : workingInput.change_summary;

          this.controlDb.insertProposal({
            proposal_id: proposalId,
            proposer_user_id: ctx.user.user_id,
            proposer_client_id: ctx.client.client_id,
            exception_type: decision.exceptionType,
            target_entry_id: workingInput.target_id ?? workingInput.frontmatter.id,
            target_audience: workingInput.frontmatter.audience,
            target_owner_id: workingInput.frontmatter.owner_id ?? null,
            target_domain: workingInput.frontmatter.domain,
            base_version: workingInput.base_version ?? null,
            old_summary_line: existingSnapshot
              ? `${existingSnapshot.id} (v${existingSnapshot.version})`
              : null,
            new_summary_line: safeSummaryLine,
            source_line: `${ctx.user.user_id}/${ctx.client.client_id} (${workingInput.source_capture_ids.length} captures)`,
            payload_ref: payloadRef,
            arbiter_user_id: arbiterUserId,
            created_at: nowIso,
          });

          return {
            status: 'QUEUED',
            proposal_id: proposalId,
            exception_type: decision.exceptionType,
            message: decision.reason,
          };
        }

        const publishInput =
          normalizedTodoForAutoCommit !== undefined
            ? { ...workingInput, frontmatter: normalizedTodoForAutoCommit }
            : workingInput;
        const fm = publishInput.frontmatter;
        const response = (sha: string): ProposeOutput => ({
          status: 'COMMITTED',
          entry_id: fm.id,
          version: fm.version,
          git_commit_sha: sha,
          batch_id: batchId,
        });
        const precomputedFrontmatter =
          normalizedTodoForAutoCommit !== undefined
            ? buildNextFrontmatter(publishInput, existingRow, { nowIso }).next
            : undefined;
        const commitSha = applyArchive(
          this,
          publishInput,
          {
            message: `${publishInput.action}(${fm.domain}): ${publishInput.change_summary}`,
            actorUserId: ctx.user.user_id,
            actorClientId: ctx.client.client_id,
            batchId,
          },
          (sha) => {
            if (ctx.client.can_curate) {
              this.controlDb.recordBatchCommit({
                commit_sha: sha,
                batch_id: batchId,
                entry_id: fm.id,
                previous_entry_id: publishInput.target_id ?? null,
                client_id: ctx.client.client_id,
                committed_at: nowIso,
              });
            }
            save(response(sha));
          },
          undefined,
          { nowIso, ...(precomputedFrontmatter ? { precomputedFrontmatter } : {}) },
        );
        return response(commitSha);
      },
    );
  }

  /* ======================== 6. request_access ========================= */

  requestAccess(ctx: AuthContext, rawInput: RequestAccessInput): RequestAccessOutput {
    const input = parseSchemaOrInvalid(RequestAccessInputSchema, rawInput);

    if (input.mode === 'curate' && !ctx.client.can_curate) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', 'mode="curate" requires can_curate=true credential');
    }

    const idem = this.checkIdempotency<RequestAccessOutput>(
      ctx.client.client_id,
      'request_access',
      input.idempotency_key,
      input,
    );
    if (idem.hit) {
      return idem.response;
    }

    for (const id of input.target_ids) {
      const row = this.indexDb.getEntryMeta(id);
      if (!row || row.stage === 'deleted') {
        throw new FkbError('ERR_NOT_FOUND', `Target stub "${id}" not found`);
      }
      this.assertSpaceAccess(ctx, {
        audience: row.audience as Audience,
        owner_id: row.owner_id ?? undefined,
        domain: row.domain,
      });
    }

    const nowIso = formatIsoWithOffset(this.now());
    const ticketId = generateUlid();

    this.controlDb.insertAccessTicket({
      ticket_id: ticketId,
      user_id: ctx.user.user_id,
      client_id: ctx.client.client_id,
      mode: input.mode,
      target_ids_json: JSON.stringify(input.target_ids),
      intent: input.intent,
      arbiter_user_id: ctx.user.l2_arbiter_user_id,
      created_at: nowIso,
    });

    this.auditStore.append({
      timestamp: nowIso,
      actor_user_id: ctx.user.user_id,
      actor_client_id: ctx.client.client_id,
      action: 'TICKET_REQUEST',
      target_ids: input.target_ids,
      result: `PENDING:${ticketId}`,
    });

    const response: RequestAccessOutput = {
      status: 'PENDING',
      ticket_id: ticketId,
      instruction: 'STOP_TOOL_LOOP_UNTIL_USER_CONFIRMS',
    };
    this.saveIdempotency(
      ctx.client.client_id,
      'request_access',
      input.idempotency_key,
      idem.reqHash,
      response,
    );
    return response;
  }

  /* ==================== Admin Governance Helpers ====================== */

  /**
   * Resolves a proposal's target space strictly from desensitized server-persisted metadata
   * (or unsealed JSON / existing target entry for legacy rows). Returns null if unverifiable
   * so callers fail closed without mutating sealed proposals (P0-02).
   */
  resolveTrustedProposalSpace(
    prop: ProposalQueueRow,
  ): { audience: Audience; owner_id?: string | null; domain: string } | null {
    if (prop.target_audience && prop.target_domain) {
      if (prop.target_audience === 'private' && !prop.target_owner_id) {
        return null;
      }
      return {
        audience: prop.target_audience,
        owner_id: prop.target_owner_id ?? null,
        domain: prop.target_domain,
      };
    }
    if (!prop.payload_ref.endsWith('.sealed')) {
      try {
        const parsed = JSON.parse(prop.payload_ref) as {
          frontmatter?: { audience?: Audience; owner_id?: string; domain?: string };
        };
        const fm = parsed.frontmatter;
        if (fm?.audience && fm.domain) {
          if (fm.audience === 'private' && !fm.owner_id) return null;
          return { audience: fm.audience, owner_id: fm.owner_id ?? null, domain: fm.domain };
        }
      } catch {
        return null;
      }
    }
    if (prop.target_entry_id) {
      const existing = this.indexDb.getEntryMeta(prop.target_entry_id);
      if (existing) {
        if (existing.audience === 'private' && !existing.owner_id) return null;
        return {
          audience: existing.audience as Audience,
          owner_id: existing.owner_id,
          domain: existing.domain,
        };
      }
    }
    return null;
  }

  /**
   * Rejects a pending proposal with strict space arbitration and atomic single-resolution (P0-02).
   * Fails closed if target space cannot be verified; never mutates queue, quarantine file, or
   * session echo on denied/unauthorized calls.
   */
  rejectProposal(proposalId: string, actor?: GovernanceActor): ProposalQueueRow {
    const prop = this.controlDb.getProposal(proposalId);
    if (!prop || prop.status !== 'PENDING') {
      throw new FkbError('ERR_NOT_FOUND', '提案不存在或已处理');
    }

    let actorUserId = prop.arbiter_user_id;
    if (actor) {
      if (!actor.userId) {
        throw new FkbError('ERR_UNAUTHORIZED', '驳回提案需要已登录用户身份');
      }
      const actorUser = this.controlDb.getUser(actor.userId);
      if (!actorUser || actorUser.status !== 'ACTIVE') {
        throw new FkbError('ERR_UNAUTHORIZED', '当前会话用户不可用');
      }
      const targetSpace = this.resolveTrustedProposalSpace(prop);
      if (!targetSpace) {
        throw new FkbError('ERR_SPACE_FORBIDDEN', '无法核验提案所属空间，已默认拒绝驳回操作');
      }
      if (!canUserArbitrateSpace(actorUser, targetSpace)) {
        throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户无权裁决目标空间的提案');
      }
      actorUserId = actorUser.user_id;
    }

    const now = formatIsoWithOffset(this.now());
    const transitioned = this.controlDb.resolveProposalStatusIfPending(proposalId, 'REJECTED', now);
    if (!transitioned) {
      throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', '提案已处理');
    }

    if (prop.target_entry_id) {
      this.sessionEcho.remove(prop.target_entry_id);
    }
    if (prop.payload_ref.endsWith('.sealed')) {
      this.vaultStore.deleteQuarantine(proposalId);
    }
    this.auditStore.append({
      timestamp: now,
      actor_user_id: actorUserId,
      actor_client_id: 'admin-ui',
      action: 'PROPOSAL_REJECTED',
      target_ids: [prop.target_entry_id ?? proposalId],
      result: `REJECTED:${proposalId}`,
    });
    return { ...prop, status: 'REJECTED', resolved_at: now };
  }

  async approveProposal(proposalId: string, actor?: GovernanceActor): Promise<string> {
    const prop = this.controlDb.getProposal(proposalId);
    if (!prop || prop.status !== 'PENDING') throw new FkbError('ERR_NOT_FOUND', '提案不存在或已处理');
    const sealed = prop.payload_ref.endsWith('.sealed');

    // Pre-unseal authorization check using server-persisted desensitized space metadata (P0-02)
    if (actor?.userId) {
      const preActorUser = this.controlDb.getUser(actor.userId);
      if (!preActorUser || preActorUser.status !== 'ACTIVE') {
        throw new FkbError('ERR_UNAUTHORIZED', '当前会话用户不可用');
      }
      const preSpace = this.resolveTrustedProposalSpace(prop);
      if (preSpace && !canUserArbitrateSpace(preActorUser, preSpace)) {
        throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户无权裁决目标空间的提案');
      }
    }

    if (sealed && !this.keyring.isUnlocked) throw new FkbError('ERR_VAULT_LOCKED', '批准前请先解锁');
    const payload = sealed
      ? await this.vaultStore.unsealQuarantine<Record<string, unknown>>(proposalId)
      : (JSON.parse(prop.payload_ref) as Record<string, unknown>);
    let input = parseQueuedChange(prop, payload);
    const fm = input.frontmatter;
    const nowDate = this.now();
    const now = nowDate.toISOString();
    const nowMs = nowDate.getTime();
    const existingRow = input.target_id ? this.indexDb.getEntryMeta(input.target_id) : null;
    const isDecision = fm.type === 'decision' || existingRow?.type === 'decision';

    // Decision confirmation requires verified user_id-bound session + space arbitration right (M02)
    if (isDecision) {
      if (!actor || !actor.verifiedSession || !actor.userId) {
        throw new FkbError(
          'ERR_UNAUTHORIZED',
          '采纳或修改决定须由已登录绑定 user_id 的管理面会话本人确认',
        );
      }
      const actorUser = this.controlDb.getUser(actor.userId);
      if (
        !actorUser ||
        !canUserArbitrateSpace(actorUser, {
          audience: fm.audience,
          owner_id: fm.owner_id,
          domain: fm.domain,
        })
      ) {
        throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户无权裁决目标空间的决定');
      }
    } else if (actor?.userId) {
      const actorUser = this.controlDb.getUser(actor.userId);
      if (!actorUser || actorUser.status !== 'ACTIVE') {
        throw new FkbError('ERR_UNAUTHORIZED', '当前会话用户不可用');
      }
      if (
        !canUserArbitrateSpace(actorUser, {
          audience: fm.audience,
          owner_id: fm.owner_id,
          domain: fm.domain,
        })
      ) {
        throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户无权裁决目标空间的提案');
      }
    }

    // Re-verify observation evidence freshness before publishing (v1.3)
    if (fm.knowledge_kind === 'observation') {
      const obsCheck = verifyObservationProposal(
        this.indexDb,
        this.captureStore,
        null,
        fm,
        nowMs,
        'approve',
      );
      input = {
        ...input,
        frontmatter: {
          ...fm,
          confidence: 'inferred',
          evidence: obsCheck.stampedEvidence,
        },
      };
    }

    const actorUserId = actor?.userId ?? prop.arbiter_user_id;
    const originVerified =
      input.frontmatter.knowledge_kind !== 'observation' &&
      input.frontmatter.confidence === 'verified' &&
      input.frontmatter.knowledge_kind !== 'suggestion' &&
      input.frontmatter.knowledge_kind !== 'reference';

    const isTodoProposal = fm.type === 'todo' || existingRow?.type === 'todo';
    let precomputedTodoFm: EntryFrontmatter | undefined;
    if (isTodoProposal) {
      // 先检查归档目标与版本号，版本过期立返 409 并保留待审提案
      const preOld = checkArchiveTarget(this.indexDb, input, nowMs);
      // 防止任何待办在批准路径降敏为 L1
      if (preOld?.sensitivity === 'L2' || isSuspectedL2(buildTodoL2ScanSurface(input))) {
        input = {
          ...input,
          frontmatter: {
            ...input.frontmatter,
            sensitivity: 'L2',
          },
        };
      }
      let oldFm: EntryFrontmatter | undefined;
      let oldExt: TodoExt | undefined;
      let oldBody: string | undefined;
      if (preOld) {
        if (preOld.sensitivity === 'L2') {
          if (!this.keyring.isUnlocked) {
            throw new FkbError('ERR_VAULT_LOCKED', '批准 L2 待办变更前请先解锁密钥环');
          }
          if (!this.vaultStore.hasArchived(preOld.id)) {
            throw new FkbError('ERR_INVALID_ARGUMENT', '旧版 L2 密文缺失，终止发布并保留待审提案');
          }
          let oldSealed: SealedArchivedL2Payload;
          try {
            oldSealed = await this.vaultStore.unsealArchived(preOld.id);
          } catch {
            throw new FkbError('ERR_INVALID_ARGUMENT', '无法解密旧版 L2 密文，终止发布并保留待审提案');
          }
          if (oldSealed.id !== preOld.id || oldSealed.version !== preOld.version) {
            throw new FkbError('ERR_INVALID_ARGUMENT', '旧版 L2 密文 ID 或版本不匹配，终止发布并保留待审提案');
          }
          const parsedOldExt = TodoExtSchema.safeParse(oldSealed.ext);
          if (!parsedOldExt.success) {
            throw new FkbError('ERR_INVALID_ARGUMENT', '旧版 L2 待办扩展字段损坏，终止发布并保留待审提案');
          }
          const stubFm = rowToFrontmatter(preOld);
          oldFm = {
            ...stubFm,
            ...(oldSealed.stub_title !== undefined ? { stub_title: oldSealed.stub_title } : {}),
            ...(oldSealed.tags !== undefined ? { tags: oldSealed.tags } : {}),
            ext: parsedOldExt.data,
          };
          oldExt = parsedOldExt.data;
          oldBody = oldSealed.body;
        } else {
          oldFm = rowToFrontmatter(preOld);
          oldExt = extractTodoExt(oldFm.ext) ?? undefined;
          oldBody = preOld.body_plain ?? '';
        }
      }

      const actorUserRow = this.controlDb.getUser(actorUserId);
      const approveAuthCtx: AuthContext | null = actorUserRow
        ? {
            user: {
              user_id: actorUserRow.user_id,
              display_name: actorUserRow.display_name,
              role: actorUserRow.role,
              allowed_workspaces: parseWorkspacesJson(actorUserRow.allowed_workspaces_json),
              l2_arbiter_user_id: actorUserRow.l2_arbiter_user_id,
            },
            client: {
              client_id: 'admin-ui',
              user_id: actorUserRow.user_id,
              label: 'Admin Console',
              allowed_audiences: ['private', 'family', 'workspace'],
              workspace_whitelist: null,
              can_curate: false,
            },
          }
        : null;

      // §3.2.4 & §4.1.5: 在 prepareArchived 之前完成全部校验并生成唯一最终快照
      const { normalizedFrontmatter } = validateAndNormalizeTodoSnapshot({
        input,
        existingRow: preOld,
        oldFm,
        oldExt,
        oldBody,
        ctx: approveAuthCtx,
        indexDb: this.indexDb,
        controlDb: this.controlDb,
        nowIso: now,
        nowMs,
      });
      input = { ...input, frontmatter: normalizedFrontmatter };
      precomputedTodoFm = buildNextFrontmatter(input, preOld, { nowIso: now, originVerified }).next;
    }

    const effectiveFm = precomputedTodoFm ?? input.frontmatter;
    const writeSealed =
      effectiveFm.sensitivity === 'L2'
        ? await this.vaultStore.prepareArchived({
            id: effectiveFm.id,
            version: effectiveFm.version,
            ...(effectiveFm.type === 'todo'
              ? { stub_title: effectiveFm.stub_title, tags: effectiveFm.tags ?? [] }
              : {}),
            body: input.body,
            ext: effectiveFm.ext,
          })
        : undefined;

    // 解密或加密期间可能有其他裁决或目标版本变更；复查后直到状态更新都不让出执行权。
    if (this.controlDb.getProposal(proposalId)?.status !== 'PENDING') {
      throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', '提案已处理');
    }
    if (sealed && !this.keyring.isUnlocked) throw new FkbError('ERR_VAULT_LOCKED', '密钥环已锁定');
    if (isTodoProposal) {
      checkArchiveTarget(this.indexDb, input, nowMs);
    }

    const extraFiles: Array<{ relPath: string; content: string }> = [];
    let decisionGovRecord: DecisionGovernanceRecord | null = null;
    if (isDecision && input.action !== 'deprecate' && input.frontmatter.type === 'decision') {
      const preOld = checkArchiveTarget(this.indexDb, input, nowMs);
      const { next } = buildNextFrontmatter(input, preOld, { nowIso: now, originVerified });
      const contentHash = computeEntryContentHash(next, next.sensitivity === 'L2' ? '' : input.body);
      decisionGovRecord = DecisionGovernanceRecordSchema.parse({
        entry_id: next.id,
        revision: {
          entry_id: next.id,
          version: next.version,
          content_hash: contentHash,
        },
        confirmed_by: actorUserId,
        confirmed_at: now,
        execution_status: 'unknown',
        implementation_evidence: [],
        validation_evidence: [],
      });
      extraFiles.push({
        relPath: `governance/decisions/${next.id}.json`,
        content: `${JSON.stringify(decisionGovRecord, null, 2)}\n`,
      });
    }

    applyArchive(
      this,
      input,
      {
        actorUserId,
        actorClientId: 'admin-ui',
        message: `approve(${effectiveFm.domain}): ${prop.new_summary_line}`,
      },
      () => {
        if (!this.controlDb.resolveProposalStatusIfPending(proposalId, 'APPROVED', now)) {
          throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', '提案已处理');
        }
      },
      writeSealed,
      {
        nowIso: now,
        originVerified,
        ...(precomputedTodoFm ? { precomputedFrontmatter: precomputedTodoFm } : {}),
        extraFiles,
        afterIndexUpsert: () => {
          if (decisionGovRecord) {
            this.indexDb.upsertDecisionGovernance(decisionGovRecord);
          }
        },
      },
    );
    this.sessionEcho.remove(effectiveFm.id);
    if (sealed) this.vaultStore.deleteQuarantine(proposalId);
    this.auditStore.append({
      timestamp: now,
      actor_user_id: actorUserId,
      actor_client_id: 'admin-ui',
      action: 'PROPOSAL_APPROVED',
      target_ids: [effectiveFm.id],
      result: `OK:${proposalId}`,
    });
    return effectiveFm.id;
  }

  /**
   * Updates execution status and implementation/validation evidence for an adopted decision.
   * Writes ONLY `repo/governance/decisions/{entryId}.json` without modifying the decision's
   * Markdown file or version (M03, INV-10).
   */
  updateDecisionExecution(
    actor: GovernanceActor,
    opts: UpdateDecisionExecutionInput,
  ): DecisionGovernanceRecord {
    if (!actor.verifiedSession || !actor.userId) {
      throw new FkbError('ERR_UNAUTHORIZED', '更新决定执行状态须登录绑定 user_id 的管理面会话');
    }
    const status = parseSchemaOrInvalid(ExecutionStatusEnum, opts.executionStatus);
    const implRefs = (opts.implementationEvidence ?? []).map((r) =>
      parseSchemaOrInvalid(RevisionRefSchema, r),
    );
    const valRefs = (opts.validationEvidence ?? []).map((r) =>
      parseSchemaOrInvalid(RevisionRefSchema, r),
    );
    const scope =
      opts.validationScope !== undefined
        ? parseSchemaOrInvalid(ValidationScopeSchema, opts.validationScope)
        : undefined;

    // INV-01: L3 check on validationScope before any disk/SQLite/log write
    if (scope) {
      const l3 = detectL3Violation(`${scope.environment}\n${scope.coverage}`);
      if (l3) {
        throw new FkbError('ERR_L3_RAW_FORBIDDEN', `validation_scope 触发 L3 规则 (${l3})`);
      }
    }

    const actorUser = this.controlDb.getUser(actor.userId);
    if (!actorUser || actorUser.status !== 'ACTIVE') {
      throw new FkbError('ERR_UNAUTHORIZED', '当前会话用户不可用');
    }

    const entryRow = this.indexDb.getEntryMeta(opts.entryId);
    if (!entryRow || entryRow.stage === 'deleted') {
      throw new FkbError('ERR_NOT_FOUND', `决定条目 ${opts.entryId} 不存在`);
    }
    if (entryRow.type !== 'decision') {
      throw new FkbError('ERR_INVALID_ARGUMENT', '仅 decision 类型条目支持更新执行状态');
    }
    if (
      !canUserArbitrateSpace(actorUser, {
        audience: entryRow.audience as Audience,
        owner_id: entryRow.owner_id,
        domain: entryRow.domain,
      })
    ) {
      throw new FkbError('ERR_SPACE_FORBIDDEN', '当前登录用户无权更新该空间决定的执行进度');
    }

    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    const nowMs = nowDate.getTime();
    const fm = rowToFrontmatter(entryRow);
    const contentHash = entryRow.content_hash || computeEntryContentHash(fm, entryRow.body_plain ?? '');
    const existingGov = this.indexDb.getDecisionGovernance(entryRow.id);
    if (
      !existingGov ||
      existingGov.revision.version !== fm.version ||
      existingGov.revision.content_hash !== contentHash
    ) {
      throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', '该版本决定尚未经人工确认采纳，无法登记执行进度');
    }

    const actorAuthCtx: AuthContext = {
      user: {
        user_id: actorUser.user_id,
        display_name: actorUser.display_name,
        role: actorUser.role,
        allowed_workspaces: parseWorkspacesJson(actorUser.allowed_workspaces_json),
        l2_arbiter_user_id: actorUser.l2_arbiter_user_id,
      },
      client: {
        client_id: 'admin-ui',
        user_id: actorUser.user_id,
        label: 'Admin Console',
        allowed_audiences: ['private', 'family', 'workspace'],
        workspace_whitelist: null,
        can_curate: false,
      },
    };

    const verifyRefs = (refs: RevisionRef[], label: string): void => {
      for (const ref of refs) {
        if (ref.entry_id === entryRow.id) {
          throw new FkbError('ERR_INVALID_ARGUMENT', `${label}不能引用决定条目自身`);
        }
        if (!isEvidenceRefVerifiableForCaller(this.indexDb, actorAuthCtx, ref, nowMs)) {
          throw new FkbError(
            'ERR_INVALID_ARGUMENT',
            `${label} ${ref.entry_id} 不可见、已失效或版本摘要不匹配`,
          );
        }
      }
    };

    let nextImpl: RevisionRef[] = [];
    let nextVal: RevisionRef[] = [];
    let nextScope: ValidationScope | undefined;

    if (status === 'implemented') {
      if (implRefs.length === 0) {
        throw new FkbError('ERR_INVALID_ARGUMENT', '升级为 implemented 必须引用至少一条可核实的执行记录');
      }
      verifyRefs(implRefs, '实施证据');
      nextImpl = implRefs;
    } else if (status === 'validated') {
      const effectiveImpl = implRefs.length > 0 ? implRefs : existingGov.implementation_evidence;
      if (effectiveImpl.length === 0) {
        throw new FkbError('ERR_INVALID_ARGUMENT', '升级为 validated 必须同时具备可核实的实施证据');
      }
      if (valRefs.length === 0) {
        throw new FkbError('ERR_INVALID_ARGUMENT', '升级为 validated 必须引用至少一条独立验证证据');
      }
      verifyRefs(effectiveImpl, '实施证据');
      verifyRefs(valRefs, '验证证据');
      const implIds = new Set(effectiveImpl.map((r) => r.entry_id));
      if (!valRefs.some((r) => !implIds.has(r.entry_id))) {
        throw new FkbError('ERR_INVALID_ARGUMENT', '验证证据必须独立于实施证据');
      }
      nextImpl = effectiveImpl;
      nextVal = valRefs;
      nextScope = scope ?? existingGov.validation_scope;
    }

    const updated = DecisionGovernanceRecordSchema.parse({
      ...existingGov,
      execution_status: status,
      status_updated_by: actorUser.user_id,
      status_updated_at: nowIso,
      implementation_evidence: nextImpl,
      validation_evidence: nextVal,
      ...(nextScope ? { validation_scope: nextScope } : {}),
    });

    publishArchive(
      this,
      [],
      {
        message: `governance(decision): update ${entryRow.id} status=${status}`,
        actorUserId: actorUser.user_id,
        actorClientId: 'admin-ui',
      },
      () => {},
      undefined,
      [
        {
          relPath: `governance/decisions/${entryRow.id}.json`,
          content: `${JSON.stringify(updated, null, 2)}\n`,
        },
      ],
      () => {
        this.indexDb.upsertDecisionGovernance(updated);
      },
    );

    this.auditStore.append({
      timestamp: nowIso,
      actor_user_id: actorUser.user_id,
      actor_client_id: 'admin-ui',
      action: 'DECISION_EXECUTION_UPDATED',
      target_ids: [entryRow.id],
      result: `OK:${status}`,
    });

    return updated;
  }

  /** Saves a declarative v1.4 question-organized domain pack rule to Git (`repo/governance/domain-packs/`). */
  saveDomainPackRule(actor: GovernanceActor | undefined, rawRule: DomainPackRule): DomainPackRule {
    const rule = parseSchemaOrInvalid(DomainPackRuleSchema, rawRule);
    const l3 = detectL3Violation(`${rule.question}\n${rule.purpose}`);
    if (l3) {
      throw new FkbError('ERR_L3_RAW_FORBIDDEN', `Domain pack rule triggered L3 pattern (${l3})`);
    }
    let actorUserId = 'admin';
    if (actor) {
      const user = this.controlDb.getUser(actor.userId);
      if (!user || user.status !== 'ACTIVE' || user.role !== 'admin') {
        throw new FkbError('ERR_SPACE_FORBIDDEN', '仅管理员可维护场景域包规则');
      }
      actorUserId = user.user_id;
    }

    publishArchive(
      this,
      [],
      {
        message: `governance(domain-pack): save ${rule.pack_id}`,
        actorUserId,
        actorClientId: 'admin-ui',
      },
      () => {},
      undefined,
      [
        {
          relPath: `governance/domain-packs/${rule.pack_id}.json`,
          content: `${JSON.stringify(rule, null, 2)}\n`,
        },
      ],
      () => {
        this.indexDb.upsertDomainPack(rule);
      },
    );

    return rule;
  }

  approveTicket(ticketId: string, ttlMinutes = 15, maxReads = 3): void {
    const expiresAt = new Date(this.now().getTime() + ttlMinutes * 60 * 1000).toISOString();
    this.controlDb.approveAccessTicket(ticketId, expiresAt, maxReads);
  }

  /**
   * Reverts an auto-committed steward batch in reverse chronological order and rebuilds index (INV-08, P5).
   */
  rollbackBatch(batchId: string): RevertBatchResult {
    const rows = this.controlDb
      .listBatchCommits(batchId)
      .filter((r) => r.reverted_at === null);
    const shas = rows.map((r) => r.commit_sha);
    const result = this.gitRepo.revertCommits(shas);
    const nowIso = formatIsoWithOffset(this.now());

    for (const sha of result.revertedShas) {
      this.controlDb.markBatchCommitReverted(sha, nowIso);
    }

    // Reconcile index.sqlite so deleted/reverted entries disappear from FTS, history, heat map, and slices (INV-08)
    this.indexDb.close();
    rebuildIndex(this.paths.root);
    this.indexDb = new IndexDatabase(this.paths.indexDbFile);

    this.auditStore.append({
      timestamp: nowIso,
      actor_user_id: 'admin',
      actor_client_id: 'admin-ui',
      action: 'BATCH_ROLLBACK',
      target_ids: rows.map((r) => r.entry_id),
      result: result.conflictSha ? `PARTIAL_CONFLICT:${result.conflictSha}` : `OK:${batchId}`,
    });

    return result;
  }

  /**
   * Directly deletes an entry (admin action) and propagates cleanup to index, history, FTS & dependent observations (INV-08).
   */
  adminDeleteEntry(entryId: string, actorUserId: string): void {
    const row = this.indexDb.getEntryMeta(entryId);
    if (!row) return;
    const nowIso = formatIsoWithOffset(this.now());
    const fm = {
      ...rowToFrontmatter(row),
      stage: 'deleted' as const,
      deprecated_at: nowIso,
    };
    publishArchive(
      this,
      [{ frontmatter: fm, body: '' }],
      {
        message: `delete(${fm.domain}): admin delete ${entryId}`,
        actorUserId,
        actorClientId: 'admin-ui',
      },
      () => {},
    );
  }
}
