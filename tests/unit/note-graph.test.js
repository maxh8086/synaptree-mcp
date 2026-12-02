import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { buildNoteProjection } from '../../src/note-projection.js';
import { noteGraphResult } from '../../src/note-graph.js';
import { createApp } from '../../src/server.js';

const fixture=()=>buildNoteProjection([
  {id:'repo:docs/guide.md',origin:'repo',source_path:'docs/guide.md',title:'Guide',body:'[[note:authored-a]]'},
  {id:'authored-a',origin:'authored',title:'Release guide',body:'roll back safely',links:[{type:'note',id:'repo:docs/guide.md'}]},
  {id:'legacy:adr:ADR-1',origin:'legacy',title:'Legacy decision',body:'Effective'},
  {id:'repo:docs/adr/isolated.md',origin:'repo',source_path:'docs/adr/isolated.md',title:'Isolated',body:'no links'},
]);

test('overview pages deterministic groups and exposes a bounded whole-project graph',()=>{
  const projection=fixture();
  const first=noteGraphResult(projection,{project:'p',action:'overview',limit:2});
  assert.deepEqual(first.groups.map(g=>g.key),['authored','legacy']);
  assert.equal(first.has_more,true);
  assert.equal(first.graph.nodes.length,4);
  assert.equal(first.graph.edges.length,2);
  assert.equal(first.freshness,'current');
  const second=noteGraphResult(projection,{project:'p',action:'overview',limit:2,cursor:first.next_cursor});
  assert.deepEqual(second.groups.map(g=>g.key),['repo:docs','repo:docs/adr']);
  assert.equal(second.next_cursor,null);
  assert.throws(()=>noteGraphResult({...projection,generation:'new-generation'},{project:'p',action:'overview',limit:2,cursor:first.next_cursor}),e=>e.code==='cursor_expired'&&e.status===409);
});

test('group pages and text search reach isolated and late notes with scoped cursors',()=>{
  const projection=fixture();
  const group=noteGraphResult(projection,{project:'p',action:'notes',group:'repo:docs/adr',limit:1});
  assert.equal(group.items[0].id,'repo:docs/adr/isolated.md');
  assert.equal(group.next_cursor,null);
  const first=noteGraphResult(projection,{project:'p',action:'search',query:'guide',limit:1});
  assert.equal(first.items[0].id,'repo:docs/guide.md');
  const second=noteGraphResult(projection,{project:'p',action:'search',query:'guide',limit:1,cursor:first.next_cursor});
  assert.equal(second.items[0].id,'authored-a');
  assert.throws(()=>noteGraphResult(projection,{project:'p',action:'search',query:'different',limit:1,cursor:first.next_cursor}),e=>e.code==='cursor_expired');
});

test('same-line parallel links have stable distinct edge keys',()=>{
  const projection=buildNoteProjection([
    {id:'repo:docs/source.md',origin:'repo',source_path:'docs/source.md',title:'Source',body:'[[Target]] then [[Target]]'},
    {id:'repo:docs/target.md',origin:'repo',source_path:'docs/target.md',title:'Target',body:'Target'},
  ]);
  const result=noteGraphResult(projection,{project:'p',action:'overview'});
  assert.equal(result.graph.edges.length,2);
  assert.equal(new Set(result.graph.edges.map(edge=>edge.id)).size,2);
  assert.notEqual(result.graph.edges[0].location.column,result.graph.edges[1].location.column);
});

test('detail pages relationships, keeps display text bounded, and marks capped sources',()=>{
  const projection=fixture();projection.incomplete_sources=['repository_note_cap_reached'];
  const detail=noteGraphResult(projection,{project:'p',action:'detail',id:'repo:docs/guide.md',limit:1});
  assert.equal(detail.note.id,'repo:docs/guide.md');
  assert.equal(detail.outgoing.total,1);
  assert.equal(detail.outgoing.items[0].target_id,'authored-a');
  assert.equal(detail.freshness,'pending');
  assert.equal(detail.source_status,'incomplete');
  assert.deepEqual(detail.incomplete_sources,['repository_note_cap_reached']);
  assert.equal(detail.body_truncated,false);
});

test('only symbol-bearing detail outgoing cursors bind to code-index generation',()=>{
  const symbol=buildNoteProjection([
    {id:'authored-s',origin:'authored',title:'Symbols',body:'',links:[{type:'note',id:'authored-t'},{type:'symbol',qualified_name:'p.fn',file_path:'src/a.js'}]},
    {id:'authored-t',origin:'authored',title:'Target',body:'',links:[]},
  ]);
  const first=noteGraphResult(symbol,{project:'p',action:'detail',id:'authored-s',limit:1,code_generation:'ready:1:10'});
  assert.ok(first.outgoing.next_cursor);
  assert.equal(noteGraphResult(symbol,{project:'p',action:'detail',id:'authored-s',limit:1,code_generation:'ready:1:10',outgoing_cursor:first.outgoing.next_cursor}).outgoing.items[0].form,'symbol');
  assert.throws(()=>noteGraphResult(symbol,{project:'p',action:'detail',id:'authored-s',limit:1,code_generation:'ready:1:11',outgoing_cursor:first.outgoing.next_cursor}),e=>e.code==='cursor_expired');
  const notes=buildNoteProjection([
    {id:'authored-a',origin:'authored',title:'A',body:'',links:[{type:'note',id:'authored-b'}]},
    {id:'authored-b',origin:'authored',title:'B',body:'',links:[]},
  ]);
  const notePage=noteGraphResult(notes,{project:'p',action:'detail',id:'authored-a',limit:1,code_generation:'ready:1:10'});
  assert.equal(notePage.outgoing.next_cursor,null);
});

test('GET note-graph route is read-only, project-scoped, and advertises capability',async(t)=>{
  const ctx={cfg:{token:''},tenant:{user_id:'test'},store:{get:(_key,def)=>def},db:{run:async(query)=>query.includes('AuthoredNoteState')?[{sequence:0}]:[],ping:async()=>true}};
  const server=createApp(ctx).listen(0);t.after(()=>server.close());await once(server,'listening');
  const base=`http://127.0.0.1:${server.address().port}/api/v1`;
  const missing=await fetch(`${base}/note-graph`);assert.equal(missing.status,400);
  const result=await fetch(`${base}/note-graph?project=missing&action=overview`);assert.equal(result.status,200);
  const body=await result.json();assert.equal(body.freshness,'pending');assert.equal(body.source_status,'unavailable');assert.equal(body.action,'overview');
  const projects=await fetch(`${base}/projects`);assert.equal((await projects.json()).capabilities.note_graph,true);
});
