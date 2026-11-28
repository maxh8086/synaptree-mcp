import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../../src/config.js';
import { createMcpServer, TOOLS } from '../../src/mcp.js';
import { estimateTokens } from '../../src/llm.js';

const CORE = ['locate', 'check_changes', 'search_graph', 'search_code', 'trace_path', 'get_architecture', 'index_repository', 'validate_path', 'get_repo_contracts'];

// Connect a real MCP client to a server built with the given profile, over in-memory transport.
async function connect(profile) {
  const server = createMcpServer({ cfg: { tools: profile } });
  const client = new Client({ name: 'tool-profile-test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

test('SYNAPTREE_TOOLS defaults to all, accepts core and all, and rejects anything else', () => {
  assert.equal(loadConfig({}).tools, 'all');
  assert.equal(loadConfig({ SYNAPTREE_TOOLS: '' }).tools, 'all');
  assert.equal(loadConfig({ SYNAPTREE_TOOLS: 'core' }).tools, 'core');
  assert.equal(loadConfig({ SYNAPTREE_TOOLS: 'all' }).tools, 'all');
  assert.throws(() => loadConfig({ SYNAPTREE_TOOLS: 'minimal' }), /SYNAPTREE_TOOLS/);
  assert.throws(() => loadConfig({ SYNAPTREE_TOOLS: 'Core' }), /SYNAPTREE_TOOLS/);
});

test('core lists only the core tools and stays under 1,700 estimated tokens', async () => {
  const { client, close } = await connect('core');
  try {
    const list = await client.listTools();
    assert.deepEqual(list.tools.map((t) => t.name).sort(), [...CORE].sort());
    assert.ok(estimateTokens(JSON.stringify(list)) < 1700, `core is ${estimateTokens(JSON.stringify(list))} tokens`);
  } finally { await close(); }
});

test('all lists every tool', async () => {
  const { client, close } = await connect('all');
  try {
    const list = await client.listTools();
    assert.deepEqual(list.tools.map((t) => t.name).sort(), TOOLS.map((t) => t.name).sort());
  } finally { await close(); }
});

test('core rejects a tool outside its list as an unknown tool', async () => {
  const { client, close } = await connect('core');
  try {
    const res = await client.callTool({ name: 'finish_project', arguments: { project: 'x' } });
    assert.equal(res.isError, true);
    assert.match(JSON.stringify(res.content), /not found/);
  } finally { await close(); }
});

test('MCP calls reject unknown arguments and name the argument', async () => {
  const { client, close } = await connect('core');
  try {
    const res = await client.callTool({ name: 'search_graph', arguments: { project: 'x', name_pattern: 'Foo' } });
    assert.equal(res.isError, true);
    assert.match(JSON.stringify(res.content), /name_pattern/);
  } finally { await close(); }
});
