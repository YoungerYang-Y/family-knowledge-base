import { MAX_SLICE_CHARS, MAX_SLICE_ENTRIES, type EntryFrontmatter, type GetOutput } from '@fkb/schema';
import type { EntryMetaRow } from '@fkb/storage';
import { wrapAuthoredData } from './untrusted.js';

type SliceEntry = NonNullable<GetOutput['items'][number]['slice_entries']>[number];

interface SlicePlan {
  rows: EntryMetaRow[];
  entries: SliceEntry[];
}

function entryFor(row: EntryMetaRow, body: string | null, stubTitle = row.stub_title): SliceEntry {
  return {
    id: row.id,
    version: row.version,
    type: row.type as EntryFrontmatter['type'],
    sensitivity: row.sensitivity as EntryFrontmatter['sensitivity'],
    stub_title: stubTitle,
    body,
    locked_l2: false,
    ...(body === null ? { body_truncated: true as const } : {}),
  };
}

/** 先选可见前缀，再解密页内 L2；字符预算包括 JSON 转义和完整的不可信包装。 */
export function planEntitySlice(rows: EntryMetaRow[], offset: number, readerUserId: string): SlicePlan {
  const plan: SlicePlan = { rows: [], entries: [] };
  for (const row of rows.slice(offset, offset + MAX_SLICE_ENTRIES)) {
    let entry = entryFor(row, row.sensitivity === 'L2'
      ? null
      : wrapAuthoredData(readerUserId, row, row.body_plain ?? ''));
    // 单条正文超预算时保留完整元数据存根，调用方可按 ID 读取全文。
    if (JSON.stringify([entry]).length > MAX_SLICE_CHARS) entry = entryFor(row, null);
    if (JSON.stringify([...plan.entries, entry]).length > MAX_SLICE_CHARS) break;
    plan.rows.push(row);
    plan.entries.push(entry);
  }
  return plan;
}

/** 已选前缀不因解密后的体积变化而丢失，无法内联的 L2 明确返回存根。 */
export function completeEntitySlice(
  plan: SlicePlan,
  bodyFor: (row: EntryMetaRow) => string,
  titleFor?: (row: EntryMetaRow) => string,
): SliceEntry[] {
  const entries = [...plan.entries];
  plan.rows.forEach((row, index) => {
    if (row.sensitivity !== 'L2') return;
    const resolvedTitle = titleFor ? titleFor(row) : row.stub_title;
    const candidate = [...entries];
    candidate[index] = entryFor(row, bodyFor(row), resolvedTitle);
    if (JSON.stringify(candidate).length <= MAX_SLICE_CHARS) {
      entries[index] = candidate[index]!;
    } else if (resolvedTitle !== row.stub_title) {
      const stubCandidate = [...entries];
      stubCandidate[index] = entryFor(row, null, resolvedTitle);
      if (JSON.stringify(stubCandidate).length <= MAX_SLICE_CHARS) {
        entries[index] = stubCandidate[index]!;
      }
    }
  });
  return entries;
}

export function describeSlicePage(
  entries: SliceEntry[], total: number, offset: number,
): NonNullable<GetOutput['items'][number]['slice_page']> {
  const nextOffset = offset + entries.length;
  const hasMore = nextOffset < total;
  return {
    offset,
    total_visible: total,
    returned_count: entries.length,
    truncated: hasMore || entries.some((entry) => entry.body_truncated),
    has_more: hasMore,
    ...(hasMore ? { next_offset: nextOffset } : {}),
  };
}
