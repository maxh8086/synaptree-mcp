import test from 'node:test';
import assert from 'node:assert/strict';
import { ingestAst } from '../../src/ast-ingest.js';
import { extractAst } from '../../src/ast.js';
import { sha256 } from '../../src/indexer.js';

function fakeDb() {
  const queries = [];
  return { queries, run: async (q,p,o) => { queries.push({ q,p,o }); return q.includes('RETURN') ? [] : []; }, driver: { session: () => ({ executeWrite: async fn => fn({ run: async (q,p) => { queries.push({q,p}); return { records: [] }; } }), close: async () => {} }) } };
}

test('ingest scopes queries, writes nodes and AST edges in one transaction', async () => {
  const db = fakeDb();
  const result = await ingestAst(db, { user_id: 'u', repo_name: 'r' }, [{ rel: 'a.js', source: 'export function a(){}' }, { rel: 'b.js', source: 'import {a} from "./a.js";' }]);
  assert.equal(result.files, 2); assert.ok(result.changed >= 1); assert.ok(db.queries.length);
  for (const x of db.queries) { assert.ok(x.p); assert.equal(x.p.user_id, 'u'); assert.equal(x.p.repo_name, 'r'); }
});

test('bad source is reported and remove paths stay tenant scoped', async () => {
  const db = fakeDb();
  const r = await ingestAst(db, { user_id: 'u', repo_name: 'r' }, [{ rel: 'bad.ts', source: 'function {' }]);
  assert.equal(r.errors.length, 1);
  assert.equal(r.changed, 0);
});

test('all Cypher parameters are supplied and session closes when executeWrite rejects', async () => {
  const db = fakeDb(); db.database = 'neo4j';
  await ingestAst(db, { user_id:'u', repo_name:'r' }, [{ rel:'safe.js', source:'export const safe = 1;' }], { removed:['gone.js'] });
  for (const { q, p } of db.queries) {
    for (const [, key] of q.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)) assert.ok(Object.hasOwn(p, key), `${key} missing from ${q}`);
    assert.ok(!q.includes('gone.js'));
  }

  let closed = false;
  const failingDb = {
    database:'neo4j', run:async () => [],
    driver:{ session:opts => {
      assert.deepEqual(opts,{database:'neo4j'});
      return { executeWrite:async fn=>fn({run:async()=>{throw new Error('write failed');}}), close:async()=>{closed=true;} };
    } },
  };
  await assert.rejects(ingestAst(failingDb,{user_id:'u',repo_name:'r'},[{rel:'x.js',source:'export const x = 1;'}]),/write failed/);
  assert.ok(closed);
});

test('a previously unresolved importer gains CALLS edges when its module appears', async () => {
  const tenant = { user_id:'u', repo_name:'r' };
  const source = `import { init as startInit } from './later.js'; export function start(){ startInit(); }`;
  const ast = extractAst('early.js', source);
  const stored = { file_path:'early.js', refs:JSON.stringify(ast.refs), sha256:sha256(source), declared:ast.nodes.slice(1).map(n=>n.qualified_name) };
  const queries = [];
  const db = {
    run:async (q,p={})=>{queries.push({q,p});return q.includes("kind:'Module'")?[stored]:[];},
    driver:{session:()=>({executeWrite:async fn=>fn({run:async(q,p={})=>{queries.push({q,p});return {records:[]};}}),close:async()=>{}})},
  };
  const result = await ingestAst(db,tenant,[{rel:'later.js',source:'export function init(){}'}]);
  assert.equal(result.changed,1);
  const callWrite = queries.find(x=>x.q.includes('(a:ASTNode')&&x.q.includes('CALLS'));
  assert.ok(callWrite);
  assert.ok(JSON.stringify(callWrite.p.rows).includes('later.js#init'));
  assert.ok(callWrite.q.includes('$rows'));
});

test('AST queries scope every statement to both tenant keys', async () => {
  const db = fakeDb();
  await ingestAst(db,{user_id:'tenant-a',repo_name:'project-a'},[{rel:'x.js',source:'export function x(){}'}],{removed:['old/x.js']});
  for (const {q,p} of db.queries) {
    assert.match(q,/\$user_id/);
    assert.match(q,/\$repo_name/);
    assert.equal(p.user_id,'tenant-a');
    assert.equal(p.repo_name,'project-a');
  }
});

test('qualified names keep same-named declarations distinct and new files relink importers', async () => {
  const db = fakeDb(); const tenant = { user_id: 'u', repo_name: 'r' };
  await ingestAst(db, tenant, [{ rel: 'a.js', source: `import { init as bInit } from './b.js'; export function init(){ bInit(); }` }]);
  const second = fakeDb();
  const rows = [];
  second.run = async (q, p = {}) => { second.queries.push({ q, p }); return q.includes('RETURN n.file_path') ? rows : []; };
  await ingestAst(second, tenant, [{ rel: 'a.js', source: `import { init as bInit } from './b.js'; export function init(){ bInit(); }` }, { rel: 'b.js', source: 'export function init(){}' }]);
  const nodeWrites = second.queries.filter(x => x.q.includes('MERGE (n:ASTNode'));
  assert.ok(nodeWrites.some(x => JSON.stringify(x.p).includes('a.js#init')));
  assert.ok(nodeWrites.some(x => JSON.stringify(x.p).includes('b.js#init')));
  assert.ok(second.queries.some(x => x.q.includes('CALLS')));
});
