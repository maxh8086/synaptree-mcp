import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../../src/store.js';
import { listEligibleLegacyNotes, validateLegacyManifest } from '../../src/note-legacy.js';
import { getState, mutate, recordDecision } from '../../src/guardrails.js';

test('legacy manifest is explicit, stable, and rejects paths outside memory',()=>{
  const valid={schema:'synaptree-eligible-notes/1',owner:'team',revision:1,entries:[
    {id:'legacy:adr:A-1',kind:'adr',source_id:'A-1',reason:'current ADR'},
    {id:'legacy:memory:.synaptree/memory/one.md',kind:'memory',source_id:'.synaptree/memory/one.md',reason:'approved note'},
  ]};
  assert.equal(validateLegacyManifest(valid),valid);
  assert.equal(validateLegacyManifest({...valid,entries:[{...valid.entries[0],repo_path:'docs/adr/007.md'}]}).entries[0].repo_path,'docs/adr/007.md');
  assert.throws(()=>validateLegacyManifest({...valid,entries:[{...valid.entries[0],repo_path:'../outside.md'}]}),/repo_path is only valid/);
  assert.throws(()=>validateLegacyManifest({...valid,entries:[{...valid.entries[1],source_id:'../outside.md'}]}),/under \.synaptree\/memory/);
  assert.throws(()=>validateLegacyManifest({...valid,entries:[valid.entries[0],valid.entries[0]]}),/unique legacy ID/);
});

test('legacy adapters expose only manifest entries and effective decisions with provenance',async(t)=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'synaptree-legacy-'));
  const data=await fs.mkdtemp(path.join(os.tmpdir(),'synaptree-store-'));
  t.after(async()=>{await fs.rm(root,{recursive:true,force:true});await fs.rm(data,{recursive:true,force:true});});
  await fs.mkdir(path.join(root,'.synaptree','memory'),{recursive:true});
  await fs.writeFile(path.join(root,'.synaptree','memory','decision.md'),'The project approved the fallback.');
  const store=new Store(data); const ctx={store,tenant:{user_id:'u'}};
  store.update('adrs',all=>{all['u/p']={'ADR-007':{title:'Rollback',content:'Use the stable release.',updated:12},ignored:{title:'Ignored',content:'not eligible'}};return all;});
  const effective=mutate(ctx,'p',s=>recordDecision(s,{title:'Current policy',state:'DECIDED',summary:'Keep the old endpoint available for one release.',scope:'project'}));
  const rejected=mutate(ctx,'p',s=>recordDecision(s,{title:'Rejected option',state:'REJECTED',summary:'Do not use this path.',reason:'Not approved'}));
  const manifest={schema:'synaptree-eligible-notes/1',owner:'owner',revision:2,entries:[
    {id:'legacy:adr:ADR-007',kind:'adr',source_id:'ADR-007',reason:'Live rollback decision'},
    {id:'legacy:memory:.synaptree/memory/decision.md',kind:'memory',source_id:'.synaptree/memory/decision.md',reason:'Approved project note'},
    {id:`legacy:guardrail:${effective.decision.id}`,kind:'guardrail',source_id:effective.decision.id,reason:'Effective guardrail decision'},
    {id:`legacy:guardrail:${rejected.decision.id}`,kind:'guardrail',source_id:rejected.decision.id,reason:'Not currently effective'},
  ]};
  await fs.writeFile(path.join(root,'.synaptree','eligible-notes.json'),JSON.stringify(manifest));
  const notes=await listEligibleLegacyNotes(ctx,'p',root);
  assert.deepEqual(notes.map(n=>n.id),['legacy:adr:ADR-007','legacy:guardrail:D1','legacy:memory:.synaptree/memory/decision.md']);
  assert.equal(notes[0].source.eligibility_reason,'Live rollback decision');
  assert.equal(notes[1].source.manifest_revision,2);
  assert.equal(notes[2].source.source_path,'.synaptree/memory/decision.md');
  assert.equal(getState(ctx,'p').decisions[rejected.decision.id].state,'REJECTED');
});
