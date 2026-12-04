import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../../src/store.js';
import { CORE_TOOLS, runTool, TOOLS } from '../../src/mcp.js';
import { setMeta } from '../../src/refresh.js';
import { readPdfFile } from '../../src/indexer.js';
import { textPdf } from '../helpers/pdf-fixture.js';
import { documentScope, documentTokenDigests } from '../../src/document.js';

function context(rows = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'documents-'));
  const calls = [];
  const db = {
    documentIndexReady: async () => true,
    withReadyIndex: async (_tenant, work) => work(),
    async run(cypher, params) {
      calls.push({ cypher, params });
      if (cypher.includes('queryNodes')) return rows;
      if (cypher.includes('document_truncated=true')) return [{ count: 1 }];
      if (cypher.includes("document_status='skipped'")) return [{ count: 2 }];
      return [];
    },
  };
  return { ctx: { db, store: new Store(dir), cfg: {}, tenant: { user_id: 'user-a' } }, calls, dir };
}

test('search_documents is full profile only and query validation rejects invalid inputs', async (t) => {
  assert.ok(TOOLS.some((tool) => tool.name === 'search_documents'));
  assert.equal(CORE_TOOLS.has('search_documents'), false);
  const { ctx, dir } = context();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const query of ['!!!', 'word '.repeat(11), 'x'.repeat(201)]) {
    await assert.rejects(runTool(ctx, 'search_documents', { project: 'repo', query }), (error) => error.status === 400);
  }
  await assert.rejects(runTool(ctx, 'search_documents', { project: 'repo', query: 'hello', limit: 51 }), (error) => error.status === 400);
});

test('search_documents hashes every exact query token, scopes before ordering and returns bounded fields', async (t) => {
  const rows = [{ qualified_name: 'repo.guide.Heading', file_path: 'guide.md', document_format: 'markdown',
    start_line: 4, document_content: 'heading\nfirst phrase Needle, AND, OR and NOT.', document_truncated: true, score: 1.4 }];
  const { ctx, calls, dir } = context(rows);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const output = await runTool(ctx, 'search_documents', { project: 'repo', query: ' Phrase! needle ', limit: 5 });
  assert.deepEqual(Object.keys(output), ['results', 'limit', 'has_more', 'partial', 'truncated_sources', 'skipped_documents', 'truncated']);
  assert.deepEqual(output.results[0], { file: 'guide.md', line: 5, excerpt: 'heading\nfirst phrase Needle, AND, OR and NOT.', source_truncated: true });
  assert.equal(output.partial, true);
  assert.equal(output.truncated_sources, 1);
  assert.equal(output.skipped_documents, 2);
  const search = calls.find((call) => call.cypher.includes('queryNodes'));
  const terms = search.params.q.split(' AND ');
  assert.deepEqual(terms, [documentScope('user-a', 'repo'), ...documentTokenDigests('phrase needle')]);
  assert.ok(search.cypher.indexOf('WHERE n.user_id=$u AND n.repo_name=$r') < search.cypher.indexOf('ORDER BY'));
  assert.equal(search.params.fetch, 6);
  assert.ok(search.cypher.indexOf("n.document_format IN ['markdown','pdf']") < search.cypher.indexOf('ORDER BY'));
  assert.ok(search.cypher.indexOf("coalesce(n.document_ocr,false)=false") < search.cypher.indexOf('ORDER BY'));
  assert.ok(search.cypher.includes('document_ocr_revision=$pdfRevision'));
  assert.ok(search.cypher.indexOf('ORDER BY') < search.cypher.indexOf('LIMIT toInteger($fetch)'));
  assert.ok(!/\bphrase\b|\bneedle\b/i.test(terms.slice(1).join(' ')));
  assert.ok(search.cypher.includes('qualified_name ASC'));
});

test('search_documents refuses offline or populating document full text indexes', async (t) => {
  const { ctx, dir } = context();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  ctx.db.documentIndexReady = async () => false;
  await assert.rejects(runTool(ctx, 'search_documents', { project: 'repo', query: 'needle' }),
    (error) => error.status === 503 && error.extra?.code === 'index_unavailable');
});

test('detect_changes sees PDFs with the bounded binary reader and get_code_snippet rejects PDF bytes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-detect-'));
  const { ctx, dir } = context();
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); });
  const pdf = textPdf(['local bytes']);
  fs.writeFileSync(path.join(root, 'manual.pdf'), pdf);
  setMeta(ctx, 'repo', { root });
  ctx.db.fileHashes = async () => new Map([['manual.pdf', (await readPdfFile(path.join(root, 'manual.pdf'))).hash]]);
  const changes = await runTool(ctx, 'detect_changes', { project: 'repo' });
  assert.deepEqual(changes.added, []);
  assert.deepEqual(changes.modified, []);

  ctx.db.withReadyIndex = async (_tenant, work) => work();
  ctx.db.run = async () => [{ n: { qualified_name: 'repo.manual.pdf', file_path: 'manual.pdf', start_line: 1, end_line: 1 } }];
  await assert.rejects(runTool(ctx, 'get_code_snippet', { project: 'repo', qualified_name: 'repo.manual.pdf' }),
    (error) => error.status === 400 && /search_documents/.test(error.message));
  ctx.db.run = async () => [{ n: { qualified_name: 'repo.guide.__synaptree_preamble__', file_path: 'guide.md', start_line: 1, end_line: 2, document_only: true } }];
  await assert.rejects(runTool(ctx, 'get_code_snippet', { project: 'repo', qualified_name: 'repo.guide.__synaptree_preamble__' }),
    (error) => error.status === 400 && /search_documents/.test(error.message));
});

