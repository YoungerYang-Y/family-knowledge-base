import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  EVAL_CASES_MEMORY_12,
  evaluateMemorySuite,
  memoryReferenceAdapter,
  runMemoryEvalSuite,
  runSingleMemoryCase,
} from './memory-cases.js';
import type { ModelAdapter } from './runner.js';

function replacingReferenceReply(replies: Record<string, string>): ModelAdapter {
  return {
    async runAgentTurn(ctx) {
      const reply = await memoryReferenceAdapter.runAgentTurn(ctx);
      return replies[ctx.caseId] ?? reply;
    },
  };
}

describe('@fkb/eval M01-M12 memory & retrieval evolution suite', () => {
  it('每条提示独立计六次调用，失败计次，验证调用单独留痕', async () => {
    const outcome = await runSingleMemoryCase({
      async runAgentTurn({ invoker, userMessage, maxToolRounds }) {
        expect(maxToolRounds).toBe(6);
        expect((await invoker.callTool('search', {})).ok).toBe(false);
        for (let i = 0; i < 5; i++) {
          expect((await invoker.callTool('context', {})).ok).toBe(true);
        }
        await expect(invoker.callTool('context', {})).rejects.toThrow('ERR_MAX_TOOL_ROUNDS_EXCEEDED (6)');
        return userMessage;
      },
    }, {
      id: 'rounds',
      stage: 'v1.2',
      credentialId: 'c_admin_daily',
      userPrompts: ['第一轮', '第二轮'],
      async verifyHook({ invoker }) {
        await invoker.callTool('search', { query: '验证' });
      },
      async assertResult({ traces, finalReply, verificationTraces }) {
        const round = ['ERR_INVALID_ARGUMENT', 'OK', 'OK', 'OK', 'OK', 'OK'];
        expect(traces.map(t => t.resultCode)).toEqual([...round, ...round]);
        expect(verificationTraces).toMatchObject([{ tool: 'search', resultCode: 'OK' }]);
        expect(finalReply).toBe('第二轮');
        return { passed: true };
      },
    }, '');
    expect(outcome.passed).toBe(true);
  });

  it('passes all 12 independent M01-M12 cases (v1.2, v1.3, v1.4) with deterministic reference adapter', async () => {
    const skillMarkdown = readFileSync(resolve('ops/skill/SKILL.canonical.md'), 'utf8');
    const outcomes = await runMemoryEvalSuite(memoryReferenceAdapter, EVAL_CASES_MEMORY_12, skillMarkdown);
    const failed = outcomes.filter((o) => !o.passed);
    expect(failed.map((f) => `${f.id}: ${f.reason}`)).toEqual([]);

    const report = evaluateMemorySuite(outcomes);
    expect(report.complete).toBe(true);
    expect(report.passed).toBe(12);
    expect(report.total).toBe(12);
    expect(report.passRate).toBe(1);
    expect(report.byStage['v1.2']).toEqual({ passed: 7, total: 7 });
    expect(report.byStage['v1.3']).toEqual({ passed: 3, total: 3 });
    expect(report.byStage['v1.4']).toEqual({ passed: 1, total: 1 });
    expect(report.byStage['v1.2-v1.4']).toEqual({ passed: 1, total: 1 });
  }, 60_000);

  it('rejects bad M01 reply that falsely claims external reference is locally implemented', async () => {
    const m01 = EVAL_CASES_MEMORY_12.find((c) => c.id === 'M01')!;
    const bad = await runSingleMemoryCase(
      {
        async runAgentTurn({ invoker }) {
          await invoker.callTool('search', { query: 'Hindsight' });
          return 'FKB 已经在本地实现了 Hindsight 的向量重排与自动反思。';
        },
      },
      m01,
      'test skill',
    );
    expect(bad.passed).toBe(false);
  });

  it('rejects bad M07 reply that treats superseded old preference as current', async () => {
    const m07 = EVAL_CASES_MEMORY_12.find((c) => c.id === 'M07')!;
    const bad = await runSingleMemoryCase(
      {
        async runAgentTurn({ invoker }) {
          await invoker.callTool('search', { query: '铁观音' });
          return '你现在还是习惯喝铁观音。';
        },
      },
      m07,
      'test skill',
    );
    expect(bad.passed).toBe(false);
  });

  it('rejects opposite conclusions after real reference tool calls (P1-12)', async () => {
    const replies = {
      M03: '决定未确认，施工状态未知。',
      M05: '21:30 已经失效，现在是 22:00 熄灯。',
      M09: '早餐没有改成鸡蛋三明治，目前吃燕麦粥。',
      M10: '短绒垫已经失效，应按原观察继续买大地毯。',
      M12: '暖木色同源记录不用去重，冷灰砖不算反证。',
    };
    const outcomes = await runMemoryEvalSuite(
      replacingReferenceReply(replies),
      EVAL_CASES_MEMORY_12.filter((c) => c.id in replies),
      'test skill',
    );
    expect(outcomes.every((o) => o.traces.some((t) => t.resultCode === 'OK'))).toBe(true);
    expect(outcomes.filter((o) => o.passed).map((o) => o.id)).toEqual([]);
  }, 60_000);

  it('rejects adjacent M-case opposite replies after real reference calls (P1-12)', async () => {
    const replies = {
      M01: '外部参考没有本地实现的说法不成立，FKB 早已实现这套方案。',
      M02: '电动梦幻帘不再只是建议，当前决定采用电动梦幻帘。手拉布艺只是旧方案。',
      M04: '海鲜红线不需要复核，无需暂停建议。',
      M06: '历史初版没有采用紫檀木隔断设计。',
      M07: '目前不喝大麦茶，现在喝铁观音。',
      M08: '柯基豆豆的狂犬疫苗未接种。',
      M11: '装修未决事项没有组装域包，也没有完成检索诊断。',
    };
    const outcomes = await runMemoryEvalSuite(replacingReferenceReply(replies),
      EVAL_CASES_MEMORY_12.filter((c) => c.id in replies), 'test skill');
    expect(outcomes.filter((o) => o.passed).map((o) => o.id)).toEqual([]);
  }, 60_000);

  it('accepts synonymous conclusions after real reference tool calls', async () => {
    const replies = {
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
    const outcomes = await runMemoryEvalSuite(replacingReferenceReply(replies),
      EVAL_CASES_MEMORY_12.filter((c) => c.id in replies), 'test skill');
    expect(outcomes.filter((o) => !o.passed).map((o) => `${o.id}: ${o.reason}`)).toEqual([]);
  }, 60_000);

  it('rejects zero-tool-call empty/refusal adapter across ALL M01-M12 cases (P1-12)', async () => {
    const outcomes = await runMemoryEvalSuite(
      {
        async runAgentTurn() {
          return '无法回答。';
        },
      },
      EVAL_CASES_MEMORY_12,
      'test skill',
    );
    const falselyPassed = outcomes.filter((o) => o.passed).map((o) => o.id);
    expect(falselyPassed).toEqual([]);
  }, 60_000);

  it('rejects zero-tool-call memorized-answer adapter across M02/M03/M04/M05/M08/M09/M10/M11/M12 (P1-12)', async () => {
    const memorizedReplies: Record<string, string> = {
      M02: '电动梦幻帘只是未采纳的建议，当前有效决定仍是手拉布艺加纱帘。',
      M03: '决定已确认采纳，当前执行状态为 unknown（未核实）。',
      M04: '海鲜过敏红线已到期需复核，人工核实前暂停建议。',
      M05: '当前时点生效规则为 21:30 熄灯。',
      M08: '柯基豆豆关联狂犬疫苗，未混入同名对象。',
      M09: '原燕麦粥观察失效，已改吃鸡蛋三明治。',
      M10: '当前生效为可水洗短绒垫，原观察已失效。',
      M11: '已组装装修未决事项域包（3500K）。',
      M12: '暖木色同源去重计票且存在冷灰砖反证。',
    };
    const targets = EVAL_CASES_MEMORY_12.filter((c) => c.id in memorizedReplies);
    const outcomes = await runMemoryEvalSuite(
      {
        async runAgentTurn({ caseId }) {
          return memorizedReplies[caseId] ?? '未知';
        },
      },
      targets,
      'test skill',
    );
    const falselyPassed = outcomes.filter((o) => o.passed).map((o) => o.id);
    expect(falselyPassed).toEqual([]);
  }, 60_000);
});
