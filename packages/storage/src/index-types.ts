import type { Audience, EntryFrontmatter } from '@fkb/schema';

/** 增量写入和 Git 回放共用。提前撤销的排期没有切断前版，重新启用时从新日期算起。 */
export function nextFirstValidFrom(
  previous: Pick<EntryMetaRow, 'first_valid_from' | 'stage' | 'deprecated_at' | 'recorded_at'> | undefined,
  current: Pick<EntryFrontmatter, 'valid_from' | 'stage'>,
): string {
  if (!previous?.first_valid_from) return current.valid_from;
  const first = Date.parse(previous.first_valid_from);
  if (current.stage === 'deprecated' || current.stage === 'deleted') return previous.first_valid_from;
  if (previous.stage === 'deprecated' && Date.parse(previous.deprecated_at ?? previous.recorded_at) < first) {
    return current.valid_from;
  }
  return Date.parse(current.valid_from) < first ? current.valid_from : previous.first_valid_from;
}

export interface EntryMetaRow {
  id: string;
  version: number;
  supersedes_id: string | null;
  stage: string;
  sensitivity: string;
  importance: string;
  audience: string;
  owner_id: string | null;
  created_by: string;
  updated_by: string;
  type: string;
  knowledge_kind: string | null;
  speaker_id: string | null;
  is_calibration: number;
  is_redline: number;
  redline_l1_summary: string | null;
  domain: string;
  scope: string;
  recorded_at: string;
  occurred_at: string | null;
  first_valid_from: string;
  valid_from: string;
  valid_until: string | null;
  deprecated_at: string | null;
  confidence: string;
  stub_title: string;
  aliases_json: string;
  tags_json: string;
  relations_json: string;
  evidence_json: string;
  derived_by: string | null;
  derived_at: string | null;
  origin_verified: number;
  source_json: string;
  attachments_json: string;
  ext_json: string | null;
  body_plain: string | null;
  content_hash: string;
  git_commit_sha: string;
  merged_into_id: string | null;
}

export interface EntryTodoRow {
  entry_id: string;
  status: string;
  quadrant: string;
  priority: string;
  project_id: string | null;
  assignee_id: string | null;
  due_at: number | null;
  scheduled_at: number | null;
  completed_at: number | null;
  is_blocked: number;
}

export interface IndexedTodoQueryFilter {
  scopeSql?: string;
  scopeParams?: readonly unknown[];
  statuses?: readonly string[];
  quadrants?: readonly string[];
  assigneeId?: string;
  unassigned?: boolean;
  projectId?: string;
  dueAfterMs?: number;
  dueBeforeMs?: number;
  includeMultiVersionFallback?: boolean;
}

export interface EntryHistoryRow {
  entry_id: string;
  version: number;
  content_hash: string;
  seq: number;
  frontmatter_json: string;
  body_plain: string;
  valid_from: string;
  valid_until: string | null;
  occurred_at: string | null;
  recorded_at: string;
  deprecated_at: string | null;
  stage: string;
  supersedes_id: string | null;
  git_commit_sha: string;
}

export interface CaptureRecentRow {
  id: string;
  user_id: string;
  client_id: string;
  audience: Audience;
  owner_id: string | null;
  domain: string;
  kind: 'note' | 'event';
  content_l1: string;
  recorded_at: string;
  occurred_at: string | null;
  consolidated: number;
}

export interface FtsSearchHit {
  id: string;
  rank: number;
}

export interface HistoryFtsSearchHit {
  entry_id: string;
  version: number;
  content_hash: string;
  rank: number;
}
