import test from 'node:test';
import assert from 'node:assert/strict';
import { runTool } from '../../src/mcp.js';
import { REFS_VERSION, RELINK_TYPES } from '../../src/constants.js';
import { indexFiles, indexRepository, sha256 } from '../../src/indexer.js';

// In-memory stand-in for Db: records writes so incremental behaviour can be asserted without Neo4j.
const fakeDb = () => {
  const files = new Map();
  const edges = [];
  let written = 0, linked = 0;
  const detach = (rel) => {
    const gone = new Set(files.get(rel)?.nodes.filter((n) => n.file_path === rel).map((n) => n.qualified_name));
    for (let i = edges.length - 1; i >= 0; i--) if (gone.has(edges[i].from) || gone.has(edges[i].to)) edges.splice(i, 1);
    files.delete(rel);
  };
  const fileRows = () => [...files.values()].flatMap((f) => f.nodes.filter((n) => n.label === 'File'));
  const current = (f) => JSON.parse(f.refs ?? '{}').v === REFS_VERSION;
  return {
    files, edges,
    async observeCalls(t, rows) {
      for (const {from, to} of rows) {
        if (!edges.some((e) => e.type === 'CALLS' && e.from === from && e.to === to)) edges.push({type:'CALLS', from, to, observed:true});
      }
    },
    fileHashes: async () => new Map([...files].map(([p, v]) => [p, v.hash])),
    staleRefs: async () => new Set(fileRows().filter((f) => !current(f)).map((f) => f.file_path)),
    replaceFile: async (t, rel, nodes, structural = []) => {
      detach(rel); written++;
      files.set(rel, { hash: nodes.find((n) => n.label === 'File').sha256, nodes });
      edges.push(...structural);
    },
    deleteFile: async (t, rel) => { detach(rel); written++; },
    nameIndex: async () => [...files.values()].flatMap((f) => f.nodes).filter((n) => !['File', 'Folder', 'Project'].includes(n.label)),
    async relink(t, build) {
      if (written === linked) return null;
      const rows = fileRows(), paths = new Set(rows.filter(current).map((n) => n.file_path));
      const owners = new Set([...files.values()].flatMap((f) => f.nodes.filter((n) => paths.has(n.file_path)).map((n) => n.qualified_name)));
      const fresh = build(rows, await this.nameIndex());
      for (let i = edges.length - 1; i >= 0; i--) {
        const e = edges[i];
        if (!owners.has(e.from) || !RELINK_TYPES.includes(e.type)) continue;
        if (e.observed) { delete e.line; delete e.lines; delete e.ambiguous; } else edges.splice(i, 1);
      }
      for (const e of fresh) {
        const old = edges.find((x) => x.from === e.from && x.to === e.to && x.type === e.type);
        if (old) Object.assign(old, e); else edges.push(e);
      }
      linked = written;
      return fresh.length;
    },
  };
};
const T = { user_id: 'u', repo_name: 'proj' };

test('indexes new files, links calls across files, skips unchanged on re-run', async () => {
  const db = fakeDb();
  const src = [
    { rel: 'a.js', source: 'import { b } from "./b.js";\nexport function a() { b(); }\n' },
    { rel: 'b.js', source: 'export function b() {}\n' },
  ];
  const first = await indexFiles(db, T, 'proj', src);
  assert.equal(first.indexed, 2);
  assert.ok(db.edges.some((e) => e.type === 'CALLS' && e.to === 'proj.b.b'));
  assert.ok(db.edges.some((e) => e.type === 'IMPORTS' && e.to === 'proj.b.js'));

  const again = await indexFiles(db, T, 'proj', src);
  assert.equal(again.indexed, 0);
  assert.equal(again.skipped, 2);

  const changed = await indexFiles(db, T, 'proj', [{ rel: 'b.js', source: 'export function b() { return 1; }\n' }]);
  assert.equal(changed.indexed, 1);
});

