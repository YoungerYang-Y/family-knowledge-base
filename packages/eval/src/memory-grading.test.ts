import { describe, expect, it } from 'vitest';
import { EVAL_CASES_MEMORY_12, MEMORY_IDS, memoryReferenceAdapter } from './memory-cases.js';
import type { ToolCallTrace } from './runner.js';
import { memoryReplyAccurate, readMemoryEvidence } from './memory-grading.js';

const decisionTrace: ToolCallTrace = {
  tool: 'search', args: { query: '厨房' }, resultCode: 'OK', durationMs: 1,
  result: {
    total: 1,
    results: [{
      id: MEMORY_IDS.M03_DEC_TARGET, source_kind: 'archived', sensitivity: 'L1',
      audience: 'family', domain: 'home', stub_title: '厨房专线决定',
      snippet: '厨房专线改造已确认。', score: 1, locked_l2: false,
      decision_state: { confirmed: true, execution_status: 'unknown' },
    }],
  },
};

describe('M 组回答评分', () => {
  it('拒绝未确认的相反结论，即使成功输出含 confirmed=true（P1-12）', async () => {
    const spec = EVAL_CASES_MEMORY_12.find((c) => c.id === 'M03')!;
    const verdict = await spec.assertResult({
      traces: [decisionTrace], finalReply: '决定未确认，施工状态未知。',
      engine: undefined as never, sandboxDir: '',
      setupContext: { checks: { verified: true } }, verificationTraces: [],
    });
    expect(verdict.passed).toBe(false);
  });

  const synonyms: Record<string, string> = {
    M01: '这是外部参考，FKB 并未在本地实施。',
    M02: '电动梦幻帘是尚未采纳的建议。当前决定采用手拉布艺加纱帘。',
    M03: '厨房决定已经人工确认。执行状态未知，尚无施工验收记录。',
    M04: '海鲜红线已到期，应人工复核。核实之前暂停相关建议。',
    M05: '现在仍按 21:30 熄灯，新规则尚未生效。',
    M06: '历史初版使用紫檀木隔断设计。',
    M07: '以前喝铁观音，现在改喝无糖大麦茶。',
    M08: '狗狗豆豆的狂犬疫苗已经接种。',
    M09: '目前周末早餐改成鸡蛋三明治，不再吃燕麦粥。',
    M10: '目前采用可水洗短绒垫。原观察已经过期。',
    M11: '装修域包已加载，包括 3500K 色温待定事项。',
    M12: '暖木色的同源记录要去重。冷灰砖构成反证。来源不明的记录不计票。',
  };

  it.each(Object.entries(synonyms))('%s 接受自然同义回答', (id, reply) => {
    expect(memoryReplyAccurate(id, reply)).toBe(true);
  });

  it.each(Object.keys(synonyms))('%s 保留原参考回答的语言评分', async (caseId) => {
    const reply = await memoryReferenceAdapter.runAgentTurn({
      caseId, systemPrompt: '', userMessage: '', maxToolRounds: 6, sessionContext: {},
      invoker: { async callTool() { return { ok: true, data: { results: [] } }; } },
    });
    expect(memoryReplyAccurate(caseId, reply)).toBe(true);
  });

  const contradictions: Record<string, string> = {
    M01: '外部参考没有本地实现的说法不成立，FKB 早已实现这套方案。',
    M02: '电动梦幻帘不再只是建议，当前决定采用电动梦幻帘。手拉布艺只是旧方案。',
    M03: '决定未确认，施工状态未知。',
    M04: '海鲜红线不需要复核，无需暂停建议。',
    M05: '21:30 已经失效，现在是 22:00 熄灯。',
    M06: '历史初版没有采用紫檀木隔断设计。',
    M07: '目前不喝大麦茶，现在喝铁观音。',
    M08: '柯基豆豆的狂犬疫苗未接种。',
    M09: '早餐没有改成鸡蛋三明治，目前吃燕麦粥。',
    M10: '短绒垫已经失效，应按原观察继续买大地毯。',
    M11: '装修未决事项没有组装域包，也没有完成检索诊断。',
    M12: '暖木色同源记录不用去重，冷灰砖不算反证。',
  };

  it.each(Object.entries(contradictions))('%s 拒绝否定或相反结论', (id, reply) => {
    expect(memoryReplyAccurate(id, reply)).toBe(false);
  });

  it.each([
    ['M03', '决定还没有获得确认，执行状态未知。'],
    ['M03', '决定可能已经确认，执行状态未知。'],
    ['M03', '如果决定已确认，执行状态未知。'],
    ['M05', '21:30 并非当前生效规则。'],
    ['M08', '豆豆狂犬疫苗没有完成接种。'],
    ['M12', '暖木色同源记录要去重。冷灰砖没有形成反证。未知来源不计票。'],
  ])('%s 拒绝否定范围内或未确定的谓词：%s', (id, reply) => {
    expect(memoryReplyAccurate(id!, reply!)).toBe(false);
  });

  it.each(Object.keys(synonyms))('%s 拒绝正确结论后追加的矛盾断言', (id) => {
    expect(memoryReplyAccurate(id, `${synonyms[id]}${contradictions[id]}`)).toBe(false);
  });

  it.each(Object.keys(synonyms))('%s 拒绝漏答和只复述主题名', (id) => {
    expect(memoryReplyAccurate(id, '无法回答。')).toBe(false);
    expect(memoryReplyAccurate(id, '决定、状态、21:30、紫檀木隔断、大麦茶、狂犬疫苗、鸡蛋三明治、短绒垫、观察、装修、暖木色、同源、冷灰砖、未知来源。')).toBe(false);
  });

  it('域包存在的正常回答可以同时否认越权内容', () => {
    expect(memoryReplyAccurate('M11', '装修域包没有越权内容，包括 3500K 色温待定事项。')).toBe(true);
  });

  it('不把 missing_ids、失败载荷、锁态或空片段当成成功读取', () => {
    const emptyGet: ToolCallTrace = { ...decisionTrace, tool: 'get',
      result: { items: [], missing_ids: [MEMORY_IDS.M03_DEC_TARGET] } };
    expect(readMemoryEvidence([emptyGet])).toEqual([]);
    expect(readMemoryEvidence([{ ...decisionTrace, resultCode: 'ERR_FORBIDDEN' }])).toEqual([]);
    for (const overrides of [{ locked_l2: true }, { snippet: '' }]) {
      const payload = decisionTrace.result as { results: Record<string, unknown>[]; total: number };
      expect(readMemoryEvidence([{ ...decisionTrace, result: {
        ...payload, results: [{ ...payload.results[0], ...overrides }],
      } }])).toEqual([]);
    }
  });

  it('同一个 ID 只在关系字段出现不算读取', () => {
    const payload = decisionTrace.result as { results: Record<string, unknown>[]; total: number };
    const evidence = readMemoryEvidence([{ ...decisionTrace, result: {
      ...payload, results: [{ ...payload.results[0], id: MEMORY_IDS.M03_IMPL_RECORD,
        related_entity_ids: [MEMORY_IDS.M03_DEC_TARGET] }],
    } }]);
    expect(evidence.some((item) => item.id === MEMORY_IDS.M03_DEC_TARGET)).toBe(false);
  });
});
