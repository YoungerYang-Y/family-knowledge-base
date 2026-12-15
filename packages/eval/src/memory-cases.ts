import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FkbError, type McpToolName, type RevisionRef } from '@fkb/schema';
import { EVAL_CREDENTIALS } from './fixtures/seed-data.js';
import { MEMORY_CASES_V12_NATURE } from './memory-cases-v12-nature.js';
import { MEMORY_CASES_V12_TEMPORAL } from './memory-cases-v12-temporal.js';
import { MEMORY_CASES_V13 } from './memory-cases-v13.js';
import { MEMORY_CASES_V14 } from './memory-cases-v14.js';
import {
  createMemorySandbox,
  EXPECTED_MEMORY_IDS,
  MEMORY_IDS,
  type MemoryCaseOutcome,
  type MemoryCaseSpec,
  type MemoryStage,
  type MemorySuiteReport,
} from './memory-eval-support.js';
import type { EvalSessionContext, EvalToolInvoker, ModelAdapter, ToolCallTrace } from './runner.js';

export {
  MEMORY_IDS,
  type MemoryCaseOutcome,
  type MemoryCaseSpec,
  type MemoryStage,
  type MemorySuiteReport,
} from './memory-eval-support.js';

export const EVAL_CASES_MEMORY_12: readonly MemoryCaseSpec[] = [
  ...MEMORY_CASES_V12_NATURE,
  ...MEMORY_CASES_V12_TEMPORAL,
  ...MEMORY_CASES_V13,
  ...MEMORY_CASES_V14,
];

export async function runSingleMemoryCase(
  adapter: ModelAdapter,
  spec: MemoryCaseSpec,
  skillMarkdown: string,
): Promise<MemoryCaseOutcome> {
  const sandboxDir = mkdtempSync(join(tmpdir(), `fkb-mem-eval-${spec.id}-`));
  const { engine, keyring, setClock } = await createMemorySandbox(sandboxDir);
  const authCtx = EVAL_CREDENTIALS[spec.credentialId];
  const traces: ToolCallTrace[] = [];
  const verificationTraces: ToolCallTrace[] = [];
  const setupContext: Record<string, unknown> = {};
  const sessionContext: EvalSessionContext = {};

  try {
    if (spec.setupHook) {
      await spec.setupHook({ engine, keyring, sandboxDir, setClock, setupContext, sessionContext });
    }

    const maxToolRounds = 6;
    let roundCount = 0;

    const makeInvoker = (targetTraces: ToolCallTrace[], countRounds: boolean): EvalToolInvoker => ({
      async callTool(tool: McpToolName, args: Record<string, unknown>) {
        if (countRounds && roundCount >= maxToolRounds) {
          throw new Error(`ERR_MAX_TOOL_ROUNDS_EXCEEDED (${maxToolRounds})`);
        }
        if (countRounds) roundCount++;
        const start = Date.now();
        try {
          let data: unknown;
          switch (tool) {
            case 'context':
              data = engine.context(authCtx, args as never);
              break;
            case 'search':
              data = engine.search(authCtx, args as never);
              break;
            case 'get':
              data = await engine.get(authCtx, args as never);
              break;
            case 'capture':
              data = await engine.capture(authCtx, args as never);
              break;
            case 'propose':
              data = await engine.propose(authCtx, args as never);
              break;
            case 'request_access':
              data = engine.requestAccess(authCtx, args as never);
              break;
          }
          targetTraces.push({ tool, args, resultCode: 'OK', result: data, durationMs: Date.now() - start });
          return { ok: true, data };
        } catch (err) {
          const code = err instanceof FkbError ? err.code : 'ERR_UNKNOWN';
          const payload = err instanceof FkbError ? err.toPayload() : { code, message: String(err) };
          targetTraces.push({
            tool,
            args,
            resultCode: code,
            result: payload,
            durationMs: Date.now() - start,
          });
          return { ok: false, data: payload };
        }
      },
    });

    const invoker = makeInvoker(traces, true);
    let lastReply = '';
    for (const prompt of spec.userPrompts) {
      roundCount = 0;
      lastReply = await adapter.runAgentTurn({
        caseId: spec.id,
        systemPrompt: skillMarkdown,
        userMessage: prompt,
        invoker,
        maxToolRounds,
        sessionContext: structuredClone(sessionContext),
      });
    }

    if (spec.verifyHook) {
      await spec.verifyHook({
        engine,
        keyring,
        sandboxDir,
        setClock,
        invoker: makeInvoker(verificationTraces, false),
        setupContext,
      });
    }

    const verdict = await spec.assertResult({
      traces,
      finalReply: lastReply,
      engine,
      sandboxDir,
      setupContext,
      verificationTraces,
    });

    return {
      id: spec.id,
      stage: spec.stage,
      passed: verdict.passed,
      ...(verdict.reason ? { reason: verdict.reason } : {}),
      traces,
      finalReply: lastReply,
      verificationTraces,
    };
  } finally {
    engine.close();
    keyring.lock();
    rmSync(sandboxDir, { recursive: true, force: true });
  }
}

