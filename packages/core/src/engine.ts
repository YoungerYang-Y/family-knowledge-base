import { applyArchive, checkArchiveTarget, parseQueuedChange, rowToFrontmatter } from './archive.js';
import { buildContext, searchEntries } from './retrieval.js';
import { detectL3Violation, VaultKeyring } from '@fkb/crypto';
import {
  CaptureInputSchema,
  FkbError,
  GetInputSchema,
  ProposeInputSchema,
  RequestAccessInputSchema,
  type Audience,
  type CaptureInput,
  type CaptureOutput,
  type ContextInput,
  type ContextOutput,
  type EntryFrontmatter,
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
  publishArchive,
  VaultL2Store,
  type SealedArchivedL2Payload,
  type EntryMetaRow,
  type FkbDataPaths,
  type RevertBatchResult,
} from '@fkb/storage';
import { canAccessSpace, type AuthContext } from './authz.js';
import { isSuspectedL2 } from './l2-detector.js';
import { evaluateProposalRoute, type ExistingEntrySnapshot } from './rules-engine.js';
import { SessionEchoCache } from './session-echo.js';
import { wrapAuthoredData } from './untrusted.js';

export interface FkbCoreEngineOptions {
  dataDir: string;
  keyring: VaultKeyring;
  idempotencyHmacKey?: string;
  now?: () => Date;
}

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

function formatIsoWithOffset(date: Date): string {
  return date.toISOString();
}

