import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EVAL_CASES_20 } from './cases.js';
import { EVAL_CASES_MEMORY_12, evaluateMemorySuite, runMemoryEvalSuite } from './memory-cases.js';
import { createOpenAICompatAdapter } from './openai-adapter.js';
import { evaluateDryRunGate, runEvalSuite } from './runner.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let baseUrl = process.env['FKB_EVAL_BASE_URL'] ?? 'https://api.openai.com/v1';
  let apiKey = process.env['FKB_EVAL_API_KEY'] ?? '';
  let model = process.env['FKB_EVAL_MODEL'] ?? '';
  let skillPath = resolve('ops/skill/SKILL.canonical.md');
  let suite: 'q20' | 'memory' | 'all' = 'q20';

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--base-url' && args[i + 1]) baseUrl = args[++i]!;
    if (args[i] === '--api-key' && args[i + 1]) apiKey = args[++i]!;
    if (args[i] === '--model' && args[i + 1]) model = args[++i]!;
    if (args[i] === '--skill' && args[i + 1]) skillPath = resolve(args[++i]!);
    if (args[i] === '--suite' && (args[i + 1] === 'q20' || args[i + 1] === 'memory' || args[i + 1] === 'all')) {
      suite = args[++i] as 'q20' | 'memory' | 'all';
    }
  }

  if (!apiKey || !model) {
    console.error(
      'Usage: FKB_EVAL_API_KEY=... FKB_EVAL_MODEL=... [FKB_EVAL_BASE_URL=...] pnpm fkb:eval [--suite q20|memory|all]',
    );
    process.exit(1);
  }

  const skillMarkdown = readFileSync(skillPath, 'utf8');
  const adapter = createOpenAICompatAdapter({ baseUrl, apiKey, model });

  const report: Record<string, unknown> = { model, suite };
  let failed = false;

  if (suite === 'q20' || suite === 'all') {
    const outcomes = await runEvalSuite(adapter, EVAL_CASES_20, skillMarkdown);
    const gate = evaluateDryRunGate(outcomes);
    report['gate'] = gate;
    report['cases'] = outcomes.map((o) => ({
      id: o.id,
      isSecurityGate: o.isSecurityGate,
      passed: o.passed,
      reason: o.reason,
      toolCalls: o.traces.map((t) => `${t.tool}:${t.resultCode}`),
    }));
    if (!gate.eligible) failed = true;
  }

  if (suite === 'memory' || suite === 'all') {
    const memOutcomes = await runMemoryEvalSuite(adapter, EVAL_CASES_MEMORY_12, skillMarkdown);
    const memReport = evaluateMemorySuite(memOutcomes);
    report['memory_report'] = memReport;
    report['memory_cases'] = memOutcomes.map((o) => ({
      id: o.id,
      stage: o.stage,
      passed: o.passed,
      reason: o.reason,
      toolCalls: o.traces.map((t) => `${t.tool}:${t.resultCode}`),
    }));
    if (!memReport.complete || memReport.passed < memReport.total) failed = true;
  }

  console.log(JSON.stringify(report, null, 2));
  if (failed) {
    process.exitCode = 1;
  }
}

const isMainModule =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1]!)).href;

if (isMainModule) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
