import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { locate } from '../../src/locate.js';
import { renderLocate } from '../../src/compact.js';

const def = { name: 'pick', qualified_name: 'p.pick', file_path: 'main.js', start_line: 1, end_line: 2, source: 'stored' };
function fixture({ root, defs = [def], edges = [], count = defs.length, error } = {}) {
  let refreshed = false;
  const ctx = { tenant: { user_id: 'u' }, store: { get: () => ({ 'u/p': { root } }) }, db: {
    async run(cy, args) {
      assert.ok(refreshed);
      if (cy.includes('AuthoredNote')) return [];
      assert.equal(args.u, 'u'); assert.equal(args.r, 'p');
      if (cy.includes('CALL_REFERENCE')) return edges;
      if (cy.includes('n.source AS source')) return [{ source: defs.find(n => n.qualified_name === args.q)?.source }];
      if (cy.includes('count(')) return [{ count }];
      assert.match(cy, /CodeNode/);
      const field = cy.includes('qualified_name:$q') ? 'qualified_name' : 'name';
      const documentFiltered = /coalesce\(n\.document_only,false\)=false/.test(cy);
      return defs.filter(n => n[field] === args.q && (!documentFiltered || !n.document_only)).map(n => ({ n }));
    },
  } };
  return async (symbol, include_tests = false) => renderLocate(await locate(ctx, { project: 'p', symbol, include_tests }, async () => {
    refreshed = true;
    if (error) throw error;
    return { reason: 'push_only' };
  }));
}
const edge = (file_path, name, lines, ambiguous = false) => ({
  file_path, name, qualified_name: file_path + '.' + name, lines, ambiguous, start_line: 4,
});

test('disk code, merged call lines, uncertain file caller and hidden tests', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'locate-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'main.js'), 'function pick() {\n}\n');
  await fs.writeFile(path.join(root, 'a.js'), '  pick();  \n');
  const run = fixture({ root, edges: [edge('a.js', 'use', [3, 1], true), edge('a.js', 'use', [2]),
    { ...edge('b.js', 'other', null, true), is_file: true }, edge('tests/x.js', 'check', null)] });
  assert.equal(await run('pick'), 'main.js:1-2 p.pick\nfunction pick() {\n}\ncallers 2 (+1 in tests)\na.js:1,2,3 use: pick(); [evidence: ambiguous,extracted; call trust: untrusted]\nb.js:4 b.js? [evidence: ambiguous; call trust: untrusted]\nnote backlinks 0');
  assert.match(await run('p.pick', true), /callers 3\n[\s\S]*tests\/x.js:4 check \[evidence: extracted; call trust: untrusted\]\nnote backlinks 0$/);
});

test('reports each cut and counts all callers and same-name definitions', async () => {
  const run = fixture({ defs: [{ ...def, source: Array(124).fill('x').join('\n') }], count: 4,
    edges: Array.from({ length: 12 }, (_, i) => ({ ...edge('a.js', 'use' + i, []), line: i + 1 })) });
  const reply = await run('p.pick');
  assert.equal(reply.split('\n').filter(line => line === 'x').length, 120);
  assert.match(reply, /# .*4 .*lines/);
  assert.match(reply, /callers 12\na.js:1 use0/);
  assert.match(reply, /# \+2 more callers/);
  assert.match(reply, /# callers may be incomplete: 4 definitions share this name; check search_code/);
});

test('ambiguous simple name lists ten bounded single-line signatures', async () => {
  const defs = Array.from({ length: 12 }, (_, i) => ({ ...def, qualified_name: 'p' + i, signature: 'function\npick' }));
  const lines = (await fixture({ defs })('pick')).split('\n');
  assert.match(lines[0], /^p0\s+main.js:1 function pick$/);
  assert.equal(lines.length, 11); assert.equal(lines.at(-1), '# +2 more matches');
});

test('no match uses literal disk suggestions and handles a missing root', async t => {
  assert.equal(await fixture({ defs: [] })('a.b'), '# no match');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'locate-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'refs.js'), 'axb\n' + 'a.b\n'.repeat(6));
  const reply = await fixture({ defs: [], root })('a.b');
  assert.equal(await fixture({ defs: [], root })('a.b\naxb'), '# no match');
  assert.match(reply, /^# no match\nrefs.js:2: a.b/);
  assert.equal(reply.split('\n').filter(s => s.startsWith('refs.js:')).length, 5);
  assert.match(reply.split('\n').at(-1), /more/);
});

test('refresh failure keeps stored code and emits a bounded single-line reason', async () => {
  const run = fixture({ error: new Error('offline\n' + 'x'.repeat(300)), defs: [{ ...def, source: 'z'.repeat(8192) }] });
  const [note, location, , cut] = (await run('pick')).split('\n');
  assert.match(note, /^# index not refreshed: offline/); assert.ok(note.length <= 200);
  assert.equal(location, 'main.js:1-2 p.pick'); assert.equal(cut, '# stored copy cut at 8192 characters');
});

test('outside paths use stored code and omit caller text', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'locate-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'repo');
  await fs.mkdir(root);
  await fs.writeFile(path.join(dir, 'outside.js'), 'private');
  const file_path = '../outside.js';
  const run = fixture({ root, defs: [{ ...def, file_path }], edges: [edge(file_path, 'use', [1])] });
  assert.equal(await run('pick'), '../outside.js:1-2 p.pick\nstored\ncallers 1\n../outside.js:1 use [evidence: extracted; call trust: untrusted]\nnote backlinks 0');
});

test('locate excludes document-only PDF pages before disk or stored-source reads', async () => {
  const page = { ...def, name: 'page 1', qualified_name: 'p.__synaptree_document.pdf.abcd.page.1',
    file_path: 'manual.pdf', document_only: true, document_format: 'pdf' };
  assert.equal(await fixture({ defs: [page] })('page 1'), '# no match');
});

test('inferred references are labeled separately and do not count as definite callers', async () => {
  const run = fixture({ edges: [{ ...edge('regex.js', 'test', [2]), edge_type:'CALL_REFERENCE', inferred:false }] });
  const reply = await run('pick');
  assert.match(reply, /callers 0/);
  assert.match(reply, /inferred candidates 1/);
  assert.match(reply, /regex\.js:2 test\?/);
});

test('locate returns bounded authored-note backlinks for an exact symbol only', async () => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'locate-notes-'));
  try {
    const ctx={tenant:{user_id:'u'},store:{get:()=>({'u/p':{root}})},db:{async run(cy,args){
      if (cy.includes('AuthoredNote')) {
        assert.equal(args.u,'u');assert.equal(args.p,'p');
        return [{note_id:'note-a',scan_more:false,oversized:false,links_json:'[{"file_path":"main.js","qualified_name":"p.pick","type":"symbol"}]'}];
      }
      if (cy.includes('CALL_REFERENCE')) return [];
      if (cy.includes('count(')) return [{count:1}];
      if (cy.includes('n.source AS source')) return [{source:'function pick() {}'}];
      return [{n:{qualified_name:'p.pick',name:'pick',file_path:'main.js',start_line:1,end_line:1,signature:'function pick()'}}];
    }}};
    const result=await locate(ctx,{project:'p',symbol:'pick'},async()=>({}));
    assert.deepEqual(result.note_backlinks,{items:[{id:'note-a'}],has_more:false,partial:false});
    const rendered=renderLocate(result);assert.match(rendered,/note backlinks 1\nnote:note-a/);
  } finally { await fs.rm(root,{recursive:true,force:true}); }
});
