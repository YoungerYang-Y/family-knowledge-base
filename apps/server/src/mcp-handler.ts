import type { AuthContext, FkbCoreEngine } from '@fkb/core';
import {
  CaptureInputSchema,
  ContextInputSchema,
  FkbError,
  GetInputSchema,
  ProposeMcpInputSchema,
  RequestAccessMcpInputSchema,
  SearchInputSchema,
  type CaptureInput,
  type ContextInput,
  type GetInput,
  type ProposeToolInput,
  type RequestAccessInput,
  type SearchInput,
} from '@fkb/schema';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { SlidingWindowLimiter } from './auth-gateway.js';

function okJson(payload: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
  };
}

function errJson(err: unknown) {
  if (err instanceof FkbError) {
    return {
      isError: true,
      content: [{ type: 'text' as const, text: JSON.stringify(err.toPayload()) }],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ code: 'ERR_INVALID_ARGUMENT', message }),
      },
    ],
  };
}

export interface CreateMcpServerOptions {
  engine: FkbCoreEngine;
  ctx: AuthContext;
  limiter?: SlidingWindowLimiter;
  dailyWriteQuota?: number;
}

/**
 * Creates a request-scoped MCP server exposing STRICTLY the 6 FKB tools:
 * context, search, get, capture, propose, request_access (no 7th tool).
 */
export function createFkbMcpServer(opts: CreateMcpServerOptions): McpServer {
  const { engine, ctx, limiter, dailyWriteQuota } = opts;
  const server = new McpServer({ name: 'fkb-server', version: '0.1.0' });

  const enforceWriteQuota = (): void => {
    if (limiter && dailyWriteQuota !== undefined) {
      if (!limiter.checkDailyWrite(ctx.client.client_id, dailyWriteQuota)) {
        throw new FkbError('ERR_QUOTA_EXCEEDED', 'Daily write quota exceeded for this credential');
      }
    }
  };

  // 1. context
  server.registerTool(
    'context',
    {
      description:
        'Load the FKB heat map (entities directory, calibrations, redlines, 14-day active focus) and optional domain pack.',
      inputSchema: ContextInputSchema,
    },
    async (args) => {
      try {
        return okJson(engine.context(ctx, args as ContextInput));
      } catch (err) {
        return errJson(err);
      }
    },
  );

  // 2. search
  server.registerTool(
    'search',
    {
      description:
        'Search visible knowledge and todos. Prefer a few specific keywords; use todo_statuses/todo_quadrants/project_id/without_project/assignee_id/unassigned/due_after/due_before for todo board queries, as_of or include_history for historical revisions, trace for match details.',
      // SDK 仅从对象 schema 生成工具声明；完整交叉校验仍由核心入口执行。
      inputSchema: SearchInputSchema.innerType(),
    },
    async (args) => {
      try {
        return okJson(engine.search(ctx, args as SearchInput));
      } catch (err) {
        return errJson(err);
      }
    },
  );

  // 3. get
  server.registerTool(
    'get',
    {
      description:
        'Read up to 10 combined entries, queued proposals, or access tickets. Use proposal_view:"full" for single-proposal lossless preview. L2 entries require resident permission (unlocked) or an approved ticket_id.',
      inputSchema: GetInputSchema.innerType(),
    },
    async (args) => {
      try {
        return okJson(await engine.get(ctx, args as GetInput));
      } catch (err) {
        return errJson(err);
      }
    },
  );

  // 4. capture
  server.registerTool(
    'capture',
    {
      description:
        'Append a lightweight daily note or event. Hard-blocks L3 raw secrets; seals suspected L2 content into quarantine.',
      inputSchema: CaptureInputSchema,
    },
    async (args) => {
      try {
        return okJson(await engine.capture(ctx, args as CaptureInput, { enforceWriteQuota }));
      } catch (err) {
        return errJson(err);
      }
    },
  );

  // 5. propose
  server.registerTool(
    'propose',
    {
      description:
        'Submit structured content proposals (create/supersede/freeze/unfreeze/deprecate/merge_entity) or governance actions (withdraw/approve_proposals/reject_proposals/update_decision_execution).',
      inputSchema: ProposeMcpInputSchema,
    },
    async (args) => {
      try {
        return okJson(await engine.propose(ctx, args as ProposeToolInput, { enforceWriteQuota }));
      } catch (err) {
        return errJson(err);
      }
    },
  );

  // 6. request_access
  server.registerTool(
    'request_access',
    {
      description:
        'Request a time-limited L2 access ticket (action:"request", default) or arbitrate pending tickets (action:"approve" requires Mode B TOTP, action:"deny").',
      inputSchema: RequestAccessMcpInputSchema,
    },
    async (args) => {
      try {
        return okJson(engine.requestAccess(ctx, args as RequestAccessInput, { enforceWriteQuota }));
      } catch (err) {
        return errJson(err);
      }
    },
  );

  return server;
}

export async function handleMcpHttpRequest(
  request: Request,
  opts: CreateMcpServerOptions,
): Promise<Response> {
  // 无状态 Streamable HTTP 端点不提供独立 SSE 推送流或有状态会话销毁。
  // 按 MCP Streamable HTTP 规范，对 GET/DELETE 返回 405 Method Not Allowed，
  // 避免客户端在立即关闭的空流上进入 SSE 重连死循环。
  if (request.method === 'GET' || request.method === 'DELETE') {
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed on stateless MCP endpoint' },
        id: null,
      }),
      {
        status: 405,
        headers: {
          Allow: 'POST',
          'Content-Type': 'application/json',
        },
      },
    );
  }

  const server = createFkbMcpServer(opts);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
