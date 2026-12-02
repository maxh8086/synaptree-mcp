import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildNoteProjection, listRepositoryNotes, resolveNotePage } from '../../src/note-projection.js';

const git = (root, ...args) => execFileSync('git', ['-c','user.name=test','-c','user.email=test@example.com',...args], { cwd:root, stdio:'ignore' });

test('repository Markdown projection is tracked, scoped, stable, and path safe', async (t) => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'synaptree-repo-notes-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.mkdir(path.join(root,'docs','nested'),{recursive:true});
  await fs.writeFile(path.join(root,'README.md'),'# Root guide\n');
  await fs.writeFile(path.join(root,'docs','nested','guide.md'),'# Nested guide\n');
  await fs.writeFile(path.join(root,'docs','nested','skip.txt'),'not markdown');
  await fs.writeFile(path.join(root,'docs','ignored.md'),'not tracked');
  await fs.writeFile(path.join(root,'outside.md'),'outside scope');
  git(root,'init','-q'); git(root,'add','README.md','docs/nested/guide.md'); git(root,'commit','-qm','seed');
  const first=await listRepositoryNotes(root);
  assert.deepEqual(first.notes.map((n)=>n.id),['repo:README.md','repo:docs/nested/guide.md']);
  assert.equal(first.notes[1].title,'Nested guide');
  assert.match(first.notes[1].revision,/^[a-f0-9]{64}$/);
  await fs.writeFile(path.join(root,'docs','nested','guide.md'),'# Changed title\n');
  const edited=await listRepositoryNotes(root);
  assert.equal(edited.notes[1].id,'repo:docs/nested/guide.md');
  assert.equal(edited.notes[1].title,'Changed title');
  git(root,'mv','docs/nested/guide.md','docs/nested/renamed.md'); git(root,'commit','-am','rename');
  const renamed=await listRepositoryNotes(root);
  assert.equal(renamed.notes.some((n)=>n.id==='repo:docs/nested/guide.md'),false);
  assert.equal(renamed.notes.some((n)=>n.id==='repo:docs/nested/renamed.md'),true);
});

test('note projection resolves wikilinks, relative paths, pinned IDs and reverse backlinks', () => {
  const notes=[
    { id:'repo:README.md', origin:'repo', title:'Home', source_path:'README.md', body:'# Home\n[[Guide|read this]]\n`[[Release]]`\n```md\n[[Release]]\n```\n[Guide](docs/guide.md#rollback-2)' },
    { id:'repo:docs/guide.md', origin:'repo', title:'Guide', source_path:'docs/guide.md', body:'# Guide\n## Rollback\n## Rollback\nA Setext section\n==============\n```md\n## Hidden\n```\n[[repo:README.md#home]]' },
    { id:'repo:docs/release-a.md', origin:'repo', title:'Release', source_path:'docs/release-a.md', body:'# Release' },
    { id:'repo:docs/release-b.md', origin:'repo', title:'Release', source_path:'docs/release-b.md', body:'# Release' },
    { id:'archived-id', origin:'authored', title:'Old plan', body:'# Old plan', archived:true, links:[] },
    { id:'live-id', origin:'authored', title:'Notes', body:'[[Release]] [[note:archived-id]] [[missing]]', links:[{type:'note',id:'repo:README.md'},{type:'symbol',qualified_name:'run',file_path:'src/run.js'}] },
  ];
  const projection=buildNoteProjection(notes);
  const home=resolveNotePage(projection,'repo:README.md');
  assert.equal(home.outgoing.items.filter((x)=>x.status==='resolved').length,2);
  assert.equal(home.outgoing.items.some((x)=>x.target_id==='repo:docs/guide.md'&&x.heading==='rollback-2'&&x.form==='markdown'),true);
  assert.equal(home.outgoing.items.some((x)=>x.target_id==='repo:docs/guide.md'&&x.form==='wikilink'&&x.label==='read this'),true);
  assert.equal(home.outgoing.items.some((x)=>x.target==='Release'),false,'inline and fenced code examples are ignored');
  const live=resolveNotePage(projection,'live-id');
  assert.equal(live.outgoing.items.find((x)=>x.target==='Release').status,'ambiguous');
  assert.equal(live.outgoing.items.find((x)=>x.target==='note:archived-id').status,'archived');
  assert.equal(live.outgoing.items.find((x)=>x.target==='missing').status,'unresolved');
  assert.equal(live.outgoing.items.find((x)=>x.form==='symbol').status,'pending_code_index');
  const guide=resolveNotePage(projection,'repo:docs/guide.md');
  assert.equal(guide.note.headings.some((h)=>h.anchor==='a-setext-section'),true);
  assert.equal(guide.backlinks.items.some((x)=>x.source_id==='repo:README.md'&&x.heading==='rollback-2'),true);
  assert.equal(guide.backlinks.items.some((x)=>x.source_id==='repo:docs/guide.md'),false);
  const homeBacklinks=resolveNotePage(projection,'repo:README.md').backlinks;
  assert.equal(homeBacklinks.items.some((x)=>x.source_id==='repo:docs/guide.md'&&x.heading==='home'),true);
});

