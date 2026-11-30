import test from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../../src/db.js';
import { runTool } from '../../src/mcp.js';
import { REFS_VERSION } from '../../src/constants.js';

const tenant = { user_id:'u', repo_name:'p' };
function recorder(dirty = true) {
  const db = Object.create(Db.prototype), writes = [];
  db.run = async () => dirty ? [{dirty:true}] : [];
  db.driver = { session: () => ({
    close() {},
    executeWrite: async (fn) => {
      const log = []; writes.push(log);
      return fn({ run: async (q,params) => {
        log.push({q,params});
        const rows = q.includes(' AS seq') ? [{seq:2,linked:1}] : q.includes('RETURN true AS ok') ? [{ok:true}] : [];
        return { records:rows.map((r) => ({get:(k) => r[k],toObject:() => r})) };
      } });
    },
  }) };
  return {db,writes};
}

test('node mutations lock and advance project state before graph writes', async () => {
  const {db,writes} = recorder(), nodes = [{label:'File',qualified_name:'p.a'}];
  await db.replaceFile(tenant,'a',nodes,[]); await db.deleteFile(tenant,'a'); await db.importGraph(tenant,nodes,[]);
  assert.equal(writes.length,3);
  for (const [first,second] of writes) {
    assert.match(first.q,/MERGE.*ProjectIndexState/s); assert.match(first.q,/write_seq.*\+ 1/s);
    assert.match(second.q,/CodeNode/);
  }
});

test('dirty relink locks, reads, rebuilds and checkpoints in one transaction', async () => {
  const {db,writes} = recorder();
  assert.equal(await db.relink(tenant,() => [{type:'CALLS',from:'a',to:'b',line:3,lines:[3],observed:true}]),1);
  assert.equal(writes.length,1);
  const qs = writes[0].map((x) => x.q);
  assert.match(qs[0],/SET .*lock/i);
  assert.match(qs.slice(1).join(' '),/write_seq.*refs.*qualified_name.*DELETE.*MERGE/s);
  const cleanup = qs.find((q) => q.includes('DELETE e'));
  assert.match(cleanup,/file_path:path/); assert.match(cleanup,/REMOVE e.line, e.lines, e.ambiguous/);
  assert.match(cleanup,/SET e.provenance = 'resolved'/);
  assert.match(cleanup,/coalesce\(e.observed,false\)/); assert.doesNotMatch(cleanup,/HANDLES/);
  assert.match(qs.at(-1),/SET .*linked_seq/);
  const edge = writes[0].find((x) => x.params?.rows);
  assert.deepEqual(edge.params.rows[0].lines,[3]); assert.equal(edge.params.rows[0].observed,true);
  assert.equal(edge.params.rows[0].provenance,'resolved');
  const clean = recorder(false);
  assert.equal(await clean.db.relink(tenant,assert.fail),null); assert.equal(clean.writes.length,0);
});

test('trace ingestion uses one atomic revisioned write and sets observed only on creation', async () => {
  const {db,writes} = recorder();
  const result = await runTool({db,tenant},'ingest_traces',{project:'p',edges:[{from:'a',to:'b'}]});
  assert.deepEqual(result,{ingested:1});
  const queries = writes[0].map((x) => x.q).join('\n');
  assert.match(queries,/SET s\.lock = true/);
  assert.match(queries,/MERGE.*ON CREATE SET e\.observed\s*=\s*true/s);
  assert.match(queries,/SET e\.provenance = coalesce\(e\.provenance, 'resolved'\)/);
  const ready = writes[0].find((x) => x.q.includes('s.policy_version = $policy'));
  assert.equal(ready.params.policy, REFS_VERSION);
  assert.match(queries,/s\.revision = coalesce\(s\.revision,0\) \+ 1/);
  assert.doesNotMatch(queries,/line|ON MATCH/);
});

test('graph import publishes an explicit unverified state and demotes imported CALLS', async () => {
  const {db,writes} = recorder();
  await db.importGraph(tenant, [{label:'Function',qualified_name:'a'},{label:'Function',qualified_name:'b'}], [{type:'CALLS',from:'a',to:'b'}]);
  const queries = writes[0];
  assert.match(queries[0].q,/readiness = 'imported'/);
  const edgeWrite = queries.find((x) => x.q.includes('e:CALL_REFERENCE'));
  assert.ok(edgeWrite);
  assert.equal(edgeWrite.params.rows[0].inferred, true);
  assert.equal(edgeWrite.params.rows[0].provenance, 'inferred');
});

test('ready graph reads reject a changed project revision after the query', async () => {
  const {db} = recorder(); let revision = 4;
  db.run = async (q) => q.includes('RETURN s.readiness')
    ? [{readiness:'ready',policy:REFS_VERSION,revision,written:3,linked:3}] : [];
  assert.equal(await db.withReadyIndex(tenant, async () => 'result'), 'result');
  await assert.rejects(db.withReadyIndex(tenant, async () => { revision++; return 'stale'; }), { code:'index_rebuild_required' });
});
