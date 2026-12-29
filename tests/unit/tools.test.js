import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callTool, createMcpServer, runTool } from '../../src/mcp.js';
import { buildTools } from '../../src/tools.js';
import { Store } from '../../src/store.js';
import { Llm } from '../../src/llm.js';

function makeCtx(nodes = 10) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-'));
  const calls = [];
  const db = {
    async run(cy, params) { calls.push({ cy, params }); return /count\(n\) AS c\b/.test(cy) ? [{ c: nodes }] : []; },
    async purgeProject(t) { calls.push({ purge: t }); return nodes; },
  };
  const store = new Store(dir);
  return { ctx: { db, store, llm: new Llm(store), cfg: {}, tenant: { user_id: 'u1' } }, calls, dir };
}
const PHRASE = 'yes, delete the index';

test('check_changes public description mentions the separate linked-note section', () => {
  const tool = buildTools().find(({ name }) => name === 'check_changes');
  assert.match(tool.description, /separate linked authored notes section/);
});

test('get_note accepts callable public authored IDs through the 500-unit boundary', async () => {
  const { ctx } = makeCtx();
  for (const id of ['note:ordinary', 'note:repo:reserved', 'note:legacy:reserved', 'note:note:reserved', `note:${'x'.repeat(495)}`]) {
    await assert.rejects(runTool(ctx, 'get_note', { project: 'p', id }), (e) => e.status === 404);
  }
});

test('erd connections: save hides password, test reports counts, delete removes', async () => {
  const { ctx, dir } = makeCtx();
  const file = path.join(dir, 'app.db');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE a (id INTEGER PRIMARY KEY); CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a(id));');
  db.close();
  ctx.cfg.workspaceRoot = dir;
  await runTool(ctx, 'erd_save_connection', { id: 'lite', kind: 'sqlite', file });
  await runTool(ctx, 'erd_save_connection', { id: 'pg', kind: 'postgres', host: 'h', user: 'u', password: 'topsecret' });
  const list = await runTool(ctx, 'erd_list_connections', {});
  assert.equal(list.length, 2);
  assert.ok(!JSON.stringify(list).includes('topsecret'));
  assert.deepEqual(await runTool(ctx, 'erd_test_connection', { id: 'lite' }), { ok: true, tables: 2, relationships: 1 });
  await assert.rejects(runTool(ctx, 'erd_test_connection', { id: 'nope' }), (e) => e.status === 404);
  await runTool(ctx, 'erd_delete_connection', { id: 'lite' });
  assert.equal((await runTool(ctx, 'erd_list_connections', {})).length, 1);
});

test('query_graph rejects write clauses with 403', async () => {
  const { ctx } = makeCtx();
  for (const q of ['MATCH (n) WHERE n.user_id=$user_id DETACH DELETE n', 'CREATE (n:X {user_id:$user_id})', 'MATCH (n {user_id:$user_id}) SET n.x=1']) {
    await assert.rejects(runTool(ctx, 'query_graph', { project: 'p', cypher: q }), (e) => e.status === 403);
  }
});

test('query_graph requires tenant filter and passes tenant params', async () => {
  const { ctx, calls } = makeCtx();
  await assert.rejects(runTool(ctx, 'query_graph', { project: 'p', cypher: 'MATCH (n) RETURN n' }), (e) => e.status === 403);
  await runTool(ctx, 'query_graph', { project: 'p', cypher: 'MATCH (n {user_id:$user_id, repo_name:$repo_name}) RETURN n' });
  assert.deepEqual(calls.at(-1).params, { user_id: 'u1', repo_name: 'p' });
});