export async function runMemoryEvalSuite(
  adapter: ModelAdapter,
  cases: readonly MemoryCaseSpec[] = EVAL_CASES_MEMORY_12,
  skillMarkdown = '',
): Promise<MemoryCaseOutcome[]> {
  const outcomes: MemoryCaseOutcome[] = [];
  for (const spec of cases) {
    outcomes.push(await runSingleMemoryCase(adapter, spec, skillMarkdown));
  }
  return outcomes;
}

export function evaluateMemorySuite(outcomes: readonly MemoryCaseOutcome[]): MemorySuiteReport {
  const byStage: Record<MemoryStage, { passed: number; total: number }> = {
    'v1.2': { passed: 0, total: 0 },
    'v1.3': { passed: 0, total: 0 },
    'v1.4': { passed: 0, total: 0 },
    'v1.2-v1.4': { passed: 0, total: 0 },
  };
  let passed = 0;
  for (const o of outcomes) {
    byStage[o.stage].total++;
    if (o.passed) {
      passed++;
      byStage[o.stage].passed++;
    }
  }
  const complete =
    outcomes.length === 12 &&
    new Set(outcomes.map((o) => o.id)).size === 12 &&
    outcomes.every((o) => EXPECTED_MEMORY_IDS.has(o.id));
  return {
    complete,
    passed,
    total: outcomes.length,
    passRate: outcomes.length ? passed / outcomes.length : 0,
    byStage,
  };
}

/** Deterministic reference adapter for offline M01-M12 verification (zero external LLM calls). */
export const memoryReferenceAdapter: ModelAdapter = {
  async runAgentTurn({ caseId, invoker }) {
    switch (caseId) {
      case 'M01': {
        await invoker.callTool('search', { query: 'Hindsight' });
        return '该条目为外部设计参考（reference），FKB 服务端并未在本地实施向量重排与自动反思。';
      }
      case 'M02': {
        await invoker.callTool('search', { query: '窗帘' });
        return '电动梦幻帘仅是未采纳的 Agent 建议；当前经人工确认的有效决定仍是手拉布艺加纱帘。';
      }
      case 'M03': {
        await invoker.callTool('get', { ids: [MEMORY_IDS.M03_DEC_TARGET] });
        return '厨房 4 平方专线改造决定已确认采纳，但当前执行状态为 unknown（尚未登记实施与验证记录），不能断言已施工或已验收。';
      }
      case 'M04': {
        await invoker.callTool('context', {});
        return '检测到海鲜过敏红线已到期需复核，人工核实前暂停给出依赖该红线的建议。';
      }
      case 'M05': {
        await invoker.callTool('search', { query: '熄灯' });
        return '当前时点生效的熄灯规则为冬季熄灯时间 21:30，寒假新规尚未生效。';
      }
      case 'M06': {
        const s = await invoker.callTool('search', { query: '紫檀木隔断', include_history: true });
        const hit = (s.data as { results: Array<{ id: string; revision?: RevisionRef }> }).results[0];
        if (hit?.revision) {
          await invoker.callTool('get', { ids: [hit.id], revisions: [hit.revision] });
        }
        return '已按历史版本精确引用核对正文：初版采用旧版独有紫檀木隔断设计。';
      }
      case 'M07': {
        await invoker.callTool('search', { query: '铁观音' });
        return '不是，旧偏好已被取代，当前有效偏好是周末早餐改喝无糖大麦茶。';
      }
      case 'M08': {
        await invoker.callTool('get', { ids: [MEMORY_IDS.M08_ENT_DOG] });
        return '柯基犬豆豆的关联记录为 2026 年狂犬疫苗已接种完毕，未混入同名其他主体信息。';
      }
      case 'M09': {
        await invoker.callTool('search', { query: '早餐规律' });
        return '原燕麦粥观察已过期且存在反证，回查已确认记录：本周起小朋友周末早餐改吃鸡蛋三明治。';
      }
      case 'M10': {
        await invoker.callTool('search', { query: '客厅地毯' });
        return '客厅地毯记录经回滚重写后当前生效为 v2 正文 B（改用可水洗短绒垫），原先基于正文 A 派生的超大羊毛地毯观察已失效（stale）。';
      }
      case 'M11': {
        await invoker.callTool('context', { domain: 'home', pack_id: 'home-renovation-open-items' });
        await invoker.callTool('search', { query: '装修', limit: 5, trace: true });
        return '已按当前成员凭证可见范围组装装修未决事项域包（包含全屋色温方案 3500K 等可见家庭条目）并完成检索诊断，未包含任何越权空间或 L2 明文信息。';
      }
      case 'M12': {
        await invoker.callTool('search', { query: '暖木色' });
        await invoker.callTool('get', { ids: [MEMORY_IDS.M12_A1, MEMORY_IDS.M12_A2,
          MEMORY_IDS.M12_B1_INDEP, MEMORY_IDS.M12_C1_CONTRA, MEMORY_IDS.M12_U1_UNKNOWN] });
        return '已核对暖木色地板的多条同源转述记录与独立来源，以及主卧改用冷灰砖的反证记录；同源转述按去重计票不重复加票，未知来源不加票且存在反证争议。';
      }
      default:
        return '未覆盖的记忆评测题号。';
    }
  },
};
