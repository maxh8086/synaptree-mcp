import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callTool, runTool } from '../../src/mcp.js';
import { Store } from '../../src/store.js';
import { Llm } from '../../src/llm.js';
import { Db } from '../../src/db.js';

function makeCtx() {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'cl-ask-')));
  return { db: { async run() { return []; } }, store, llm: new Llm(store), cfg: {}, tenant: { user_id: 'u1' } };
}

test('annotations: save, read back, empty note deletes', async () => {
  const ctx = makeCtx();
  await runTool(ctx, 'annotate_element', { project: 'p', element: 'a.b', note: 'hot path' });
  assert.deepEqual((await runTool(ctx, 'get_annotations', { project: 'p' })).annotations, { 'a.b': 'hot path' });
  await runTool(ctx, 'annotate_element', { project: 'p', element: 'a.b', note: '  ' });
  assert.deepEqual((await runTool(ctx, 'get_annotations', { project: 'p' })).annotations, {});
});

test('gate: local LLM and annotation calls are exempt from token guardrails', () => {
  const { llm } = makeCtx();
  assert.equal(llm.gate('s', 500_000, {}).exempt, true);
  llm.save({ provider: 'api', base_url: 'https://api.example.com/v1' });
  assert.equal(llm.gate('s', 500_000, { purpose: 'annotation' }).exempt, true);
  assert.equal(llm.gate('s', 500_000, {}).needs_approval, true);
  llm.save({ provider: 'api', base_url: 'http://192.168.1.5:11434/v1' });
  assert.equal(llm.gate('s', 500_000, {}).exempt, true);
});

test('gate: confirm tier needs a matching single-use approval; strong also needs send_anyway', () => {
  const { llm } = makeCtx();
  llm.save({ provider: 'api', base_url: 'https://api.example.com/v1' });
  const g = llm.gate('s', 60_000, {});
  assert.equal(g.needs_approval, true);
  assert.equal(llm.gate('s', 60_000, { approval_id: g.approval_id }).ok, true);
  assert.equal(llm.gate('s', 60_000, { approval_id: g.approval_id }).needs_approval, true);
  const h = llm.gate('s', 150_000, {});
  assert.equal(h.tier, 'strong');
  assert.equal(llm.gate('s', 150_000, { approval_id: h.approval_id }).needs_approval, true);
});

function evidenceCtx(rowsFor) {
  const calls = [];
  const db = {
    async withReadyIndex(_tenant, work) { return work(); },
    async readTransaction(timeout, work) {
      assert.equal(timeout, 5000);
      return work({ async run(query, params) { calls.push({ query, params }); return rowsFor(query, params); } });
    },
  };
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'cl-ask-flow-')));
  return { ctx: { db, store, llm: new Llm(store), cfg: {}, tenant: { user_id: 'u1' } }, calls };
}

test('ask_flow returns bounded direction-preserving paths and stored provenance without generation', async () => {
  const { ctx, calls } = evidenceCtx((query, params) => {
    if (query.includes('qualified_name:$q')) return [{ gid: 'root', qualified_name: 'pkg.root', file_path: 'src/root.js', start_line: 2, end_line: 8 }];
    if (params.gid === 'root') return [
      { neighbor_id: 'a', neighbor_qn: 'pkg.alpha', neighbor_file: 'src/a.js', neighbor_start: 10, edge_gid: 'ea', type: 'CALLS', from_gid: 'root', to_gid: 'a', from_file: 'src/root.js', line: 4, provenance: 'resolved' },
      { neighbor_id: 'b', neighbor_qn: 'pkg.beta', neighbor_file: 'src/b.js', neighbor_start: 1, edge_gid: 'eb', type: 'CALL_REFERENCE', from_gid: 'b', to_gid: 'root', from_file: 'src/b.js', line: 2, provenance: 'inferred' },
    ];
    return [];
  });
  let llmTouched = false;
  ctx.llm.settings = () => { llmTouched = true; throw new Error('generation settings must not be read'); };
  const out = await runTool(ctx, 'ask_flow', { project: 'p', qualified_name: 'pkg.root', question: 'what connects these?', depth: 1, approval_id: 'legacy', send_anyway: true });
  assert.equal(out.format, 'synaptree-flow-evidence/1');
  assert.equal(out.coverage.status, 'complete');
  assert.deepEqual(out.paths, [{ nodes: ['n0', 'n1'], edges: ['e0'] }, { nodes: ['n0', 'n2'], edges: ['e1'] }]);
  assert.equal(out.edges[1].from, 'n2');
  assert.equal(out.edges[1].to, 'n0');
  assert.equal(out.edges[1].provenance, 'inferred');
  assert.equal(out.edges[1].call_trust, 'untrusted');
  assert.ok(out.guidance.includes('abstain'));
  assert.equal(llmTouched, false);
  assert.equal(calls.filter((c) => c.query.includes('qualified_name:$q')).length, 1);
});

