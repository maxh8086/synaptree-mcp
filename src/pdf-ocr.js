import { createRequire } from 'node:module';
import { LocalCMapReaderFactory, LocalStandardFontDataFactory } from './pdf-extract.js';
import { resolveOcrPackages, startTesseract, scoreRecognition, IMAGE_LIMITS } from './image-ocr.js';

const require = createRequire(import.meta.url);
const { createCanvas } = require('@napi-rs/canvas');

class CanvasFactory {
  create(width, height) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > 20_000_000) throw new Error('canvas_limit');
    const canvas = createCanvas(width, height);
    return { canvas, context: canvas.getContext('2d') };
  }
  reset(surface, width, height) {
    if (width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > 20_000_000) throw new Error('canvas_limit');
    surface.canvas.width = width; surface.canvas.height = height; surface.context = surface.canvas.getContext('2d');
  }
  destroy(surface) { surface.canvas.width = 0; surface.canvas.height = 0; surface.canvas = null; surface.context = null; }
}

/** Render one physical page from PDF bytes to a white-backed PNG. */
export async function renderPdfPage(input, pageNumber) {
  const bytes = Uint8Array.from(input);
  const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: bytes, isEvalSupported: false, stopAtErrors: false, enableXfa: false,
    useWorkerFetch: false, useSystemFonts: false, CMapReaderFactory: LocalCMapReaderFactory,
    StandardFontDataFactory: LocalStandardFontDataFactory, maxImageSize: 20_000_000,
    isOffscreenCanvasSupported: false, isImageDecoderSupported: false, canvasFactory: new CanvasFactory(),
    verbosity: VerbosityLevel.WARNINGS });
  try {
    const doc = await task.promise;
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > doc.numPages) throw new RangeError('invalid_page');
    const page = await doc.getPage(pageNumber);
    const view = page.view;
    const scale = Math.min(200 / 72, 8192 / Math.max(view[2] - view[0], view[3] - view[1]));
    const viewport = page.getViewport({ scale });
    const width = Math.ceil(viewport.width), height = Math.ceil(viewport.height);
    if (!Number.isFinite(width * height) || width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > 20_000_000) throw new Error('canvas_limit');
    const surface = new CanvasFactory().create(width, height);
    try {
      surface.context.fillStyle = '#fff'; surface.context.fillRect(0, 0, width, height);
      await page.render({ canvasContext: surface.context, viewport, intent: 'display', annotationMode: 0, background: '#fff' }).promise;
      return Buffer.from(surface.canvas.toBuffer('image/png'));
    } finally { new CanvasFactory().destroy(surface); page.cleanup(); }
  } finally { await task.destroy(); }
}

/** Recognize a rendered page with local English assets; no network or disk cache is used. */
export async function recognizePdfPage(input, pageNumber, { modulesDir } = {}) {
  const packages = resolveOcrPackages({ modulesDir });
  if (!packages.ok) throw new Error(`ocr_unavailable: ${packages.missing.join(', ')}`);
  const png = await renderPdfPage(input, pageNumber);
  if (png.length > 5 * 1024 * 1024) throw new Error('png_limit');
  const worker = await startTesseract(packages.paths);
  try { return { ...scoreRecognition(await worker.recognise(png), IMAGE_LIMITS), pngBytes: png.length }; }
  finally { await worker.terminate(); }
}
