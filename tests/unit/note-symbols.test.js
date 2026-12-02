import test from 'node:test';
import assert from 'node:assert/strict';
import { authoredSymbolBacklinks, enrichSymbolLinks, lookupNoteSymbols, normalizeSymbolPath, scanLinkedAuthoredNotes } from '../../src/note-symbols.js';
import { renderLocate } from '../../src/compact.js';

test('symbol lookup is exact, tenant scoped, excludes document-only rows and bounds resolved metadata', async () => {
  let query=''; let params;
  const db={run:async(c,p)=>{query=c;params=p;return [
    {qualified_name:'p.fn',file_path:'src/a.js',labels:['CodeNode'],start_line:4,end_line:8,signature:'x'.repeat(250)},
    {qualified_name:'p.fn',file_path:'src/a.js',labels:['CodeNode'],start_line:9,end_line:10,signature:'duplicate'},
  ];}};
  const links=[{form:'symbol',qualified_name:'p.fn',file_path:'src/a.js',target:'original'}];
  const found=await lookupNoteSymbols(db,{user_id:'u',repo_name:'p'},links);
  const [resolved]=enrichSymbolLinks(links,found,true);
  assert.equal(params.u,'u');assert.equal(params.p,'p');assert.match(query,/coalesce\(n\.document_only,false\)=false/);
  assert.match(query,/NOT n:File AND NOT n:Folder AND NOT n:Project/);
  assert.deepEqual(found.get('p.fn\0src/a.js').map(x=>x.start_line),[4,9]);
  assert.equal(resolved.status,'ambiguous');assert.equal(resolved.candidates.length,2);
  assert.equal(resolved.candidates[0].signature.length,200);assert.equal(resolved.target,'original');
});

test('one exact row uses canonical identity and invalid paths stay pending', () => {
  assert.equal(normalizeSymbolPath('src/a b.js'),'src/a b.js');
  assert.equal(normalizeSymbolPath('src/./a.js'),'src/a.js');assert.equal(normalizeSymbolPath('src//a.js'),'src/a.js');
  for (const path of ['/src/a.js','C:/src/a.js','./C:/src/a.js','../a.js','src\\a.js','src/../a.js','src/\0a.js']) assert.equal(normalizeSymbolPath(path),null);
  const links=[{form:'symbol',qualified_name:'p.fn',file_path:'src/a.js'}];
  const [resolved]=enrichSymbolLinks(links,new Map([['p.fn\0src/a.js',[{qualified_name:'p.fn',file_path:'src/a.js',start_line:1,end_line:3,signature:'fn()',labels:['CodeNode']}]]]),true);
  assert.equal(resolved.target_id,'symbol:src/a.js::p.fn');assert.equal(resolved.symbol.canonical_id,resolved.target_id);
  assert.equal(enrichSymbolLinks([{...links[0],file_path:'../a.js'}],new Map(),true)[0].status,'pending_code_index');
  assert.equal(enrichSymbolLinks(links,new Map(),false)[0].status,'pending_code_index');
});

test('authored backlinks are exact, bounded, active-only, and compact rendering is stable', async () => {
  let query='';let params;
  const rows=Array.from({length:12},(_,i)=>({note_id:`n${String(i).padStart(2,'0')}`,scan_more:false,oversized:false,
    // Deliberately reverse object key order to ensure parsing is key-name based.
    links_json:JSON.stringify([{file_path:'src/a.js',type:'symbol',qualified_name:'p.fn'}])}));
  const result=await authoredSymbolBacklinks({run:async(c,p)=>{query=c;params=p;return rows;}},{user_id:'u',repo_name:'p'},{qualified_name:'p.fn',file_path:'src/a.js'});
  assert.equal(params.u,'u');assert.equal(params.p,'p');assert.match(query,/size\(links_json\)<=\$json_limit/);
  assert.match(query,/LIMIT toInteger\(\$scan\)/);assert.match(query,/coalesce\(n\.archived,false\)=false/);
  assert.equal(result.items.length,10);assert.equal(result.has_more,true);assert.equal(result.partial,false);
  const text=renderLocate({qualified_name:'p.fn',file_path:'src/a.js',start_line:1,end_line:1,code:'x',callers:[],caller_count:0,definitions:1,note_backlinks:result});
  assert.match(text,/note backlinks 10\+/);assert.match(text,/note:n00/);assert.match(text,/note:n09/);
});