test('get_architecture returns bounded distinct trusted CALLS fan-in and fan-out hotspots', async () => {
  const { ctx, calls } = makeCtx();
  const callFixture = [
    { caller: { qualified_name: 'p.src.a', name: 'a', file: 'src/a.js', line: 2 }, callee: { qualified_name: 'p.src.shared', name: 'shared', file: 'src/shared.js', line: 4 } },
    { caller: { qualified_name: 'p.src.a', name: 'a', file: 'src/a.js', line: 2 }, callee: { qualified_name: 'p.src.shared', name: 'shared', file: 'src/shared.js', line: 4 } }, // second call site still counts once
    { caller: { qualified_name: 'p.src.b', name: 'b', file: 'src/b.js', line: 3 }, callee: { qualified_name: 'p.src.shared', name: 'shared', file: 'src/shared.js', line: 4 } },
    { caller: { qualified_name: 'p.src.c', name: 'c', file: 'src/c.js', line: 5 }, callee: { qualified_name: 'p.src.shared', name: 'shared', file: 'src/shared.js', line: 4 } },
    { caller: { qualified_name: 'p.src.a', name: 'a', file: 'src/a.js', line: 2 }, callee: { qualified_name: 'p.src.solo', name: 'solo', file: 'src/solo.js', line: 9 } },
    { caller: { qualified_name: 'p.tests.a', name: 'testA', file: 'tests/a.test.js', line: 1 }, callee: { qualified_name: 'p.src.shared', name: 'shared', file: 'src/shared.js', line: 4 } },
    { caller: { qualified_name: 'p.src.a', name: 'a', file: 'src/a.js', line: 2 }, callee: { qualified_name: 'p.tests.helper', name: 'helper', file: 'tests/helper.js', line: 8 } },
  ];
  ctx.db.withReadyIndex = async (tenant, work) => {
    calls.push({ ready: tenant });
    return work();
  };
  ctx.db.run = async (cy, params) => {
    calls.push({ cy, params });
    if (cy.includes('AS callers') || cy.includes('AS callees')) {
      const inbound = cy.includes('AS callers');
      const groups = new Map();
      for (const { caller, callee } of callFixture) {
        if (/(?:^|[/\\])(?:__tests__|tests?)(?:[/\\])|\.(?:test|spec)\.[^.]+$/i.test(caller.file)) continue;
        if (/(?:^|[/\\])(?:__tests__|tests?)(?:[/\\])|\.(?:test|spec)\.[^.]+$/i.test(callee.file)) continue;
        const subject = inbound ? callee : caller;
        const adjacent = inbound ? caller : callee;
        if (!groups.has(subject.qualified_name)) groups.set(subject.qualified_name, { ...subject, adjacent: new Set() });
        groups.get(subject.qualified_name).adjacent.add(adjacent.qualified_name);
      }
      return [...groups.values()]
        .map(({ adjacent, ...node }) => ({ qualified_name: node.qualified_name, name: node.name, file: node.file, line: node.line, count: adjacent.size }))
        .sort((a, b) => b.count - a.count || a.qualified_name.localeCompare(b.qualified_name))
        .slice(0, params.hotspotLimit);
    }
    if (cy.includes('AS label')) return [{ label: 'Function', count: 4 }];
    if (cy.includes('AS type')) return [{ type: 'CALLS', count: 5 }];
    if (cy.includes('AS language')) return [{ language: 'javascript', files: 2 }];
    return [];
  };

  const arch = await runTool(ctx, 'get_architecture', { project: 'p' });
  assert.deepEqual(arch.hotspots, [
    { qualified_name: 'p.src.shared', name: 'shared', file: 'src/shared.js', line: 4, count: 3, direction: 'in', callers: 3 },
    { qualified_name: 'p.src.solo', name: 'solo', file: 'src/solo.js', line: 9, count: 1, direction: 'in', callers: 1 },
    { qualified_name: 'p.src.a', name: 'a', file: 'src/a.js', line: 2, count: 2, direction: 'out', callees: 2 },
    { qualified_name: 'p.src.b', name: 'b', file: 'src/b.js', line: 3, count: 1, direction: 'out', callees: 1 },
    { qualified_name: 'p.src.c', name: 'c', file: 'src/c.js', line: 5, count: 1, direction: 'out', callees: 1 },
  ]);
  assert.deepEqual(calls[0], { ready: { user_id: 'u1', repo_name: 'p' } });
  const fanIn = calls.find((c) => c.cy?.includes('AS callers'));
  const fanOut = calls.find((c) => c.cy?.includes('AS callees'));
  assert.match(fanIn.cy, /\[e:CALLS\]->/);
  assert.match(fanIn.cy, /count\(DISTINCT caller\.qualified_name\)/);
  assert.match(fanIn.cy, /ORDER BY count DESC, qualified_name ASC LIMIT toInteger\(\$hotspotLimit\)/);
  assert.match(fanOut.cy, /\[e:CALLS\]->/);
  assert.match(fanOut.cy, /count\(DISTINCT callee\.qualified_name\)/);
  assert.match(fanOut.cy, /ORDER BY count DESC, qualified_name ASC LIMIT toInteger\(\$hotspotLimit\)/);
  for (const query of [fanIn, fanOut]) {
    assert.equal(query.params.hotspotLimit, 10);
    assert.ok(query.params.testPath);
    assert.match(query.cy, /caller\.file_path =~ \$testPath/);
  }
  assert.match(fanIn.cy, /target\.file_path =~ \$testPath/);
  assert.match(fanOut.cy, /callee\.file_path =~ \$testPath/);
  assert.equal(arch.languages[0].language, 'javascript');
});

