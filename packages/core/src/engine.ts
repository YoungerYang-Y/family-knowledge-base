import { detectL3InPayload, VaultKeyring } from '@fkb/crypto';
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
  type ProposeContentOutput,
  type ProposeInput,
  type ProposeOutput,
  type ProposeToolInput,
  type RequestAccessInput,
  type RequestAccessOutput,
  type RequestAccessPendingOutput,
  type SearchInput,
  type SearchOutput,
} from '@fkb/schema';
import {
  AuditStreamStore,
  CaptureStreamStore,
  computeIdempotencyHmac,
  ControlDatabase,
  createAuthKeyResolver,
  ensureDataLayout,
  GitArchiveRepo,
  IndexDatabase,
  rebuildIndex,
  recoverPublication,
  VaultL2Store,
  type AuthKeyResolver,
  type AuthKeySourceOptions,
  type FkbDataPaths,
  type ProposalQueueRow,
  type RebuildIndexResult,
  type RevertBatchResult,
  type UserRow,
} from '@fkb/storage';
import { canUserArbitrateSpace, type AuthContext } from './authz.js';
import {
  dispatchValidatedProposeAction,
  executeCaptureAction,
  stripTotpField,
  type EngineWriteDispatchOps,
} from './engine-write-dispatch.js';
import { executeGetEntries } from './get-reader.js';
import { executeRequestAccess } from './governance-arbitration.js';
import {
  drainApprovalCleanups,
  isApprovalProgressReceipt,
  throwProgressReplayError,
} from './governance-batch-approve.js';
import {
  approveQueuedProposal,
  deleteArchivedEntryAsAdmin,
  rejectQueuedProposal,
  resolveTrustedProposalSpace,
  rollbackAutoCommitBatch,
  saveDeclarativeDomainPackRule,
  updateAdoptedDecisionExecution,
  type GovernanceActor,
  type PreparedProposalPublish,
  type PublishedProposalResult,
  type UpdateDecisionExecutionInput,
} from './governance.js';
import { buildContext, searchEntries } from './retrieval.js';
import { SessionEchoCache } from './session-echo.js';
import { parseSchemaOrThrow } from './validation.js';

export interface FkbCoreEngineOptions {
  dataDir: string;
  keyring: VaultKeyring;
  idempotencyHmacKey?: string;
  authKey?: AuthKeySourceOptions | AuthKeyResolver;
  now?: () => Date;
}

export interface WriteExecutionOptions {
  enforceWriteQuota?: () => void;
}