test('oversized and malformed authored link metadata is skipped and marks partial', async () => {
  const rows=[{note_id:'large',scan_more:false,oversized:true,links_json:null},
    {note_id:'bad',scan_more:false,oversized:false,links_json:'not-json'},
    {note_id:'match',scan_more:false,oversized:false,links_json:'[{"type":"symbol","qualified_name":"p.fn","file_path":"src/a.js"}]'}];
  const result=await authoredSymbolBacklinks({run:async()=>rows},{user_id:'u',repo_name:'p'},{qualified_name:'p.fn',file_path:'src/a.js'});
  assert.deepEqual(result.items,[{id:'match'}]);assert.equal(result.partial,true);assert.equal(result.has_more,false);
});

test('501st note only signals scan truncation and imported note data remains scoped', async () => {
  let args;
  const rows=[{note_id:'x',scan_more:true,oversized:false,links_json:'[]'}];
  const result=await authoredSymbolBacklinks({run:async(_query,p)=>{args=p;return rows;}},{user_id:'tenant-a',repo_name:'project-a'},
    {qualified_name:'p.fn',file_path:'src/a.js'});
  assert.equal(args.scan,501);assert.equal(args.cap,500);assert.equal(result.partial,true);assert.deepEqual(result.items,[]);
});

test('backlinks preserve supported 500-character IDs and skip longer imported IDs as partial', async () => {
  const long='n'.repeat(500);const tooLong='x'.repeat(501);
  const links='[{"type":"symbol","qualified_name":"p.fn","file_path":"src/a.js"}]';
  const rows=[{note_id:long,scan_more:false,oversized:false,links_json:links},
    {note_id:tooLong,scan_more:false,oversized:false,links_json:links}];
  const result=await authoredSymbolBacklinks({run:async()=>rows},{user_id:'u',repo_name:'p'},{qualified_name:'p.fn',file_path:'src/a.js'});
  assert.deepEqual(result,{items:[{id:long}],has_more:false,partial:true});
});

test('compact locate escapes control characters in note IDs without changing JSON data', () => {
  const id='line\nbreak\tend';
  const result={file_path:'src.js',start_line:1,end_line:1,qualified_name:'p.fn',code:'fn',callers:[],caller_count:0,definitions:1,
    note_backlinks:{items:[{id}],has_more:false,partial:false}};
  assert.match(renderLocate(result),/note:line\\nbreak\\tend/);
  assert.equal(result.note_backlinks.items[0].id,id);
});

test('linked note scan skips querying without candidates or collision identities', async () => {
  let calls=0;
  const db={run:async()=>{calls++;return [];}};
  assert.deepEqual(await scanLinkedAuthoredNotes(db,{user_id:'u',repo_name:'p'},{candidates:[],collisionIdentities:[]}),
    {status:'complete',reasons:[],items:[],omitted:0});
  assert.equal(calls,0);
});

test('linked note scan scopes one bounded metadata query and applies limits deterministically', async () => {
  let calls=0, cypher='', args;
  const candidate={file_path:'src/a.js',qualified_name:'p.a'};
  const rows=Array.from({length:12},(_,i)=>({note_id:`n${String(i).padStart(2,'0')}`,title:i===0?'':'Title '+i,
    links_json:JSON.stringify([{type:'symbol',file_path:'src/a.js',qualified_name:'p.a'}])}));
  rows.reverse();
  const result=await scanLinkedAuthoredNotes({run:async(q,p)=>{calls++;cypher=q;args=p;return rows;}},{user_id:'u',repo_name:'p'},
    {candidates:[candidate],collisionIdentities:[]});
  assert.equal(calls,1); assert.equal(args.u,'u'); assert.equal(args.p,'p');
  assert.match(cypher,/AuthoredNote/); assert.match(cypher,/LIMIT toInteger\(\$scan\)/);
  assert.match(cypher,/\$json_limit/); assert.match(cypher,/\$id_limit/); assert.match(cypher,/substring\(raw_title,0,200\)/);
  assert.equal(args.json_limit,8192); assert.equal(args.id_limit,495);
  assert.equal(result.items.length,10); assert.equal(result.items[0].id,'note:n00');
  assert.equal(result.items[0].title,'Untitled'); assert.equal(result.items[0].more_matches,0); assert.equal(result.omitted,2);
});

