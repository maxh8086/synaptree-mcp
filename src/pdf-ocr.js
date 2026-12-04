import { createRequire } from 'node:module';
import { LocalCMapReaderFactory, LocalStandardFontDataFactory } from './pdf-extract.js';
import { resolveOcrPackages, startTesseract, scoreRecognition, IMAGE_LIMITS } from './image-ocr.js';

const require = createRequire(import.meta.url);
const { createCanvas } = require('@napi-rs/canvas');
const MAX_SIDE = 8192;
const MAX_PIXELS = 20_000_000;
const MAX_LIVE_BYTES = 160 * 1024 * 1024;
const MAX_PNG_BYTES = 5 * 1024 * 1024;
const PAINT = new Set([
  'paintImageXObject', 'paintImageXObjectRepeat', 'paintInlineImageXObject',
  'paintInlineImageXObjectGroup', 'paintImageMaskXObject', 'paintImageMaskXObjectGroup',
  'paintImageMaskXObjectRepeat', 'paintSolidColorImageMask',
]);
export const PDF_OCR_WARNING_PIXEL_LIMIT = 'Image exceeded maximum allowed size and was removed.';

export class CanvasFactory {
  constructor(capOrOptions = MAX_LIVE_BYTES, budget) {
    this.budget = budget || (typeof capOrOptions === 'number'
      ? { cap: capOrOptions, live: 0, surfaces: new WeakMap() }
      : { cap: MAX_LIVE_BYTES, live: 0, surfaces: new WeakMap() });
  }

  get live() { return this.budget.live; }
  set live(value) { this.budget.live = value; }
  get cap() { return this.budget.cap; }
  get surfaces() { return this.budget.surfaces; }

  size(width, height) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
      || width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) {
      throw new Error('canvas_limit');
    }
    return width * height * 4;
  }

  create(width, height) {
    const bytes = this.size(width, height);
    if (this.live + bytes > this.cap) throw new Error('canvas_limit');
    const canvas = createCanvas(width, height);
    this.live += bytes;
    this.surfaces.set(canvas, bytes);
    return { canvas, context: canvas.getContext('2d') };
  }

  reset(surface, width, height) {
    const oldBytes = this.surfaces.get(surface.canvas) || 0;
    const bytes = this.size(width, height);
    if (this.live - oldBytes + bytes > this.cap) throw new Error('canvas_limit');
    this.live = this.live - oldBytes + bytes;
    this.surfaces.set(surface.canvas, bytes);
    surface.canvas.width = width;
    surface.canvas.height = height;
    surface.context = surface.canvas.getContext('2d');
  }

  destroy(surface) {
    if (!surface?.canvas) return;
    this.live = Math.max(0, this.live - (this.surfaces.get(surface.canvas) || 0));
    this.surfaces.delete(surface.canvas);
    surface.canvas.width = 0;
    surface.canvas.height = 0;
    surface.canvas = null;
    surface.context = null;
  }
}

export function buildOcrGetDocumentOptions(data) {
  const factory = new CanvasFactory();
  class PdfJsCanvasFactory extends CanvasFactory {
    constructor(options) { super(options, factory.budget); }
  }
  return {
    factory,
    options: { data: Uint8Array.from(data), isEvalSupported: false, stopAtErrors: false, enableXfa: false,
      useWorkerFetch: false, useSystemFonts: false, CMapReaderFactory: LocalCMapReaderFactory,
      StandardFontDataFactory: LocalStandardFontDataFactory, maxImageSize: MAX_PIXELS,
      isOffscreenCanvasSupported: false, isImageDecoderSupported: false, CanvasFactory: PdfJsCanvasFactory },
  };
}

function withWarningSink(run) {
  const flags = { pixelLimit: false, renderError: false };
  const oldLog = console.log;
  console.log = (...args) => {
    const message = args.map(String).join(' ');
    if (message.includes(PDF_OCR_WARNING_PIXEL_LIMIT)) flags.pixelLimit = true;
    else flags.renderError = true;
  };
  return Promise.resolve().then(() => run(flags)).finally(() => { console.log = oldLog; });
}

function outcomeFromFlags(flags) {
  if (flags.pixelLimit) return 'pixel_limit';
  if (flags.renderError) return 'render_error';
  return null;
}

async function inspectPage(doc, number, flags) {
  const { OPS } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const paintOperators = new Set([...PAINT].map((name) => OPS[name]));
  const page = await doc.getPage(number);
  try {
    const operatorList = await page.getOperatorList({ intent: 'display', annotationMode: 0 });
    const qualifies = (operatorList.fnArray || []).some((operator) => typeof operator === 'number'
      ? paintOperators.has(operator)
      : PAINT.has(operator));
    return { page, qualifies, operatorList };
  } catch (error) {
    page.cleanup();
    throw error;
  }
}

export async function inspectPdfPage(doc, number) {
  return withWarningSink(async (flags) => {
    let page;
    try {
      const inspection = await inspectPage(doc, number, flags);
      page = inspection.page;
      const status = outcomeFromFlags(flags) || (inspection.qualifies ? 'ready' : 'no_hit');
      return { status, reason: status === 'no_hit' ? 'no_paint' : undefined,
        qualifies: inspection.qualifies, operatorList: inspection.operatorList };
    } catch (error) {
      if (error.message === 'pixel_limit' || error.message === 'render_error') throw error;
      if (flags.pixelLimit) return { status: 'pixel_limit' };
      return { status: 'render_error', error };
    } finally {
      page?.cleanup();
    }
  });
}

