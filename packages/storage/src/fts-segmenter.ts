const zhSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const MAX_FTS_QUERY_TOKENS = 24;

export function tokenizeForFtsIndex(raw: string): string {
  if (!raw) return '';
  const tokens: string[] = [];
  for (const seg of zhSegmenter.segment(raw.normalize('NFKC'))) {
    if (seg.isWordLike) {
      tokens.push(seg.segment.toLowerCase());
    }
  }
  return tokens.join(' ');
}

/**
 * Builds an injection-safe FTS5 MATCH query using implicit AND over deduplicated quoted tokens.
 * Caps token count to avoid pathological queries on 2C2G hosts.
 * Returns empty string if query has no word-like tokens (caller should fall back to recent active entries).
 */
export function buildSafeFtsMatchQuery(query: string): string {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const seg of zhSegmenter.segment(query.normalize('NFKC'))) {
    if (!seg.isWordLike) continue;
    const normalized = seg.segment.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    tokens.push(`"${normalized.replace(/"/g, '""')}"`);
    if (tokens.length >= MAX_FTS_QUERY_TOKENS) break;
  }
  return tokens.join(' ');
}
