import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { buildTools } from '../../src/tools.js';
import { runTool } from '../../src/mcp.js';

async function fixture(t,{readiness='ready',indexSha=null,codeRows=[],project='p',noteId='note-a'}={}) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'note-symbol-resolver-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  execFileSync('git',['init','-q'],{cwd:root});
  await fs.writeFile(path.join(root,'seed.txt'),'seed');
  execFileSync('git',['-c','user.name=test','-c','user.email=test@example.com','add','.'],{cwd:root});
  execFileSync('git',['-c','user.name=test','-c','user.email=test@example.com','commit','-qm','seed'],{cwd:root});
  const head=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
  const projects={[`u/${project}`]:{root,last_sync:Date.now(),index_sha:indexSha??head}};
  const state={readiness,policy:'refs-v1',revision:9,fail:false};
  const noteRows=[
    {id:noteId,title:'A',body:'body',revision:1,archived:false,links_json:JSON.stringify([
      {type:'note',id:'note-b'},{type:'symbol',qualified_name:'p.fn',file_path:'src/a.js'}]),created_at:1,updated_at:1},
    {id:'note-b',title:'B',body:'target',revision:1,archived:false,links_json:'[]',created_at:1,updated_at:1},
  ];
  let codeLookups=0;
  const db={
    async withReadyIndex(_tenant,work){const before=await this.indexReadState();const result=await work();const after=await this.indexReadState();if(before.revision!==after.revision||before.policy!==after.policy)throw Object.assign(new Error('index_rebuild_required'),{code:'index_rebuild_required'});return result;},
    async indexReadState(){if(state.fail)throw Object.assign(new Error('index_unavailable'),{code:'index_unavailable'});return {readiness:state.readiness,policy:state.policy,revision:state.revision};},
    async run(query,args={}){
      if(query.includes('AuthoredNoteState'))return [{sequence:1}];
      if(query.includes('UNWIND $refs AS ref')){codeLookups++;return codeRows;}
      if(query.includes('AuthoredNote')){
        if(query.includes('note_id:$id'))return noteRows.filter(n=>n.id===args.id);
        return noteRows;
      }
      return [];
    },
  };
  const ctx={tenant:{user_id:'u'},cfg:{},store:{get:(key,def)=>key==='projects'?projects:def,audit(){}},db};
  const tool=(name)=>buildTools().find((entry)=>entry.name===name);
  return {ctx,tool,codeLookups:()=>codeLookups,setReadiness:value=>{state.readiness=value;},setUnavailable:value=>{state.fail=value;},setIndexSha:value=>{projects[`u/${project}`].index_sha=value;}};
}

const codeRow={qualified_name:'p.fn',file_path:'src/a.js',labels:['CodeNode'],start_line:3,end_line:7,signature:'function fn()'};

test('get_note and note_graph share exact resolved symbol identity and retain note links',async t=>{
  const f=await fixture(t,{codeRows:[codeRow]});
  const get=await f.tool('get_note').handler(f.ctx,{project:'p',id:'note-a'});
  const graph=await f.tool('note_graph').handler(f.ctx,{project:'p',action:'detail',id:'note-a'});
  const getSymbol=get.outgoing.items.find(x=>x.form==='symbol');
  const graphSymbol=graph.outgoing.items.find(x=>x.form==='symbol');
  assert.equal(getSymbol.status,'resolved');assert.equal(graphSymbol.status,'resolved');
  assert.deepEqual(getSymbol.symbol,graphSymbol.symbol);
  assert.equal(getSymbol.qualified_name,'p.fn');assert.equal(getSymbol.file_path,'src/a.js');
  assert.equal(get.outgoing.items.find(x=>x.form==='pinned').target_id,'note-b');
  assert.equal(f.codeLookups(),2);
});

