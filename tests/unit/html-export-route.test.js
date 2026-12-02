import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createApp } from '../../src/server.js';
import { Store } from '../../src/store.js';
import { Llm } from '../../src/llm.js';
import { createMcpServer } from '../../src/mcp.js';

// Fake db keyed by repo_name, so two projects in one tenant can be told apart by the route.
function makeCtx(projects = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hx-'));
  const store = new Store(dir);
  const queries = [];
  const db = {
    async run(cy, params) {
      queries.push(cy);
      const d = projects[params.r] ?? { nodes: [], edges: [] };
      if (cy.includes('count(n) AS c')) return [{ c: d.nodes.length }];
      if (cy.includes('count(e) AS c')) return [{ c: d.edges.length }];
      if (cy.includes('AS qualified_name')) return d.nodes;
      if (cy.includes('AS `from`')) return d.edges;
      return [];
    },
    async ping() { return true; },
  };
  return { ctx: { db, store, llm: new Llm(store), cfg: {}, tenant: { user_id: 'u1' } }, queries };
}

const fnNode = (name, extra = {}) => ({ qualified_name: `src/${name}.js::${name}`, name, labels: ['CodeNode', 'Function'], file_path: `src/${name}.js`, start_line: 1, end_line: 2, ...extra });
const call = (from, to) => ({ from, to, type: 'CALLS', line: 3, ambiguous: false, observed: false });

async function serve(ctx) {
  const server = createApp(ctx).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const get = (s, qs, headers = {}) => fetch(`${s.base}/api/v1/export/html?${qs}`, { headers });

test('export/html: 200 with the JSON envelope and a sanitised filename', async () => {
  const { ctx } = makeCtx({ 'my proj/x': { nodes: [fnNode('a'), fnNode('b')], edges: [call('src/a.js::a', 'src/b.js::b')] } });
  const s = await serve(ctx);
  try {
    const res = await get(s, `project=${encodeURIComponent('my proj/x')}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.filename, 'my_proj_x-graph.html');
    assert.match(body.html, /^<!doctype html>/);
    assert.deepEqual(body.stats.nodes, 2);
    assert.deepEqual(body.stats.edges, 1);
    assert.equal(body.stats.bytes, Buffer.byteLength(body.html, 'utf8'));
  } finally { s.close(); }
});

test('export/html: project is required and bearer auth applies', async () => {
  const { ctx } = makeCtx({ p: { nodes: [fnNode('a')], edges: [] } });
  ctx.cfg.token = 'tok-123';
  const s = await serve(ctx);
  try {
    assert.equal((await get(s, 'project=p')).status, 401);
    assert.equal((await get(s, 'project=p', { authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await get(s, 'project=p', { authorization: 'Bearer tok-123' })).status, 200);
    assert.equal((await get(s, 'project=', { authorization: 'Bearer tok-123' })).status, 400);
  } finally { s.close(); }
});

test('export/html: a cap breach is HTTP 413 with the error extra forwarded', async () => {
  const nodes = Array.from({ length: 2001 }, (_, i) => fnNode(`f${i}`));
  const { ctx } = makeCtx({ big: { nodes, edges: [] } });
  const s = await serve(ctx);
  try {
    const res = await get(s, 'project=big');
    assert.equal(res.status, 413);
    const body = await res.json();
    assert.equal(body.code, 'export_too_large');
    assert.equal(body.tripped, 'nodes');
    assert.equal(body.nodes, 2001);
    assert.equal(body.limits.maxNodes, 2000);
    assert.match(body.error, /folder, file, language or edge_types/);
    // max_nodes may lower the cap (a smaller one trips earlier) but never raise it above the ceiling.
    const lowered = await get(s, 'project=big&max_nodes=1500');
    assert.equal(lowered.status, 413);
    assert.equal((await lowered.json()).limits.maxNodes, 1500);
    assert.equal((await get(s, 'project=big&max_nodes=2001')).status, 400);
  } finally { s.close(); }
});

test('export/html: projects stay isolated and document_only is excluded in the query', async () => {
  const { ctx, queries } = makeCtx({
    A: { nodes: [fnNode('alpha')], edges: [] },
    B: { nodes: [fnNode('bravo_secret')], edges: [] },
  });
  const s = await serve(ctx);
  try {
    const body = await (await get(s, 'project=A')).json();
    assert.ok(body.html.includes('alpha'));
    assert.ok(!body.html.includes('bravo_secret'));
    assert.ok(queries.some((q) => q.includes('count(n) AS c') && q.includes('document_only')));
  } finally { s.close(); }
});

test('export/html: unsafe folder and file paths return 400', async () => {
  const { ctx } = makeCtx({ p: { nodes: [fnNode('a')], edges: [] } });
  const s = await serve(ctx);
  try {
    assert.equal((await get(s, `project=p&folder=${encodeURIComponent('../x')}`)).status, 400);
    assert.equal((await get(s, `project=p&folder=${encodeURIComponent('/abs')}`)).status, 400);
    assert.equal((await get(s, `project=p&file=${encodeURIComponent('a/../b.js')}`)).status, 400);
    assert.equal((await get(s, 'project=p&edge_types=NOPE')).status, 400);
  } finally { s.close(); }
});

test('export/html: the export_html tool is not in either MCP tool profile', async () => {
  for (const tools of ['all', 'core']) {
    const server = createMcpServer({ cfg: { tools } });
    const client = new Client({ name: 'route-test', version: '0.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    const { tools: listed } = await client.listTools();
    assert.ok(!listed.some((t) => t.name === 'export_html'), `${tools} profile lists export_html`);
    await client.close();
    await server.close();
  }
});
