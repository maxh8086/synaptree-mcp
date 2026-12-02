import test from 'node:test';
import assert from 'node:assert/strict';
import { loadHtmlGraph, loadProjectGraph, CALL_FLOW_EDGES } from '../../src/graph-load.js';
import { HttpError } from '../../src/http-error.js';

const NODE_FETCH = 'AS qualified_name';
const EDGE_FETCH = 'AS `from`';

// Fake db: answers the count queries and the two fetch queries; records every call.
function fakeCtx({ nodes = 0, edges = 0, nodeRows = [], edgeRows = [], projects = {} } = {}) {
  const calls = [];
  const db = {
    async run(cy, params) {
      calls.push({ cy, params });
      if (cy.includes('count(n) AS c')) return [{ c: nodes }];
      if (cy.includes('count(e) AS c')) return [{ c: edges }];
      if (cy.includes(NODE_FETCH)) return nodeRows;
      if (cy.includes(EDGE_FETCH)) return edgeRows;
      return [];
    },
  };
  const store = { get: (k, d) => (k === 'projects' ? projects : d) };
  return { ctx: { db, store, tenant: { user_id: 'u1' } }, calls };
}
const fetches = (calls) => calls.filter((c) => c.cy.includes(NODE_FETCH) || c.cy.includes(EDGE_FETCH));

test('unsafe paths, languages, edge types and over-ceiling limits fail before any query', async () => {
  const bad = [{ folder: '../x' }, { folder: '/abs' }, { folder: 'C:/x' }, { folder: 'a\\b' }, { folder: 'a\0b' },
    { folder: 'a'.repeat(501) }, { folder: '' }, { file: 'a/../b.js' }, { file: 'src/' }, { language: 'js;DROP' },
    { language: '' }, { edge_types: ['NOPE'] }, { edge_types: [] }, { edge_types: 'CALLS' }, { limits: { maxNodes: 2001 } }];
  for (const extra of bad) {
    const { ctx, calls } = fakeCtx();
    await assert.rejects(loadHtmlGraph(ctx, { project: 'p', ...extra }), (e) => e.status === 400, JSON.stringify(extra));
    assert.equal(calls.length, 0, JSON.stringify(extra));
  }
});

test('default edge types are the call-flow set; every query is tenant, project and document_only scoped', async () => {
  assert.deepEqual(CALL_FLOW_EDGES, ['CALLS', 'CALL_REFERENCE', 'USAGE', 'IMPLEMENTS', 'INHERITS', 'USES_TYPE']);
  const { ctx, calls } = fakeCtx();
  await loadHtmlGraph(ctx, { project: 'p' });
  assert.equal(calls.length, 4);
  for (const c of calls) {
    assert.equal(c.params.u, 'u1');
    assert.equal(c.params.r, 'p');
    assert.match(c.cy, /user_id:\$u, repo_name:\$r/);
    assert.match(c.cy, /coalesce\(\w\.document_only,false\)=false/);
    assert.match(c.cy, /NOT \w:File AND NOT \w:Folder AND NOT \w:Project/);
  }
  const edgeCount = calls.find((c) => c.cy.includes('count(e) AS c'));
  assert.deepEqual(edgeCount.params.types, CALL_FLOW_EDGES);
  assert.match(edgeCount.cy, /coalesce\(a\.document_only,false\)=false/);
  assert.match(edgeCount.cy, /coalesce\(b\.document_only,false\)=false/);
});

test('folder, file and language filters are parameterised and anchored', async () => {
  const { ctx, calls } = fakeCtx();
  await loadHtmlGraph(ctx, { project: 'p', folder: './src/lib', language: 'javascript', edge_types: ['CALLS'] });
  const count = calls.find((c) => c.cy.includes('count(n) AS c'));
  assert.equal(count.params.folder, 'src/lib/');
  assert.match(count.cy, /n\.file_path STARTS WITH \$folder/);
  assert.match(count.cy, /EXISTS \{ MATCH \(lf:File \{user_id:\$u, repo_name:\$r, file_path:n\.file_path\}\) WHERE lf\.language = \$language \}/);
  assert.equal(count.params.language, 'javascript');
  assert.deepEqual(count.params.types, ['CALLS']);
  const second = fakeCtx();
  await loadHtmlGraph(second.ctx, { project: 'p', file: 'src/a.js' });
  const byFile = second.calls.find((c) => c.cy.includes('count(n) AS c'));
  assert.equal(byFile.params.file, 'src/a.js');
  assert.match(byFile.cy, /n\.file_path = \$file/);
});