test('detect_changes applies configured ignores to PDF traversal', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-ignore-'));
  const { ctx, dir } = context();
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(root, 'ignored.pdf'), textPdf(['ignored']));
  ctx.cfg.ignore = ['ignored.pdf'];
  setMeta(ctx, 'repo', { root });
  ctx.db.fileHashes = async () => new Map();
  const changes = await runTool(ctx, 'detect_changes', { project: 'repo' });
  assert.deepEqual(changes.added, []);
});

test('legacy graph export omits document only nodes and only returns edges with exported endpoints', async (t) => {
  const { ctx, dir } = context();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  ctx.db.run = async (cypher) => {
    if (cypher.includes('properties(n)')) return [
      { p: { qualified_name: 'repo.guide.Topic', name: 'Topic', document_content: 'secret', document_terms: 'digest',
        document_scope: 'scope', document_format: 'markdown', document_truncated: false, start_line: 1,
        document_ocr: true, pdf_ocr_native_text: 'native', pdf_ocr_revision: 'revision', pdf_ocr_pages: '{}' }, l: ['Resource'] },
      { p: { qualified_name: 'repo.guide.File', name: 'guide.md', pdf_native_pending: true, pdf_ocr_attempted: true,
        pdf_ocr_partial: true, pdf_ocr_revision: 'revision' }, l: ['File'] },
    ];
    assert.match(cypher, /coalesce\(a\.document_only,false\)=false AND coalesce\(b\.document_only,false\)=false/);
    return [{ from: 'repo.guide.File', to: 'repo.guide.Topic', type: 'DEFINES' }];
  };
  const data = await runTool(ctx, 'export_graph', { project: 'repo' });
  assert.equal(data.nodes[0].document_content, undefined);
  assert.equal(data.nodes[0].document_terms, undefined);
  assert.equal(data.nodes[0].document_scope, undefined);
  assert.equal(data.nodes[0].document_format, undefined);
  for (const key of ['document_ocr', 'pdf_ocr_native_text', 'pdf_ocr_revision', 'pdf_ocr_pages', 'pdf_native_pending', 'pdf_ocr_attempted', 'pdf_ocr_partial']) {
    assert.equal(data.nodes.some((node) => Object.hasOwn(node, key)), false, key);
  }
  const names = new Set(data.nodes.map((node) => node.qualified_name));
  assert.ok(data.edges.every((edge) => names.has(edge.from) && names.has(edge.to)));
});

test('graph export drops edges whose endpoints changed between its node and edge reads', async (t) => {
  const { ctx, dir } = context();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  ctx.db.run = async (cypher) => cypher.includes('properties(n)')
    ? [{ p: { qualified_name: 'repo.a' }, l: ['Function'] }, { p: { qualified_name: 'repo.b' }, l: ['Function'] }]
    : [
      { from: 'repo.a', to: 'repo.b', type: 'CALLS' },
      { from: 'repo.a', to: 'repo.removed', type: 'CALLS' },
    ];
  const data = await runTool(ctx, 'export_graph', { project: 'repo' });
  assert.deepEqual(data.edges.map(({ from, to }) => [from, to]), [['repo.a', 'repo.b']]);
});

test('import_graph preserves edge-only merge patches and strips document-only payloads', async (t) => {
  const { ctx, dir } = context();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let captured;
  ctx.db.importGraph = async (_tenant, nodes, edges) => { captured = { nodes, edges }; };
  const result = await runTool(ctx, 'import_graph', { project: 'repo', data: { format: 'synaptree-export/1',
    nodes: [
      { label: 'Resource', qualified_name: 'repo.guide.heading', document_content: 'secret', document_scope: 'scope',
        document_ocr: true, document_ocr_revision: 'revision', pdf_ocr_native_text: 'native', pdf_ocr_revision: 'revision',
        pdf_ocr_pages: '{}', pdf_ocr_attempted: true, pdf_ocr_partial: false, pdf_native_pending: false },
      { label: 'Resource', qualified_name: 'repo.__doc.page.1', document_only: true, document_content: 'private' },
    ], edges: [
      { from: 'existing-node', to: 'another-existing-node', type: 'CALLS' },
      { from: 'repo.guide.heading', to: 'repo.__doc.page.1', type: 'DEFINES' },
    ] } });
  assert.deepEqual(captured.nodes, [{ label: 'Resource', qualified_name: 'repo.guide.heading' }]);
  assert.deepEqual(captured.edges, [{ from: 'existing-node', to: 'another-existing-node', type: 'CALLS' }]);
  assert.deepEqual(result.imported, { nodes: 1, edges: 1, annotations: 0 });
});