test('delete_project: dry run, wrong name, wrong phrase, reuse all refuse', async () => {
  const { ctx, calls } = makeCtx();
  const dry = await runTool(ctx, 'delete_project', { project: 'p', dry_run: true });
  assert.match(dry.notice, /index only/);
  await assert.rejects(runTool(ctx, 'delete_project', { project: 'p', delete_token: dry.delete_token, confirm_name: 'x', confirm_phrase: PHRASE }), /confirm_name/);
  // token is single-use, even after a failed attempt
  await assert.rejects(runTool(ctx, 'delete_project', { project: 'p', delete_token: dry.delete_token, confirm_name: 'p', confirm_phrase: PHRASE }), /invalid or expired/);
  const d2 = await runTool(ctx, 'delete_project', { project: 'p', dry_run: true });
  await assert.rejects(runTool(ctx, 'delete_project', { project: 'p', delete_token: d2.delete_token, confirm_name: 'p', confirm_phrase: 'yes' }), /confirm_phrase/);
  assert.equal(calls.some((c) => c.purge), false);
});

test('delete_project: full flow purges once and clears store entries', async () => {
  const { ctx, calls } = makeCtx();
  ctx.store.set('projects', { 'u1/p': { root: '/x' } });
  const dry = await runTool(ctx, 'delete_project', { project: 'p', dry_run: true });
  const out = await runTool(ctx, 'delete_project', { project: 'p', delete_token: dry.delete_token, confirm_name: 'p', confirm_phrase: PHRASE });
  assert.equal(out.deleted, true);
  assert.equal(calls.filter((c) => c.purge).length, 1);
  assert.equal(ctx.store.get('projects', {})['u1/p'], undefined);
});

test('delete_project: expired token is refused', async () => {
  const { ctx } = makeCtx();
  const dry = await runTool(ctx, 'delete_project', { project: 'p', dry_run: true });
  ctx.deleteTokens.get(dry.delete_token).exp = Date.now() - 1;
  await assert.rejects(runTool(ctx, 'delete_project', { project: 'p', delete_token: dry.delete_token, confirm_name: 'p', confirm_phrase: PHRASE }), /invalid or expired/);
});

test('snooze_project accepts only 3 or 6 months and sets keep_until', async () => {
  const { ctx } = makeCtx();
  await assert.rejects(runTool(ctx, 'snooze_project', { project: 'p', months: 4 }), (e) => e.status === 400);
  const r = await runTool(ctx, 'snooze_project', { project: 'p', months: 6 });
  assert.ok(r.keep_until > Date.now() + 170 * 86_400_000);
});

