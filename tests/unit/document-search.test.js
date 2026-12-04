import test from 'node:test';
import assert from 'node:assert/strict';
import { documentExcerpt, documentSearchResponse, formatDocumentHit, validateDocumentQuery } from '../../src/document-search.js';
import { renderSearchDocuments } from '../../src/compact.js';

test('document query trims and validates Unicode token counts and code points', () => {
  assert.deepEqual(validateDocumentQuery('  Foo, 日本語  '), { query: 'Foo, 日本語', tokens: ['foo', '日本語'] });
  assert.equal(validateDocumentQuery('!!!'), null);
  assert.equal(validateDocumentQuery('word '.repeat(11)), null);
  assert.equal(validateDocumentQuery('x'.repeat(201)), null);
  assert.deepEqual(validateDocumentQuery('😀'), null);
});

test('document excerpts locate normalized tokens and preserve source offsets', () => {
  const normalized = documentExcerpt('start ｈｅｌｌｏ middle', ['hello']);
  assert.equal(normalized.offset, 6);
  assert.ok(normalized.excerpt.startsWith('start '));
  const veryLong = 'a'.repeat(250);
  const clipped = documentExcerpt(`x ${veryLong} z`, [veryLong]);
  assert.equal([...clipped.excerpt].length, 240);
  assert.equal(clipped.offset, 2);
});

test('document excerpts transfer unused window at boundaries and compute Markdown coordinates', () => {
  assert.equal([...documentExcerpt('query ' + 'x'.repeat(300), ['query']).excerpt].length, 240);
  const hit = formatDocumentHit({ file_path: 'guide.md', document_format: 'markdown', start_line: 8,
    document_content: 'heading\r\nfirst\r\nsecond needle', document_truncated: true }, ['needle']);
  assert.equal(hit.line, 10);
  assert.equal(hit.source_truncated, true);
  const astral = formatDocumentHit({ file_path: 'emoji.md', document_format: 'markdown', start_line: 1,
    document_content: '😀\nterm', document_truncated: false }, ['term']);
  assert.equal(astral.line, 2);
  assert.equal(formatDocumentHit({ file_path: 'guide.pdf', document_format: 'pdf', page: 2,
    document_content: 'page term', document_truncated: false }, ['term']).page, 2);
  assert.deepEqual(formatDocumentHit({ file_path: 'scan.pdf', document_format: 'pdf', page: 3, document_ocr: true,
    document_content: 'recognized term', document_truncated: true }, ['term']),
  { file: 'scan.pdf', page: 3, excerpt: 'recognized term', source_truncated: true, ocr: true });
});

test('document response uses stable schema, 128 KiB cap, and compact JSON parity', () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ hit: { file: `${'x'.repeat(3000)}${i}.md`, line: 1, excerpt: 'x'.repeat(240), source_truncated: false } }));
  const result = documentSearchResponse({ rows, limit: 50, truncated_sources: 1, skipped_documents: 0 });
  assert.equal(result.results.length < 50, true);
  assert.equal(result.truncated, true);
  assert.equal(result.has_more, true);
  assert.deepEqual(Object.keys(result), ['results', 'limit', 'has_more', 'partial', 'truncated_sources', 'skipped_documents', 'truncated']);
  assert.equal(Buffer.byteLength(JSON.stringify(result)), Buffer.byteLength(renderSearchDocuments(result)));
  assert.deepEqual(JSON.parse(renderSearchDocuments(result)), result);
});

test('document response preserves has_more when byte trimming removes hits', () => {
  const result = documentSearchResponse({ rows: [
    { hit: { file: 'a.md', line: 1, excerpt: 'a'.repeat(240), source_truncated: false } },
    { hit: { file: 'b.md', line: 1, excerpt: 'b'.repeat(240), source_truncated: false } },
  ], limit: 2, maxBytes: 240 });
  assert.equal(result.results.length, 0);
  assert.equal(result.truncated, true);
  assert.equal(result.has_more, true);
});

test('document response surfaces partial coverage even when no document matches', () => {
  const result = documentSearchResponse({ rows: [], limit: 25, truncated_sources: 1, skipped_documents: 2 });
  assert.deepEqual(result.results, []);
  assert.equal(result.partial, true);
  assert.equal(result.truncated_sources, 1);
  assert.equal(result.skipped_documents, 2);
});
