import { tokenizeForFtsIndex } from '@fkb/storage';

// 仅在中文问句未命中时移除提问用语，保留否定词、专名、数字和普通关键词查询。
const QUESTION = /[?？]|什么|哪些|哪[里儿]|如何|怎么|多少|是否|[吗呢]$/u;
const FILLERS = new Set([
  '请问', '请', '帮', '我', '我们', '一下', '的', '了', '是', '吗', '呢', '做', '对', '和', '有',
  '当前', '现在', '应该', '什么', '哪些', '哪里', '哪儿', '如何', '怎么', '多少', '是否',
]);

export function normalizeTerm(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

export function matchesRecentText(queries: string[], content: string, domain: string): boolean {
  const text = normalizeTerm(content);
  return queries.some(q => !q || domain.includes(q) || q.split(/\s+/).every(term => text.includes(term)));
}

export function searchQueries(raw: string): string[] {
  const literal = normalizeTerm(raw);
  const queries = new Set([literal]);
  if (!/\p{Script=Han}/u.test(literal) || !QUESTION.test(literal)) return [...queries];

  const terms = tokenizeForFtsIndex(literal).split(' ').filter(t => t && !FILLERS.has(t));
  if (!terms.length) return [...queries];
  queries.add(terms.join(' '));

  // 不把带否定、排除条件的问句退化为单独的主题名。
  if (/不|没|并非|禁止|排除|除外/u.test(literal)) return [...queries];
  // 无命中时保留问题主体。带多个技术标识符的问句须同时命中这些标识符。
  const identifiers = terms.filter(t => /[a-z0-9]/u.test(t));
  const topic = literal
    .replace(/^(?:请问|帮我查一下|我们家的|家里的?|新买的)/u, '')
    .split(/(?:应该|如何|怎么|放在哪里|在哪里|是什么|是做什么|有哪些|用什么|是多少|的)/u, 1)[0]?.trim();
  if (identifiers.length > 1) {
    queries.add(identifiers.join(' '));
  } else if (topic && identifiers.every(id => topic.includes(id)) && !QUESTION.test(topic)) {
    let subject = topic;
    if (!identifiers.length) {
      const words = tokenizeForFtsIndex(topic).split(' ');
      const last = words.at(-1)!;
      if (/是多少/u.test(literal) && last.length >= 2) subject = last;
      else if (topic.includes('做') && literal.includes('用什么')) subject = topic.slice(topic.indexOf('做') + 1);
      else if (words.length > 3) subject = words.slice(0, 2).join('');
    }
    if (subject.length >= 2 && !FILLERS.has(subject)) queries.add(subject);
  }
  return [...queries];
}
