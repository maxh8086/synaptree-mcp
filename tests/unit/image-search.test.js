import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../../src/store.js';
import { runTool, TOOLS } from '../../src/mcp.js';
import { setMeta } from '../../src/refresh.js';
import { documentScope } from '../../src/document.js';
import { formatDocumentHit } from '../../src/document-search.js';
import { sha256 } from '../../src/indexer.js';

function context({ rows = [], imageOcr = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-search-'));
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
  return { ctx: { db, store: new Store(dir), cfg: { imageOcr }, tenant: { user_id: 'user-a' } }, calls, dir };
}

test('image hits carry the file, excerpt, truncation flag and ocr marker but no line or page', () => {
  const hit = formatDocumentHit({ file_path: 'shots/error.png', document_format: 'image', start_line: null, page: null,
    document_content: 'Connection refused\nretry after thirty seconds', document_truncated: false }, ['retry']);
  assert.deepEqual(hit, { file: 'shots/error.png', excerpt: 'Connection refused\nretry after thirty seconds', source_truncated: false, ocr: true });
});

test('search_documents searches image text only when the switch is on and marks those results', async (t) => {
  const row = { qualified_name: 'repo.x.image', file_path: 'shot.png', document_format: 'image', document_content: 'Invoice total 4821',
    document_truncated: false, score: 1.2 };
  const off = context({ rows: [row] });
  t.after(() => fs.rmSync(off.dir, { recursive: true, force: true }));
  await runTool(off.ctx, 'search_documents', { project: 'repo', query: 'invoice' });
  const offSearch = off.calls.find((call) => call.cypher.includes('queryNodes'));
  assert.ok(offSearch.cypher.includes("n.document_format IN ['markdown','pdf']"));
  assert.ok(!offSearch.cypher.includes("'image'"));
  const offCount = off.calls.find((call) => call.cypher.includes("document_status='skipped'"));
  assert.ok(offCount.cypher.includes("coalesce(f.language,'') <> 'image'"), 'skipped count ignores image records while off');
  assert.equal(offCount.params.ocr, false);

  const on = context({ rows: [row], imageOcr: true });
  t.after(() => fs.rmSync(on.dir, { recursive: true, force: true }));
  const output = await runTool(on.ctx, 'search_documents', { project: 'repo', query: 'invoice' });
  const search = on.calls.find((call) => call.cypher.includes('queryNodes'));
  assert.ok(search.cypher.includes("n.document_format IN ['markdown','pdf','image']"));
  assert.ok(search.cypher.indexOf("n.document_format IN ['markdown','pdf','image']") < search.cypher.indexOf('ORDER BY'));
  assert.deepEqual(output.results, [{ file: 'shot.png', excerpt: 'Invoice total 4821', source_truncated: false, ocr: true }]);
  const coverage = on.calls.find((call) => call.cypher.includes('document_truncated=true'));
  assert.ok(coverage.cypher.includes("n.document_format IN ['markdown','image']"), 'truncated image text is counted as partial');
  assert.equal(search.params.scope, documentScope('user-a', 'repo'));
});

test('the search tool description names image OCR and the switch', () => {
  const tool = TOOLS.find((x) => x.name === 'search_documents');
  assert.match(tool.description, /OCR/);
  assert.match(tool.description, /SYNAPTREE_IMAGE_OCR/);
});

test('get_code_snippet rejects image files as document content', async (t) => {
  const { ctx, dir } = context();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  ctx.db.run = async () => [{ n: { qualified_name: 'repo.shot.png.image', file_path: 'shot.png', start_line: 1, end_line: 1 } }];
  await assert.rejects(runTool(ctx, 'get_code_snippet', { project: 'repo', qualified_name: 'repo.shot.png.image' }),
    (error) => error.status === 400 && /search_documents/.test(error.message));
});

test('detect_changes compares known images by bytes and ignores unknown images while the switch is off', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-detect-'));
  const off = context({ imageOcr: false });
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(off.dir, { recursive: true, force: true }); });
  const bytes = Buffer.from('\x89PNG\r\n\x1a\n-known');
  fs.writeFileSync(path.join(root, 'known.png'), bytes);
  fs.writeFileSync(path.join(root, 'unknown.png'), bytes);
  setMeta(off.ctx, 'repo', { root });
  off.ctx.db.fileHashes = async () => new Map([['known.png', sha256(bytes)]]);
  const changes = await runTool(off.ctx, 'detect_changes', { project: 'repo' });
  assert.deepEqual(changes.added, []);
  assert.deepEqual(changes.modified, []);
  assert.deepEqual(changes.removed, []);

  const on = context({ imageOcr: true });
  t.after(() => fs.rmSync(on.dir, { recursive: true, force: true }));
  setMeta(on.ctx, 'repo', { root });
  on.ctx.db.fileHashes = async () => new Map([['known.png', sha256(Buffer.from('changed'))]]);
  const onChanges = await runTool(on.ctx, 'detect_changes', { project: 'repo' });
  assert.deepEqual(onChanges.added, ['unknown.png']);
  assert.deepEqual(onChanges.modified, ['known.png']);
});

test('export and import leave out the image extraction version like the other document fields', async (t) => {
  const { ctx, dir } = context();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stored = { qualified_name: 'repo.shot.png.image', file_path: 'shot.png', name: 'image text', user_id: 'user-a', repo_name: 'repo',
    document_format: 'image', document_content: 'secret text', image_extraction_version: 1, document_only: true };
  ctx.db.run = async (cypher) => (cypher.includes('properties(n)') ? [{ p: stored, l: ['Resource'] }] : []);
  const exported = await runTool(ctx, 'export_graph', { project: 'repo' });
  assert.equal(exported.nodes.length, 1);
  assert.equal('image_extraction_version' in exported.nodes[0], false);
  assert.equal('document_content' in exported.nodes[0], false);

  let imported = null;
  ctx.db.importGraph = async (_tenant, nodes) => { imported = nodes; };
  await runTool(ctx, 'import_graph', { project: 'repo', data: { format: 'synaptree-export/1', edges: [],
    nodes: [{ label: 'Function', qualified_name: 'repo.a.f', file_path: 'a.js', image_extraction_version: 1, document_status: 'indexed' }] } });
  assert.equal(imported.length, 1);
  assert.equal('image_extraction_version' in imported[0], false);
  assert.equal('document_status' in imported[0], false);
});
