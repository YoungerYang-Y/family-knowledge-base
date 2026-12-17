import {
  FkbError,
  type Audience,
  type EntryFrontmatter,
  type QuestionPackItem,
  type QuestionPackOutput,
} from '@fkb/schema';
import type { ControlDatabase, EntryMetaRow, IndexDatabase } from '@fkb/storage';
import { canAccessRowSpace, canAccessSpace, type AuthContext } from './authz.js';
import {
  evaluateDecisionState,
  getCachedEntryMeta,
  type ResolvedRevision,
  type TimelineCache,
} from './temporal.js';
import { wrapAuthoredData, wrapUntrustedData } from './untrusted.js';

export function buildQuestionPack(
  indexDb: IndexDatabase,
  controlDb: ControlDatabase | undefined,
  ctx: AuthContext,
  packId: string,
  requestedDomain: string | undefined,
  nowDate: Date,
  activeEntries: Array<{ row: EntryMetaRow; rev: ResolvedRevision }>,
  reviewObsEntries: Array<{ row: EntryMetaRow; rev: ResolvedRevision }>,
  timelineCache?: TimelineCache,
): QuestionPackOutput {
  const rule = indexDb.getDomainPack(packId);
  if (!rule) {
    throw new FkbError('ERR_NOT_FOUND', `Domain pack "${packId}" not found`);
  }
  if (requestedDomain && requestedDomain !== rule.domain) {
    throw new FkbError(
      'ERR_INVALID_ARGUMENT',
      `Domain pack "${packId}" belongs to domain "${rule.domain}", not "${requestedDomain}"`,
    );
  }

  const asOfMs = nowDate.getTime();
  const filterTags = rule.filter.tags ? new Set(rule.filter.tags) : null;
  const filterTypes = rule.filter.types ? new Set(rule.filter.types) : null;
  const filterImps = rule.filter.importances ? new Set(rule.filter.importances) : null;

  const matchesFilter = (fm: EntryFrontmatter): boolean => {
    if (fm.domain !== rule.domain) return false;
    if (fm.sensitivity === 'L2') return false;
    if (filterTags && !(fm.tags ?? []).some((t) => filterTags.has(t))) return false;
    if (filterTypes && !filterTypes.has(fm.type)) return false;
    if (filterImps && !filterImps.has(fm.importance)) return false;
    return true;
  };

  const visibleSourceIdsFor = (fm: EntryFrontmatter): string[] => {
    const ids = new Set<string>();
    for (const cid of fm.source.capture_ids) ids.add(cid);
    for (const ev of fm.evidence ?? []) {
      const src = getCachedEntryMeta(indexDb, ev.entry_id, timelineCache);
      if (src && src.stage !== 'deleted' && canAccessRowSpace(ctx, src)) {
        ids.add(ev.entry_id);
      }
    }
    return [...ids];
  };

  const rawItems: QuestionPackItem[] = [];

  for (const { row, rev } of activeEntries) {
    const fm = rev.frontmatter;
    if (!matchesFilter(fm)) continue;
    const bodyText = rev.bodyPlain ?? fm.stub_title;
    const summary = wrapAuthoredData(ctx.user.user_id, fm, bodyText, 200);
    const revision =
      fm.sensitivity === 'L1'
        ? { entry_id: fm.id, version: fm.version, content_hash: rev.contentHash }
        : undefined;
    const visibleSources = visibleSourceIdsFor(fm);

    if (fm.type === 'decision') {
      const ds = evaluateDecisionState(indexDb, ctx, fm, rev.contentHash, asOfMs, timelineCache);
      if (!ds?.confirmed && !rule.filter.include_pending_confirmations) {
        continue;
      }
      rawItems.push({
        category: ds?.confirmed ? 'decision' : 'pending_confirmation',
        id: fm.id,
        version: fm.version,
        ...(revision ? { revision } : {}),
        stub_title: fm.stub_title,
        summary,
        visible_source_ids: visibleSources,
        confirmed: ds?.confirmed ?? false,
        execution_status: ds?.execution_status ?? 'unknown',
      });
      continue;
    }

    if (
      fm.type === 'goal' &&
      fm.ext &&
      ['draft', 'active', 'blocked'].includes(String((fm.ext as { status?: string }).status ?? ''))
    ) {
      if (rule.filter.include_pending_confirmations) {
        rawItems.push({
          category: 'pending_confirmation',
          id: fm.id,
          version: fm.version,
          ...(revision ? { revision } : {}),
          stub_title: fm.stub_title,
          summary,
          visible_source_ids: visibleSources,
        });
      }
      continue;
    }

    if (fm.is_redline || fm.is_calibration || fm.importance === 'high' || fm.importance === 'critical') {
      rawItems.push({
        category: 'constraint',
        id: fm.id,
        version: fm.version,
        ...(revision ? { revision } : {}),
        stub_title: fm.stub_title,
        summary:
          fm.is_redline && fm.redline_l1_summary
            ? wrapAuthoredData(ctx.user.user_id, fm, fm.redline_l1_summary, 120)
            : summary,
        visible_source_ids: visibleSources,
      });
      continue;
    }

    if (row.knowledge_kind === 'suggestion') {
      if (rule.filter.include_pending_confirmations) {
        rawItems.push({
          category: 'pending_confirmation',
          id: fm.id,
          version: fm.version,
          ...(revision ? { revision } : {}),
          stub_title: fm.stub_title,
          summary,
          visible_source_ids: visibleSources,
        });
      }
    }
  }

  if (rule.filter.include_pending_confirmations) {
    for (const { rev } of reviewObsEntries) {
      const fm = rev.frontmatter;
      if (!matchesFilter(fm)) continue;
      rawItems.push({
        category: 'pending_confirmation',
        id: fm.id,
        version: fm.version,
        ...(fm.sensitivity === 'L1'
          ? { revision: { entry_id: fm.id, version: fm.version, content_hash: rev.contentHash } }
          : {}),
        stub_title: `[待复核观察] ${fm.stub_title}`,
        summary: wrapAuthoredData(ctx.user.user_id, fm, rev.bodyPlain ?? fm.stub_title, 180),
        visible_source_ids: visibleSourceIdsFor(fm),
      });
    }
  }

  if (controlDb && rule.filter.include_pending_confirmations) {
    const pendingProposals = controlDb.listPendingProposals();
    for (const prop of pendingProposals) {
      if (prop.payload_ref.endsWith('.sealed')) continue;
      try {
        const parsed = JSON.parse(prop.payload_ref) as {
          frontmatter?: {
            id?: string;
            version?: number;
            audience?: Audience;
            owner_id?: string;
            domain?: string;
            sensitivity?: string;
            importance?: EntryFrontmatter['importance'];
            stub_title?: string;
            type?: EntryFrontmatter['type'];
            tags?: string[];
            source?: { capture_ids?: string[] };
          };
        };
        const pfm = parsed.frontmatter;
        if (!pfm || !pfm.audience || !pfm.domain || pfm.domain !== rule.domain) continue;
        if (pfm.sensitivity === 'L2') continue;
        if (
          !canAccessSpace(ctx, {
            audience: pfm.audience,
            owner_id: pfm.owner_id,
            domain: pfm.domain,
          })
        ) {
          continue;
        }
        if (filterTags && !(pfm.tags ?? []).some((t) => filterTags.has(t))) continue;
        if (filterTypes && (!pfm.type || !filterTypes.has(pfm.type))) continue;
        if (filterImps && (!pfm.importance || !filterImps.has(pfm.importance))) continue;
        rawItems.push({
          category: 'pending_confirmation',
          id: pfm.id ?? prop.target_entry_id ?? prop.proposal_id,
          ...(pfm.version ? { version: pfm.version } : {}),
          stub_title: `[待确认提案] ${pfm.stub_title ?? prop.new_summary_line}`,
          summary: wrapUntrustedData(prop.proposer_user_id, prop.new_summary_line.slice(0, 120)),
          visible_source_ids: pfm.source?.capture_ids ?? [],
          confirmed: false,
        });
      } catch {
        // Ignore unparseable payload
      }
    }
  }

  const categoryRank: Record<QuestionPackItem['category'], number> = {
    decision: 0,
    constraint: 1,
    pending_confirmation: 2,
  };
  rawItems.sort(
    (a, b) => categoryRank[a.category] - categoryRank[b.category] || a.id.localeCompare(b.id),
  );

  const boundedItems: QuestionPackItem[] = [];
  let charBudget = 0;
  let truncated = false;
  for (const item of rawItems) {
    if (boundedItems.length >= rule.filter.max_items) {
      truncated = true;
      break;
    }
    const itemLen = JSON.stringify(item).length;
    if (charBudget + itemLen > rule.filter.max_chars) {
      truncated = true;
      break;
    }
    boundedItems.push(item);
    charBudget += itemLen;
  }

  return {
    pack_id: rule.pack_id,
    domain: rule.domain,
    question: rule.question,
    purpose: rule.purpose,
    generated_at: nowDate.toISOString(),
    truncated,
    items: boundedItems,
  };
}
