import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Db } from '../../src/db.js';
import { Store } from '../../src/store.js';
import { Llm } from '../../src/llm.js';
import { runTool } from '../../src/mcp.js';
import { createApp } from '../../src/server.js';

const uri = process.env.SYNAPTREE_TEST_NEO4J_URI;
test('ask_flow reads tenant-scoped continuous evidence through MCP and HTTP', { skip: !uri }, async (t) => {
  const db = new Db({ db: { uri, username: process.env.SYNAPTREE_TEST_NEO4J_USERNAME || '', password: process.env.SYNAPTREE_TEST_NEO4J_PASSWORD || '', database: process.env.SYNAPTREE_TEST_NEO4J_DATABASE || 'neo4j' } });
  const tenant = { user_id: `ask-flow-test-${crypto.randomUUID()}`, repo_name: `ask-flow-test-${crypto.randomUUID()}` };
  const foreign = { user_id: `ask-flow-foreign-${crypto.randomUUID()}`, repo_name: tenant.repo_name };
  await db.init();
  t.after(async () => {
    await db.run('MATCH (n {repo_name:$r}) WHERE n.user_id IN $users DETACH DELETE n', { r: tenant.repo_name, users: [tenant.user_id, foreign.user_id] }, { write: true });
    await db.driver.close();
  });
  const writer = await db.beginIndexBuild(tenant);
  await db.run(`UNWIND $rows AS row CREATE (n:CodeNode:Function) SET n += row`, { rows: [
    { user_id: tenant.user_id, repo_name: tenant.repo_name, qualified_name: 'pkg.root', name: 'root', file_path: 'src/root.js', start_line: 1, end_line: 8 },
    { user_id: tenant.user_id, repo_name: tenant.repo_name, qualified_name: 'pkg.alpha', name: 'alpha', file_path: 'src/alpha.js', start_line: 3, end_line: 7 },
    { user_id: tenant.user_id, repo_name: tenant.repo_name, qualified_name: 'pkg.beta', name: 'beta', file_path: 'src/beta.js', start_line: 2, end_line: 4 },
    { user_id: tenant.user_id, repo_name: tenant.repo_name, qualified_name: 'pkg.gamma', name: 'gamma', file_path: 'src/gamma.js', start_line: 5, end_line: 9 },
    { user_id: tenant.user_id, repo_name: tenant.repo_name, qualified_name: 'pkg.testOnly', name: 'testOnly', file_path: 'tests/root.test.js', start_line: 1 },
    { user_id: foreign.user_id, repo_name: foreign.repo_name, qualified_name: 'pkg.foreign', name: 'foreign', file_path: 'src/foreign.js', start_line: 1 },
  ] }, { write: true });
  await db.run(`MATCH (r:CodeNode {user_id:$u,repo_name:$p,qualified_name:'pkg.root'}),
    (a:CodeNode {user_id:$u,repo_name:$p,qualified_name:'pkg.alpha'}),
    (b:CodeNode {user_id:$u,repo_name:$p,qualified_name:'pkg.beta'}),
    (g:CodeNode {user_id:$u,repo_name:$p,qualified_name:'pkg.gamma'}),
    (x:CodeNode {user_id:$u,repo_name:$p,qualified_name:'pkg.testOnly'}),
    (f:CodeNode {user_id:$fu,repo_name:$p,qualified_name:'pkg.foreign'})
    CREATE (r)-[:CALLS {provenance:'resolved',line:6}]->(a)
    CREATE (b)-[:CALL_REFERENCE {provenance:'inferred',line:4}]->(r)
    CREATE (a)-[:USAGE {provenance:'resolved'}]->(g)
    CREATE (r)-[:CALLS {provenance:'resolved'}]->(x)
    CREATE (r)-[:CALLS {provenance:'resolved'}]->(f)`, { u: tenant.user_id, fu: foreign.user_id, p: tenant.repo_name }, { write: true });
  await db.finishIndexBuild(tenant, writer);

  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'ask-flow-integration-')));
  const ctx = { db, store, llm: new Llm(store), cfg: {}, tenant: { user_id: tenant.user_id } };
  const evidence = await runTool(ctx, 'ask_flow', { project: tenant.repo_name, qualified_name: 'pkg.root', question: 'Describe these links', depth: 2 });
  assert.equal(evidence.format, 'synaptree-flow-evidence/1');
  assert.equal(evidence.coverage.status, 'complete');
  assert.deepEqual(evidence.nodes.map((n) => n.qualified_name).sort(), ['pkg.alpha', 'pkg.beta', 'pkg.gamma', 'pkg.root']);
  assert.ok(evidence.edges.some((e) => e.type === 'CALL_REFERENCE' && e.from === 'n2' && e.to === 'n0' && e.provenance === 'inferred'));
  assert.ok(evidence.paths.every((p) => p.nodes.length === p.edges.length + 1));
  for (const route of evidence.paths) {
    route.edges.forEach((id, index) => {
      const edge = evidence.edges.find((e) => e.id === id);
      const pair = new Set([route.nodes[index], route.nodes[index + 1]]);
      assert.ok(pair.has(edge.from) && pair.has(edge.to));
    });
  }

  const server = createApp(ctx).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: tenant.repo_name, qualified_name: 'pkg.root', question: 'Describe these links', depth: 2, approval_id: 'legacy', send_anyway: true }),
  });
  assert.equal(response.status, 200);
  const httpEvidence = await response.json();
  assert.equal(httpEvidence.format, evidence.format);
  assert.deepEqual(httpEvidence.paths, evidence.paths);
});