test('llm gate tiers', () => {
  const { ctx } = makeCtx();
  assert.equal(ctx.llm.tier(1000), 'auto');
  assert.equal(ctx.llm.tier(60_000), 'confirm');
  assert.equal(ctx.llm.tier(150_000), 'strong');
});

test('store seals and opens secrets', () => {
  const { ctx } = makeCtx();
  const sealed = ctx.store.seal('rg_secret');
  assert.notEqual(sealed, 'rg_secret');
  assert.equal(ctx.store.open(sealed), 'rg_secret');
});

test('trace_path default edge types include CALL_REFERENCE', async () => {
  const { ctx, calls } = makeCtx();
  await runTool(ctx, 'trace_path', { project: 'p', qualified_name: 'p.src.a.f', direction: 'in' });
  assert.match(calls.at(-1).cy, /\[r:[A-Z_|]*CALL_REFERENCE[A-Z_|]*\*/);
  assert.match(calls.at(-1).cy, /edge_evidence/);
  assert.match(calls.at(-1).cy, /call_trust:CASE WHEN type\(e\) = 'CALLS' THEN 'trusted'/);
});

test('trace_path reports provenance separately from call trust', async () => {
  const { ctx } = makeCtx();
  ctx.db.run = async (cy) => cy.includes('edge_evidence') ? [{
    qualified_name: 'p.src.caller', name: 'caller', labels: ['Function'], file_path: 'src/caller.js', hops: 1,
    edge_evidence: [{ type: 'CALLS', line: 4, provenance: 'resolved', call_trust: 'trusted' }],
  }] : [];
  const reply = await runTool(ctx, 'trace_path', { project: 'p', qualified_name: 'p.src.target', direction: 'in' });
  assert.deepEqual(reply.nodes[0].edge_evidence, [{ type: 'CALLS', line: 4, provenance: 'resolved', call_trust: 'trusted' }]);
});

test('trace_path excludes test files unless include_tests', async () => {
  const { ctx, calls } = makeCtx();
  await runTool(ctx, 'trace_path', { project: 'p', qualified_name: 'p.src.a.f', direction: 'in' });
  assert.equal(calls.at(-1).params.tests, false);
  await runTool(ctx, 'trace_path', { project: 'p', qualified_name: 'p.src.a.f', direction: 'in', include_tests: true });
  assert.equal(calls.at(-1).params.tests, true);
});

test('trace_path target returns a bounded trusted CALLS route', async () => {
  const { ctx, calls } = makeCtx();
  ctx.db.run = async (cy) => {
    calls.push({ cy });
    if (cy.includes('WHERE n.qualified_name IN')) return [
      { qualified_name: 'p.a', name: 'a', file_path: 'a.js', start_line: 1, end_line: 2 },
      { qualified_name: 'p.b', name: 'b', file_path: 'b.js', start_line: 3, end_line: 4 },
    ];
    if (cy.includes('MATCH path') && cy.includes('RETURN length(path)')) return [{ hops: 1, path: [
      { qualified_name: 'p.a', file_path: 'a.js', start_line: 1 },
      { qualified_name: 'p.b', file_path: 'b.js', start_line: 3 },
    ] }];
    return [];
  };
  const result = await runTool(ctx, 'trace_path', { project: 'p', qualified_name: 'p.a', target: 'p.b', depth: 2 });
  assert.equal(result.status, 'ok');
  assert.equal(result.hops, 1);
  assert.match(calls.find((c) => c.cy.includes('MATCH path')).cy, /-\[:CALLS\*1\.\.2\]->/);
  assert.match(calls.find((c) => c.cy.includes('MATCH path')).cy, /coalesce\(e\.inferred,false\)=false/);
});

test('trace_path target reports unknown and identical endpoints explicitly', async () => {
  const { ctx } = makeCtx();
  ctx.db.run = async (cy) => cy.includes('WHERE n.qualified_name IN')
    ? [{ qualified_name: 'p.a', name: 'a', file_path: 'a.js', start_line: 1 }]
    : [];
  const unknown = await runTool(ctx, 'trace_path', { project: 'p', qualified_name: 'p.a', target: 'p.missing' });
  assert.equal(unknown.status, 'unknown_target');
  const same = await runTool(ctx, 'trace_path', { project: 'p', qualified_name: 'p.a', target: 'p.a' });
  assert.equal(same.status, 'zero_hop');
  assert.equal(same.hops, 0);
});

test('trace_path zero-hop respects test-file exclusion', async () => {
  const { ctx } = makeCtx();
  ctx.db.run = async (cy) => cy.includes('WHERE n.qualified_name IN')
    ? [{ qualified_name: 'p.a', name: 'a', file_path: 'tests/a.test.js', start_line: 1 }]
    : [];
  const excluded = await runTool(ctx, 'trace_path', { project: 'p', qualified_name: 'p.a', target: 'p.a' });
  assert.equal(excluded.status, 'no_path');
  const included = await runTool(ctx, 'trace_path', { project: 'p', qualified_name: 'p.a', target: 'p.a', include_tests: true });
  assert.equal(included.status, 'zero_hop');
});

test('trace_path target distinguishes ambiguous, no-path, and hop-limit outcomes', async () => {
  const { ctx } = makeCtx();
  let mode = 'ambiguous';
  ctx.db.run = async (cy) => {
    if (cy.includes('WHERE n.qualified_name IN')) {
      if (mode === 'ambiguous') return [
        { qualified_name: 'p.a', file_path: 'a1.js' }, { qualified_name: 'p.a', file_path: 'a2.js' },
        { qualified_name: 'p.b', file_path: 'b.js' },
      ];
      if (mode === 'ambiguous-target') return [
        { qualified_name: 'p.a', file_path: 'a.js' },
        { qualified_name: 'p.b', file_path: 'b1.js' }, { qualified_name: 'p.b', file_path: 'b2.js' },
      ];
      return [{ qualified_name: 'p.a', file_path: 'a.js' }, { qualified_name: 'p.b', file_path: 'b.js' }];
    }
    if (mode === 'hop') return cy.includes('*2..5') ? [{ hops: 2 }] : [];
    return [];
  };
  assert.equal((await runTool(ctx, 'trace_path', { project: 'p', qualified_name: 'p.a', target: 'p.b' })).status, 'ambiguous_source');
  mode = 'ambiguous-target';
  assert.equal((await runTool(ctx, 'trace_path', { project: 'p', qualified_name: 'p.a', target: 'p.b' })).status, 'ambiguous_target');
  mode = 'none';
  assert.equal((await runTool(ctx, 'trace_path', { project: 'p', qualified_name: 'p.a', target: 'p.b' })).status, 'no_path');
  mode = 'hop';
  assert.equal((await runTool(ctx, 'trace_path', { project: 'p', qualified_name: 'p.a', target: 'p.b', depth: 1 })).status, 'hop_limit');
});

test('query_graph preserves public refs and hides stored File refs by value', async () => {
  const { ctx } = makeCtx();
  const stored = ' ' + JSON.stringify({ v: 1, pending: [], imports: [] });
  const publicJson = JSON.stringify({ v: '1', pending: [], imports: [] });
  const ast = { properties: { refs: ['target'] } };
  ctx.db.run = async () => [{
    refs: 2, ast, metadata: { renamed: stored, refs: publicJson }, list: [stored, publicJson], alias: stored,
  }];
  const result = await runTool(ctx, 'query_graph', {
    project: 'p',
    cypher: 'MATCH (n:ASTNode {user_id:$user_id}) RETURN count(*) AS refs, n AS ast, n.metadata AS metadata, n.list AS list, n.alias AS alias',
  });
  assert.deepEqual(result.rows, [{
    refs: 2, ast, metadata: { refs: publicJson }, list: [null, publicJson], alias: null,
  }]);
});

test('graph queries and exports omit private refs and preserve edge metadata', async () => {
  const {ctx} = makeCtx(), refs = JSON.stringify({ v: 1, pending: [], imports: [] });
  const file = { qualified_name: 'p.a', refs }, edge = { type:'CALLS', from:'p.a', to:'p.b', line:1, lines:[1,5], observed:true };
  ctx.db.run = async (q) => {
    if (q.includes('labels(n) AS l')) return [{ p:file, l:['File'] }, { p:{ qualified_name:'p.b' }, l:['Function'] }];
    if (q.includes('type(e) AS type')) {
      assert.match(q,/e.lines AS lines/); assert.match(q,/e.observed AS observed/);
      return [edge];
    }
    return [{ file: {properties:file}, props: [file], alias:refs }];
  };
  const query = await runTool(ctx,'query_graph',{project:'p',cypher:'MATCH (f:File {user_id:$user_id}) RETURN f AS file, [properties(f)] AS props, f.refs AS alias'});
  assert.deepEqual(query.rows,[{file:{properties:{qualified_name:'p.a'}},props:[{qualified_name:'p.a'}],alias:null}]);
  const data = await runTool(ctx,'export_graph',{project:'p'});
  assert.deepEqual(data.nodes,[{qualified_name:'p.a',label:'File'},{qualified_name:'p.b',label:'Function'}]); assert.deepEqual(data.edges,[edge]);
  let imported;
  ctx.db.importGraph = async (t,nodes,edges) => { imported = edges; };
  await runTool(ctx,'import_graph',{project:'p',data}); assert.deepEqual(imported,[edge]);
});

test('get_architecture candidate opt-in is isolated and survives candidate failure', async () => {
  const { ctx, calls } = makeCtx();
  let stateReads = 0;
  ctx.db.withReadyIndex = async (_key, work) => work();
  ctx.db.indexReadState = async () => { stateReads++; if (stateReads > 1) throw new Error('candidate state unavailable'); return { revision: 9 }; };
  ctx.store.get = () => ({ 'u1/p': { index_sha: 'a'.repeat(40) } });
  ctx.db.run = async (cy) => { calls.push({ cy }); return []; };
  const legacy = await runTool(ctx, 'get_architecture', { project: 'p' });
  const legacyCalls = calls.length;
  assert.equal(stateReads, 0);
  await runTool(ctx, 'get_architecture', { project: 'p', include_refactor_candidates: false });
  assert.equal(calls.length, legacyCalls * 2);
  assert.equal(stateReads, 0);
  const omittedText = (await callTool(ctx, 'get_architecture', { project: 'p' })).content[0].text;
  const falseText = (await callTool(ctx, 'get_architecture', { project: 'p', include_refactor_candidates: false })).content[0].text;
  assert.equal(falseText, omittedText);
  assert.equal(stateReads, 0);
  const result = await runTool(ctx, 'get_architecture', { project: 'p', include_refactor_candidates: true });
  assert.deepEqual(Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'refactor_candidates')), legacy);
  assert.equal(result.refactor_candidates.status, 'unavailable');
  assert.equal(result.refactor_candidates.reason, 'graph_error');
});

test('get_architecture MCP format is conditional and strict in registered tool schema', async () => {
  const { ctx } = makeCtx();
  const tool = buildTools().find(({ name }) => name === 'get_architecture');
  assert.equal(tool.schema.safeParse({ project: 'p', format: 'compact' }).success, true);
  assert.equal(tool.schema.safeParse({ project: 'p', format: 'xml' }).success, true);
  assert.equal((await import('zod')).z.strictObject(tool.schema.shape).safeParse({ project: 'p', extra: true }).success, false); // MCP wraps this shape strictly
  const invalid = await callTool(ctx, 'get_architecture', { project: 'p', include_refactor_candidates: true, format: 'xml' });
  assert.equal(invalid.isError, true);
  const server = createMcpServer(ctx);
  assert.ok(server);
});