import { randomBytes } from 'node:crypto';
import { detectL3Violation, VaultKeyring } from '@fkb/crypto';
import {
  CaptureInputSchema,
  ContextInputSchema,
  EntryFrontmatterSchema,
  FkbError,
  GetInputSchema,
  ProposeInputSchema,
  RequestAccessInputSchema,
  SearchInputSchema,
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
  VaultL2Store,
  type EntryMetaRow,
  type FkbDataPaths,
  type RevertBatchResult,
} from '@fkb/storage';
import { canAccessSpace, type AuthContext } from './authz.js';
import { isSuspectedL2 } from './l2-detector.js';
import { evaluateProposalRoute, type ExistingEntrySnapshot } from './rules-engine.js';
import { SessionEchoCache } from './session-echo.js';
import { wrapUntrustedData } from './untrusted.js';

export interface FkbCoreEngineOptions {
  dataDir: string;
  keyring: VaultKeyring;
  idempotencyHmacKey?: string;
  now?: () => Date;
}

const STAGE_DECAY: Record<string, number> = {
  archived: 1.0,
  frozen: 0.6,
  superseded: 0.25,
};

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

function formatIsoWithOffset(date: Date): string {
  return date.toISOString();
}

function rowToFrontmatter(row: EntryMetaRow): EntryFrontmatter {
  const raw = {
    id: row.id,
    version: row.version,
    supersedes_id: row.supersedes_id ?? undefined,
    stage: row.stage,
    sensitivity: row.sensitivity,
    importance: row.importance,
    audience: row.audience,
    owner_id: row.owner_id ?? undefined,
    created_by: row.created_by,
    updated_by: row.updated_by,
    type: row.type,
    is_calibration: row.is_calibration === 1,
    is_redline: row.is_redline === 1,
    redline_l1_summary: row.redline_l1_summary ?? undefined,
    domain: row.domain,
    scope: row.scope,
    recorded_at: row.recorded_at,
    valid_from: row.valid_from,
    valid_until: row.valid_until ?? undefined,
    source: {
      user_id: row.created_by,
      client_id: 'indexed',
      capture_ids: [],
    },
    confidence: row.confidence,
    aliases: JSON.parse(row.aliases_json) as string[],
    relations: JSON.parse(row.relations_json) as EntryFrontmatter['relations'],
    attachments: [],
    stub_title: row.stub_title,
    ext: row.ext_json ? (JSON.parse(row.ext_json) as Record<string, unknown>) : undefined,
  };
  return EntryFrontmatterSchema.parse(raw);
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
    this.indexDb = new IndexDatabase(this.paths.indexDbFile);
    this.gitRepo = new GitArchiveRepo(this.paths.repoDir);
    this.gitRepo.init();
    this.vaultStore = new VaultL2Store(this.paths.vaultL2Dir, this.keyring);
    this.captureStore = new CaptureStreamStore(this.paths.capturesDir);
    this.auditStore = new AuditStreamStore(this.paths.auditDir);
    this.sessionEcho = new SessionEchoCache();
    this.idempotencyHmacKey = opts.idempotencyHmacKey ?? randomBytes(32).toString('hex');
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
    fn: () => Promise<T>,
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
      const response = await fn();
      this.saveIdempotency(clientId, toolName, idemKey, check.reqHash, response);
      return response;
    })().finally(() => {
      this.inFlightIdempotency.delete(flightKey);
    });

    this.inFlightIdempotency.set(flightKey, { reqHash: check.reqHash, promise });
    return await promise;
  }

  /* ============================ 1. context ============================ */

  context(ctx: AuthContext, rawInput: ContextInput = { include_domain_pack: false }): ContextOutput {
    const input = ContextInputSchema.parse(rawInput);
    const nowDate = this.now();
    const cutoffMs = nowDate.getTime() - FOURTEEN_DAYS_MS;

    // Hard-filter frozen/superseded/deprecated/deleted from heat map (P4)
    const rows = this.indexDb.db
      .prepare(`SELECT * FROM entries_meta WHERE stage = 'archived' ORDER BY id ASC`)
      .all() as EntryMetaRow[];

    const visible = rows.filter((r) =>
      canAccessSpace(ctx, {
        audience: r.audience as Audience,
        owner_id: r.owner_id ?? undefined,
        domain: r.domain,
      }),
    );

    const entitiesDirectory = visible
      .filter((r) => r.type === 'entity')
      .map((r) => ({
        id: r.id,
        stub_title: r.stub_title,
        aliases: JSON.parse(r.aliases_json) as string[],
        domain: r.domain,
        audience: r.audience as Audience,
        type: r.type as EntryFrontmatter['type'],
      }))
      .sort((a, b) => a.stub_title.localeCompare(b.stub_title) || a.id.localeCompare(b.id));

    const calibrations = visible
      .filter((r) => r.is_calibration === 1 && r.sensitivity !== 'L2')
      .map((r) => ({
        id: r.id,
        domain: r.domain,
        stub_title: r.stub_title,
        summary: (r.body_plain ?? r.stub_title).slice(0, 200),
      }))
      .sort((a, b) => a.domain.localeCompare(b.domain) || a.id.localeCompare(b.id));

    const redlines = visible
      .filter((r) => r.is_redline === 1 && r.redline_l1_summary)
      .map((r) => ({
        id: r.id,
        domain: r.domain,
        redline_l1_summary: r.redline_l1_summary!,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));

    const activeFocus = visible
      .filter(
        (r) =>
          (r.type === 'goal' || r.type === 'decision' || r.type === 'project') &&
          Date.parse(r.recorded_at) >= cutoffMs,
      )
      .map((r) => ({
        id: r.id,
        type: r.type as EntryFrontmatter['type'],
        domain: r.domain,
        stub_title: r.stub_title,
        updated_at: r.recorded_at,
      }))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, 10);

    let domainPack: ContextOutput['domain_pack'];
    if (input.domain && input.include_domain_pack) {
      domainPack = visible
        .filter(
          (r) =>
            r.domain === input.domain &&
            r.sensitivity !== 'L2' &&
            (r.importance === 'high' || r.importance === 'critical'),
        )
        .map((r) => ({
          id: r.id,
          stub_title: r.stub_title,
          importance: r.importance as 'high' | 'critical',
          summary: (r.body_plain ?? r.stub_title).slice(0, 200),
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
    }

    let stewardSummary: ContextOutput['steward_summary'];
    if (ctx.client.can_curate) {
      const unconsolidated = this.indexDb
        .listRecentCaptures(true)
        .filter((c) =>
          canAccessSpace(ctx, {
            audience: c.audience,
            owner_id: c.owner_id ?? undefined,
            domain: c.domain,
          }),
        );
      const pendingL2 = visible.filter((r) => r.sensitivity === 'L2').map((r) => r.id);
      stewardSummary = {
        unconsolidated_l1_count: unconsolidated.length,
        pending_l2_stub_ids: pendingL2,
      };
    }

    return {
      generated_at: formatIsoWithOffset(nowDate),
      entities_directory: entitiesDirectory,
      calibrations,
      redlines,
      active_focus: activeFocus,
      ...(domainPack !== undefined ? { domain_pack: domainPack } : {}),
      ...(stewardSummary !== undefined ? { steward_summary: stewardSummary } : {}),
    };
  }

  /* ============================ 2. search ============================= */

  search(ctx: AuthContext, rawInput: SearchInput): SearchOutput {
    const input = SearchInputSchema.parse(rawInput);
    const queryLower = input.query.trim().toLowerCase();
    const results: SearchOutput['results'] = [];

    // 1. Archived/frozen/superseded entries via FTS5 + alias boost + stage decay
    // Skip archived entries when caller explicitly requests unconsolidated captures only.
    if (!input.unconsolidated_only) {
      const ftsHits = queryLower ? this.indexDb.searchFts(input.query, 50) : [];
      const ftsRankById = new Map<string, number>();
      for (const hit of ftsHits) {
        ftsRankById.set(hit.id, hit.rank);
      }

      const allMeta = this.indexDb.db
        .prepare(`SELECT * FROM entries_meta WHERE stage IN ('archived', 'frozen', 'superseded')`)
        .all() as EntryMetaRow[];

      for (const row of allMeta) {
        if (
          !canAccessSpace(ctx, {
            audience: row.audience as Audience,
            owner_id: row.owner_id ?? undefined,
            domain: row.domain,
          })
        ) {
          continue;
        }
        if (input.domain && row.domain !== input.domain) continue;
        if (input.types && !input.types.includes(row.type as EntryFrontmatter['type'])) continue;

        const aliases = JSON.parse(row.aliases_json) as string[];
        const exactAliasHit =
          queryLower.length > 0 &&
          aliases.some(
            (a) => a.toLowerCase() === queryLower || queryLower.includes(a.toLowerCase()),
          );
        const ftsRank = ftsRankById.get(row.id);

        if (queryLower.length > 0 && ftsRank === undefined && !exactAliasHit) {
          continue;
        }

        const baseScore = ftsRank !== undefined ? 1 / (1 + Math.abs(ftsRank)) : 0.4;
        const aliasBonus = exactAliasHit ? 0.5 : 0;
        const decay = STAGE_DECAY[row.stage] ?? 0.25;
        const score = Number(((baseScore + aliasBonus) * decay).toFixed(4));

        const isL2 = row.sensitivity === 'L2';
        let snippet: string;
        if (isL2) {
          snippet = `[LOCKED_L2] ${row.stub_title} (${row.domain}) — 请调 request_access 申领定向访问票据`;
        } else {
          const rawSnippet = (row.body_plain ?? row.stub_title).slice(0, 240);
          const prefixed = row.stage === 'frozen' ? `[已完结冷冻] ${rawSnippet}` : rawSnippet;
          snippet =
            row.updated_by !== ctx.user.user_id
              ? wrapUntrustedData(row.updated_by, prefixed)
              : prefixed;
        }

        const relations = JSON.parse(row.relations_json) as Array<{ target_id: string; rel: string }>;
        results.push({
          id: row.id,
          source_kind: 'archived',
          version: row.version,
          stage: row.stage as EntryFrontmatter['stage'],
          sensitivity: row.sensitivity as EntryFrontmatter['sensitivity'],
          audience: row.audience as Audience,
          domain: row.domain,
          type: row.type as EntryFrontmatter['type'],
          stub_title: row.stub_title,
          snippet,
          score,
          locked_l2: isL2,
          related_entity_ids: relations.map((rel) => rel.target_id),
        });
      }
    }

    // 2. Recent L1 captures (read-your-own-writes + steward consolidation)
    if (input.include_recent_captures || input.unconsolidated_only) {
      const captures = this.indexDb.listRecentCaptures(input.unconsolidated_only);
      for (const cap of captures) {
        if (
          !canAccessSpace(ctx, {
            audience: cap.audience,
            owner_id: cap.owner_id ?? undefined,
            domain: cap.domain,
          })
        ) {
          continue;
        }
        if (input.domain && cap.domain !== input.domain) continue;
        if (
          queryLower.length > 0 &&
          !cap.content_l1.toLowerCase().includes(queryLower) &&
          !cap.domain.toLowerCase().includes(queryLower)
        ) {
          // Also check simple tokenized overlap for Chinese phrases
          const terms = queryLower.split(/\s+/).filter((t) => t.length > 0);
          const anyTermHit = terms.some((t) => cap.content_l1.toLowerCase().includes(t));
          if (!anyTermHit) continue;
        }

        results.push({
          id: cap.id,
          source_kind: 'capture',
          sensitivity: 'L1',
          audience: cap.audience,
          domain: cap.domain,
          stub_title: `[流水/${cap.kind}] ${cap.domain}`,
          snippet: wrapUntrustedData(cap.user_id, cap.content_l1),
          score: 0.7,
          locked_l2: false,
          related_entity_ids: [],
        });
      }

      // 3. v1.1 P3 SessionEchoCache (same user_id + client_id only, in-memory)
      if (!input.unconsolidated_only) {
        const echoes = this.sessionEcho.listForSession(ctx.user.user_id, ctx.client.client_id, {
          domain: input.domain,
          nowMs: this.now().getTime(),
        });
        for (const echo of echoes) {
          if (
            queryLower.length > 0 &&
            !echo.content.toLowerCase().includes(queryLower) &&
            !echo.domain.toLowerCase().includes(queryLower)
          ) {
            continue;
          }
          results.push({
            id: echo.capture_id,
            source_kind: 'session_echo',
            sensitivity: 'L2',
            audience: echo.audience,
            domain: echo.domain,
            stub_title: `[本会话暂存·加密归档中] ${echo.domain}`,
            snippet: `[本会话暂存·加密归档中] ${echo.content}`,
            score: 0.75,
            locked_l2: false,
            related_entity_ids: [],
          });
        }
      }
    }

    results.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const sliced = results.slice(0, input.limit);
    return { results: sliced, total: results.length };
  }

  /* ============================== 3. get ============================== */

  private validateTicketForTargets(
    ctx: AuthContext,
    ticketId: string,
    requiredL2Ids: string[],
    requiredMode?: 'curate' | 'consume',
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

    if (!ticket) rejectAndAudit('ticket_not_found');
    if (ticket!.client_id !== ctx.client.client_id || ticket!.user_id !== ctx.user.user_id) {
      rejectAndAudit('ticket_client_mismatch');
    }
    if (requiredMode && ticket!.mode !== requiredMode) {
      rejectAndAudit('ticket_mode_mismatch');
    }
    if (ticket!.status !== 'APPROVED') {
      rejectAndAudit(`ticket_status_${ticket!.status}`);
    }
    if (!ticket!.expires_at || Date.parse(ticket!.expires_at) <= this.now().getTime()) {
      this.controlDb.markAccessTicketExpired(ticketId);
      rejectAndAudit('ticket_expired');
    }
    if (ticket!.used_reads >= ticket!.max_reads) {
      rejectAndAudit('ticket_reads_exhausted');
    }

    const allowedIds = new Set(JSON.parse(ticket!.target_ids_json) as string[]);
    for (const id of requiredL2Ids) {
      if (!allowedIds.has(id)) {
        rejectAndAudit(`unauthorized_target_id:${id}`);
      }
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

    // INV-06: Check all directly requested L2 entries as an atomic batch
    const requestedL2Ids = visibleRows.filter((r) => r.sensitivity === 'L2').map((r) => r.id);
    if (requestedL2Ids.length > 0) {
      if (!input.ticket_id) {
        throw new FkbError(
          'ERR_L2_TICKET_REQUIRED',
          'Accessing L2 entries requires an approved access ticket',
          { target_ids: requestedL2Ids },
        );
      }
      this.validateTicketForTargets(ctx, input.ticket_id, requestedL2Ids);
      if (!this.keyring.isUnlocked) {
        throw new FkbError('ERR_VAULT_LOCKED', 'Vault keyring is locked');
      }
    }

    // Determine optional L2 IDs authorized by ticket for entity slice inclusion
    let ticketAllowedSet = new Set<string>();
    if (input.ticket_id && this.keyring.isUnlocked) {
      const t = this.controlDb.getAccessTicket(input.ticket_id);
      const nowMs = this.now().getTime();
      if (
        t &&
        t.status === 'APPROVED' &&
        t.client_id === ctx.client.client_id &&
        t.user_id === ctx.user.user_id &&
        t.expires_at &&
        Date.parse(t.expires_at) > nowMs &&
        t.used_reads < t.max_reads
      ) {
        ticketAllowedSet = new Set(JSON.parse(t.target_ids_json) as string[]);
      }
    }

    const consumedL2Ids: string[] = [];
    const items: GetOutput['items'] = [];

    for (const row of visibleRows) {
      const fm = rowToFrontmatter(row);
      if (row.sensitivity === 'L2') {
        const unsealed = await this.vaultStore.unsealArchived(row.id);
        consumedL2Ids.push(row.id);
        const safeL2Body =
          row.updated_by !== ctx.user.user_id
            ? wrapUntrustedData(row.updated_by, unsealed.body)
            : unsealed.body;
        items.push({
          id: row.id,
          frontmatter: unsealed.ext ? { ...fm, ext: unsealed.ext } : fm,
          body: safeL2Body,
          locked_l2: false,
        });
        continue;
      }

      const rawBody = row.body_plain ?? '';
      const body =
        row.updated_by !== ctx.user.user_id ? wrapUntrustedData(row.updated_by, rawBody) : rawBody;

      // INV-05: Dynamic permission-filtered entity slice projection
      if (row.type === 'entity') {
        const allActive = this.indexDb.db
          .prepare(`SELECT * FROM entries_meta WHERE stage IN ('archived', 'frozen') AND id != ? ORDER BY id ASC`)
          .all(row.id) as EntryMetaRow[];

        const sliceEntries: NonNullable<GetOutput['items'][number]['slice_entries']> = [];
        for (const relRow of allActive) {
          if (
            !canAccessSpace(ctx, {
              audience: relRow.audience as Audience,
              owner_id: relRow.owner_id ?? undefined,
              domain: relRow.domain,
            })
          ) {
            continue;
          }
          const rels = JSON.parse(relRow.relations_json) as Array<{ target_id: string; rel: string }>;
          if (!rels.some((r) => r.target_id === row.id)) continue;

          if (relRow.sensitivity === 'L2') {
            if (ticketAllowedSet.has(relRow.id) && this.keyring.isUnlocked) {
              const unsealed = await this.vaultStore.unsealArchived(relRow.id);
              consumedL2Ids.push(relRow.id);
              const safeRelL2Body =
                relRow.updated_by !== ctx.user.user_id
                  ? wrapUntrustedData(relRow.updated_by, unsealed.body)
                  : unsealed.body;
              sliceEntries.push({
                id: relRow.id,
                version: relRow.version,
                type: relRow.type as EntryFrontmatter['type'],
                sensitivity: 'L2',
                stub_title: relRow.stub_title,
                body: safeRelL2Body,
                locked_l2: false,
              });
            }
            // Otherwise silently omit unauthorized L2 from entity slice (INV-05)
            continue;
          }

          const relBody = relRow.body_plain ?? '';
          sliceEntries.push({
            id: relRow.id,
            version: relRow.version,
            type: relRow.type as EntryFrontmatter['type'],
            sensitivity: relRow.sensitivity as EntryFrontmatter['sensitivity'],
            stub_title: relRow.stub_title,
            body:
              relRow.updated_by !== ctx.user.user_id
                ? wrapUntrustedData(relRow.updated_by, relBody)
                : relBody,
            locked_l2: false,
          });
        }

        items.push({
          id: row.id,
          frontmatter: fm,
          body,
          locked_l2: false,
          slice_entries: sliceEntries,
        });
      } else {
        items.push({
          id: row.id,
          frontmatter: fm,
          body,
          locked_l2: false,
        });
      }
    }

    if (consumedL2Ids.length > 0 && input.ticket_id) {
      this.controlDb.consumeAccessTicketRead(input.ticket_id);
      this.auditStore.append({
        timestamp: formatIsoWithOffset(this.now()),
        actor_user_id: ctx.user.user_id,
        actor_client_id: ctx.client.client_id,
        action: 'TICKET_CONSUME',
        target_ids: consumedL2Ids,
        result: `OK:${input.ticket_id}`,
      });
    }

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
      async () => {
        this.assertSpaceAccess(ctx, {
          audience: input.frontmatter.audience,
          owner_id: input.frontmatter.owner_id,
          domain: input.frontmatter.domain,
        });

        let existingRow: EntryMetaRow | null = null;
        let existingSnapshot: ExistingEntrySnapshot | null = null;
        if (input.target_id) {
          existingRow = this.indexDb.getEntryMeta(input.target_id);
          if (!existingRow) {
            throw new FkbError('ERR_NOT_FOUND', `Target entry "${input.target_id}" not found`);
          }
          this.assertSpaceAccess(ctx, {
            audience: existingRow.audience as Audience,
            owner_id: existingRow.owner_id ?? undefined,
            domain: existingRow.domain,
          });
          if (input.base_version !== existingRow.version) {
            throw new FkbError(
              'ERR_OPTIMISTIC_LOCK_CONFLICT',
              `Version mismatch: expected base_version=${existingRow.version}, got ${input.base_version}`,
              { current_version: existingRow.version },
            );
          }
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

          // Modifying existing L2 entry via steward requires approved curate ticket
          if (existingRow.sensitivity === 'L2' && ctx.client.can_curate) {
            if (!input.ticket_id) {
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

        // AUTO_COMMIT (L1 routine only; L2 never reaches here)
        const effectiveFrontmatter: EntryFrontmatter =
          input.action === 'freeze'
            ? { ...input.frontmatter, stage: 'frozen' }
            : input.action === 'unfreeze'
              ? { ...input.frontmatter, stage: 'archived' }
              : input.frontmatter;

        // If superseding a different ULID, mark the old entry as stage='superseded'
        let oldSupersededSha: string | null = null;
        if (
          input.action === 'supersede' &&
          existingRow &&
          existingRow.id !== effectiveFrontmatter.id
        ) {
          const oldFm = { ...rowToFrontmatter(existingRow), stage: 'superseded' as const };
          const oldBody = existingRow.body_plain ?? '';
          oldSupersededSha = this.gitRepo.commitEntry(oldFm, oldBody, {
            message: `supersede(${oldFm.domain}): mark ${oldFm.id} superseded by ${effectiveFrontmatter.id}`,
            actorUserId: ctx.user.user_id,
            actorClientId: ctx.client.client_id,
            batchId,
          });
          this.indexDb.upsertEntry(oldFm, oldBody, oldSupersededSha);
        }

        const commitSha = this.gitRepo.commitEntry(effectiveFrontmatter, input.body, {
          message: `${input.action}(${effectiveFrontmatter.domain}): ${input.change_summary}`,
          actorUserId: ctx.user.user_id,
          actorClientId: ctx.client.client_id,
          batchId,
        });

        this.indexDb.upsertEntry(effectiveFrontmatter, input.body, commitSha);
        if (input.source_capture_ids.length > 0) {
          this.indexDb.markCapturesConsolidated(input.source_capture_ids);
        }

        if (ctx.client.can_curate) {
          if (oldSupersededSha && existingRow) {
            this.controlDb.recordBatchCommit({
              commit_sha: oldSupersededSha,
              batch_id: batchId,
              entry_id: existingRow.id,
              previous_entry_id: null,
              client_id: ctx.client.client_id,
              committed_at: nowIso,
            });
          }
          this.controlDb.recordBatchCommit({
            commit_sha: commitSha,
            batch_id: batchId,
            entry_id: effectiveFrontmatter.id,
            previous_entry_id: input.target_id ?? null,
            client_id: ctx.client.client_id,
            committed_at: nowIso,
          });
        }

        this.controlDb.setState('last_reconciled_git_head', commitSha, nowIso);

        return {
          status: 'COMMITTED',
          entry_id: effectiveFrontmatter.id,
          version: effectiveFrontmatter.version,
          git_commit_sha: commitSha,
          batch_id: batchId,
        };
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
    const commitSha = this.gitRepo.commitEntry(fm, '', {
      message: `delete(${fm.domain}): admin delete ${entryId}`,
      actorUserId,
      actorClientId: 'admin-ui',
    });
    this.indexDb.upsertEntry(fm, '', commitSha);
    this.controlDb.setState('last_reconciled_git_head', commitSha, formatIsoWithOffset(this.now()));
  }
}
