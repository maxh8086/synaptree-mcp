import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { buildTools } from './tools.js';
import { track } from './savings.js';
import { withHud } from './guardrails.js';

export const TOOLS = buildTools();
export const toolByName = (n) => TOOLS.find((t) => t.name === n);

// Run one tool and shape failures so every transport reports them the same way.
export async function runTool(ctx, name, args) {
  const tool = toolByName(name);
  if (!tool) { const e = new Error(`unknown tool ${name}`); e.status = 404; throw e; }
  const parsed = tool.schema.safeParse(args ?? {});
  if (!parsed.success) { const e = new Error(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')); e.status = 400; throw e; }
  const out = await tool.handler(ctx, parsed.data);
  return out;
}

// MCP transport only: tokens-saved is recorded here, from the content actually sent; admin UI REST calls use runTool.
export async function callTool(ctx, name, args) {
  try {
    const out = await runTool(ctx, name, args);
    const tool = toolByName(name);
    const text = name === 'ask_flow' ? JSON.stringify(out) : tool.compact && args?.format !== 'json' ? tool.compact(out) : JSON.stringify(out, null, 2);
    const content = withHud(ctx, name, args, [{ type: 'text', text }]);
    await track(ctx, name, args, out, content);
    return { content };
  } catch (e) {
    return { isError: true, content: withHud(ctx, name, args, [{ type: 'text', text: JSON.stringify({ error: e.message, status: e.status ?? 500, ...(e.extra ?? {}) }) }]) };
  }
}

// Tools an MCP session gets when SYNAPTREE_TOOLS=core: finding and checking only.
export const CORE_TOOLS = new Set(['locate', 'check_changes', 'search_graph', 'search_code', 'trace_path', 'get_architecture', 'index_repository', 'validate_path', 'get_repo_contracts']);

export function createMcpServer(ctx) {
  const server = new McpServer({ name: 'synaptree-mcp', version: '0.1.0' });
  const core = ctx.cfg?.tools === 'core';
  for (const t of TOOLS) {
    if (core && !CORE_TOOLS.has(t.name)) continue;
    // Strict at MCP registration: unknown arguments are rejected. The HTTP API (runTool) stays lenient.
    server.registerTool(t.name, { description: t.description, inputSchema: z.strictObject(t.schema.shape) }, (args) => callTool(ctx, t.name, args));
  }
  return server;
}
