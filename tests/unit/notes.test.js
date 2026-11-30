import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CORE_TOOLS, TOOLS } from '../../src/mcp.js';

test('note CRUD tools stay additive outside the core profile',()=>{
  const names=new Set(TOOLS.map(t=>t.name));
  for(const name of ['search_notes','get_note','save_note','set_note_state']) {
    assert.ok(names.has(name));
    assert.equal(CORE_TOOLS.has(name),false);
  }
});

test('save_note schema requires typed links and bounded create/update fields',()=>{
  const tool=TOOLS.find(t=>t.name==='save_note');
  assert.equal(tool.schema.safeParse({project:'p',request_key:'r',title:'T',body:'B'}).success,true);
  assert.equal(tool.schema.safeParse({project:'p',request_key:'r',title:'T',body:'B',links:[{type:'note',id:'note-1'}]}).success,true);
  assert.equal(tool.schema.safeParse({project:'p',request_key:'r',title:'T',body:'B',links:[{type:'note'}]}).success,false);
  assert.equal(tool.schema.safeParse({project:'p',title:'T',body:'B',id:'note-1',expected_revision:1}).success,true);
});

test('search_notes pages mixed origins in stable ID order and binds origin filters',async(t)=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'synaptree-note-search-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const manifest={schema:'synaptree-eligible-notes/1',owner:'owner',revision:1,entries:[{id:'legacy:adr:ADR-1',kind:'adr',source_id:'ADR-1',reason:'Current policy'}]};
  await fs.mkdir(path.join(root,'.synaptree'),{recursive:true});
  await fs.writeFile(path.join(root,'.synaptree','eligible-notes.json'),JSON.stringify(manifest));
  const rows=[
    {id:'a-authored',title:'Alpha',body:'Authored alpha',revision:1,archived:false,links_json:'[]',created_at:1,updated_at:1},
    {id:'z-authored',title:'Zeta',body:'Authored zeta',revision:1,archived:false,links_json:'[]',created_at:1,updated_at:1},
  ];
  let sequence=2;
  const db={run:async(query,p={})=>{
    if(query.includes('AuthoredNoteState')) return [{sequence}];
    const after=p.after||''; const filtered=rows.filter(n=>n.id>after && (!p.q || `${n.title}\n${n.body}`.toLowerCase().includes(p.q.toLowerCase())));
    const take=Number(p.take); return filtered.sort((a,b)=>a.id.localeCompare(b.id)).slice(0,Number.isFinite(take)?take:filtered.length);
  }};
  const data={projects:{'u/p':{root}},adrs:{'u/p':{'ADR-1':{title:'Legacy',content:'Legacy decision body',updated:1}}}};
  const ctx={db,tenant:{user_id:'u'},store:{get:(key,def)=>data[key]??def}};
  const search=TOOLS.find(x=>x.name==='search_notes').handler;
  const first=await search(ctx,{project:'p',limit:2});
  assert.deepEqual(first.notes.map(n=>n.id),['a-authored','legacy:adr:ADR-1']);
  assert.equal(first.notes[0].links,undefined);
  assert.equal(first.scope.origin,'all');
  assert.equal(JSON.parse(Buffer.from(first.next_cursor,'base64url').toString('utf8')).last_id,'legacy:adr:ADR-1');
  const second=await search(ctx,{project:'p',limit:2,cursor:first.next_cursor});
  assert.deepEqual(second.notes.map(n=>n.id),['z-authored']);
  assert.equal(second.next_cursor,null);
  sequence++;
  await assert.rejects(search(ctx,{project:'p',limit:2,cursor:first.next_cursor}),e=>e.status===409&&e.code==='cursor_expired');
  const legacy=await search(ctx,{project:'p',origin:'legacy',query:'legacy decision'});
  assert.deepEqual(legacy.notes.map(n=>n.id),['legacy:adr:ADR-1']);
  assert.equal(legacy.scope.origin,'legacy');
  await assert.rejects(TOOLS.find(x=>x.name==='set_note_state').handler(ctx,{project:'p',id:'legacy:adr:ADR-1',expected_revision:1,state:'archive'}),
    e=>e.status===409&&e.extra?.code==='legacy_note_read_only'&&e.extra?.source_workflow==='manage_adr');
  await assert.rejects(TOOLS.find(x=>x.name==='save_note').handler(ctx,{project:'p',id:'legacy:adr:ADR-1',expected_revision:1,title:'Changed',body:'Changed'}),
    e=>e.status===409&&e.extra?.code==='legacy_note_read_only');
  await assert.rejects(TOOLS.find(x=>x.name==='save_note').handler(ctx,{project:'p',id:'repo:docs/adr/007.md',expected_revision:1,title:'Changed',body:'Changed'}),
    e=>e.status===409&&e.extra?.code==='repository_note_read_only'&&e.extra?.source_workflow==='edit the source Markdown file');
  await assert.rejects(TOOLS.find(x=>x.name==='set_note_state').handler(ctx,{project:'p',id:'repo:docs/adr/007.md',expected_revision:1,state:'archive'}),
    e=>e.status===409&&e.extra?.code==='repository_note_read_only');
});