async function renderPage(page, factory) {
  const view = page.view;
  const rotation = page.rotate || 0;
  const rawWidth = view[2] - view[0];
  const rawHeight = view[3] - view[1];
  if (!Number.isFinite(rawWidth) || !Number.isFinite(rawHeight) || rawWidth <= 0 || rawHeight <= 0) {
    throw new Error('invalid_geometry');
  }
  const rotated = (rotation % 180) !== 0;
  const viewWidth = rotated ? rawHeight : rawWidth;
  const viewHeight = rotated ? rawWidth : rawHeight;
  const scale = Math.min(200 / 72, MAX_SIDE / viewWidth, MAX_SIDE / viewHeight,
    Math.sqrt(MAX_PIXELS / (viewWidth * viewHeight)));
  const viewport = page.getViewport({ scale, rotation });
  const width = Math.ceil(viewport.width);
  const height = Math.ceil(viewport.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new Error('invalid_geometry');
  }
  const surface = factory.create(width, height);
  try {
    surface.context.fillStyle = '#fff';
    surface.context.fillRect(0, 0, width, height);
    await page.render({ canvasContext: surface.context, viewport, intent: 'display', annotationMode: 0,
      background: '#fff' }).promise;
    return Buffer.from(surface.canvas.toBuffer('image/png'));
  } finally {
    factory.destroy(surface);
  }
}

export async function renderPdfPage(doc, number, { factory = new CanvasFactory() } = {}) {
  return withWarningSink(async (flags) => {
    let page;
    try {
      const inspection = await inspectPage(doc, number, flags);
      page = inspection.page;
      let status = outcomeFromFlags(flags);
      if (status) return { status };
      if (!inspection.qualifies) return { status: 'no_hit', reason: 'no_paint' };
      const png = await renderPage(page, factory);
      status = outcomeFromFlags(flags);
      if (status) return { status };
      if (png.length > MAX_PNG_BYTES) return { status: 'png_limit' };
      return { status: 'ok', png };
    } catch (error) {
      const status = outcomeFromFlags(flags);
      if (status) return { status };
      if (['canvas_limit', 'invalid_geometry'].includes(error.message)) return { status: error.message };
      return { status: 'render_error', error };
    } finally {
      page?.cleanup();
    }
  });
}

export async function openPdfOcrSession(input, { modulesDir, recognizerFactory = startTesseract } = {}) {
  const packages = resolveOcrPackages({ modulesDir });
  if (!packages.ok) throw new Error('runtime_unavailable');
  const bytes = Uint8Array.from(input);
  const { VerbosityLevel, getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { options, factory } = buildOcrGetDocumentOptions(bytes);
  const task = getDocument({ ...options, verbosity: VerbosityLevel.WARNINGS });
  let worker = null;
  try {
    const doc = await task.promise;
    worker = await recognizerFactory(packages.paths);
    return {
      async recognize(pageNumber) {
        try {
          const result = await renderPdfPage(doc, pageNumber, { factory });
          if (result.status !== 'ok') return { outcome: result.reason === 'no_paint' ? 'no_paint' : result.status,
            reason: result.reason };
          const recognition = await worker.recognise(result.png);
          const scored = scoreRecognition(recognition, IMAGE_LIMITS);
          const text = String(recognition?.text ?? '').trim();
          const outcome = scored.status === 'indexed' ? 'indexed'
            : !text ? 'no_tokens' : !(Number(recognition?.confidence) >= IMAGE_LIMITS.minConfidence)
              ? 'low_confidence' : 'no_text';
          return { ...scored, outcome, pngBytes: result.png.length };
        } catch (error) {
          if (['no_hit', 'pixel_limit', 'invalid_geometry', 'canvas_limit', 'png_limit'].includes(error.message)) {
            return { outcome: error.message };
          }
          return { outcome: 'render_error' };
        }
      },
      async close() {
        try { await worker?.terminate(); }
        finally {
          worker = null;
          await task.destroy().catch(() => {});
        }
      },
    };
  } catch (error) {
    await worker?.terminate().catch(() => {});
    await task.destroy().catch(() => {});
    throw error;
  }
}

export async function recognizePdfPage(input, pageNumber, options = {}) {
  const packages = resolveOcrPackages(options);
  if (!packages.ok) throw new Error(`ocr_unavailable: ${packages.missing.join(', ')}`);
  const bytes = Uint8Array.from(input);
  const { VerbosityLevel, getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { options: documentOptions, factory } = buildOcrGetDocumentOptions(bytes);
  const task = getDocument({ ...documentOptions, verbosity: VerbosityLevel.WARNINGS });
  let worker;
  try {
    const doc = await task.promise;
    const result = await renderPdfPage(doc, pageNumber, { factory });
    if (result.status !== 'ok') throw new Error(result.status, { cause: result.error });
    worker = await startTesseract(packages.paths);
    return { ...scoreRecognition(await worker.recognise(result.png), IMAGE_LIMITS), pngBytes: result.png.length };
  } catch (error) {
    if (['no_hit', 'pixel_limit', 'invalid_geometry', 'canvas_limit', 'png_limit', 'render_error'].includes(error.message)) throw error;
    throw new Error('render_error', { cause: error });
  } finally {
    await worker?.terminate();
    await task.destroy().catch(() => {});
  }
}
