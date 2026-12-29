import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { runTool } from '../../src/mcp.js';
import { REFS_VERSION, RELINK_TYPES } from '../../src/constants.js';
import { documentResourceRoot, indexFiles, indexRepository, sha256, walk } from '../../src/indexer.js';
import { textPdf } from '../helpers/pdf-fixture.js';
import { LANGS } from '../../src/langs.js';
import { parserFor } from '../../src/parser.js';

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

test('loads the vendored Dart grammar (ABI 13-14) and parses a Dart file', async () => {
  const parser = await parserFor(LANGS.dart);
  assert.ok(parser, 'vendored dart grammar loads');
  const tree = parser.parse(fs.readFileSync(path.resolve('tests/fixtures/language-coverage/dart/main.dart'), 'utf8'));
  assert.equal(tree.rootNode.type, 'program');
  assert.equal(tree.rootNode.hasError, false);
  parser.delete();
});

test('indexes Dart grammar fixtures with classes, methods, functions and ranges', async () => {
  const db = fakeDb();
  const root = path.resolve('tests/fixtures/language-coverage/dart');
  const result = await indexRepository(db, T, 'proj', root);
  assert.equal(result.indexed, 2);

  const main = db.files.get('main.dart').nodes;
  const widget = main.find((n) => n.name === 'Widget');
  const run = main.find((n) => n.name === 'run');
  const start = main.find((n) => n.name === 'start');
  const entry = main.find((n) => n.name === 'main');
  assert.ok(widget && run && start && entry);
  assert.equal(widget.label, 'Class');
  assert.equal(widget.start_line, 3);
  assert.equal(widget.end_line, 8);
  assert.equal(run.label, 'Method');
  assert.equal(run.start_line, 4);
  assert.equal(run.end_line, 6);
  assert.equal(start.label, 'Method');
  assert.equal(entry.label, 'Function');
  assert.equal(entry.start_line, 10);
  assert.equal(entry.end_line, 12);
});

