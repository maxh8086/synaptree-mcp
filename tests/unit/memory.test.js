import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ingestMemory, recordDecision, searchMemory } from '../../src/memory.js';
import { SEMANTIC_DIMS } from '../../src/constants.js';

const vector = () => Array(SEMANTIC_DIMS).fill(0.1);
function fakeDb(rows = []) {
  const calls = []; let closed = 0;
  return { calls, get closed() { return closed; }, run:async(q,p={})=>{calls.push({q,p});return rows;}, database:'neo4j', driver:{session:()=>({executeWrite:async fn=>fn({run:async(q,p={})=>{calls.push({q,p});return {records:[]};}}),close:async()=>{closed++;}})} };
}

test('ingests memory with validated vector arrays and closes a failed transaction session', async () => {
  const db = fakeDb();
  const result = await ingestMemory(db,{user_id:'u',repo_name:'r'},{rel:'memory/a.md',source:'# A\n\nBody'}, {embed:async()=>[vector()]});
  assert.equal(result.chunks,1);
  assert.ok(db.calls.some(x=>x.q.includes('HAS_DOC')));
  assert.ok(db.calls.every(x=>x.p.user_id === 'u' && x.p.repo_name === 'r'));
  const bad = {database:'neo4j',run:async()=>[],driver:{session:()=>({executeWrite:async()=>{throw Error('failed');},close:async()=>{closed=true;}})}};
  let closed=false;
  await assert.rejects(ingestMemory(bad,{user_id:'u',repo_name:'r'},{rel:'a.md',source:'# A'}, {embed:async()=>[vector()]}),/failed/);
  assert.equal(closed,true);
});

test('ingests CRLF front matter metadata', async () => {
  const db = fakeDb();
  const embedded = [];
  const result = await ingestMemory(db, { user_id: 'u', repo_name: 'r' }, {
    rel: 'memory/crlf.md',
    source: '---\r\ntitle: "CRLF title"\r\nrelated: ["module.name"]\r\n---\r\nBody',
  }, { embed: async texts => { embedded.push(...texts); return [vector()]; } });

  assert.equal(result.chunks, 1);
  assert.match(embedded[0], /^# CRLF title/);
  const rows = db.calls.find(call => call.q.includes('UNWIND $rows'))?.p.rows;
  assert.equal(rows[0].title, 'CRLF title');
  assert.deepEqual(rows[0].related_components, ['module.name']);
});

test('re-indexes memory when only related metadata changes', async () => {
  const db = fakeDb();
  const embedder = { embed: async () => [vector()] };
  const first = '---\ntitle: "Same title"\nrelated: ["first"]\n---\nSame body';
  const second = '---\ntitle: "Same title"\nrelated: ["second"]\n---\nSame body';
  await ingestMemory(db, { user_id: 'u', repo_name: 'r' }, { rel: 'memory/related.md', source: first }, embedder);

  const existing = [{
    hashes: db.calls.find(call => call.q.includes('UNWIND $rows')).p.rows.map(row => row.sha256),
    count: 1,
  }];
  const secondDb = fakeDb(existing);
  let embedCalls = 0;
  await ingestMemory(secondDb, { user_id: 'u', repo_name: 'r' }, { rel: 'memory/related.md', source: second }, {
    embed: async () => { embedCalls += 1; return [vector()]; },
  });

  assert.equal(embedCalls, 1);
  assert.ok(secondDb.calls.some(call => call.q.includes('UNWIND $rows')));
});

test('record decision writes no file on embedding failure and refuses memory symlinks', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'syn-mem-'));
  const ctx={store:{withLock:fn=>fn(),audit:()=>{}},embedder:{embed:async()=>{throw Error('embed failure');}}};
  await assert.rejects(recordDecision(ctx,{user_id:'u',repo_name:'r'},root,{title:'Decision',content:'Body',relatedComponents:[]}),/embed failure/);
  assert.equal(fs.existsSync(path.join(root,'.synaptree')),false);
  const outside=fs.mkdtempSync(path.join(os.tmpdir(),'syn-out-'));
  fs.symlinkSync(outside,path.join(root,'.synaptree'),'junction');
  ctx.embedder={embed:async()=>[vector()]};
  await assert.rejects(recordDecision(ctx,{user_id:'u',repo_name:'r'},root,{title:'Decision',content:'Body',relatedComponents:[]}),e=>e.status===400);
  fs.rmSync(root,{recursive:true,force:true}); fs.rmSync(outside,{recursive:true,force:true});
});

test('record decision writes a single front-matter file and returns its indexed result', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'syn-mem-write-'));const db=fakeDb();
  const ctx={db,store:{withLock:fn=>fn(),audit:event=>assert.equal(event.event,'record_decision')},embedder:{embed:async()=>[vector()]}};
  try {
    const result=await recordDecision(ctx,{user_id:'u',repo_name:'r'},root,{title:'A decision!',content:'The body',relatedComponents:[]});
    assert.equal(result.chunks,1);
    const files=fs.readdirSync(path.join(root,'.synaptree','memory'));
    assert.equal(files.length,1);
    assert.match(fs.readFileSync(path.join(root,'.synaptree','memory',files[0]),'utf8'),/^---\ntitle: "A decision!"/);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('search keeps the closest path when several targets reach one chunk', async () => {
  const row = distance => ({ target_qualified: `t${distance}`, qualified_name: 'a#0', title: 'A', file_path: 'a.md', chunk_index: 0, text: 'A', similarity: 0.5, distance, via: [] });
  for (const order of [[1, 2], [2, 1]]) {
    const db = { run: async q => (q.includes('vector.queryNodes') ? [] : order.map(row)) };
    const out = await searchMemory(db, { user_id: 'u', repo_name: 'r' }, { query: 'q', targetComponentName: 't' }, { embed: async () => [vector()] });
    assert.equal(out.results.length, 1);
    assert.equal(out.results[0].distance, 1);
  }
});

test('search merges ranked results and never returns embeddings', async () => {
  const db=fakeDb([{qualified_name:'a#0',title:'A',file_path:'a.md',chunk_index:0,text:'A',similarity:0.7,distance:1,via:['a']}]);
  db.run=async(q,p)=>{db.calls.push({q,p}); if(q.includes('vector.queryNodes'))return [{qualified_name:'b#0',title:'B',file_path:'b.md',chunk_index:0,text:'B',score:0.9}]; return [{qualified_name:'a#0',title:'A',file_path:'a.md',chunk_index:0,text:'A',similarity:0.7,distance:1,via:['a']}];};
  const out=await searchMemory(db,{user_id:'u',repo_name:'r'},{query:'q',targetComponentName:'missing'}, {embed:async()=>[vector()]});
  assert.equal(out.target.found,false);
  assert.equal(out.results[0].title,'B');
  assert.ok(!JSON.stringify(out).includes('embedding'));
  assert.equal(db.calls.length,2);
  for(const {q,p} of db.calls)for(const [,key] of q.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g))assert.ok(Object.hasOwn(p,key),`${key} missing from ${q}`);
});