test('linked note scan checks collision links before exact candidates and keeps valid siblings', async () => {
  let calls=0;
  const rows=[{note_id:'n',title:' x '.repeat(100),links_json:JSON.stringify([
    {type:'symbol',file_path:'src/a.js',qualified_name:'p.same'},
    {type:'symbol',file_path:'src/b.js',qualified_name:'p.other'}, null])}];
  const result=await scanLinkedAuthoredNotes({run:async()=>{calls++;return rows;}},{user_id:'u',repo_name:'p'},
    {candidates:[{file_path:'src/a.js',qualified_name:'p.same',change:'changed'}],
      collisionIdentities:[{file_path:'src/a.js',qualified_name:'p.same',name_path:['p','same']}]});
  assert.equal(calls,1); assert.equal(result.status,'incomplete');
  assert.deepEqual(result.items,[]); assert.ok(result.reasons.includes('files_not_compared'));
  assert.ok(result.reasons.includes('note_rows_skipped'));
});

test('collision identities alone trigger a scan but unrelated links leave coverage complete', async () => {
  let calls=0;
  const result=await scanLinkedAuthoredNotes({run:async()=>{calls++;return [{note_id:'x',title:'X',links_json:'[{"type":"symbol","file_path":"src/a.js","qualified_name":"p.other"}]'}];}},
    {user_id:'u',repo_name:'p'},{candidates:[],collisionIdentities:[{file_path:'src/a.js',qualified_name:'p.dup',name_path:['p','dup']}]});
  assert.equal(calls,1); assert.equal(result.status,'complete'); assert.deepEqual(result.reasons,[]);
});

test('linked note scan keeps rows returned with the cap flag and does not return a 501st note', async () => {
  const link='[{"type":"symbol","file_path":"a.js","qualified_name":"p.a"}]';
  const candidate={file_path:'a.js',qualified_name:'p.a'};
  const rows=[{note_id:'a',title:'A',links_json:link,scan_more:true}];
  const result=await scanLinkedAuthoredNotes({run:async()=>rows},{user_id:'u',repo_name:'p'},{candidates:[candidate],collisionIdentities:[]});
  assert.deepEqual(result.items.map((x)=>x.id),['note:a']); assert.deepEqual(result.reasons,['note_scan_capped']);
  assert.equal(result.status,'incomplete');
});

test('linked note scan query slices exactly the cap and flags lookahead via scan_more', async () => {
  let cypher='', args;
  await scanLinkedAuthoredNotes({run:async(q,p)=>{cypher=q;args=p;return [];}},{user_id:'u',repo_name:'p'},
    {candidates:[{file_path:'a.js',qualified_name:'p.a'}],collisionIdentities:[]});
  assert.match(cypher,/range\(0, \$cap-1\) WHERE x < size\(scanned\)/);
  assert.match(cypher,/size\(scanned\)>\$cap AS scan_more/);
  assert.equal(args.scan,501); assert.equal(args.cap,500);
});

test('linked note scan treats non-string titles as Untitled and keeps the row', async () => {
  const link='[{"type":"symbol","file_path":"a.js","qualified_name":"p.a"}]';
  const rows=[{note_id:'num',title:42,links_json:link},{note_id:'list',title:['x'],links_json:link},{note_id:'nul',title:null,links_json:link}];
  const result=await scanLinkedAuthoredNotes({run:async()=>rows},{user_id:'u',repo_name:'p'},
    {candidates:[{file_path:'a.js',qualified_name:'p.a'}],collisionIdentities:[]});
  assert.deepEqual(result.items.map((x)=>[x.id,x.title]),[['note:list','Untitled'],['note:nul','Untitled'],['note:num','Untitled']]);
  assert.deepEqual(result.reasons,[]); assert.equal(result.status,'complete');
});