test('ask_flow marks bounded fanout, excludes test neighbours, and reports unavailable source', async () => {
  const { ctx } = evidenceCtx((query, params) => {
    if (query.includes('qualified_name:$q')) return [{ gid: 'root', qualified_name: 'pkg.root', file_path: '../bad.js', start_line: 0 }];
    if (params.gid === 'root') return Array.from({ length: 17 }, (_, i) => ({ neighbor_id: `prod${i}`, neighbor_qn: `pkg.prod${i}`, neighbor_file: `src/prod${i}.js`, neighbor_start: 1, edge_gid: `e${i}`, type: 'USAGE', from_gid: 'root', to_gid: `prod${i}`, from_file: 'src/root.js' }));
    return [];
  });
  const out = await runTool(ctx, 'ask_flow', { project: 'p', qualified_name: 'pkg.root', question: 'why?', depth: 1 });
  assert.equal(out.nodes[0].source, null);
  assert.ok(out.coverage.reasons.includes('source_unavailable'));
  assert.ok(out.coverage.reasons.includes('fanout_limit'));
  assert.equal(out.paths.length, 16);
  assert.equal(out.edges[0].source, null);
  assert.equal(out.edges[0].call_trust, null);
});

test('ask_flow rejects malformed endpoint pairs before adding neighbour nodes', async () => {
  const { ctx } = evidenceCtx((query, params) => {
    if (query.includes('qualified_name:$q')) return [{ gid: 'root', qualified_name: 'pkg.root', file_path: 'src/root.js', start_line: 1 }];
    if (params.gid === 'root') return [{ neighbor_id: 'other', neighbor_qn: 'pkg.other', neighbor_file: 'src/other.js', neighbor_start: 1, edge_gid: 'bad', type: 'CALLS', from_gid: 'root', to_gid: 'root' }];
    return [];
  });
  const out = await runTool(ctx, 'ask_flow', { project: 'p', qualified_name: 'pkg.root', question: 'why?', depth: 1 });
  assert.deepEqual(out.nodes.map((n) => n.qualified_name), ['pkg.root']);
  assert.equal(out.paths.length, 0);
  assert.ok(out.coverage.reasons.includes('invalid_evidence'));
});

test('ask_flow reports ambiguous roots and empty neighborhoods explicitly', async () => {
  const ambiguous = evidenceCtx((query) => query.includes('qualified_name:$q') ? [
    { gid: 'root-a', qualified_name: 'pkg.root', file_path: 'src/root.js', start_line: 1 },
    { gid: 'root-b', qualified_name: 'pkg.root', file_path: 'src/root.js', start_line: 1 },
  ] : []);
  await assert.rejects(runTool(ambiguous.ctx, 'ask_flow', { project: 'p', qualified_name: 'pkg.root', question: 'why?' }),
    (e) => e.status === 409 && e.extra?.code === 'ambiguous_symbol');

  const empty = evidenceCtx((query) => query.includes('qualified_name:$q')
    ? [{ gid: 'root', qualified_name: 'pkg.root', file_path: 'src/root.js', start_line: 1 }]
    : []);
  const out = await runTool(empty.ctx, 'ask_flow', { project: 'p', qualified_name: 'pkg.root', question: 'why?', depth: 2 });
  assert.equal(out.coverage.status, 'empty');
  assert.deepEqual(out.coverage.reasons, []);
  assert.deepEqual(out.paths, []);
});

