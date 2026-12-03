import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { documentTokens } from '../../src/document.js';
import { preflightPdf } from '../../src/pdf-extract.js';
import { buildOcrGetDocumentOptions, CanvasFactory, inspectPdfPage, renderPdfPage } from '../../src/pdf-ocr.js';
import { imageOnlyPdf, rasterPagesPdf, sevenPagePreflightPdf, textPdf } from '../helpers/pdf-fixture.js';

const require = createRequire(import.meta.url);

test('preflight validates all physical pages and retains task for caller cleanup', async () => {
  const result=await preflightPdf(textPdf(['','page two']));
  assert.equal(result.status,'ok'); assert.equal(result.pages.length,2); assert.equal(result.pages[0].text,'');
  assert.equal(Object.hasOwn(result, 'pendingStreams'), false);
  await result.task.destroy();
});

test('inspection qualifies raster paints, excludes vector only, and rendering returns a PNG outcome', async () => {
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs');
  for (const [pdf,expected] of [[textPdf(['vector']),false],[imageOnlyPdf(),true]]) {
    const task=getDocument({data:new Uint8Array(pdf),isEvalSupported:false,enableXfa:false,useWorkerFetch:false,useSystemFonts:false});
    try { const doc=await task.promise; const result=await inspectPdfPage(doc,1); assert.equal(result.qualifies,expected); if(expected) { const rendered=await renderPdfPage(doc,1); assert.equal(rendered.status,'ok'); assert.equal(rendered.png.subarray(1,4).toString(),'PNG'); } }
    finally { await task.destroy(); }
  }
});

test('seven-page preflight admits only untokenized raster paint, including rotated and nested paints', async () => {
  const pdf = sevenPagePreflightPdf();
  const native = await preflightPdf(pdf);
  assert.equal(native.status, 'ok');
  assert.equal(native.pages.length, 7);
  assert.deepEqual(native.pages.map(({ page, text }) => [page, text]), [
    [1, ''], [2, ''], [3, ''], [4, ''], [5, ''], [6, 'hidden'], [7, 'header text'],
  ]);
  const emptyTokenPages = native.pages.filter(({ text }) => documentTokens(text).length === 0).map(({ page }) => page);
  const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { options, factory } = buildOcrGetDocumentOptions(pdf);
  const task = getDocument({ ...options, verbosity: VerbosityLevel.WARNINGS });
  try {
    const doc = await task.promise;
    const rasterPages = [];
    for (let page = 1; page <= doc.numPages; page++) {
      if ((await inspectPdfPage(doc, page)).qualifies) rasterPages.push(page);
    }
    const candidates = emptyTokenPages.filter((page) => rasterPages.includes(page));
    assert.deepEqual(rasterPages, [3, 4, 5, 6, 7]);
    assert.deepEqual(candidates, [3, 4, 5]);
    const rendered = await renderPdfPage(doc, 3, { factory });
    assert.equal(rendered.status, 'ok');
    const { loadImage, createCanvas } = require('@napi-rs/canvas');
    const image = await loadImage(rendered.png);
    assert.deepEqual([image.width, image.height], [400, 200]);
    const canvas = createCanvas(image.width, image.height);
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const corners = [[0, 0], [399, 0], [0, 199], [399, 199]];
    assert.ok(corners.some(([x, y]) => [...context.getImageData(x, y, 1, 1).data].join(',') === '255,255,255,255'),
      'unpainted page area must be opaque white');
  } finally {
    await task.destroy();
    await native.task.destroy();
  }
});

test('oversized raster reports pixel_limit and warning flags reset for the next clean page', async () => {
  const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = rasterPagesPdf([
    { content: 'q 10 0 0 10 0 0 cm /Big Do Q', images: { Big: { width: 5000, height: 5000 } } },
    { content: '' },
  ]);
  const { options, factory } = buildOcrGetDocumentOptions(pdf);
  const task = getDocument({ ...options, verbosity: VerbosityLevel.WARNINGS });
  try {
    const doc = await task.promise;
    assert.deepEqual(await renderPdfPage(doc, 1, { factory }), { status: 'pixel_limit' });
    assert.deepEqual(await renderPdfPage(doc, 2), { status: 'no_hit', reason: 'no_paint' });
  } finally {
    await task.destroy();
  }
});

test('OCR document options install PDF.js CanvasFactory and share its live budget', async () => {
  const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = imageOnlyPdf();
  const { options, factory } = buildOcrGetDocumentOptions(pdf);
  const task = getDocument({ ...options, verbosity: VerbosityLevel.WARNINGS });
  try {
    const doc = await task.promise;
    assert.equal(doc.numPages, 1);
    const result = await renderPdfPage(doc, 1, { factory });
    assert.equal(result.status, 'ok');
    const scratchFactory = new options.CanvasFactory({ ownerDocument: null, enableHWA: false });
    assert.equal(scratchFactory.budget, factory.budget);
    assert.equal(scratchFactory.live, 0);
    const allocation = scratchFactory.create(4096, 4096);
    const output = factory.create(4096, 4096);
    assert.throws(() => scratchFactory.create(4096, 4096), /canvas_limit/);
    scratchFactory.destroy(allocation);
    factory.destroy(output);
  } finally { await task.destroy(); }
});

test('legal soft mask renders and corrupt raster is retryable without poisoning the next page', async () => {
  const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = rasterPagesPdf([
    { content: 'q 20 0 0 20 0 0 cm /Soft Do Q', images: {
      Soft: { width: 1, height: 1, dictionary: '/ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask 10 0 R', stream: 'FF0000' },
      Alpha: { width: 1, height: 1, dictionary: '/ColorSpace /DeviceGray /BitsPerComponent 8', stream: 'FF' },
    } },
    { content: 'q 10 0 0 10 0 0 cm /Bad Do Q', images: { Bad: {
      width: 1, height: 1, Filter: '/FlateDecode', stream: 'broken',
    } } },
    { content: '' },
  ]);
  const { options, factory } = buildOcrGetDocumentOptions(pdf);
  const task = getDocument({ ...options, verbosity: VerbosityLevel.WARNINGS });
  try {
    const doc = await task.promise;
    assert.equal((await renderPdfPage(doc, 1, { factory })).status, 'ok');
    assert.equal((await renderPdfPage(doc, 2, { factory })).status, 'render_error');
    assert.deepEqual(await renderPdfPage(doc, 3, { factory }), { status: 'no_hit', reason: 'no_paint' });
  } finally { await task.destroy(); }
});

test('oversized stencil paint reports pixel_limit through the OCR options', async () => {
  const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = rasterPagesPdf([{ content: 'q 10 0 0 10 0 0 cm /Mask Do Q', images: { Mask: {
    width: 5000, height: 5000, dictionary: '/ImageMask true /BitsPerComponent 1 /Decode [1 0]', stream: 'FF',
  } } }]);
  const { options, factory } = buildOcrGetDocumentOptions(pdf);
  const task = getDocument({ ...options, verbosity: VerbosityLevel.WARNINGS });
  try {
    const doc = await task.promise;
    assert.equal((await renderPdfPage(doc, 1, { factory })).status, 'pixel_limit');
  } finally { await task.destroy(); }
});

test('canvas factory enforces dimensions and live allocation cap including resets', () => {
  const factory=new CanvasFactory(4*4*4); const s=factory.create(4,4);
  assert.throws(()=>factory.create(1,1),/canvas_limit/); assert.throws(()=>factory.reset(s,5,4),/canvas_limit/);
  factory.destroy(s); assert.equal(factory.live,0);
});