function buildAutoBatchId(clientId: string, now: Date): string {
  const iso = now.toISOString().slice(0, 13).replace(/[-:T]/g, '');
  return `batch-${iso}-${clientId}`;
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
      this.idempotencyHmacKey = this.controlDb.resolveIdempotencyKey(this.paths.configDir, opts.idempotencyHmacKey);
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

  get dryRun(): boolean {
    const val = this.controlDb.getState('auto_archive_dry_run');
    return val === null ? true : val === 'true';
  }

  setDryRun(enabled: boolean): void {
    this.controlDb.setState('auto_archive_dry_run', enabled ? 'true' : 'false', formatIsoWithOffset(this.now()));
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
    return buildContext(this.indexDb, ctx, rawInput, this.now());
  }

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
    const input = GetInputSchema.parse(rawInput);
    const visibleRows: EntryMetaRow[] = [];
    const missingIds: string[] = [];

    for (const id of input.ids) {
      const row = this.indexDb.getEntryMeta(id);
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
      visibleRows.push(row);
    }

    const entityIds = visibleRows.filter(r => r.type === 'entity' && r.sensitivity !== 'L2').map(r => r.id);
    const related = new Map(entityIds.map(id => [id, [] as EntryMetaRow[]]));
    const ticket = input.ticket_id ? this.controlDb.getAccessTicket(input.ticket_id) : null;
    const allowed = new Set<string>(ticket ? JSON.parse(ticket.target_ids_json) : []);
    const targets = new Set(visibleRows.filter(r => r.sensitivity === 'L2').map(r => r.id));
    for (const row of this.indexDb.listRelatedEntries(entityIds)) {
      if (!canAccessSpace(ctx, {
        audience: row.audience as Audience, owner_id: row.owner_id ?? undefined, domain: row.domain,
      })) continue;
      if (row.sensitivity === 'L2' && (!this.keyring.isUnlocked || !allowed.has(row.id))) continue;
      const relations = JSON.parse(row.relations_json) as EntryFrontmatter['relations'];
      for (const id of new Set(relations.map(r => r.target_id))) {
        if (id === row.id || !related.has(id)) continue;
        related.get(id)!.push(row);
        if (row.sensitivity === 'L2') targets.add(row.id);
      }
    }

    // 一整单只占用一次额度，直接读取和切片共用同一批解密结果。
    const decrypted = new Map<string, SealedArchivedL2Payload>();
    if (targets.size) {
      const ids = [...targets];
      if (!input.ticket_id) {
        throw new FkbError('ERR_L2_TICKET_REQUIRED', 'Accessing L2 entries requires an approved access ticket', { target_ids: ids });
      }
      this.validateTicketForTargets(ctx, input.ticket_id, ids, undefined, true);
      let success = false;
      try {
        for (const id of ids) decrypted.set(id, await this.vaultStore.unsealArchived(id));
        if (!this.keyring.isUnlocked) throw new FkbError('ERR_VAULT_LOCKED', 'Vault keyring is locked');
        success = true;
      } finally {
        this.auditStore.append({
          timestamp: this.now().toISOString(), actor_user_id: ctx.user.user_id,
          actor_client_id: ctx.client.client_id, action: 'TICKET_CONSUME',
          target_ids: ids, result: `${success ? 'OK' : 'DECRYPT_FAILED'}:${input.ticket_id}`,
        });
      }
    }

    const bodyFor = (row: EntryMetaRow) => wrapAuthoredData(
      ctx.user.user_id, row, decrypted.get(row.id)?.body ?? row.body_plain ?? '',
    );
    const items = visibleRows.map((row): GetOutput['items'][number] => {
      const fm = rowToFrontmatter(row);
      const ext = decrypted.get(row.id)?.ext;
      const slice = related.get(row.id)?.map(r => ({
        id: r.id, version: r.version, type: r.type as EntryFrontmatter['type'],
        sensitivity: r.sensitivity as EntryFrontmatter['sensitivity'], stub_title: r.stub_title,
        body: bodyFor(r), locked_l2: false,
      }));
      return {
        id: row.id, frontmatter: ext ? { ...fm, ext } : fm, body: bodyFor(row), locked_l2: false,
        ...(slice ? { slice_entries: slice } : {}),
      };
    });
    return { items, missing_ids: missingIds };
  }

  /* ============================ 4. capture ============================ */

  async capture(ctx: AuthContext, rawInput: CaptureInput): Promise<CaptureOutput> {
    const input = CaptureInputSchema.parse(rawInput);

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
        // Default audience: workspace if coding-only credential, else private (family must be explicit)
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
          });

          this.controlDb.insertProposal({
            proposal_id: proposalId,
            proposer_user_id: ctx.user.user_id,
            proposer_client_id: ctx.client.client_id,
            exception_type: 'SENSITIVITY_FUSE',
            target_entry_id: captureId,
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
    const input = ProposeInputSchema.parse(rawInput);

    // INV-01: Sync L3 check across all free-text fields before any disk/SQLite/log write
    const l3ScanSurface = [
      input.body,
      input.change_summary,
      input.frontmatter.stub_title,
      input.frontmatter.source.session_ref ?? '',
      input.frontmatter.redline_l1_summary ?? '',
      input.frontmatter.aliases.join(' '),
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

        // 两处来源都会影响流水的整理状态。已压实的历史来源没有活跃行。
        const sourceIds = [...new Set([...input.frontmatter.source.capture_ids, ...input.source_capture_ids])];
        if (sourceIds.length) {
          const sources = this.indexDb.db.prepare(
            'SELECT audience, owner_id, domain FROM captures_recent WHERE id IN (SELECT value FROM json_each(?))',
          ).all(JSON.stringify(sourceIds)) as Array<{ audience: Audience; owner_id: string | null; domain: string }>;
          for (const source of sources) {
            this.assertSpaceAccess(ctx, { ...source, owner_id: source.owner_id ?? undefined });
          }
        }
        const existingRow = checkArchiveTarget(this.indexDb, input);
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
            sensitivity: existingRow.sensitivity as ExistingEntrySnapshot['sensitivity'],
            importance: existingRow.importance as ExistingEntrySnapshot['importance'],
            type: existingRow.type as ExistingEntrySnapshot['type'],
            created_by: existingRow.created_by,
            updated_by: existingRow.updated_by,
            is_redline: existingRow.is_redline === 1,
          };

          // 管家修改已归档 L2 时必须持有对应整理票据。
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

        const nowDate = this.now();
        const nowIso = formatIsoWithOffset(nowDate);
        const batchId = input.batch_id ?? buildAutoBatchId(ctx.client.client_id, nowDate);
        const since24hIso = new Date(nowDate.getTime() - TWENTY_FOUR_HOURS_MS).toISOString();

        const stewardBatchCount = ctx.client.can_curate
          ? this.controlDb.listBatchCommits(batchId).filter((r) => r.reverted_at === null).length
          : 0;
        const steward24hCount = ctx.client.can_curate
          ? this.controlDb.countAutoCommitsSince(ctx.client.client_id, since24hIso)
          : 0;

        const decision = evaluateProposalRoute({
          ctx,
          action: input.action,
          frontmatter: input.frontmatter,
          existing: existingSnapshot,
          dryRun: this.dryRun,
          stewardBatchCount,
          steward24hCount,
        });

        if (decision.kind === 'QUEUE') {
          const proposalId = generateUlid();
          const involvesL2 =
            input.frontmatter.sensitivity === 'L2' || existingSnapshot?.sensitivity === 'L2';

          let payloadRef: string;
          if (involvesL2) {
            // INV-02 & INV-03: Encrypt L2 proposal payload to quarantine (works when LOCKED)
            payloadRef = await this.vaultStore.sealQuarantine(proposalId, {
              action: input.action,
              target_id: input.target_id,
              base_version: input.base_version,
              frontmatter: input.frontmatter,
              body: input.body,
              change_summary: input.change_summary,
              source_capture_ids: input.source_capture_ids,
            });
          } else {
            payloadRef = JSON.stringify({
              action: input.action,
              target_id: input.target_id,
              base_version: input.base_version,
              frontmatter: input.frontmatter,
              body: input.body,
              source_capture_ids: input.source_capture_ids,
            });
          }

          this.controlDb.insertProposal({
            proposal_id: proposalId,
            proposer_user_id: ctx.user.user_id,
            proposer_client_id: ctx.client.client_id,
            exception_type: decision.exceptionType,
            target_entry_id: input.target_id ?? input.frontmatter.id,
            base_version: input.base_version ?? null,
            old_summary_line: existingSnapshot
              ? `${existingSnapshot.id} (v${existingSnapshot.version})`
              : null,
            new_summary_line: input.change_summary,
            source_line: `${ctx.user.user_id}/${ctx.client.client_id} (${input.source_capture_ids.length} captures)`,
            payload_ref: payloadRef,
            arbiter_user_id: ctx.user.l2_arbiter_user_id,
            created_at: nowIso,
          });

          return {
            status: 'QUEUED',
            proposal_id: proposalId,
            exception_type: decision.exceptionType,
            message: decision.reason,
          };
        }

        const fm = input.frontmatter;
        const response = (sha: string): ProposeOutput => ({
          status: 'COMMITTED', entry_id: fm.id, version: fm.version,
          git_commit_sha: sha, batch_id: batchId,
        });
        const commitSha = applyArchive(this, input, {
          message: `${input.action}(${fm.domain}): ${input.change_summary}`,
          actorUserId: ctx.user.user_id,
          actorClientId: ctx.client.client_id,
          batchId,
        }, (sha) => {
          if (ctx.client.can_curate) {
            this.controlDb.recordBatchCommit({
              commit_sha: sha, batch_id: batchId, entry_id: fm.id,
              previous_entry_id: input.target_id ?? null,
              client_id: ctx.client.client_id, committed_at: nowIso,
            });
          }
          save(response(sha));
        });
        return response(commitSha);
      },
    );
  }

  /* ======================== 6. request_access ========================= */

  requestAccess(ctx: AuthContext, rawInput: RequestAccessInput): RequestAccessOutput {
    const input = RequestAccessInputSchema.parse(rawInput);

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

  async approveProposal(proposalId: string): Promise<string> {
    const prop = this.controlDb.getProposal(proposalId);
    if (!prop || prop.status !== 'PENDING') throw new FkbError('ERR_NOT_FOUND', '提案不存在或已处理');
    const sealed = prop.payload_ref.endsWith('.sealed');
    if (sealed && !this.keyring.isUnlocked) throw new FkbError('ERR_VAULT_LOCKED', '批准前请先解锁');
    const payload = sealed
      ? await this.vaultStore.unsealQuarantine<Record<string, unknown>>(proposalId)
      : JSON.parse(prop.payload_ref) as Record<string, unknown>;
    const input = parseQueuedChange(prop, payload);
    const fm = input.frontmatter;
    const writeSealed = fm.sensitivity === 'L2'
      ? await this.vaultStore.prepareArchived({ id: fm.id, version: fm.version, body: input.body, ext: fm.ext })
      : undefined;

    // 解密或加密期间可能有其他裁决；复查后直到状态更新都不让出执行权。
    if (this.controlDb.getProposal(proposalId)?.status !== 'PENDING') {
      throw new FkbError('ERR_OPTIMISTIC_LOCK_CONFLICT', '提案已处理');
    }
    if (sealed && !this.keyring.isUnlocked) throw new FkbError('ERR_VAULT_LOCKED', '密钥环已锁定');
    const now = this.now().toISOString();
    applyArchive(this, input, {
      actorUserId: prop.arbiter_user_id,
      actorClientId: 'admin-ui',
      message: `approve(${fm.domain}): ${prop.new_summary_line}`,
    }, () => this.controlDb.resolveProposalStatus(proposalId, 'APPROVED', now), writeSealed);
    this.sessionEcho.remove(fm.id);
    if (sealed) this.vaultStore.deleteQuarantine(proposalId);
    this.auditStore.append({
      timestamp: now, actor_user_id: prop.arbiter_user_id, actor_client_id: 'admin-ui',
      action: 'PROPOSAL_APPROVED', target_ids: [fm.id], result: `OK:${proposalId}`,
    });
    return fm.id;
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

    // Reconcile index.sqlite so deleted/reverted entries disappear from FTS, heat map, and entity slices (INV-08)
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
   * Directly deprecates or deletes an entry (admin action) and propagates cleanup to index & FTS (INV-08).
   */
  adminDeleteEntry(entryId: string, actorUserId: string): void {
    const row = this.indexDb.getEntryMeta(entryId);
    if (!row) return;
    const fm = { ...rowToFrontmatter(row), stage: 'deleted' as const };
    publishArchive(this, [{ frontmatter: fm, body: '' }], {
      message: `delete(${fm.domain}): admin delete ${entryId}`,
      actorUserId,
      actorClientId: 'admin-ui',
    }, () => {});
  }
}
