import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const require = createRequire(import.meta.url);
const packageJson = require.resolve('pdfjs-dist/package.json');
const packageRoot = path.dirname(packageJson);
const MAX_BYTES = 1_000_000;
const MAX_PAGES = 100;
const MAX_CODE_POINTS = 250_000;

function assetPath(directory, filename, pattern) {
  if (typeof filename !== 'string' || !pattern.test(filename) || path.basename(filename) !== filename) {
    throw new TypeError('PDF requested an invalid bundled asset name');
  }
  return path.join(packageRoot, directory, filename);
}

export class LocalCMapReaderFactory {
  async fetch({ name }) {
    const cMapData = new Uint8Array(await readFile(assetPath('cmaps', name, /^[A-Za-z0-9._-]+\.bcmap$/)));
    return { cMapData, isCompressed: true };
  }
}

export class LocalStandardFontDataFactory {
  async fetch({ filename }) {
    return new Uint8Array(await readFile(assetPath('standard_fonts', filename, /^[A-Za-z0-9._-]+\.(?:pfb|ttf)$/i)));
  }
}

let pdfjsPromise;
async function pdfjs() {
  pdfjsPromise ??= import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjsPromise;
}

const knownPdfErrors = new Set(['InvalidPDFException', 'FormatError', 'MissingPDFException', 'XRefParseException']);
function skipped(reason) { return { status: 'skipped', reason }; }

function normalizePage(items) {
  return items.map((item) => typeof item.str === 'string' ? item.str.trim() : '')
    .filter(Boolean).join(' ').replace(/\r\n?/g, '\n').replace(/[\t ]+/g, ' ');
}

async function readPage(page, remaining, pendingStreams) {
  const stream = page.streamTextContent();
  const reader = stream.getReader();
  const items = [];
  let codePoints = 0;
  let done = false;
  let handedOff = false;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) { done = true; break; }
      for (const item of part.value?.items ?? []) {
        const value = typeof item.str === 'string' ? item.str.trim().replace(/\r\n?/g, '\n').replace(/[\t ]+/g, ' ') : '';
        if (!value) continue;
        const length = [...value].length + (items.length ? 1 : 0);
        codePoints += length;
        if (codePoints > remaining) {
          handedOff = true;
          pendingStreams.push(async () => { await reader.cancel().catch(() => {}); reader.releaseLock(); });
          return { exceeded: true, text: '' };
        }
        items.push(value);
      }
    }
    return { exceeded: false, text: normalizePage(items.map((str) => ({ str }))) };
  } finally {
    if (!done && !handedOff) {
      handedOff = true;
      pendingStreams.push(async () => { await reader.cancel().catch(() => {}); reader.releaseLock(); });
    }
    if (done) reader.releaseLock();
  }
}

/** Extract local, bounded PDF text. Parser/module failures outside known invalid-PDF cases propagate. */
export async function extractPdf(input, limits = {}) {
  const result = await preflightPdf(input, limits);
  if (result.status !== 'ok') return result;
  try {
    if (!result.pages.some(({ text }) => /\S/u.test(text))) return skipped('no_text');
    return { status: 'ok', pages: result.pages, totalCodePoints: result.totalCodePoints };
  }
  finally {
    await result.task.destroy().catch(() => {});
  }
}

/** Open and validate the complete document while retaining ownership for a caller that needs page rendering. */
export async function preflightPdf(input, limits = {}) {
  const maxBytes = limits.maxBytes ?? MAX_BYTES;
  const maxPages = limits.maxPages ?? MAX_PAGES;
  const maxCodePoints = limits.maxCodePoints ?? MAX_CODE_POINTS;
  const bytes = Uint8Array.from(input);
  if (bytes.byteLength > maxBytes) return skipped('oversize');

  let task;
  let retained = false;
  const pendingStreams = [];
  try {
    const { getDocument } = await pdfjs();
    task = getDocument({
      data: bytes,
      isEvalSupported: false,
      stopAtErrors: true,
      enableXfa: false,
      useWorkerFetch: false,
      useSystemFonts: false,
      CMapReaderFactory: LocalCMapReaderFactory,
      StandardFontDataFactory: LocalStandardFontDataFactory,
    });
    const doc = await task.promise;
    const metadata = await doc.getMetadata();
    if (metadata.info?.EncryptFilterName) return skipped('encrypted');
    if (doc.numPages > maxPages) return skipped('too_many_pages');

    const pages = [];
    let totalCodePoints = 0;
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      const result = await readPage(page, maxCodePoints - totalCodePoints, pendingStreams);
      if (result.exceeded) return skipped('too_much_text');
      totalCodePoints += [...result.text].length;
      pages.push({ page: pageNumber, text: result.text });
    }
    for (const cancel of pendingStreams) await cancel();
    pendingStreams.length = 0;
    retained = true;
    return { status: 'ok', task, doc, pages, totalCodePoints };
  } catch (error) {
    if (error?.name === 'PasswordException') return skipped('encrypted');
    if (knownPdfErrors.has(error?.name)) return skipped('invalid_pdf');
    throw error;
  } finally {
    if (task && !retained) await task.destroy().catch(() => {});
    if (!retained) for (const cancel of pendingStreams) await cancel();
  }
}

export const PDF_LIMITS = Object.freeze({ maxBytes: MAX_BYTES, maxPages: MAX_PAGES, maxCodePoints: MAX_CODE_POINTS });
