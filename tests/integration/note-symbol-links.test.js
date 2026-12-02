import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Db } from '../../src/db.js';
import { authoredSymbolBacklinks, lookupNoteSymbols } from '../../src/note-symbols.js';

const uri=process.env.SYNAPTREE_TEST_NEO4J_URI;
test('Neo4j 5 note symbol lookups and bounded reverse links enforce exact tenant scope', {skip:!uri}, async(t)=>{
  const db=new Db({db:{uri,username:process.env.SYNAPTREE_TEST_NEO4J_USERNAME||'',password:process.env.SYNAPTREE_TEST_NEO4J_PASSWORD||'',database:process.env.SYNAPTREE_TEST_NEO4J_DATABASE||'neo4j'}});
  const tenant={user_id:`note-symbols-${crypto.randomUUID()}`,repo_name:`project-${crypto.randomUUID()}`};
  const foreign={user_id:`note-symbols-other-${crypto.randomUUID()}`,repo_name:tenant.repo_name};
  const otherProject={user_id:tenant.user_id,repo_name:`other-${crypto.randomUUID()}`};
  t.after(async()=>{
    for(const scope of [tenant,foreign,otherProject]){
      await db.run(`MATCH (n:AuthoredNote {user_id:$u,repo_name:$p}) DETACH DELETE n`,{u:scope.user_id,p:scope.repo_name},{write:true}).catch(()=>{});
      await db.purgeProject(scope).catch(()=>{});
    }
    await db.close();
  });
  await db.init();
  await db.run(`CREATE (:CodeNode {user_id:$u,repo_name:$p,qualified_name:'p.fn',name:'fn',file_path:'src/a.js',start_line:4,end_line:8,signature:'function fn()',document_only:false})
    CREATE (:CodeNode {user_id:$u,repo_name:$p,qualified_name:'p.page',name:'page',file_path:'src/a.js',document_only:true})`,{u:tenant.user_id,p:tenant.repo_name},{write:true});
  await db.run(`CREATE (:CodeNode {user_id:$u,repo_name:$p,qualified_name:'p.fn',name:'fn',file_path:'src/a.js',start_line:4,end_line:8,signature:'foreign'})`,{u:foreign.user_id,p:foreign.repo_name},{write:true});
  const found=await lookupNoteSymbols(db,tenant,[{qualified_name:'p.fn',file_path:'src/./a.js'},{qualified_name:'p.page',file_path:'src/a.js'}]);
  assert.equal(found.get('p.fn\0src/a.js').length,1);
  assert.equal(found.has('p.page\0src/a.js'),false);
  const links=JSON.stringify([{file_path:'src/a.js',type:'symbol',qualified_name:'p.fn'}]);
  await db.run(`CREATE (:AuthoredNote {user_id:$u,repo_name:$p,note_id:'active',archived:false,links_json:$links,body:'must not be read'})
    CREATE (:AuthoredNote {user_id:$u,repo_name:$p,note_id:'archived',archived:true,links_json:$links})
    CREATE (:AuthoredNote {user_id:$fu,repo_name:$p,note_id:'foreign',archived:false,links_json:$links})
    CREATE (:AuthoredNote {user_id:$u,repo_name:$op,note_id:'other-project',archived:false,links_json:$links})`,
  {u:tenant.user_id,p:tenant.repo_name,fu:foreign.user_id,op:otherProject.repo_name,links},{write:true});
  const linksResult=await authoredSymbolBacklinks(db,tenant,{qualified_name:'p.fn',file_path:'src/a.js'});
  assert.deepEqual(linksResult,{items:[{id:'active'}],has_more:false,partial:false});

  const longJson='['+'"'+'😀'.repeat(8193)+'"'+']';
  await db.run(`CREATE (:AuthoredNote {user_id:$u,repo_name:$p,note_id:'oversized',archived:false,links_json:$json})`,
    {u:tenant.user_id,p:tenant.repo_name,json:longJson},{write:true});
  const guarded=await authoredSymbolBacklinks(db,tenant,{qualified_name:'p.fn',file_path:'src/a.js'});
  assert.equal(guarded.partial,true);
  assert.deepEqual(guarded.items,[{id:'active'}]);

  const cappedTenant={user_id:`note-symbols-cap-${crypto.randomUUID()}`,repo_name:`cap-${crypto.randomUUID()}`};
  t.after(async()=>{await db.run(`MATCH (n:AuthoredNote {user_id:$u,repo_name:$p}) DETACH DELETE n`,{u:cappedTenant.user_id,p:cappedTenant.repo_name},{write:true}).catch(()=>{});await db.purgeProject(cappedTenant).catch(()=>{});});
  await db.run(`UNWIND $rows AS row CREATE (:AuthoredNote {user_id:$u,repo_name:$p,note_id:row.id,archived:false,links_json:'[]'})`,
    {u:cappedTenant.user_id,p:cappedTenant.repo_name,rows:Array.from({length:501},(_,i)=>({id:`n${String(i).padStart(3,'0')}`}))},{write:true});
  const capped=await authoredSymbolBacklinks(db,cappedTenant,{qualified_name:'p.fn',file_path:'src/a.js'});
  assert.equal(capped.partial,true);assert.equal(capped.items.length,0);assert.equal(capped.has_more,false);
});