test('note relationship pages are capped and deterministic', () => {
  const notes=[{id:'repo:README.md',origin:'repo',title:'Home',body:'# Home'},
    ...Array.from({length:4},(_,i)=>({id:`note-${i}`,origin:'authored',title:`N${i}`,body:'[[repo:README.md]]'}))];
  const projection=buildNoteProjection(notes);
  const first=resolveNotePage(projection,'repo:README.md',{project:'p',limit:2});
  assert.equal(first.backlinks.items.length,2);
  assert.equal(first.backlinks.total,4);
  const next=resolveNotePage(projection,'repo:README.md',{project:'p',limit:2,backlinks_cursor:first.backlinks.next_cursor});
  assert.deepEqual(next.backlinks.items.map((x)=>x.source_id),['note-2','note-3']);
  const changed=buildNoteProjection([...notes,{id:'note-4',origin:'authored',title:'Later',body:'[[repo:README.md]]'}]);
  assert.throws(()=>resolveNotePage(changed,'repo:README.md',{project:'p',limit:2,backlinks_cursor:first.backlinks.next_cursor}),
    (e)=>e.status===409&&e.code==='cursor_expired');
  assert.throws(()=>resolveNotePage(projection,'repo:README.md',{project:'other',limit:2,backlinks_cursor:first.backlinks.next_cursor}),
    (e)=>e.status===409&&e.code==='cursor_expired');
});

test('get_note outgoing cursors bind only when the note has symbol intent', () => {
  const projection=buildNoteProjection([
    {id:'source',origin:'authored',title:'Source',body:'',links:[{type:'note',id:'target'},{type:'symbol',qualified_name:'p.fn',file_path:'src/a.js'}]},
    {id:'target',origin:'authored',title:'Target',body:'',links:[]},
    {id:'only-notes',origin:'authored',title:'Only notes',body:'',links:[{type:'note',id:'target'},{type:'note',id:'target-two'}]},
    {id:'target-two',origin:'authored',title:'Target two',body:'',links:[]},
  ]);
  const first=resolveNotePage(projection,'source',{project:'p',limit:1,code_generation:'ready:policy:4'});
  assert.ok(first.outgoing.next_cursor);
  const cursor=JSON.parse(Buffer.from(first.outgoing.next_cursor,'base64url').toString('utf8'));
  assert.deepEqual(Object.keys(cursor).sort(),['kind','offset','token','v']);
  assert.equal(cursor.project,undefined);assert.equal(cursor.id,undefined);assert.equal(cursor.generation,undefined);
  assert.equal(resolveNotePage(projection,'source',{project:'p',limit:1,code_generation:'ready:policy:4',outgoing_cursor:first.outgoing.next_cursor}).outgoing.items[0].form,'symbol');
  assert.throws(()=>resolveNotePage(projection,'source',{project:'p',limit:1,code_generation:'ready:policy:5',outgoing_cursor:first.outgoing.next_cursor}),e=>e.code==='cursor_expired');
  const notePage=resolveNotePage(projection,'only-notes',{project:'p',limit:1,code_generation:'ready:policy:4'});
  const noteCursor=JSON.parse(Buffer.from(notePage.outgoing.next_cursor,'base64url').toString('utf8'));
  assert.equal(noteCursor.project,'p');assert.equal(noteCursor.id,'only-notes');assert.equal(noteCursor.direction,'outgoing');
  assert.equal(noteCursor.token,undefined);
});

test('legacy ADR aliases share one canonical Git note and backlink identity', () => {
  const projection=buildNoteProjection([
    {id:'repo:docs/adr/007.md',origin:'repo',title:'Rollback policy',source_path:'docs/adr/007.md',body:'# Rollback policy\n## Recovery'},
    {id:'repo:README.md',origin:'repo',title:'Home',source_path:'README.md',body:'[[legacy:adr:ADR-007#recovery]]'},
    {id:'legacy:adr:ADR-007',origin:'legacy',title:'Older title',body:'# Old body',revision:'12',source:{kind:'adr',source_id:'ADR-007',repo_path:'docs/adr/007.md'}},
  ]);
  assert.equal(projection.notes.length,2);
  assert.equal(resolveNotePage(projection,'legacy:adr:ADR-007').note.id,'repo:docs/adr/007.md');
  assert.equal(resolveNotePage(projection,'repo:docs/adr/007.md').backlinks.items[0].source_id,'repo:README.md');
});
