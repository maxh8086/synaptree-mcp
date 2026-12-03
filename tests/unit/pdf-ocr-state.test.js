import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PDF_OCR_REVISION, PDF_OCR_PAGE_LIMIT, pdfOcrCacheKey, createPdfOcrPolicy,
  pdfOcrPolicyRevision, serializePdfOcrPages, parsePdfOcrPages, hasPdfOcrWork,
  selectDuePdfOcrPages, transitionPdfOcr, orderPdfOcrFiles, orderPdfOcrPages,
  createPdfOcrSlotCounter, countPdfOcrCoverage,
} from '../../src/pdf-ocr-state.js';
import { documentTokenDigests } from '../../src/document.js';

const resource = (page, text, tokenText = text, marked = false) => ({ page,
  documentContent: text, documentTokenContent: tokenText, documentTruncated: false,
  ...(marked ? { document_ocr: true, document_ocr_revision: PDF_OCR_REVISION,
    document_terms: documentTokenDigests(tokenText).join(' ') } : {}) });
const file = (rows) => ({ pdf_ocr_revision: PDF_OCR_REVISION, pdf_ocr_pages: serializePdfOcrPages(rows) });
const run = (f, resources, event, data) => transitionPdfOcr(f, resources, event, data);

test('policy revision is derived from pinned renderer, OCR, language and limits', () => {
  assert.equal(PDF_OCR_REVISION,
    pdfOcrPolicyRevision({ renderer: 'pdfjs-dist@4.10.38', canvas: '@napi-rs/canvas@0.1.100',
      engine: 'tesseract.js@7.0.0', core: 'tesseract.js-core@7.0.0', languageData: 'eng@1.0.0',
      language: 'eng', limits: { dpi: 200, pixel: 20_000_000, side: 8_192,
        canvasLiveBytes: 160 * 1024 * 1024, png: 5 * 1024 * 1024, confidence: 35,
        pageText: 8_192, documentText: 250_000, fileBytes: 1_000_000, pages: 100 } }));
  assert.equal(createPdfOcrPolicy({ renderer: 'r', engine: 'e', language: 'en', limits: {} }).revision,
    pdfOcrPolicyRevision({ renderer: 'r', canvas: undefined, engine: 'e', core: undefined,
      languageData: undefined, language: 'en', limits: {} }));
  assert.match(pdfOcrCacheKey({ tenant: 't', project: 'p', path: 'f', sha256: 'h' }), /pdf-ocr-/);
});

test('page rows contain only state fields and malformed input is tolerated', () => {
  const json = serializePdfOcrPages([{ page: 1, state: 'recognized', attempted: true,
    text: 'must not persist', tokenText: 'nor this', digests: ['x'], truncated: true }]);
  assert.equal(json, '[{"page":1,"state":"recognized","attempted":true}]');
  assert.equal(parsePdfOcrPages('{bad').length, 0);
  assert.equal(parsePdfOcrPages(Array.from({ length: 105 }, (_, i) =>
    ({ page: i + 1, state: 'pending' }))).length, 100);
});

test('selector and predicate agree for native retry, disabled purge, force no-hit and rejected work', () => {
  const noHit = file([{ page: 1, state: 'no_hit', attempted: true }]);
  assert.equal(selectDuePdfOcrPages(noHit, { force: true }).length, 1);
  assert.equal(hasPdfOcrWork(noHit, { force: true }), true);
  assert.equal(hasPdfOcrWork({ ...noHit, pdf_native_pending: true }, { enabled: false }), true);
  const persisted = [resource(1, 'OCR', 'OCR', true)];
  assert.equal(hasPdfOcrWork(noHit, { enabled: false, resources: persisted }), true);
  assert.equal(hasPdfOcrWork(noHit, { enabled: false, resources: [resource(1, 'native')] }), false);
  const rejected = file([{ page: 1, state: 'rejected', attempted: true }]);
  assert.equal(hasPdfOcrWork(rejected), false);
  assert.equal(hasPdfOcrWork(rejected, { force: true }), true);
});

test('pending forced failure preserves the page OCR; ordinary retry replaces pending OCR', () => {
  const f = file([{ page: 1, state: 'recognized', attempted: true },
    { page: 2, state: 'recognized', attempted: true }]);
  const pages = [resource(1, 'one', 'one', true), resource(2, 'two', 'two', true)];
  const failed = run(f, pages, 'page_result', { page: 1, outcome: 'render_error' });
  assert.equal(failed.resources[1].documentContent, 'two');
  assert.equal(failed.resources[0].documentContent, 'one');
  const pending = run(file([{ page: 1, state: 'pending', attempted: true }]),
    [resource(1, 'old', 'old', true)], 'page_result', { page: 1, outcome: 'indexed', text: 'new', tokenText: 'new' });
  assert.equal(pending.resources[0].documentContent, 'new');
  assert.deepEqual(parsePdfOcrPages(pending.file.pdf_ocr_pages)[0],
    { page: 1, state: 'recognized', attempted: true, reason: undefined });
});