test('links Dart imports and calls to the expected endpoints and call lines', async () => {
  const db = fakeDb();
  const root = path.resolve('tests/fixtures/language-coverage/dart');
  await indexRepository(db, T, 'proj', root);

  const main = db.files.get('main.dart').nodes;
  const run = main.find((n) => n.name === 'run');
  const start = main.find((n) => n.name === 'start');
  const entry = main.find((n) => n.name === 'main');
  const helper = db.files.get('helper.dart').nodes.find((n) => n.name === 'helper');
  assert.ok(db.edges.some((e) => e.type === 'IMPORTS' && e.from === 'proj.main.dart' && e.to === 'proj.helper.dart'));
  assert.ok(db.edges.some((e) => e.type === 'CALLS' && e.from === run.qualified_name && e.to === start.qualified_name && e.line === 5));
  assert.ok(db.edges.some((e) => e.type === 'CALLS' && e.from === entry.qualified_name && e.to === helper.qualified_name && e.line === 11));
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

test('indexRepository indexes PDF pages beside a same-stem Markdown file and deterministic rejects replace old pages', async (t) => {
  const root = tmp(), db = fakeDb();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  db.documentVersions = async () => new Map([...db.files].flatMap(([rel, row]) => {
    const file = row.nodes.find((node) => node.label === 'File');
    return file?.document_extraction_version ? [[rel, file.document_extraction_version]] : [];
  }));
  put(root, 'manual.md', '# Manual\nmarkdownneedle');
  put(root, 'manual.pdf', textPdf(['pdfneedle one', 'pdfneedle two']));
  const textOnly = [];
  for await (const file of walk(root)) textOnly.push(path.basename(file));
  assert.deepEqual(textOnly, ['manual.md']);
  const withPdf = [];
  for await (const file of walk(root, undefined, undefined, { includePdf: true })) withPdf.push(path.basename(file));
  assert.deepEqual(withPdf.sort(), ['manual.md', 'manual.pdf']);
  const result = await indexRepository(db, T, 'proj', root);
  assert.equal(result.indexed, 2);
  assert.equal(result.documents_skipped, 0);
  const pdfNodes = db.files.get('manual.pdf').nodes;
  assert.equal(db.files.get('manual.pdf').hash, sha256(textPdf(['pdfneedle one', 'pdfneedle two'])));
  assert.equal(pdfNodes.find((node) => node.label === 'File').document_status, 'indexed');
  assert.deepEqual(pdfNodes.filter((node) => node.page).map((node) => node.qualified_name), [
    `${documentResourceRoot('proj', 'manual.pdf', 'pdf')}.page.1`,
    `${documentResourceRoot('proj', 'manual.pdf', 'pdf')}.page.2`,
  ]);
  assert.equal(pdfNodes.find((node) => node.label === 'File').document_only, true);
  assert.ok(pdfNodes.filter((node) => node.page).every((node) => node.document_only && node.document_scope));

  put(root, 'manual.pdf', Buffer.from('not a PDF'));
  const rejected = await indexRepository(db, T, 'proj', root);
  assert.equal(rejected.documents_skipped, 1);
  assert.deepEqual(rejected.documents_skipped_by_reason, { invalid_pdf: 1 });
  assert.equal(db.files.get('manual.pdf').nodes.filter((node) => node.page).length, 0);
  assert.equal(db.files.get('manual.pdf').nodes.find((node) => node.label === 'File').document_status, 'skipped');
  assert.ok(db.files.has('manual.md'));
  put(root, 'manual.pdf', textPdf(['valid again']));
  const restored = await indexRepository(db, T, 'proj', root);
  assert.equal(restored.documents_skipped, 0);
  assert.equal(db.files.get('manual.pdf').nodes.find((node) => node.label === 'File').document_status, 'indexed');
  assert.equal(db.files.get('manual.pdf').nodes.filter((node) => node.page).length, 1);
});

test('PDF parser failures preserve prior indexed pages and hash for retry; oversize PDFs get skip metadata', async (t) => {
  const root = tmp(), db = fakeDb();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  db.documentVersions = async () => new Map([...db.files].flatMap(([rel, row]) => {
    const file = row.nodes.find((node) => node.label === 'File');
    return file?.document_extraction_version ? [[rel, file.document_extraction_version]] : [];
  }));
  put(root, 'a.pdf', textPdf(['valid text']));
  await indexRepository(db, T, 'proj', root);
  const previousHash = db.files.get('a.pdf').hash;
  const previousPages = db.files.get('a.pdf').nodes.filter((node) => node.page);
  put(root, 'a.pdf', textPdf(['changed text']));
  const failed = await indexRepository(db, T, 'proj', root, { pdfExtractor: async () => { throw new Error('parser runtime failure'); } });
  assert.equal(failed.failed, 1);
  assert.equal(db.files.get('a.pdf').hash, previousHash);
  assert.deepEqual(db.files.get('a.pdf').nodes.filter((node) => node.page), previousPages);

  put(root, 'a.pdf', Buffer.alloc(1_000_001));
  const oversize = await indexRepository(db, T, 'proj', root);
  assert.equal(oversize.documents_skipped, 1);
  assert.deepEqual(oversize.documents_skipped_by_reason, { oversize: 1 });
  assert.match(db.files.get('a.pdf').hash, /^oversize:[a-f0-9]{64}$/);
  assert.equal(db.files.get('a.pdf').nodes.find((node) => node.label === 'File').document_status, 'skipped');
  assert.equal(db.files.get('a.pdf').nodes.find((node) => node.label === 'File').document_skip_reason, 'oversize');
  assert.equal(db.files.get('a.pdf').nodes.filter((node) => node.page).length, 0);
  put(root, 'a.pdf', textPdf(['small again']));
  const restored = await indexRepository(db, T, 'proj', root);
  assert.equal(restored.failed, 0);
  assert.equal(db.files.get('a.pdf').nodes.find((node) => node.label === 'File').document_status, 'indexed');
  assert.equal(db.files.get('a.pdf').nodes.filter((node) => node.page).length, 1);
});

test('document-only resource IDs cannot collide with ordinary Markdown headings and deletes stay file-owned', async (t) => {
  const root = tmp(), db = fakeDb();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  db.documentVersions = async () => new Map([...db.files].flatMap(([rel, row]) => {
    const file = row.nodes.find((node) => node.label === 'File');
    return file?.document_extraction_version ? [[rel, file.document_extraction_version]] : [];
  }));
  put(root, 'manual.pdf', textPdf(['pdf page']));
  const legacyDigest = crypto.createHash('sha256').update('manual.pdf\0pdf').digest('hex').slice(0, 24);
  const collisionPath = `__synaptree_document/pdf/${legacyDigest}/page.md`;
  put(root, collisionPath, '# 1\nmarkdown heading');
  await indexRepository(db, T, 'proj', root);
  const pdfPage = db.files.get('manual.pdf').nodes.find((node) => node.page === 1);
  const markdownHeading = db.files.get(collisionPath).nodes.find((node) => node.name === '1');
  assert.ok(pdfPage && markdownHeading);
  assert.equal(markdownHeading.qualified_name, `proj.__synaptree_document.pdf.${legacyDigest}.page.1`);
  assert.notEqual(pdfPage.qualified_name, markdownHeading.qualified_name);
  assert.match(pdfPage.qualified_name, /^__synaptree_document_resource__\./);
  assert.ok(!pdfPage.qualified_name.startsWith('proj.'));
  assert.notEqual(documentResourceRoot('proj', 'a\\b.pdf', 'pdf'), documentResourceRoot('proj', 'a/b.pdf', 'pdf'));
  assert.equal(db.files.get('manual.pdf').nodes.find((node) => node.label === 'File').document_only, true);
  await indexRepository(db, T, 'proj', root, { ignore: ['manual.pdf'] });
  assert.equal(db.files.has('manual.pdf'), false);
  assert.equal(db.files.has(collisionPath), true);
  assert.equal(db.files.get(collisionPath).nodes.some((node) => node.qualified_name === markdownHeading.qualified_name), true);
});

test('push-only Markdown AST without extracted document content does not claim document extraction version', async () => {
  const db = fakeDb();
  let begins = 0;
  db.beginIndexBuild = async () => { begins++; return 'token'; };
  db.finishIndexBuild = async () => {};
  db.failIndexBuild = async () => {};
  db.indexReadState = async () => {};
  db.documentVersions = async () => new Map([...db.files].flatMap(([rel, row]) => {
    const file = row.nodes.find((node) => node.label === 'File');
    return file?.document_extraction_version ? [[rel, file.document_extraction_version]] : [];
  }));
  const entry = { rel: 'guide.md', hash: 'fixed-hash', ast: { symbols: [
    { name: 'Heading', kind: 'Resource', start: 1, end: 2, parent: -1,
      documentFormat: 'markdown', documentContent: 'synthetic input', documentOnly: true, documentTokenContent: 'synthetic input', page: 9 },
    { name: 'Nested', kind: 'Resource', start: 2, end: 2, parent: 0 },
  ], imports: [], refs: [{ kind: 'call', name: 'helper', from: 1, line: 2 }], routes: [] } };
  await indexFiles(db, T, 'proj', [entry], {});
  const firstNodes = db.files.get('guide.md').nodes;
  assert.equal(firstNodes.find((node) => node.label === 'File').document_extraction_version, undefined);
  assert.ok(firstNodes.every((node) => node.document_content === undefined && node.document_only === undefined && node.page === undefined));
  assert.ok(firstNodes.some((node) => node.name === 'Heading'));
  assert.ok(firstNodes.some((node) => node.name === 'Nested' && node.qualified_name === 'proj.guide.Heading.Nested'));
  const stored = JSON.parse(firstNodes.find((node) => node.label === 'File').refs);
  assert.equal(stored.pending[0].fromQn, 'proj.guide.Heading.Nested');
  await indexFiles(db, T, 'proj', [entry], {});
  assert.equal(begins, 1);
});

test('untrusted raw Markdown indexing keeps only real heading Resources', async () => {
  const db = fakeDb();
  await indexFiles(db, T, 'proj', [
    { rel: 'preamble.md', source: 'intro text\n# Real heading\nbody' },
    { rel: 'body.md', source: 'headingless body text' },
  ], {});
  const headings = db.files.get('preamble.md').nodes.filter((node) => node.label === 'Resource');
  assert.deepEqual(headings.map((node) => node.name), ['Real heading']);
  assert.ok(headings.every((node) => node.document_content === undefined && node.document_only === undefined));
  assert.equal(db.files.get('body.md').nodes.some((node) => node.label === 'Resource'), false);
});

test('successful empty walk removes missing document paths only for the registered root', async (t) => {
  for (const rel of ['only.pdf', 'only.md']) {
    const root = tmp(), db = fakeDb();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    db.documentVersions = async () => new Map([...db.files].flatMap(([file, row]) => {
      const entry = row.nodes.find((node) => node.label === 'File');
      return entry?.document_extraction_version ? [[file, entry.document_extraction_version]] : [];
    }));
    put(root, rel, rel.endsWith('.pdf') ? textPdf(['only document']) : '# Only\nonly document');
    await indexRepository(db, T, 'proj', root, { sameRegisteredRoot: true });
    assert.equal(db.files.has(rel), true);
    fs.rmSync(path.join(root, rel));
    const removed = await indexRepository(db, T, 'proj', root, { sameRegisteredRoot: true });
    assert.equal(removed.removed, 1, `${rel} should be removed after a successful empty walk`);
    assert.equal(db.files.has(rel), false);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('push-only PDF path does not invoke raw PDF extraction without bounded disk bytes', async () => {
  const db = fakeDb();
  const result = await indexFiles(db, T, 'proj', [{ rel: 'manual.pdf', hash: 'push-hash', source: 'not parser input' }], {
    pdfExtractor: async () => { throw new Error('must not parse push-only PDF data'); },
  });
  assert.equal(result.skipped, 1);
  assert.equal(db.files.has('manual.pdf'), false);
});

test('unchanged Markdown files backfill when their per-file document extraction version is stale', async (t) => {
  const root = tmp(), db = fakeDb();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  db.documentVersions = async () => new Map([...db.files].flatMap(([rel, row]) => {
    const file = row.nodes.find((node) => node.label === 'File');
    return file?.document_extraction_version ? [[rel, file.document_extraction_version]] : [];
  }));
  put(root, 'guide.markdown', '# Guide\nsearchable body');
  await indexRepository(db, T, 'proj', root);
  delete db.files.get('guide.markdown').nodes.find((node) => node.label === 'File').document_extraction_version;
  const backfill = await indexRepository(db, T, 'proj', root);
  assert.equal(backfill.indexed, 1);
  assert.equal(db.files.get('guide.markdown').nodes.find((node) => node.label === 'File').document_extraction_version, 1);
  assert.ok(db.files.get('guide.markdown').nodes.some((node) => node.document_content === '# Guide\nsearchable body'));
});

test('PDF traversal preserves repository ignore rules', async (t) => {
  const root = tmp(), db = fakeDb();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { execFileSync } = await import('node:child_process');
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { return t.skip('git not on PATH'); }
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  put(root, '.gitignore', 'private.pdf\n');
  put(root, 'private.pdf', textPdf(['must be ignored']));
  const result = await indexRepository(db, T, 'proj', root);
  assert.equal(result.indexed, 0);
  assert.equal(db.files.has('private.pdf'), false);
});

test('optional embeddings do not receive document text, scope, terms, truncation, or page fields', async (t) => {
  const root = tmp(), db = fakeDb();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  put(root, 'guide.md', '# Private content\nsecret document phrase');
  let received;
  await indexRepository(db, T, 'proj', root, { embed: async (_tenant, built) => { received = built; } });
  const serialized = JSON.stringify(received);
  assert.ok(received[0].nodes.some((node) => node.label === 'Resource' && node.document_format === 'markdown'), 'legacy Markdown heading Resource remains in embedding input');
  assert.equal(received.some((file) => file.nodes.some((node) => node.document_only)), false, 'document-only Resources are removed before embedding');
  for (const field of ['document_content', 'document_terms', 'document_scope', 'document_truncated', 'page']) {
    assert.equal(serialized.includes(field), false, `${field} must be excluded from embedding inputs`);
  }
  assert.equal(serialized.includes('secret document phrase'), false);
});

test('oversize PDF replacement still runs when another read error prevents unrelated mass pruning', async (t) => {
  const root = tmp(), db = fakeDb();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  db.documentVersions = async () => new Map([...db.files].flatMap(([rel, row]) => {
    const file = row.nodes.find((node) => node.label === 'File');
    return file?.document_extraction_version ? [[rel, file.document_extraction_version]] : [];
  }));
  put(root, 'manual.pdf', textPdf(['old page']));
  put(root, 'old.js', 'export const oldFile = true;');
  await indexRepository(db, T, 'proj', root);
  fs.rmSync(path.join(root, 'old.js'));
  put(root, 'broken.js', 'export const broken = true;');
  put(root, 'manual.pdf', Buffer.alloc(1_000_001));
  const originalReadFile = fsp.readFile;
  fsp.readFile = async (file, ...args) => {
    if (path.resolve(String(file)) === path.join(root, 'broken.js')) throw new Error('simulated read error');
    return originalReadFile.call(fsp, file, ...args);
  };
  let result;
  try { result = await indexRepository(db, T, 'proj', root); }
  finally { fsp.readFile = originalReadFile; }
  assert.equal(result.documents_skipped, 1);
  assert.equal(result.documents_skipped_by_reason.oversize, 1);
  assert.equal(db.files.get('manual.pdf').nodes.filter((node) => node.page).length, 0);
  assert.equal(db.files.has('old.js'), true);
});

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

test('source facts survive index writes, unchanged legacy skips, and force backfills local source', async () => {
  const db = fakeDb(), rel = 'legacy.js', source = 'first\r\nsecond\r\n';
  await indexFiles(db, T, 'proj', [{ rel, source }]);
  let file = db.files.get(rel).nodes.find((node) => node.label === 'File');
  assert.equal(file.physical_lines, 2);
  assert.equal(file.generated_header, false);
  delete file.physical_lines;
  delete file.generated_header;
  assert.equal((await indexFiles(db, T, 'proj', [{ rel, source }])).skipped, 1);
  assert.equal(db.files.get(rel).nodes.find((node) => node.label === 'File').physical_lines, undefined);
  assert.equal((await indexFiles(db, T, 'proj', [{ rel, source }], { force: true })).indexed, 1);
  file = db.files.get(rel).nodes.find((node) => node.label === 'File');
  assert.equal(file.physical_lines, 2);
  assert.equal(file.generated_header, false);
});

test('withIndexWriter heartbeats while a build runs and stops when it ends or fails', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  const scenario = async (fail) => {
    const db = fakeDb(); const touches = []; const calls = { finish: 0, fail: 0 };
    let release; const gate = new Promise((r) => { release = r; });
    db.beginIndexBuild = async () => 'writer';
    db.touchIndexBuild = async (tt, token) => { touches.push(token); };
    db.finishIndexBuild = async () => { calls.finish++; };
    db.failIndexBuild = async () => { calls.fail++; };
    const replace = db.replaceFile;
    db.replaceFile = async (...args) => { await gate; if (fail) throw new Error('boom'); return replace(...args); };
    const run = indexFiles(db, T, 'proj', [{ rel: 'src/a.js', source: 'export function a() {}' }]);
    await flush();
    t.mock.timers.tick(15000);
    t.mock.timers.tick(15000);
    assert.ok(touches.length >= 2 && touches.every((x) => x === 'writer'));
    release();
    await run.catch(() => {});
    const settled = touches.length;
    t.mock.timers.tick(60000);
    assert.equal(touches.length, settled, 'heartbeat must stop after the build ends');
    return calls;
  };
  assert.deepEqual(await scenario(false), { finish: 1, fail: 0 });
  assert.deepEqual(await scenario(true), { finish: 0, fail: 1 });
});

test('local source refresh skips missing legacy facts until a forced re-index', async (t) => {
  const db = fakeDb(), rel = 'legacy.js', source = ['first', 'second', ''].join(String.fromCharCode(13, 10)), root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  put(root, rel, source);
  await indexRepository(db, T, 'proj', root);
  let file = db.files.get(rel).nodes.find((node) => node.label === 'File');
  assert.equal(file.physical_lines, 2);
  delete file.physical_lines;
  delete file.generated_header;
  assert.equal((await indexRepository(db, T, 'proj', root)).skipped, 1);
  assert.equal(db.files.get(rel).nodes.find((node) => node.label === 'File').physical_lines, undefined);
  assert.equal((await indexRepository(db, T, 'proj', root, { force: true })).indexed, 1);
  file = db.files.get(rel).nodes.find((node) => node.label === 'File');
  assert.equal(file.physical_lines, 2);
  assert.equal(file.generated_header, false);
});