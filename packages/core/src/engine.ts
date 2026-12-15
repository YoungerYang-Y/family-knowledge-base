import { buildContext, searchEntries } from './retrieval.js';
import { detectL3Violation, VaultKeyring } from '@fkb/crypto';
import {
  CaptureInputSchema,
  FkbError,
  RequestAccessInputSchema,
  type Audience,
  type CaptureInput,
  type CaptureOutput,
  type ContextInput,
  type ContextOutput,
  type DecisionGovernanceRecord,
  type DomainPackRule,
  type GetInput,
  type GetOutput,
  type ProposeInput,
  type ProposeOutput,
  type RequestAccessInput,
  type RequestAccessOutput,
  type SearchInput,
  type SearchOutput,
} from '@fkb/schema';
import {
  AuditStreamStore,
  CaptureStreamStore,
  computeIdempotencyHmac,
  ControlDatabase,
  ensureDataLayout,
  generateUlid,
  GitArchiveRepo,
  IndexDatabase,
  rebuildIndex,
  VaultL2Store,
  type FkbDataPaths,
  type ProposalQueueRow,
  type RebuildIndexResult,
  type RevertBatchResult,
  type UserRow,
} from '@fkb/storage';
import { canAccessSpace, canUserArbitrateSpace, type AuthContext } from './authz.js';
import { executeGetEntries } from './get-reader.js';
import {
  approveQueuedProposal,
  deleteArchivedEntryAsAdmin,
  rejectQueuedProposal,
  resolveTrustedProposalSpace,
  rollbackAutoCommitBatch,
  saveDeclarativeDomainPackRule,
  updateAdoptedDecisionExecution,
  type GovernanceActor,
  type UpdateDecisionExecutionInput,
} from './governance.js';
import { isSuspectedL2 } from './l2-detector.js';
import { executeValidatedPropose, validateProposeInput } from './propose-pipeline.js';
import { SessionEchoCache } from './session-echo.js';
import { parseSchemaOrThrow } from './validation.js';

export interface FkbCoreEngineOptions {
  dataDir: string;
  keyring: VaultKeyring;
  idempotencyHmacKey?: string;
  now?: () => Date;
}

function formatIsoWithOffset(date: Date): string {
  return date.toISOString();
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

  private assertIndexAvailable(): void {
    if (!this.indexDb.db.open) throw new Error('ERR_INDEX_RECOVERY_REQUIRED');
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
    this.assertIndexAvailable();
    return buildContext(this.indexDb, ctx, rawInput, this.now(), this.controlDb);
  }

  /* ============================ 2. search ============================= */

  search(ctx: AuthContext, rawInput: SearchInput): SearchOutput {
    this.assertIndexAvailable();
    return searchEntries(this.indexDb, this.sessionEcho, ctx, rawInput, this.now());
  }

  /* ============================== 3. get ============================== */

  async get(ctx: AuthContext, rawInput: GetInput): Promise<GetOutput> {
    this.assertIndexAvailable();
    return executeGetEntries(this, ctx, rawInput, this.now());
  }

  /* ============================ 4. capture ============================ */

  async capture(ctx: AuthContext, rawInput: CaptureInput): Promise<CaptureOutput> {
    const input = parseSchemaOrThrow(CaptureInputSchema, rawInput);

    // INV-01: Synchronous L3 hard-block BEFORE any disk write, SQLite insert, or log
    const l3Violation = detectL3Violation(input.content);
    if (l3Violation) {
      throw new FkbError(
        'ERR_L3_RAW_FORBIDDEN',
        `Detected forbidden L3 sensitive pattern (${l3Violation}). Store raw secrets in external vault and propose an L3_POINTER card instead.`,
        { rule: l3Violation },
      );
    }

    // 索引不可用时不能先追加 JSONL，否则失败重试会产生多条流水。
    this.assertIndexAvailable();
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
    const input = validateProposeInput(rawInput);
    this.assertIndexAvailable();
    // INV-09: Coalesced async idempotency
    return this.runIdempotent<ProposeOutput>(
      ctx.client.client_id,
      'propose',
      input.idempotency_key,
      input,
      (save) => executeValidatedPropose(this, ctx, input, save),
    );
  }

  /* ======================== 6. request_access ========================= */

  requestAccess(ctx: AuthContext, rawInput: RequestAccessInput): RequestAccessOutput {
    this.assertIndexAvailable();
    const input = parseSchemaOrThrow(RequestAccessInputSchema, rawInput);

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
    return resolveTrustedProposalSpace(this.indexDb, prop);
  }

  /**
   * Rejects a pending proposal with strict space arbitration and atomic single-resolution (P0-02).
   */
  rejectProposal(proposalId: string, actor?: GovernanceActor): ProposalQueueRow {
    return rejectQueuedProposal(this, proposalId, actor);
  }

  async approveProposal(proposalId: string, actor?: GovernanceActor): Promise<string> {
    return approveQueuedProposal(this, proposalId, actor);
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
    return updateAdoptedDecisionExecution(this, actor, opts);
  }

  /** Saves a declarative v1.4 question-organized domain pack rule to Git (`repo/governance/domain-packs/`). */
  saveDomainPackRule(actor: GovernanceActor | undefined, rawRule: DomainPackRule): DomainPackRule {
    return saveDeclarativeDomainPackRule(this, actor, rawRule);
  }

  approveTicket(ticketId: string, ttlMinutes = 15, maxReads = 3): void {
    const expiresAt = new Date(this.now().getTime() + ttlMinutes * 60 * 1000).toISOString();
    this.controlDb.approveAccessTicket(ticketId, expiresAt, maxReads);
  }

  /** 重建失败时旧库可能已与 Git 分叉，只有重建成功才重新提供读写。 */
  reconcileIndex(): RebuildIndexResult {
    if (this.indexDb.db.open) this.indexDb.close();
    const result = rebuildIndex(this.paths.root);
    this.indexDb = new IndexDatabase(this.paths.indexDbFile);
    return result;
  }

  /**
   * Reverts an auto-committed steward batch in reverse chronological order and rebuilds index (INV-08, P5).
   */
  rollbackBatch(batchId: string): RevertBatchResult {
    return rollbackAutoCommitBatch(this, batchId);
  }

  /**
   * Directly deletes an entry (admin action) and propagates cleanup to index, history, FTS & dependent observations (INV-08).
   */
  adminDeleteEntry(entryId: string, actorUserId: string): void {
    deleteArchivedEntryAsAdmin(this, entryId, actorUserId);
  }
}