test('missing symbols resolve only on a fresh ready index; imported or stale indexes stay pending',async t=>{
  const ready=await fixture(t,{codeRows:[]});
  const missing=await ready.tool('get_note').handler(ready.ctx,{project:'p',id:'note-a'});
  assert.equal(missing.outgoing.items.find(x=>x.form==='symbol').status,'unresolved');
  const imported=await fixture(t,{readiness:'imported',codeRows:[]});
  const importOnly=await imported.tool('get_note').handler(imported.ctx,{project:'p',id:'note-a'});
  assert.equal(importOnly.outgoing.items.find(x=>x.form==='symbol').status,'pending_code_index');
  assert.equal(importOnly.freshness,'pending');assert.ok(importOnly.incomplete_sources.includes('code_index_imported'));
  assert.equal(imported.codeLookups(),0);
  const stale=await fixture(t,{indexSha:'different',codeRows:[]});
  const staleReply=await stale.tool('get_note').handler(stale.ctx,{project:'p',id:'note-a'});
  assert.equal(staleReply.outgoing.items.find(x=>x.form==='symbol').status,'pending_code_index');
  assert.equal(staleReply.freshness,'pending');assert.ok(staleReply.incomplete_sources.includes('code_index_stale_or_unavailable'));
  assert.equal(stale.codeLookups(),0);
});

test('duplicate exact targets are ambiguous with at most three deterministic metadata candidates',async t=>{
  const rows=Array.from({length:5},(_,i)=>({...codeRow,start_line:i+1,signature:`f${i}`}));
  const f=await fixture(t,{codeRows:rows});
  const result=await f.tool('get_note').handler(f.ctx,{project:'p',id:'note-a'});
  const symbol=result.outgoing.items.find(x=>x.form==='symbol');
  assert.equal(symbol.status,'ambiguous');assert.equal(symbol.candidates.length,3);
  assert.deepEqual(symbol.candidates.map(x=>x.start_line),[1,2,3]);
});

test('get_note outgoing cursor expires when fresh metadata becomes stale without a graph revision',async t=>{
  const f=await fixture(t,{codeRows:[codeRow]});
  const first=await f.tool('get_note').handler(f.ctx,{project:'p',id:'note-a',relationship_limit:1});
  assert.ok(first.outgoing.next_cursor);
  f.setIndexSha('different-head');
  await assert.rejects(f.tool('get_note').handler(f.ctx,{project:'p',id:'note-a',relationship_limit:1,outgoing_cursor:first.outgoing.next_cursor}),e=>e.code==='cursor_expired');
});

test('get_note cursor minted while the code index is unavailable expires after recovery',async t=>{
  const f=await fixture(t,{codeRows:[codeRow]});f.setUnavailable(true);
  const first=await f.tool('get_note').handler(f.ctx,{project:'p',id:'note-a',relationship_limit:1});
  assert.ok(first.outgoing.next_cursor);assert.equal(first.freshness,'pending');
  f.setUnavailable(false);
  await assert.rejects(f.tool('get_note').handler(f.ctx,{project:'p',id:'note-a',relationship_limit:1,outgoing_cursor:first.outgoing.next_cursor}),e=>e.code==='cursor_expired');
});

test('runTool round-trips long-project UUID, 116-character, and 500-character note cursors under the schema cap',async t=>{
  const project='application-platform-deployment-and-environment-provisioning-service';
  assert.equal(project.length,68);
  for(const id of [randomUUID(),'i'.repeat(116),'i'.repeat(500)]){
    const f=await fixture(t,{project,noteId:id,codeRows:[codeRow]});
    const getFirst=await runTool(f.ctx,'get_note',{project,id,relationship_limit:1});
    assert.ok(getFirst.outgoing.next_cursor.length<=500,`get_note cursor ${getFirst.outgoing.next_cursor.length} chars for ${id.length}-char id`);
    const getSecond=await runTool(f.ctx,'get_note',{project,id,relationship_limit:1,outgoing_cursor:getFirst.outgoing.next_cursor});
    assert.equal(getSecond.outgoing.items[0].form,'symbol');
    assert.equal(getSecond.outgoing.next_cursor,null);
    const graphFirst=await runTool(f.ctx,'note_graph',{project,action:'detail',id,limit:1});
    assert.ok(graphFirst.outgoing.next_cursor.length<=500,`note_graph cursor ${graphFirst.outgoing.next_cursor.length} chars for ${id.length}-char id`);
    const graphSecond=await runTool(f.ctx,'note_graph',{project,action:'detail',id,limit:1,outgoing_cursor:graphFirst.outgoing.next_cursor});
    assert.equal(graphSecond.outgoing.items[0].form,'symbol');
    assert.equal(graphSecond.outgoing.next_cursor,null);
  }
});
