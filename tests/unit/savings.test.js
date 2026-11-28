import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callTool, runTool } from '../../src/mcp.js';
import { Store } from '../../src/store.js';
import { Llm } from '../../src/llm.js';
import { savingsSummary, TRACKED } from '../../src/savings.js';
import { estimateTokens } from '../../src/llm.js';

function setup(rows = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-'));
  const root = path.join(dir, 'repo'); fs.mkdirSync(root);
  for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(root, `f${i}.js`), 'x'.repeat(i === 7 ? 12000 : 4000));
  const store = new Store(dir); store.set('projects', { 'u1/p': { root } });
  const db = { async run(cy) {
    if (/qualified_name:\$q/.test(cy)) return rows.node ? [{ n: rows.node }] : [];
    return rows.list ?? [];
  } };
  return { ctx: { db, store, llm: new Llm(store), cfg: {}, tenant: { user_id: 'u1' } }, store, root };
}
const list = (...paths) => paths.map((file_path, i) => ({ qualified_name: `n${i}`, file_path }));

test('daily file credit is deduped across calls and tools; next day credits again', async () => {
  const { ctx, store } = setup({ list: list('f0.js', 'f1.js') });
  const { record, measure } = await import('../../src/savings.js');
  const m = await measure(ctx, 'search_graph', { project: 'p' }, { results: [{ file_path: 'f0.js' }, { file_path: 'f1.js' }] });
  m.response = 0; record(ctx, 'search_graph', m);
  const m2 = await measure(ctx, 'trace_path', { project: 'p' }, { nodes: [{ file_path: 'f0.js' }, { file_path: 'f1.js' }] });
  m2.response = 0; record(ctx, 'trace_path', m2);
  const first = savingsSummary(store);
  assert.equal(first.baseline, 2000);
  const day2 = '2099-01-02';
  record(ctx, 'search_graph', await measure(ctx, 'search_graph', { project: 'p' }, { results: [{ file_path: 'f0.js' }] }), day2);
  assert.equal(savingsSummary(store, day2).baseline, 1000);
});

test('first five distinct result files only and each file capped at 2000', async () => {
  const { ctx, store } = setup({ list: list('f0.js', 'f0.js', 'f1.js', 'f2.js', 'f3.js', 'f4.js', 'f7.js') });
  const { record, measure } = await import('../../src/savings.js');
  const m = await measure(ctx, 'search_graph', { project: 'p' }, { results: list('f0.js', 'f0.js', 'f1.js', 'f2.js', 'f3.js', 'f4.js', 'f7.js') });
  m.response = 0; record(ctx, 'search_graph', m);
  assert.equal(savingsSummary(store).baseline, 5000);
});

test('get_architecture is not measured and old key is untouched', async () => {
  const { ctx, store } = setup();
  store.set('token_savings', { old: { search_graph: { calls: 99 } } });
  await runTool(ctx, 'get_architecture', { project: 'p' });
  assert.deepEqual(TRACKED, ['get_code_snippet', 'search_graph', 'trace_path', 'locate']);
  assert.equal(savingsSummary(store).calls, 0);
  assert.deepEqual(store.get('token_savings'), { old: { search_graph: { calls: 99 } } });
});

test('MCP response is measured from rendered content including HUD; compact and JSON differ', async () => {
  const { ctx, store } = setup({ list: list('f0.js') });
  const compact = await callTool(ctx, 'search_graph', { project: 'p' });
  const s = savingsSummary(store);
  assert.equal(s.response, compact.content.reduce((n, b) => n + estimateTokens(b.text ?? JSON.stringify(b)), 0));
  await callTool(ctx, 'search_graph', { project: 'p', format: 'json' });
  assert.ok(savingsSummary(store).response > s.response);
});

test('net saved never goes negative; failed calls and REST calls are not tracked', async () => {
  const { ctx, store } = setup();
  assert.equal((await callTool(ctx, 'get_code_snippet', { project: 'p', qualified_name: 'nope' })).isError, true);
  await runTool(ctx, 'search_graph', { project: 'p' });
  assert.equal(savingsSummary(store).calls, 0);
  const { ctx: c, store: s } = setup({ list: list('missing.js') });
  await callTool(c, 'search_graph', { project: 'p' });
  assert.equal(savingsSummary(s).saved, 0);
});

test('locate credits only the definition and displayed caller files', async () => {
  const { ctx } = setup();
  const { measure } = await import('../../src/savings.js');
  const credit = async out => (await measure(ctx, 'locate', { project: 'p' }, out)).candidates.map(f => path.basename(f.abs));
  assert.deepEqual(await credit({ file_path: 'f1.js', callers: list('f2.js', 'f1.js') }), ['f1.js', 'f2.js']);
  assert.deepEqual(await credit({ matches: list('f0.js') }), []);
  assert.deepEqual(await credit({ hits: list('f0.js') }), []);
});

test('get_usage exposes savings', async () => {
  const { ctx } = setup({ list: list('f0.js') });
  await callTool(ctx, 'search_graph', { project: 'p' });
  const u = await runTool(ctx, 'get_usage', {});
  assert.ok(u.savings.baseline > 0 && u.savings.calls === 1 && u.savings.history.length === 1);
});