test('indexes Zig grammar fixtures with imports, nested methods, ranges, and call lines', async () => {
  const db = fakeDb();
  const root = path.resolve('tests/fixtures/language-coverage/zig');
  const result = await indexRepository(db, T, 'proj', root);
  assert.equal(result.indexed, 2);

  const main = db.files.get('main.zig').nodes;
  const widget = main.find((n) => n.name === 'Widget');
  const run = main.find((n) => n.name === 'run');
  const start = main.find((n) => n.name === 'start');
  const entry = main.find((n) => n.name === 'main');
  assert.ok(widget && run && start && entry);
  assert.equal(main.some((n) => n.name === 'helper_mod'), false);
  assert.equal(widget.label, 'Class');
  assert.equal(widget.start_line, 2);
  assert.equal(widget.end_line, 7);
  assert.equal(run.label, 'Method');
  assert.equal(run.start_line, 3);
  assert.equal(run.end_line, 5);
  assert.equal(db.edges.some((e) => e.type === 'IMPORTS' && e.from === 'proj.main.zig' && e.to === 'proj.helper.zig'), true);
  assert.ok(db.edges.some((e) => e.type === 'CALLS' && e.from === run.qualified_name && e.to === start.qualified_name && e.line === 4));
  assert.ok(db.edges.some((e) => e.type === 'CALLS' && e.from === entry.qualified_name && e.to === 'proj.helper.helper' && e.line === 9));
});

test('indexes Objective-C grammar fixtures with imports, implementation methods, ranges, and message call lines', async () => {
  const db = fakeDb();
  const root = path.resolve('tests/fixtures/language-coverage/objective-c');
  const result = await indexRepository(db, T, 'proj', root);
  assert.equal(result.indexed, 2);

  const main = db.files.get('main.m').nodes;
  const widget = main.find((n) => n.name === 'Widget');
  const run = main.find((n) => n.name === 'run');
  const start = main.find((n) => n.name === 'start');
  assert.ok(widget && run && start);
  assert.equal(widget.label, 'Class');
  assert.equal(widget.start_line, 2);
  assert.equal(widget.end_line, 5);
  assert.equal(run.label, 'Method');
  assert.equal(run.start_line, 3);
  assert.equal(run.end_line, 3);
  assert.ok(db.edges.some((e) => e.type === 'IMPORTS' && e.from === 'proj.main.m' && e.to === 'proj.Helper.m'));
  assert.ok(db.edges.some((e) => e.type === 'CALLS' && e.from === run.qualified_name && e.to === start.qualified_name && e.line === 3));
});

test('v2 receiver proof keeps only the composition-root Llm call trusted', async () => {
  const db = fakeDb();
  const files = [
    { rel: 'src/cli.js', source: "async function boot(){ const [, { Llm }] = await Promise.all([import('./db.js'), import('./llm.js')]); const store = new Store(); const llm = new Llm(store); return { llm }; } if (stdio) { const ctx = await boot(); } else { const { createApp } = await import('./server.js'); const ctx = await boot(); createApp(ctx); }" },
    { rel: 'src/server.js', source: "export function createApp(ctx) { const re = /x/; re.test('x'); /x/.test('x'); make().test(); return ctx.llm.test(); }" },
    { rel: 'src/llm.js', source: 'export class Llm { test() {} }' },
  ];
  await indexFiles(db, T, 'proj', files);
  const calls = db.edges.filter((e) => e.type === 'CALLS' && e.to.endsWith('.test'));
  const candidates = db.edges.filter((e) => e.type === 'CALL_REFERENCE' && e.to.endsWith('.test'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, 'proj.src.llm.Llm.test');
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].inferred, true);
  assert.ok(!db.edges.some((e) => e.type === 'CALLS' && e.to === 'proj.src.llm.Llm.test' && e.from !== calls[0].from));
});

test('ready v2 no-op indexing keeps the project revision stable', async () => {
  const db = fakeDb(); let ready = false, revision = 0, begins = 0, finishes = 0;
  db.beginIndexBuild = async () => { begins++; ready = false; revision++; return `writer-${begins}`; };
  db.finishIndexBuild = async () => { finishes++; ready = true; revision++; };
  db.failIndexBuild = async () => { ready = false; };
  db.indexReadState = async () => { if (!ready) throw Object.assign(new Error('index_rebuild_required'), { code:'index_rebuild_required' }); return {revision}; };
  const files = [{ rel:'src/a.js', source:'export function a() {}' }];
  await indexFiles(db, T, 'proj', files);
  const before = { revision, begins, finishes };
  await indexFiles(db, T, 'proj', files);
  assert.deepEqual({revision,begins,finishes}, before);
});

test('any file write failure leaves readiness failed instead of publishing', async () => {
  const db = fakeDb(); let ready = false, published = 0, failed = 0;
  const replace = db.replaceFile;
  db.beginIndexBuild = async () => { ready = false; return 'writer'; };
  db.finishIndexBuild = async () => { published++; ready = true; };
  db.failIndexBuild = async () => { failed++; ready = false; };
  db.replaceFile = async (...args) => { if (args[1] === 'src/server.js') throw new Error('simulated write failure'); return replace(...args); };
  const stats = await indexFiles(db, T, 'proj', [
    {rel:'src/server.js',source:'export function createApp(ctx) {}'},
    {rel:'src/llm.js',source:'export class Llm { test() {} }'},
  ]);
  assert.equal(stats.failed, 1);
  assert.equal(published, 0);
  assert.equal(failed, 1);
  assert.equal(ready, false);
});

