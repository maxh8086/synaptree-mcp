import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeNoteInput, validatePortableNotes, NOTE_BODY_MAX_BYTES } from '../../src/note-store.js';

test('authored note input preserves only valid typed link intent', () => {
  const note=normalizeNoteInput({ title:'  Release plan ', body:'Keep the rollback window.', links:[
    { type:'note', id:' repo:docs/release.md ' },
    { type:'symbol', qualified_name:'ReleaseManager.deploy', file_path:'src/release.js' },
  ] });
  assert.deepEqual(note,{ title:'Release plan', body:'Keep the rollback window.', links:[
    {type:'note',id:'repo:docs/release.md'},
    {type:'symbol',qualified_name:'ReleaseManager.deploy',file_path:'src/release.js'},
  ] });
  assert.throws(()=>normalizeNoteInput({title:'x',body:'y',links:[{type:'symbol',qualified_name:'f',file_path:'../secret.js'}]}),/link must be/);
  assert.throws(()=>normalizeNoteInput({title:'x',body:'a'.repeat(NOTE_BODY_MAX_BYTES+1)}),/UTF-8 bytes/);
});

const note={id:'note-1',title:'Release',body:'A durable decision',revision:1,archived:true,links:[{type:'note',id:'repo:docs/release.md'}],created_at:100,updated_at:100};
const backup={schema:'synaptree-notes/1',project:'project-a',export_revision:1,notes:[note],request_keys:[{key:'create-release',fingerprint:'a'.repeat(64),note_id:'note-1'}]};

test('portable backup validates project, revisions, links, and request key mappings',()=>{
  assert.equal(validatePortableNotes(backup,'project-a'),backup);
  assert.throws(()=>validatePortableNotes(backup,'project-b'),/project mismatch/);
  assert.throws(()=>validatePortableNotes({...backup,notes:[{...note,revision:0}]},'project-a'),/invalid or duplicate note/);
  assert.throws(()=>validatePortableNotes({...backup,request_keys:[{...backup.request_keys[0],note_id:'missing'}]},'project-a'),/invalid request-key/);
});