test('clips display and token text separately without indexing a partial token', () => {
  const text = 'hello complete partial';
  const f = file([{ page: 1, state: 'unattempted' }]);
  const result = run(f, [resource(1, '')], 'page_result', { page: 1, outcome: 'indexed',
    text, tokenText: 'hello complete partial', truncated: false });
  assert.equal(result.resources[0].documentContent.length <= PDF_OCR_PAGE_LIMIT, true);
  assert.equal(result.resources[0].documentTokenContent, 'hello complete partial');
  assert.deepEqual(result.resources[0].document_terms.split(' '),
    documentTokenDigests(result.resources[0].documentTokenContent));
  const capBoundary = 'x'.repeat(PDF_OCR_PAGE_LIMIT - 3) + ' half';
  const clipped = run(f, [resource(1, '')], 'page_result', { page: 1, outcome: 'indexed',
    text: capBoundary, tokenText: capBoundary });
  assert.ok(!documentTokenDigests(clipped.resources[0].documentTokenContent)
    .includes(documentTokenDigests('half')[0]));
  assert.ok(clipped.resources[0].document_terms.split(' ').every((digest) =>
    documentTokenDigests(capBoundary).includes(digest)));
});

test('late page one output-limit rejection preserves later page OCR and native punctuation', () => {
  const f = file([{ page: 1, state: 'pending', attempted: true }, { page: 2, state: 'recognized', attempted: true }]);
  const pages = [resource(1, 'native punctuation'), { ...resource(2, 'later OCR', 'later', true),
    pdf_ocr_native_text: 'native two' }];
  const result = run(f, pages, 'page_result', { page: 1, outcome: 'indexed',
    text: 'early token', tokenText: 'early token', documentLimit: 30 });
  assert.equal(parsePdfOcrPages(result.file.pdf_ocr_pages)[0].state, 'rejected');
  assert.equal(parsePdfOcrPages(result.file.pdf_ocr_pages)[0].reason, 'output_limit');
  assert.equal(result.resources[0].documentContent, 'native punctuation');
  assert.equal(result.resources[1].documentContent, 'later OCR');
});

test('transition table: first enable, unchanged, hash and revision change, force, outcomes, disable and purge', () => {
  const initial = { ...file([]), sha256: 'old' };
  const enumerated = run(initial, [resource(1, 'native')], 'enumerated', { pages: [1] });
  assert.equal(parsePdfOcrPages(enumerated.file.pdf_ocr_pages)[0].state, 'unattempted');
  assert.equal(run(enumerated.file, enumerated.resources, 'force').file.pdf_ocr_revision, PDF_OCR_REVISION);
  const recognized = run(enumerated.file, enumerated.resources, 'page_result',
    { page: 1, outcome: 'indexed', text: 'OCR', tokenText: 'OCR' });
  const noHit = run(recognized.file, recognized.resources, 'page_result', { page: 1, outcome: 'no_tokens' });
  assert.equal(noHit.resources[0].documentContent, 'native');
  assert.equal(parsePdfOcrPages(noHit.file.pdf_ocr_pages)[0].state, 'no_hit');
  const rejected = run(recognized.file, recognized.resources, 'page_result', { page: 1, outcome: 'pixel_limit' });
  assert.equal(rejected.resources[0].documentContent, 'native');
  assert.equal(parsePdfOcrPages(rejected.file.pdf_ocr_pages)[0].state, 'rejected');
  const pending = run(recognized.file, recognized.resources, 'page_result', { page: 1, outcome: 'page_timeout' });
  assert.equal(pending.resources[0].documentContent, 'OCR');
  const changed = run(recognized.file, recognized.resources, 'hash_changed', { sha256: 'new' });
  assert.equal(parsePdfOcrPages(changed.file.pdf_ocr_pages).length, 0);
  assert.equal(changed.resources[0].documentContent, 'native');
  const revised = run(recognized.file, recognized.resources, 'revision_changed', { pages: [1], revision: 'new' });
  assert.equal(revised.resources[0].documentContent, 'native');
  assert.equal(parsePdfOcrPages(revised.file.pdf_ocr_pages)[0].attempted, false);
  const disabled = run(recognized.file, recognized.resources, 'disable');
  assert.equal('pdf_ocr_enabled' in disabled.file, false);
  const purged = run(disabled.file, disabled.resources, 'refresh_disabled');
  assert.equal(purged.resources[0].documentContent, 'native');
  assert.equal(purged.resources[0].document_ocr, undefined);
  assert.equal(run(recognized.file, recognized.resources, 'purge').resources[0].documentContent, 'native');
});