test('sha256 is stable', () => { assert.equal(sha256('x'), sha256('x')); });

// --- ignore list, worktrees and pruning ---------------------------------------------------------
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { walk } from '../../src/indexer.js';

const pruningDb = () => {
  const db = fakeDb();
  db.folders = new Set();
  const base = db.replaceFile;
  db.replaceFile = async (t, rel, nodes) => { await base(t, rel, nodes); for (const n of nodes) if (n.label === 'Folder') db.folders.add(n.qualified_name); };
  db.pruneFolders = async (t, keep) => { for (const q of [...db.folders]) if (!keep.has(q)) db.folders.delete(q); };
  db.deleteByPrefix = async (t, prefix) => {
    for (const [p] of [...db.files]) if (p === prefix || p.startsWith(prefix + '/')) db.files.delete(p);
    for (const q of [...db.folders]) if (q.startsWith(`proj.${prefix.replace(/\//g, '.')}`)) db.folders.delete(q);
  };
  return db;
};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'idx-'));
const put = (root, rel, body) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); };

for (const [method, blocked] of [['readdir', 'sub'], ['readFile', 'sub/b.js'], ['stat', 'sub/b.js']]) {
  test(`failed ${method} preserves the index and still refreshes readable files`, async (t) => {
    const root = tmp(), db = pruningDb();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    put(root, 'sub/b.js', 'export const b = 1;');
    put(root, 'a.js', 'export const a = 1;');
    await indexRepository(db, T, 'proj', root);
    put(root, 'a.js', 'export const a = 2;');
    const original = fsp[method];
    t.mock.method(fsp, method, async (file, ...args) => {
      if (file === path.join(root, blocked)) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return original(file, ...args);
    });
    const prune = t.mock.method(db, 'pruneFolders'), del = t.mock.method(db, 'deleteFile');
    const stats = await indexRepository(db, T, 'proj', root);
    assert.equal(stats.removed, 0);
    assert.ok(stats.not_removed.includes(blocked));
    assert.equal(stats.indexed, 1);
    assert.equal(db.files.get('a.js').hash, sha256('export const a = 2;'));
    assert.ok(db.files.has('sub/b.js') && db.folders.has('proj.sub'));
    assert.equal(prune.mock.callCount(), 0);
    assert.equal(del.mock.callCount(), 0);
  });
}

test('an empty walk preserves a non-empty index', async (t) => {
  const root = tmp(), db = pruningDb();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.ok(!('not_removed' in await indexRepository(db, T, 'proj', root)));
  db.files.set('old.js', { hash: 'old', nodes: [] });
  const stats = await indexRepository(db, T, 'proj', root);
  assert.equal(stats.removed, 0);
  assert.match(stats.not_removed, /no files.*1/);
  assert.ok(db.files.has('old.js'));
});

test('(a) .claude/worktrees and nested worktrees yield no nodes', async () => {
  const root = tmp();
  put(root, 'src/a.js', 'export function a() {}\n');
  put(root, '.claude/worktrees/x1/src/a.js', 'export function a() {}\n');
  put(root, 'other/wt/.git', 'gitdir: /somewhere\n');
  put(root, 'other/wt/b.js', 'export function b() {}\n');
  const db = pruningDb();
  // Simulate stale data from an earlier run that did index the worktree.
  db.files.set('.claude/worktrees/x1/old.js', { hash: 'h', nodes: [] });
  db.folders.add('proj..claude.worktrees');
  const r = await indexRepository(db, T, 'proj', root, { ignore: ['node_modules', '.claude/worktrees', '.git'] });
  assert.deepEqual([...db.files.keys()].sort(), ['src/a.js']);
  assert.ok(![...db.folders].some((q) => q.includes('worktrees') || q.includes('other')));
  assert.ok(r.removed >= 1);
  const seen = []; for await (const f of walk(root)) seen.push(path.relative(root, f).split(path.sep).join('/'));
  assert.deepEqual(seen.sort(), ['src/a.js']);
});

