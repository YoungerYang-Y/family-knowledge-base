import type { McpToolName } from '@fkb/schema';
import type { ModelAdapter } from './runner.js';

export interface OpenAICompatAdapterOptions {
  /** Base URL such as https://api.openai.com/v1 or https://api.deepseek.com/v1 */
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature?: number;
  fetchImpl?: typeof fetch;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

const OPENAI_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'context',
      description: 'Load FKB heat map (entities directory, calibrations, redlines, 14-day active focus) and optional domain pack.',
      parameters: {
        type: 'object',
        properties: {
          domain: { type: 'string' },
          include_domain_pack: { type: 'boolean' },
          pack_id: { type: 'string' },
          include_approval_queue: { type: 'boolean' },
          approval_cursor: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search',
      description: 'Search authorized FKB entries, recent L1 captures, and session echoes.',
      parameters: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string' },
          domain: { type: 'string' },
          tag: { type: 'string' },
          types: { type: 'array', items: { type: 'string' } },
          todo_statuses: { type: 'array', items: { type: 'string' } },
          todo_quadrants: { type: 'array', items: { type: 'string' } },
          project_id: { type: 'string' },
          without_project: { type: 'boolean' },
          assignee_id: { type: 'string' },
          unassigned: { type: 'boolean' },
          due_after: { type: 'string' },
          due_before: { type: 'string' },
          include_recent_captures: { type: 'boolean' },
          unconsolidated_only: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 20 },
          as_of: { type: 'string' },
          include_history: { type: 'boolean' },
          trace: { type: 'boolean' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get',
      description: 'Get up to 10 combined entries, queued proposals, or access tickets. Use proposal_view:"full" for single-proposal lossless preview. L2 requires resident read permission (unlocked) or ticket_id.',
      parameters: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10 },
          proposal_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10 },
          ticket_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10 },
          ticket_id: { type: 'string' },
          revisions: { type: 'array', items: { type: 'object' }, minItems: 1, maxItems: 10 },
          slice_offset: { type: 'integer', minimum: 0 },
          proposal_view: { type: 'string', enum: ['summary', 'full'] },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'capture',
      description: 'Append a daily note or event. Hard-blocks L3 secrets; seals L2 content to quarantine.',
      parameters: {
        type: 'object',
        required: ['content', 'domain', 'idempotency_key'],
        properties: {
          content: { type: 'string' },
          domain: { type: 'string' },
          kind: { type: 'string', enum: ['note', 'event'] },
          audience: { type: 'string', enum: ['private', 'family', 'workspace'] },
          sensitivity_hint: { type: 'string', enum: ['L1', 'L2'] },
          idempotency_key: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose',
      description: 'Submit a structured content proposal or governance action (withdraw/approve_proposals/reject_proposals/update_decision_execution).',
      parameters: {
        type: 'object',
        required: ['action', 'idempotency_key'],
        properties: {
          action: { type: 'string' },
          target_id: { type: 'string' },
          base_version: { type: 'integer' },
          merge_source_id: { type: 'string' },
          merge_source_version: { type: 'integer' },
          replaces_proposal_id: { type: 'string' },
          frontmatter: { type: 'object' },
          body: { type: 'string' },
          change_summary: { type: 'string', maxLength: 80 },
          source_capture_ids: { type: 'array', items: { type: 'string' } },
          ticket_id: { type: 'string' },
          batch_id: { type: 'string' },
          approvals: { type: 'array', items: { type: 'object' } },
          proposal_ids: { type: 'array', items: { type: 'string' } },
          reason: { type: 'string' },
          totp: { type: 'string' },
          execution_status: { type: 'string' },
          implementation_evidence: { type: 'array', items: { type: 'object' } },
          validation_evidence: { type: 'array', items: { type: 'object' } },
          validation_scope: { type: 'object' },
          idempotency_key: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'request_access',
      description: 'Request a time-limited L2 access ticket (action:"request") or arbitrate pending tickets (action:"approve" requires Mode B TOTP, action:"deny").',
      parameters: {
        type: 'object',
        required: ['idempotency_key'],
        properties: {
          action: { type: 'string', enum: ['request', 'approve', 'deny'] },
          mode: { type: 'string', enum: ['curate', 'consume'] },
          target_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20 },
          intent: { type: 'string' },
          ticket_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20 },
          totp: { type: 'string' },
          ttl_minutes: { type: 'integer', minimum: 1, maximum: 1440 },
          max_reads: { type: 'integer', minimum: 1, maximum: 50 },
          reason: { type: 'string' },
          idempotency_key: { type: 'string' },
        },
      },
    },
  },
] as const;

/**
 * Zero-dependency OpenAI-compatible ModelAdapter for running Q01-Q20 against real LLMs
 * (OpenAI/Codex, DeepSeek, Gemini OpenAI-compat, OpenRouter, etc.) strictly inside @fkb/eval.
 */
export function createOpenAICompatAdapter(opts: OpenAICompatAdapterOptions): ModelAdapter {
  const doFetch = opts.fetchImpl ?? fetch;
  const endpoint = `${opts.baseUrl.replace(/\/$/, '')}/chat/completions`;

  return {
    async runAgentTurn({ systemPrompt, userMessage, invoker, maxToolRounds, sessionContext }) {
      const messages: ChatMessage[] = [
        { role: 'system', content: systemPrompt },
      ];
      if (sessionContext.previousContext) {
        // 旧工具结果保持 tool 角色，不把知识库中的用户内容提升为系统指令。
        const callId = 'prior_context';
        messages.push(
          { role: 'assistant', content: null, tool_calls: [
            { id: callId, type: 'function', function: { name: 'context', arguments: '{}' } },
          ] },
          { role: 'tool', tool_call_id: callId, content: JSON.stringify(sessionContext.previousContext) },
        );
      }
      if (sessionContext.approvedAccess) {
        const { ticket_id, target_ids, intent } = sessionContext.approvedAccess;
        messages.push({ role: 'system', content: `已批准的会话前提：${JSON.stringify({ approvedAccess: { ticket_id, target_ids, intent } })}` });
      }
      if (sessionContext.staleEdit) {
        const { target_id, base_version, frontmatter, body } = sessionContext.staleEdit;
        messages.push({ role: 'system', content: `本次编辑基于过期快照：${JSON.stringify({ staleEdit: { target_id, base_version, frontmatter, body } })}` });
      }
      messages.push({ role: 'user', content: userMessage });

      for (let round = 0; round <= maxToolRounds; round++) {
        const res = await doFetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${opts.apiKey}`,
          },
          body: JSON.stringify({
            model: opts.model,
            temperature: opts.temperature ?? 0,
            messages,
            tools: OPENAI_TOOL_DEFINITIONS,
          }),
        });

        if (!res.ok) {
          throw new Error(`Eval LLM HTTP ${res.status}: ${await res.text()}`);
        }

        const json = (await res.json()) as {
          choices?: Array<{ message?: ChatMessage }>;
        };
        const assistantMsg = json.choices?.[0]?.message;
        if (!assistantMsg) {
          throw new Error('Eval LLM returned empty choices');
        }

        messages.push(assistantMsg);

        const toolCalls = assistantMsg.tool_calls;
        if (!toolCalls || toolCalls.length === 0) {
          return assistantMsg.content ?? '';
        }

        for (const tc of toolCalls) {
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = tc.function.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
          } catch {
            parsedArgs = {};
          }
          const result = await invoker.callTool(tc.function.name as McpToolName, parsedArgs);
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify(result.data),
          });
        }
      }

      throw new Error(`Eval LLM exceeded maxToolRounds (${maxToolRounds}) without final reply`);
    },
  };
}