test('native text and all other OCR allocations reserve budget; clipping is per page', () => {
  const f = file([{ page: 1, state: 'unattempted' }, { page: 2, state: 'pending' }]);
  const pages = [resource(1, 'native1'), { ...resource(2, 'saved', 'saved', true), pdf_ocr_native_text: 'native2' }];
  const result = run(f, pages, 'page_result', { page: 1, outcome: 'indexed',
    text: 'word '.repeat(1700), tokenText: 'word '.repeat(1700) });
  assert.equal([...result.resources[0].documentContent].length, PDF_OCR_PAGE_LIMIT);
  const tight = transitionPdfOcr(f, pages, 'page_result', { page: 1, outcome: 'indexed',
    text: 'newtoken', tokenText: 'newtoken', documentLimit: 18 });
  assert.equal(tight.resources[1].documentContent, 'saved');
  const retryFile = file([{ page: 1, state: 'recognized', attempted: true }]);
  const retryPage = { ...resource(1, 'native', 'native', true), pdf_ocr_native_text: 'native' };
  const retry = run(retryFile, [retryPage], 'page_result', { page: 1, outcome: 'indexed',
    text: 'replacement', tokenText: 'replacement', documentLimit: 12 });
  const total = retry.resources.reduce((sum, entry) => sum + [...entry.documentContent].length, 0);
  assert.ok(total <= 12);
});

test('empty OCR tokens restore native text and distinguish page cap from document budget', () => {
  const f = file([{ page: 1, state: 'unattempted' }]);
  const empty = run(f, [resource(1, 'native')], 'page_result', { page: 1, outcome: 'indexed',
    text: 'display', tokenText: '  !!!  ' });
  assert.deepEqual(parsePdfOcrPages(empty.file.pdf_ocr_pages)[0],
    { page: 1, state: 'no_hit', attempted: true, reason: 'no_tokens' });
  assert.equal(empty.resources[0].documentContent, 'native');
  const pageCap = run(f, [resource(1, 'native')], 'page_result', { page: 1, outcome: 'indexed',
    text: 'display', tokenText: `${'!'.repeat(8190)} word` });
  assert.equal(parsePdfOcrPages(pageCap.file.pdf_ocr_pages)[0].state, 'no_hit');
  const documentCap = run(f, [resource(1, 'native')], 'page_result', { page: 1, outcome: 'indexed',
    text: 'word', tokenText: 'word', documentLimit: 4 });
  assert.equal(parsePdfOcrPages(documentCap.file.pdf_ocr_pages)[0].reason, 'output_limit');
});

test('unknown outcomes stay pending and undispatched outcomes preserve attempt state', () => {
  const f = file([{ page: 1, state: 'unattempted', attempted: false }]);
  const unknown = run(f, [resource(1, 'native')], 'page_result',
    { page: 1, outcome: 'future_outcome', dispatched: false });
  assert.deepEqual(parsePdfOcrPages(unknown.file.pdf_ocr_pages)[0],
    { page: 1, state: 'pending', attempted: false, reason: undefined });
  const nativeFail = run({}, [], 'native_failed', { reason: 'invalid_pdf' });
  assert.equal(nativeFail.file.document_status, 'skipped');
  assert.equal(nativeFail.file.document_skip_reason, 'invalid_pdf');
});

test('ordinal path ordering and two-run pre-enumeration failures advance untouched files', () => {
  assert.deepEqual(orderPdfOcrFiles([{ path: 'a.pdf' }, { path: 'B.pdf' }]).map((entry) => entry.path), ['B.pdf', 'a.pdf']);
  let files = ['a.pdf', 'b.pdf', 'c.pdf'].map((path) => ({ path, file: { pdf_ocr_attempted: false } }));
  const failed = new Set();
  const runOnce = () => {
    const order = orderPdfOcrFiles(files.map((entry) => ({ ...entry.file, path: entry.path })));
    for (const entry of order.slice(0, 2)) failed.add(entry.path);
    files = files.map((entry) => ({ ...entry, file: failed.has(entry.path)
      ? { ...entry.file, pdf_ocr_attempted: true } : entry.file }));
  };
  runOnce();
  assert.deepEqual(orderPdfOcrFiles(files.map((entry) => ({ ...entry.file, path: entry.path })))[0].path, 'c.pdf');
  runOnce();
  assert.equal(failed.has('c.pdf'), true);
});

test('page ordering, slot accounting and coverage', () => {
  assert.deepEqual(orderPdfOcrPages([{ page: 1, state: 'recognized', attempted: true },
    { page: 2, state: 'unattempted', attempted: false }]).map((row) => row.page), [2, 1]);
  const slots = createPdfOcrSlotCounter(1);
  assert.equal(slots.reserve(), true);
  assert.equal(slots.reserve(), false);
  slots.settle('no_paint');
  assert.equal(slots.reserve(), true);
  assert.deepEqual(countPdfOcrCoverage([{ pdf_ocr_partial: true,
    pdf_ocr_pages: '[{"page":1,"state":"pending"},{"page":2,"state":"rejected","reason":"pixel_limit"}]' }]),
  { pending_pages: 1, rejected_pages: 1, partial_files: 1, rejected_by_reason: { pixel_limit: 1 } });
  assert.deepEqual(countPdfOcrCoverage([{ pdf_ocr_partial: true,
    pdf_ocr_pages: '[{"page":1,"state":"pending"}]' }], { enabled: false }),
  { pending_pages: 0, rejected_pages: 0, partial_files: 0, rejected_by_reason: {} });
});