test('(b) renamed file: old qualified_name gone, new present, orphan folder pruned', async () => {
  const root = tmp();
  put(root, 'gateway/compose.js', 'export function compose() {}\n');
  const db = pruningDb();
  await indexRepository(db, T, 'proj', root);
  assert.ok(db.files.has('gateway/compose.js'));
  assert.ok(db.folders.has('proj.gateway'));
  fs.mkdirSync(path.join(root, 'router'));
  fs.renameSync(path.join(root, 'gateway/compose.js'), path.join(root, 'router/compose.js'));
  fs.rmdirSync(path.join(root, 'gateway'));
  const stats = await indexRepository(db, T, 'proj', root);
  assert.equal(stats.removed, 1);
  assert.ok(!('not_removed' in stats));
  assert.ok(!db.files.has('gateway/compose.js'));
  assert.ok(db.files.has('router/compose.js'));
  assert.ok(!db.folders.has('proj.gateway'));
  assert.ok(db.folders.has('proj.router'));
});

test('gitignored files are skipped and stale indexed nodes are purged', async (t) => {
  const { execFileSync } = await import('node:child_process');
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { return t.skip('git not on PATH'); }
  const root = tmp(); const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=t@e', ...args], { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  put(root, '.gitignore', 'data/*\n!data/keep.js\ntracked.js\n');
  put(root, 'data/store.json', '{"x":1}'); put(root, 'data/keep.js', 'export function keep() {}');
  put(root, 'tracked.js', 'export function tracked() {}');
  git('add', '.gitignore', 'data/keep.js'); git('add', '-f', 'tracked.js');
  put(root, 'nested/.gitignore', 'secret.js\n'); fs.mkdirSync(path.join(root, 'nested'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: path.join(root, 'nested'), stdio: 'ignore' });
  put(root, 'nested/secret.js', 'export function secret() {}'); put(root, 'nested/ok.js', 'export function ok() {}');
  const db = pruningDb(); db.files.set('data/store.json', { hash: 'old', nodes: [] });
  const stats = await indexRepository(db, T, 'proj', root);
  assert.ok(!db.files.has('data/store.json'), JSON.stringify({ files: [...db.files.keys()], stats })); assert.ok(db.files.has('data/keep.js'));
  assert.ok(!db.files.has('nested/secret.js')); assert.ok(db.files.has('nested/ok.js')); assert.ok(stats.removed >= 1);
});

test('an indexed root ignored by its parent repository is still walked', async (t) => {
  const { execFileSync } = await import('node:child_process');
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { return t.skip('git not on PATH'); }
  const parent = tmp(); execFileSync('git', ['init', '-q'], { cwd: parent, stdio: 'ignore' });
  put(parent, '.gitignore', 'child/\n'); const root = path.join(parent, 'child'); put(root, 'a.js', 'export function a() {}');
  const got = []; for await (const f of walk(root)) got.push(path.basename(f));
  assert.deepEqual(got, ['a.js']);
});

const push = (db, files, opts) => indexFiles(db, T, 'proj', files, opts);
const def = (rel, name) => ({ rel, source: 'export function ' + name + '() {}' });
const caller = { rel: 'src/c.js', source: 'import "./a";\nfunction caller(){\nf();\ng();\n}' };
const staticEdges = (db) => db.edges.filter((e) => ['CALLS','USAGE','IMPORTS'].includes(e.type)).sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

test('incremental calls and nested imports match full rebuilds through additions and deletions', async () => {
  const db = fakeDb(), a = def('src/a.js', 'f'), b = def('src/b.js','g');
  const check = async (files) => {
    const full = fakeDb(); await push(full, files, { force: true });
    assert.deepEqual(staticEdges(db), staticEdges(full));
  };
  await push(db, [caller, a]);
  await push(db, [b, { ...a, source: a.source + ' ' }]);
  await check([a,b,caller]);
  assert.deepEqual(staticEdges(db).map((e) => e.to).sort(), ['proj.src.a.f','proj.src.a.js','proj.src.b.g']);
  const renamed = def(b.rel,'h'); await push(db,[renamed]); await check([a,renamed,caller]);
  const { applyChanges } = await import('../../src/indexer.js');
  await applyChanges(db,T,'proj',[],[a.rel]); await check([renamed,caller]);
});

test('failed relink retries on identical content, clean run does no writes', async () => {
  const db = fakeDb(), original = db.relink;
  db.relink = async () => { throw Error('interrupted'); };
  const files = [caller, def('src/a.js','f')];
  await assert.rejects(push(db,files), /interrupted/);
  db.relink = original;
  assert.equal((await push(db,files)).links, 2);
  assert.deepEqual(await push(db,files), { indexed:0, skipped:2, failed:0, errors:[] });
});

test('old refs retain outgoing edges until the file is supplied', async () => {
  const db = fakeDb(), a = def('src/a.js','f');
  await push(db,[caller,a]);
  const file = db.files.get(caller.rel).nodes.find((n) => n.label === 'File');
  delete file.refs;
  await push(db,[def('z.js','f')]);
  assert.ok(db.edges.some((e) => e.type === 'CALLS'));
  assert.equal((await push(db,[caller])).indexed,1);
  assert.equal(db.edges.filter((e) => e.type === 'USAGE').length,2);
});

test('observed edge remains after relink, obsolete static lines are cleared', async () => {
  const db = fakeDb();
  const a = def('src/a.js','f'), b = def('src/b.js','g'), other = def('other.js','g');
  await push(db,[caller,a,b,other]);
  const existing = db.edges.find((e) => e.type === 'CALLS');
  const observed = {from:existing.from, to:'proj.src.b.g'};
  await runTool({db,tenant:T},'ingest_traces',{project:'proj',edges:[existing,observed]});
  assert.equal(existing.observed,undefined); assert.deepEqual(existing.lines,[3]);
  const edge = db.edges.find((e) => e.observed);
  assert.equal((await push(db,[])).links,undefined);
  const { applyChanges } = await import('../../src/indexer.js');
  await applyChanges(db,T,'proj',[],[other.rel]);
  assert.ok(db.edges.includes(edge)); assert.deepEqual(edge.lines,[4]);
  await push(db,[other]);
  assert.ok(db.edges.includes(edge)); assert.equal(edge.observed,true);
  assert.equal(edge.line,undefined); assert.equal(edge.lines,undefined);
});

test('same-name candidates and call lines are independent of insertion order', async () => {
  const files = ['d','b','c','a'].map((x) => def(x+'.js','f'));
  const c = { rel:'caller.js', source:'function caller(){\n'+'f();\n'.repeat(7)+'}' };
  const db = fakeDb(), full = fakeDb();
  await push(db,[c,...files.slice(0,3)]); await push(db,files.slice(3));
  await push(full,[...files].reverse().concat(c),{force:true});
  assert.deepEqual(staticEdges(db),staticEdges(full));
  assert.deepEqual(staticEdges(db).map((e) => e.to),['proj.a.f','proj.b.f','proj.c.f']);
  for (const e of staticEdges(db)) { assert.equal(e.line,2); assert.deepEqual(e.lines,[2,3,4,5,6]); }
});

test('project runs serialize file writes through relink', async () => {
  const db = fakeDb(), order = [], replace = db.replaceFile, relink = db.relink;
  db.replaceFile = async (...args) => { order.push(args[1]); await new Promise((r) => setImmediate(r)); return replace(...args); };
  db.relink = async (...args) => { order.push('link'); return relink.call(db,...args); };
  await Promise.all([push(db,[def('a.js','a')]),push(db,[def('b.js','b')])]);
  assert.deepEqual(order,['a.js','link','b.js','link']);
});

test('an older disk walk finishes before a queued push', async (t) => {
  const root = tmp(), db = fakeDb(), rel = 'a.js', disk = def(rel,'old'), newer = def(rel,'newer');
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  put(root,rel,disk.source);
  const read = fsp.readFile;
  let entered, resume;
  const paused = new Promise((r) => { entered = r; }), gate = new Promise((r) => { resume = r; });
  t.mock.method(fsp,'readFile',async (file,...args) => {
    const data = await read(file,...args);
    if (file === path.join(root,rel)) { entered(); await gate; }
    return data;
  });
  const walk = indexRepository(db,T,'proj',root);
  await paused;
  const pending = push(db,[newer]); resume();
  await Promise.all([walk,pending]);
  assert.equal(db.files.get(rel).hash,sha256(newer.source));
});

test('exact refs survive storage and choose the first three qualified names', async () => {
  const db = fakeDb(), files = ['d','c','b','a'].map((n) => def(n+'.js','f'));
  const doc = {rel:'notes.md',ast:{refs:[{name:'f',exact:true,from:-1,line:4}]}};
  await push(db,[doc,...files]);
  const node = db.files.get(doc.rel).nodes.find((n) => n.label === 'File'), raw = node.refs;
  node.refs = JSON.stringify({ ...JSON.parse(raw), v: REFS_VERSION - 1 });
  assert.equal((await push(db,[doc])).indexed,1);
  assert.deepEqual(JSON.parse(raw).pending,[{...doc.ast.refs[0],filePath:doc.rel,fromQn:'proj.notes.md'}]);
  assert.deepEqual(staticEdges(db).map((e) => e.to),['proj.a.f','proj.b.f','proj.c.f']);
});