function isAuthKeyResolver(v: AuthKeySourceOptions | AuthKeyResolver): v is AuthKeyResolver {
  return typeof (v as AuthKeyResolver).requireKey === 'function';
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
  public readonly authKeyResolver: AuthKeyResolver;
  private readonly idempotencyHmacKey: string;
  private readonly inFlightIdempotency = new Map<
    string,
    { reqHash: string; promise: Promise<unknown> }
  >();
  private readonly now: () => Date;

  constructor(opts: FkbCoreEngineOptions) {
    this.paths = ensureDataLayout(opts.dataDir);
    this.keyring = opts.keyring;
    this.now = opts.now ?? (() => new Date());

    // 启动前先核对残留 archive-pending.json 发布日志与控制库检查点（v1.8 §3.3.2）
    const pubRecovery = recoverPublication(this.paths);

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
    this.authKeyResolver = opts.authKey
      ? isAuthKeyResolver(opts.authKey)
        ? opts.authKey
        : createAuthKeyResolver(this.controlDb, opts.authKey)
      : createAuthKeyResolver(this.controlDb);

    // 若崩溃恢复触发回滚或 Git HEAD 与索引检查点不一致，同步重建索引后再补做未完成审批收尾任务
    const gitHead = this.gitRepo.getHeadSha();
    const lastReconciled = this.controlDb.getState('last_reconciled_git_head');
    if (pubRecovery.rolledBack || (gitHead && lastReconciled && gitHead !== lastReconciled)) {
      this.reconcileIndex();
    }
    drainApprovalCleanups(this);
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

  private createWriteDispatchOps(): EngineWriteDispatchOps {
    return {
      assertIndexAvailable: () => this.assertIndexAvailable(),
      runIdempotent: <T>(
        clientId: string,
        toolName: string,
        idemKey: string,
        payload: unknown,
        fn: (save: (result: T) => void, reqHash: string) => Promise<T>,
      ) => this.runIdempotent<T>(clientId, toolName, idemKey, payload, fn),
    };
  }

  private assertNoRawL3(rawInput: unknown, toolName: string): void {
    const l3 = detectL3InPayload(rawInput);
    if (l3) {
      throw new FkbError(
        'ERR_L3_RAW_FORBIDDEN',
        `Detected forbidden L3 sensitive pattern (${l3}) in ${toolName} payload. Store raw secrets in external vault and propose an L3_POINTER card instead.`,
        { rule: l3 },
      );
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
    const parsed = JSON.parse(existing.response_json) as unknown;
    if (isApprovalProgressReceipt(parsed)) {
      throwProgressReplayError(this, parsed);
    }
    return { hit: true, response: parsed as T };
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

  /**
   * 异步幂等协调器（v1.8 §3.3.2）：
   * 1. 先查同进程 inFlightIdempotency，避免并发请求读到在途 APPROVAL_PROGRESS 误报故障；
   * 2. 再查 SQLite idempotency_store（完整回执原样返回；APPROVAL_PROGRESS 抛 ERR_STORAGE_FAILURE）。
   */
  private async runIdempotent<T>(
    clientId: string,
    toolName: string,
    idemKey: string,
    payload: unknown,
    fn: (save: (result: T) => void, reqHash: string) => Promise<T>,
  ): Promise<T> {
    const reqHash = computeIdempotencyHmac(this.idempotencyHmacKey, { toolName, payload });
    const flightKey = `${clientId}:${idemKey}`;
    const existingFlight = this.inFlightIdempotency.get(flightKey);
    if (existingFlight) {
      if (existingFlight.reqHash !== reqHash) {
        throw new FkbError(
          'ERR_IDEMPOTENCY_CONFLICT',
          `idempotency_key "${idemKey}" already in flight with a different payload`,
        );
      }
      return (await existingFlight.promise) as T;
    }

    const check = this.checkIdempotency<T>(clientId, toolName, idemKey, payload);
    if (check.hit) {
      return check.response;
    }

    const promise = (async () => {
      let saved = false;
      const save = (result: T) => {
        this.saveIdempotency(clientId, toolName, idemKey, reqHash, result);
        saved = true;
      };
      const response = await fn(save, reqHash);
      if (!saved && !this.controlDb.getIdempotency(idemKey, clientId)) {
        save(response);
      }
      return response;
    })().finally(() => {
      this.inFlightIdempotency.delete(flightKey);
    });

    this.inFlightIdempotency.set(flightKey, { reqHash, promise });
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

  async capture(
    ctx: AuthContext,
    rawInput: CaptureInput,
    opts?: WriteExecutionOptions,
  ): Promise<CaptureOutput> {
    // Step 1 (INV-01): 绝对最先执行纯内存同步 L3 检测
    this.assertNoRawL3(rawInput, 'capture');
    const input = parseSchemaOrThrow(CaptureInputSchema, rawInput);
    this.assertIndexAvailable();

    return this.runIdempotent<CaptureOutput>(
      ctx.client.client_id,
      'capture',
      input.idempotency_key,
      input,
      () => executeCaptureAction(this, ctx, input, opts),
    );
  }

  /* ============================ 5. propose ============================ */

  async propose(
    ctx: AuthContext,
    rawInput: ProposeInput,
    opts?: WriteExecutionOptions,
  ): Promise<ProposeContentOutput>;
  async propose(
    ctx: AuthContext,
    rawInput: ProposeToolInput,
    opts?: WriteExecutionOptions,
  ): Promise<ProposeOutput>;
  async propose(
    ctx: AuthContext,
    rawInput: ProposeToolInput | Record<string, unknown>,
    opts?: WriteExecutionOptions,
  ): Promise<ProposeOutput> {
    // Step 1 (INV-01): 绝对最先执行全载荷同步 L3 扫描（含 totp / reason / validation_scope / ext 键与值）
    this.assertNoRawL3(rawInput, 'propose');
    return dispatchValidatedProposeAction(this, this.createWriteDispatchOps(), ctx, rawInput, opts);
  }

  /* ======================== 6. request_access ========================= */

  requestAccess(
    ctx: AuthContext,
    rawInput: {
      action?: 'request';
      mode: 'curate' | 'consume';
      target_ids: string[];
      intent: string;
      idempotency_key: string;
    },
    opts?: WriteExecutionOptions,
  ): RequestAccessPendingOutput;
  requestAccess(
    ctx: AuthContext,
    rawInput: RequestAccessInput,
    opts?: WriteExecutionOptions,
  ): RequestAccessOutput;
  requestAccess(
    ctx: AuthContext,
    rawInput: RequestAccessInput | Record<string, unknown>,
    opts?: WriteExecutionOptions,
  ): RequestAccessOutput {
    // Step 1 (INV-01): 绝对最先执行全载荷同步 L3 检测（含 intent / totp / reason）
    this.assertNoRawL3(rawInput, 'request_access');

    const input = parseSchemaOrThrow(RequestAccessInputSchema, rawInput);
    this.assertIndexAvailable();

    // 规范化幂等载荷：action==='request' 保持旧四键字节级一致（INV-09），approve 剥离 totp
    const canonicalPayload =
      input.action === 'request'
        ? {
            mode: input.mode,
            target_ids: input.target_ids,
            intent: input.intent,
            idempotency_key: input.idempotency_key,
          }
        : stripTotpField(input as unknown as Record<string, unknown>);

    const idem = this.checkIdempotency<RequestAccessOutput>(
      ctx.client.client_id,
      'request_access',
      input.idempotency_key,
      canonicalPayload,
    );
    if (idem.hit) {
      return idem.response;
    }

    let saved = false;
    const save = (res: RequestAccessOutput) => {
      this.saveIdempotency(
        ctx.client.client_id,
        'request_access',
        input.idempotency_key,
        idem.reqHash,
        res,
      );
      saved = true;
    };

    const response = executeRequestAccess(
      this,
      ctx,
      input as RequestAccessInput & { action: 'request' | 'approve' | 'deny' },
      save,
      input.action === 'deny' ? undefined : opts,
    );
    if (!saved) save(response);
    return response;
  }

  /* ==================== Admin Governance Helpers ====================== */

  resolveTrustedProposalSpace(
    prop: ProposalQueueRow,
  ): { audience: Audience; owner_id?: string | null; domain: string } | null {
    return resolveTrustedProposalSpace(this.indexDb, prop);
  }

  rejectProposal(proposalId: string, actor?: GovernanceActor): ProposalQueueRow {
    return rejectQueuedProposal(this, proposalId, actor);
  }

  async approveProposal(
    proposalId: string,
    actor?: GovernanceActor,
    opts?: {
      beforeSyncPublish?: (prepared: PreparedProposalPublish) => void;
      finalizeExtra?: (prepared: PreparedProposalPublish, sha: string) => void;
      afterCommit?: (prepared: PreparedProposalPublish, result: PublishedProposalResult) => void;
    },
  ): Promise<string> {
    return approveQueuedProposal(this, proposalId, actor, opts);
  }

  updateDecisionExecution(
    actor: GovernanceActor,
    opts: UpdateDecisionExecutionInput,
  ): DecisionGovernanceRecord {
    return updateAdoptedDecisionExecution(this, actor, opts);
  }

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

  rollbackBatch(batchId: string): RevertBatchResult {
    return rollbackAutoCommitBatch(this, batchId);
  }

  adminDeleteEntry(entryId: string, actorUserId: string): void {
    deleteArchivedEntryAsAdmin(this, entryId, actorUserId);
  }
}
