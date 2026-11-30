import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Db } from '../../src/db.js';
import { exportNotes, getAuthoredNote, importNotes, saveNote, searchAuthoredNotes, setNoteState } from '../../src/note-store.js';

const uri=process.env.SYNAPTREE_TEST_NEO4J_URI;
test('Neo4j authored notes serialize creates, compare revisions, and restore portable state', {skip:!uri}, async(t)=>{
  const db=new Db({db:{uri,username:process.env.SYNAPTREE_TEST_NEO4J_USERNAME||'',password:process.env.SYNAPTREE_TEST_NEO4J_PASSWORD||'',database:process.env.SYNAPTREE_TEST_NEO4J_DATABASE||'neo4j'}});
  const project=`notes-integration-${crypto.randomUUID()}`;
  const source={user_id:`notes-test-${crypto.randomUUID()}`,repo_name:project};
  const target={user_id:`notes-restore-${crypto.randomUUID()}`,repo_name:project};
  await db.init();
  t.after(async()=>{
    await db.run(`MATCH (n {user_id:$u, repo_name:$p}) WHERE n:AuthoredNote OR n:NoteRequestKey OR n:AuthoredNoteState DETACH DELETE n`,{u:source.user_id,p:source.repo_name},{write:true});
    await db.run(`MATCH (n {user_id:$u, repo_name:$p}) WHERE n:AuthoredNote OR n:NoteRequestKey OR n:AuthoredNoteState DETACH DELETE n`,{u:target.user_id,p:target.repo_name},{write:true});
    await db.driver.close();
  });
  const input={request_key:'same-key',title:'Release policy',body:'Keep the previous release available.',links:[{type:'note',id:'repo:docs/release.md'}]};
  const [created,replayed]=await Promise.all([saveNote(db,source,input),saveNote(db,source,input)]);
  assert.equal(created.id,replayed.id);
  assert.deepEqual((await searchAuthoredNotes(db,source,{})).notes.map(n=>n.id),[created.id]);
  await setNoteState(db,source,{id:created.id,expected_revision:1,state:'archive'});
  assert.equal((await searchAuthoredNotes(db,source,{})).notes.length,0);
  assert.equal((await searchAuthoredNotes(db,source,{include_archived:true})).notes[0].archived,true);
  const races=await Promise.allSettled([
    saveNote(db,source,{id:created.id,expected_revision:2,title:'Release policy v2',body:'Updated one.',links:input.links}),
    saveNote(db,source,{id:created.id,expected_revision:2,title:'Release policy v3',body:'Updated two.',links:input.links}),
  ]);
  assert.equal(races.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(races.filter(r=>r.status==='rejected'&&r.reason.extra?.code==='revision_conflict').length,1);
  const exported=await exportNotes(db,source);
  assert.equal(exported.notes[0].archived,true);
  assert.deepEqual(exported.notes[0].links,input.links);
  assert.equal((await importNotes(db,target,exported)).imported,1);
  assert.equal((await importNotes(db,target,exported)).imported,0);
  const restored=await getAuthoredNote(db,target,created.id);
  assert.equal(restored.archived,true);
  assert.equal(restored.revision,3);
  assert.deepEqual(restored.links,input.links);
  assert.equal((await saveNote(db,target,input)).id,created.id);
  const conflictData=structuredClone(exported); conflictData.notes[0].title='Conflicting body';
  await assert.rejects(importNotes(db,target,conflictData),e=>e.extra?.code==='note_import_conflict');
  assert.equal((await getAuthoredNote(db,target,created.id)).title,restored.title);
  assert.deepEqual((await searchAuthoredNotes(db,target,{include_archived:true})).notes[0].links,undefined);
});