test('linked note scan skips rows with non-string IDs or non-string link JSON and flags them', async () => {
  const link='[{"type":"symbol","file_path":"a.js","qualified_name":"p.a"}]';
  for (const bad of [{note_id:null,title:'t',links_json:link,bad_id:true},{note_id:7,title:'t',links_json:link,bad_id:true},
    {note_id:'obj',title:'t',links_json:5,bad_links_type:true},{note_id:'arr',title:'t',links_json:['x'],bad_links_type:true}]) {
    const result=await scanLinkedAuthoredNotes({run:async()=>[bad]},{user_id:'u',repo_name:'p'},
      {candidates:[{file_path:'a.js',qualified_name:'p.a'}],collisionIdentities:[]});
    assert.deepEqual(result.items,[]); assert.deepEqual(result.reasons,['note_rows_skipped']); assert.equal(result.status,'incomplete');
  }
});

test('linked note scan treats missing or empty links_json as an empty list', async () => {
  const rows=[{note_id:'m',title:'t',links_json:null},{note_id:'e',title:'t',links_json:''}];
  const result=await scanLinkedAuthoredNotes({run:async()=>rows},{user_id:'u',repo_name:'p'},
    {candidates:[{file_path:'a.js',qualified_name:'p.a'}],collisionIdentities:[]});
  assert.deepEqual(result,{status:'complete',reasons:[],items:[],omitted:0});
});

test('linked note scan skips an over-limit note ID that the query returned as null', async () => {
  const link='[{"type":"symbol","file_path":"a.js","qualified_name":"p.a"}]';
  const rows=[{note_id:null,title:'t',links_json:link,bad_id:true,scan_more:false},{note_id:'ok',title:'t',links_json:link}];
  const result=await scanLinkedAuthoredNotes({run:async()=>rows},{user_id:'u',repo_name:'p'},
    {candidates:[{file_path:'a.js',qualified_name:'p.a'}],collisionIdentities:[]});
  assert.deepEqual(result.items.map((x)=>x.id),['note:ok']); assert.deepEqual(result.reasons,['note_rows_skipped']);
});

test('linked note scan reports malformed rows, query failures and UTF-16 ID bounds', async () => {
  const candidate={file_path:'a.js',qualified_name:'p.a'};
  const link='[{"type":"symbol","file_path":"a.js","qualified_name":"p.a"}]';
  const rows=[{note_id:'x'.repeat(496),title:'ok',links_json:link,scan_more:true}, {note_id:'n',title:'ok',links_json:'nope',scan_more:true},
    {note_id:'valid',title:'ok',links_json:link,scan_more:true}];
  const result=await scanLinkedAuthoredNotes({run:async()=>rows},{user_id:'u',repo_name:'p'},{candidates:[candidate],collisionIdentities:[]});
  assert.equal(result.status,'incomplete'); assert.ok(result.reasons.includes('note_scan_capped'));
  assert.ok(result.reasons.includes('note_rows_skipped')); assert.deepEqual(result.items.map(x=>x.id),['note:valid']);
  const failed=await scanLinkedAuthoredNotes({run:async()=>{throw Error('offline');}},{user_id:'u',repo_name:'p'},
    {candidates:[candidate],collisionIdentities:[]});
  assert.equal(failed.status,'unavailable'); assert.deepEqual(failed.reasons,['note_read_failed']);
});

test('collision identities cover descendants and unobserved line suffixes', async () => {
  const links = [
    { type:'symbol', file_path:'src/a.js', qualified_name:'p.src.a.Parent~999.child' },
    { type:'symbol', file_path:'src/a.js', qualified_name:'p.src.a.Parent.child.grandchild' },
    { type:'symbol', file_path:'src/a.js', qualified_name:'p.src.a.Other' },
  ];
  const result=await scanLinkedAuthoredNotes({run:async()=>[{note_id:'n',title:'t',links_json:JSON.stringify(links)}]},
    {user_id:'u',repo_name:'p'},{candidates:links.map((x)=>({file_path:x.file_path,qualified_name:x.qualified_name,change:'changed'})),
      collisionIdentities:[{file_path:'src/a.js',name_path:['p','src','a','Parent']} ]});
  assert.deepEqual(result.reasons,['files_not_compared']);
  assert.deepEqual(result.items[0].matches.map((x)=>x.qualified_name),['p.src.a.Other']);
});