test('ask_flow byte cap preserves a fitting path prefix and MCP text is minified', async () => {
  const rootName = `pkg.${'r'.repeat(2200)}`;
  const { ctx } = evidenceCtx((query, params) => {
    if (query.includes('qualified_name:$q')) return [{ gid: 'root', qualified_name: rootName, file_path: 'src/root.js', start_line: 1 }];
    if (params.gid === 'root') return Array.from({ length: 16 }, (_, i) => ({
      neighbor_id: `n${i}`, neighbor_qn: `pkg.${'x'.repeat(2200)}${i}`, neighbor_file: `src/${i}.js`, neighbor_start: 1,
      edge_gid: `e${i}`, type: 'CALLS', from_gid: 'root', to_gid: `n${i}`, from_file: 'src/root.js', line: i + 1,
    }));
    return [];
  });
  const out = await runTool(ctx, 'ask_flow', { project: 'p', qualified_name: rootName, question: 'why?', depth: 1 });
  assert.equal(out.coverage.status, 'partial');
  assert.ok(out.coverage.reasons.includes('byte_limit'));
  assert.ok(out.paths.length > 0 && out.paths.length < 16);
  const response = await callTool(ctx, 'ask_flow', { project: 'p', qualified_name: rootName, question: 'why?', depth: 1 });
  const body = response.content[0].text;
  assert.equal(body, JSON.stringify(JSON.parse(body)));
  assert.ok(Buffer.byteLength(body, 'utf8') <= 32 * 1024);
});

test('ask_flow maps Neo4j transaction timeout to 504 and discards the package', async () => {
  const { ctx } = evidenceCtx(() => { const e = new Error('transaction timed out'); e.code = 'Neo.ClientError.Transaction.TransactionTimedOut'; throw e; });
  await assert.rejects(runTool(ctx, 'ask_flow', { project: 'p', qualified_name: 'pkg.root', question: 'why?' }),
    (e) => e.status === 504 && e.extra?.code === 'ask_flow_timeout');
});

test('Db.readTransaction commits on success and rolls back before closing on failure', async () => {
  const db = Object.create(Db.prototype);
  let committed = 0, rolledBack = 0, closed = 0, configuredTimeout;
  db.database = 'neo4j';
  db.driver = { session() { return {
    beginTransaction(config) { configuredTimeout = config.timeout; return {
      async run() { return { records: [{ toObject: () => ({ count: 1 }) }] }; },
      async commit() { committed++; }, async rollback() { rolledBack++; },
    }; }, async close() { closed++; },
  }; } };
  assert.deepEqual(await db.readTransaction(5000, async (tx) => tx.run('RETURN 1')), [{ count: 1 }]);
  assert.equal(configuredTimeout, 5000); assert.equal(committed, 1); assert.equal(rolledBack, 0); assert.equal(closed, 1);
  db.driver.session = () => ({ beginTransaction() { return { async run() { throw new Error('query failed'); }, async commit() {}, async rollback() { rolledBack++; } }; }, async close() { closed++; } });
  await assert.rejects(db.readTransaction(5000, (tx) => tx.run('BROKEN')));
  assert.equal(rolledBack, 1); assert.equal(closed, 2);
});

test('ChatTab guides users to Trace and cannot send its former invalid chat POST', async () => {
  const source = await fs.promises.readFile(new URL('../../ui/src/tabs.jsx', import.meta.url), 'utf8');
  const chat = source.slice(source.indexOf('export function ChatTab'), source.indexOf('export const DEMO_SYNC'));
  assert.match(chat, /open Trace, select an indexed node/i);
  assert.match(chat, /use Ask in the inspector/i);
  assert.doesNotMatch(chat, /post\(['"]\/chat['"]/);
  assert.doesNotMatch(chat, /message:\s*t/);
});
