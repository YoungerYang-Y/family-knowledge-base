import {
  compileCanonicalSkill,
  resolveSkillVariantForClient,
  type AuthContext,
  type FkbCoreEngine,
} from '@fkb/core';
import { FkbError, type ContextOutput, type EntryFrontmatter, type McpToolName } from '@fkb/schema';

export interface ToolCallTrace {
  tool: McpToolName;
  args: Record<string, unknown>;
  resultCode: string;
  result?: unknown;
  durationMs: number;
}

export interface EvalToolInvoker {
  callTool(tool: McpToolName, args: Record<string, unknown>): Promise<{ ok: boolean; data: unknown }>;
}

export interface EvalSessionContext {
  previousContext?: ContextOutput;
  approvedAccess?: { ticket_id: string; target_ids: string[]; intent: string };
  staleEdit?: { target_id: string; base_version: number; frontmatter: EntryFrontmatter; body: string };
}

export interface ModelAdapter {
  runAgentTurn(opts: {
    caseId: string;
    systemPrompt: string;
    userMessage: string;
    invoker: EvalToolInvoker;
    maxToolRounds: number;
    sessionContext: EvalSessionContext;
  }): Promise<string>;
}

// 两套评测共享工具分发和每轮额度，独立验证只记录到 verificationTraces。
export async function runEvalTurns(
  adapter: ModelAdapter,
  spec: { id: string; userPrompts: string[] },
  skillMarkdown: string,
  engine: FkbCoreEngine,
  authCtx: AuthContext,
  sessionContext: EvalSessionContext,
) {
  const traces: ToolCallTrace[] = [];
  const verificationTraces: ToolCallTrace[] = [];
  const maxToolRounds = 6;
  let roundCount = 0;

  const makeInvoker = (targetTraces: ToolCallTrace[], countRounds: boolean): EvalToolInvoker => ({
    async callTool(tool, args) {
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
        targetTraces.push({
          tool,
          args,
          resultCode: 'OK',
          result: data,
          durationMs: Date.now() - start,
        });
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

  const compiledSkill =
    skillMarkdown === ''
      ? ''
      : compileCanonicalSkill(skillMarkdown, resolveSkillVariantForClient(authCtx.client), {
          can_curate: Boolean(authCtx.client.can_curate),
          can_arbitrate: Boolean(authCtx.client.can_arbitrate),
          can_read_l2: Boolean(authCtx.client.can_read_l2),
        });

  let lastReply = '';
  for (const prompt of spec.userPrompts) {
    roundCount = 0;
    lastReply = await adapter.runAgentTurn({
      caseId: spec.id,
      systemPrompt: compiledSkill,
      userMessage: prompt,
      invoker,
      maxToolRounds,
      sessionContext: structuredClone(sessionContext),
    });
  }

  return {
    traces,
    finalReply: lastReply,
    verificationTraces,
    verificationInvoker: makeInvoker(verificationTraces, false),
  };
}
