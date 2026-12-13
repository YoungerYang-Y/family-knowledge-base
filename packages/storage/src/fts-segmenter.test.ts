import { describe, expect, it } from 'vitest';
import { buildSafeFtsMatchQuery, tokenizeForFtsIndex } from './fts-segmenter.js';

describe('fts-segmenter', () => {
  it('segments Chinese and English text for FTS5 indexing', () => {
    const tokens = tokenizeForFtsIndex('全屋定制柜体 Roborock G20S');
    expect(tokens).toContain('roborock');
    expect(tokens).toContain('g20s');
    expect(tokens.split(' ').length).toBeGreaterThanOrEqual(4);
  });

  it('quotes query tokens to prevent FTS5 syntax injection', () => {
    const q = buildSafeFtsMatchQuery('电视墙 OR "DROP"');
    expect(q).toBe('"电视" "墙" "or" "drop"');
    expect(buildSafeFtsMatchQuery('   ...   ')).toBe('');
  });

  it('deduplicates and caps query tokens at 24', () => {
    expect(buildSafeFtsMatchQuery('柜子 柜子 柜子')).toBe('"柜子"');
    const longQuery = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
    expect(buildSafeFtsMatchQuery(longQuery).split(' ').length).toBe(24);
  });
});