test('oversized graphs throw 413 from the counts before any row is fetched', async () => {
  const { ctx, calls } = fakeCtx({ nodes: 2001, edges: 3 });
  await assert.rejects(loadHtmlGraph(ctx, { project: 'p' }), (e) => e.status === 413 && e.extra.code === 'export_too_large'
    && e.extra.nodes === 2001 && e.extra.edges === 3 && e.extra.tripped === 'nodes'
    && /folder.*file.*language.*edge_types/.test(e.message));
  assert.equal(fetches(calls).length, 0);
});

test('caps are inclusive at the defaults and a caller can only lower them', async () => {
  for (const [nodes, edges, ok] of [[2000, 5000, true], [2001, 0, false], [0, 5001, false]]) {
    const { ctx } = fakeCtx({ nodes, edges });
    const run = loadHtmlGraph(ctx, { project: 'p' });
    if (ok) await run; else await assert.rejects(run, (e) => e.status === 413);
  }
  const low = fakeCtx({ nodes: 11 });
  await assert.rejects(loadHtmlGraph(low.ctx, { project: 'p', limits: { maxNodes: 10 } }), (e) => e.status === 413 && e.extra.limits.maxNodes === 10);
  await loadHtmlGraph(fakeCtx({ nodes: 10 }).ctx, { project: 'p', limits: { maxNodes: 10 } });
});

test('the fetch backstop throws 413 when rows exceed the cap after the counts passed', async () => {
  const nodeRows = Array.from({ length: 3 }, (_, i) => ({ qualified_name: `p.n${i}`, labels: ['CodeNode', 'Function'] }));
  const { ctx } = fakeCtx({ nodes: 2, nodeRows });
  await assert.rejects(loadHtmlGraph(ctx, { project: 'p', limits: { maxNodes: 2 } }), (e) => e.status === 413 && e.extra.tripped === 'nodes');
});

test('rows are projected, dangling edges dropped and output sorted', async () => {
  const nodeRows = [
    { qualified_name: 'p.b', name: 'b', labels: ['CodeNode', 'Function'], file_path: 'src/b.js', language: 'javascript', start_line: 3, end_line: 4, source: 'SECRET' },
    { qualified_name: 'p.a', name: 'a', labels: ['CodeNode', 'Class'], file_path: 'src/a.js', language: 'javascript', start_line: 1, end_line: 2 },
  ];
  const edgeRows = [
    { from: 'p.b', to: 'p.a', type: 'CALLS', line: 5, ambiguous: false, observed: null },
    { from: 'p.a', to: 'p.gone', type: 'CALLS', line: 1, ambiguous: false, observed: false },
  ];
  const { ctx, calls } = fakeCtx({ nodes: 2, edges: 2, nodeRows, edgeRows });
  const out = await loadHtmlGraph(ctx, { project: 'p' });
  assert.deepEqual(out.nodes.map((n) => n.qualified_name), ['p.a', 'p.b']);
  assert.equal(out.nodes[0].label, 'Class');
  assert.equal(JSON.stringify(out).includes('SECRET'), false);
  assert.deepEqual(out.edges, [{ from: 'p.b', to: 'p.a', type: 'CALLS', line: 5, ambiguous: false, observed: false }]);
  assert.equal(calls.find((c) => c.cy.includes(NODE_FETCH)).params.nodeLimit, 2001);
  assert.equal(calls.find((c) => c.cy.includes(EDGE_FETCH)).params.edgeLimit, 5001);
  assert.deepEqual(out.index, { sha: null, indexed_at: null });
});

test('the index identity comes from the project meta: index_sha and last_sync', async () => {
  const projects = { 'u1/p': { root: '/repo', index_sha: 'abcdef1234567890', last_sync: 1700000000000 } };
  const { ctx } = fakeCtx({ nodes: 0, edges: 0, projects });
  const out = await loadHtmlGraph(ctx, { project: 'p' });
  assert.deepEqual(out.index, { sha: 'abcdef1234567890', indexed_at: 1700000000000 });
});

test('loadProjectGraph keeps the export_graph reads and drops dangling edges', async () => {
  const db = {
    async run(cy) {
      return cy.includes('properties(n)') ? [{ p: { qualified_name: 'p.a' }, l: ['Function'] }]
        : [{ from: 'p.a', to: 'p.a', type: 'CALLS' }, { from: 'p.a', to: 'p.x', type: 'CALLS' }];
    },
  };
  const g = await loadProjectGraph(db, { u: 'u1', r: 'p' });
  assert.equal(g.nodes.length, 1);
  assert.deepEqual(g.edges, [{ from: 'p.a', to: 'p.a', type: 'CALLS' }]);
});

test('argument errors are the refresh HttpError class', async () => {
  const { ctx } = fakeCtx();
  await assert.rejects(loadHtmlGraph(ctx, { project: 'p', folder: '../x' }), (e) => e instanceof HttpError && e.status === 400);
});
