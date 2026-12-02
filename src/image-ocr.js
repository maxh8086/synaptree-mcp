// Local OCR for PNG and JPEG images in search_documents. The recogniser is injected (recognise(bytes, {signal}) ->
// {text, confidence}); the Tesseract packages are optional peers loaded only when recognition is explicitly requested.
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { capDocumentText, DOCUMENT_TEXT_LIMIT } from './document.js';

export const IMAGE_EXTRACTION_VERSION = 1;
export const IMAGE_LIMITS = Object.freeze({
  maxBytes: 5 * 1024 * 1024,
  maxPixels: 20_000_000,
  minConfidence: 50,
  maxCodePoints: DOCUMENT_TEXT_LIMIT,
  imageTimeoutMs: 30_000,
  initTimeoutMs: 60_000,
  maxAttempts: 200,
  budgetMs: 5 * 60_000,
});

// Versions are pinned here and in package.json (optional peerDependencies); a different installed version counts as missing.
export const OCR_PACKAGES = Object.freeze([
  { name: 'tesseract.js', version: '7.0.0', key: 'tesseract' },
  { name: 'tesseract.js-core', version: '7.0.0', key: 'core' },
  { name: '@tesseract.js-data/eng', version: '1.0.0', key: 'eng' },
]);

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg']);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const isImageFile = (rel) => IMAGE_EXTENSIONS.has(path.extname(rel).toLowerCase());
export const newImageRun = () => ({ attempts: 0, startedAt: Date.now() });

// Width and height from the PNG IHDR chunk or the first JPEG start-of-frame segment. Null when the header is not usable.
export function imageHeader(input) {
  const b = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (b.length >= 24 && b.subarray(0, 8).equals(PNG_SIGNATURE) && b.toString('latin1', 12, 16) === 'IHDR') {
    const width = b.readUInt32BE(16), height = b.readUInt32BE(20);
    return width > 0 && height > 0 ? { format: 'png', width, height } : null;
  }
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === undefined) return null;
    if (marker === 0xff) { i += 1; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null;
    if (i + 4 > b.length) return null;
    const length = b.readUInt16BE(i + 2);
    if (length < 2) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 9 > b.length) return null;
      const height = b.readUInt16BE(i + 5), width = b.readUInt16BE(i + 7);
      return width > 0 && height > 0 ? { format: 'jpeg', width, height } : null;
    }
    i += 2 + length;
  }
  return null;
}

// Mean confidence below the floor, or no text at all, is no_text. Text follows the Markdown cap and token rules.
export function scoreRecognition(result, limits = IMAGE_LIMITS) {
  const text = String(result?.text ?? '').replace(/\r\n?/g, '\n').trim();
  const confidence = Number(result?.confidence);
  if (!text || !(confidence >= limits.minConfidence)) return { status: 'no_text' };
  const capped = capDocumentText(text, limits.maxCodePoints);
  return { status: 'indexed', text: capped.text, tokenText: capped.tokenText, truncated: capped.truncated };
}

// Recognition failure with a reason the caller records as the pending outcome.
export class RecogniserFailure extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

function within(promise, ms, onLate) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => { settled = true; reject(new RecogniserFailure('timeout')); }, ms);
    promise.then((value) => {
      clearTimeout(timer);
      if (settled) onLate?.(value);
      else { settled = true; resolve(value); }
    }, (error) => {
      clearTimeout(timer);
      if (!settled) { settled = true; reject(error); }
    });
  });
}

const stop = async (worker) => { try { await worker?.terminate?.(); } catch { /* already gone */ } };
const asFailure = (error) => error instanceof RecogniserFailure ? error : new RecogniserFailure('recogniser_error');

// One worker at a time, created on first need. A timeout, rejection or crash terminates it; the next image starts a new one.
export function createOcrSession({ start, limits = IMAGE_LIMITS } = {}) {
  let current = null;
  let closed = false;

  const retire = async (slot) => {
    if (current === slot) current = null;
    slot.dead = true;
    const worker = slot.worker;
    slot.worker = null;
    await stop(worker);
  };

  const open = () => {
    const slot = { worker: null, dead: false, ready: null };
    slot.ready = within(Promise.resolve().then(() => start()), limits.initTimeoutMs, (late) => {
      if (slot.dead) stop(late); else slot.worker = late;
    }).then((worker) => {
      if (slot.dead) { stop(worker); throw new RecogniserFailure('recogniser_error'); }
      slot.worker = worker;
      return slot;
    });
    return slot;
  };

  async function ready() {
    if (closed) throw new RecogniserFailure('recogniser_error');
    current ??= open();
    const slot = current;
    try { return await slot.ready; } catch (error) {
      await retire(slot);
      throw asFailure(error);
    }
  }

  return {
    async recognise(bytes) {
      const slot = await ready();
      const abort = new AbortController();
      try {
        return await within(Promise.resolve().then(() => slot.worker.recognise(bytes, { signal: abort.signal })), limits.imageTimeoutMs);
      } catch (error) {
        abort.abort();
        await retire(slot);
        throw asFailure(error);
      }
    },
    async close() {
      closed = true;
      const slot = current;
      current = null;
      if (slot) await retire(slot);
    },
  };
}

// Outcome for one image's bytes. Header and pixel rejections are versioned skips; missing packages, budget and recogniser
// failures are pending. `session` null means recognition is unavailable in this run.
export async function recogniseImage(bytes, { session = null, run = newImageRun(), limits = IMAGE_LIMITS } = {}) {
  const header = imageHeader(bytes);
  if (!header) return { status: 'skipped', reason: 'invalid_image' };
  if (header.width * header.height > limits.maxPixels) return { status: 'skipped', reason: 'too_many_pixels' };
  if (!session) return { status: 'pending', reason: 'ocr_unavailable' };
  const now = run.now ?? Date.now;
  if (run.attempts >= limits.maxAttempts) return { status: 'pending', reason: 'over_cap' };
  if (now() - run.startedAt >= limits.budgetMs) return { status: 'pending', reason: 'time_budget' };
  run.attempts++;
  let result;
  try { result = await session.recognise(bytes); } catch (error) {
    return { status: 'pending', reason: asFailure(error).reason };
  }
  return scoreRecognition(result, limits);
}

// Resolves the optional packages. `modulesDir` may name a node_modules folder (or its parent) for resolution.
export function resolveOcrPackages({ modulesDir } = {}) {
  const base = modulesDir ? (path.basename(modulesDir) === 'node_modules' ? path.dirname(modulesDir) : modulesDir) : null;
  const requireFrom = createRequire(base ? path.join(base, 'synaptree-ocr-resolver.cjs') : import.meta.url);
  const paths = {};
  const missing = [];
  for (const pkg of OCR_PACKAGES) {
    try {
      const manifestPath = requireFrom.resolve(`${pkg.name}/package.json`);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest.version !== pkg.version) { missing.push(`${pkg.name}@${pkg.version} (found ${manifest.version})`); continue; }
      const dir = path.dirname(manifestPath);
      if (pkg.key === 'tesseract') paths.tesseract = path.join(dir, manifest.main ?? 'index.js');
      else paths[pkg.key] = dir;
    } catch {
      missing.push(`${pkg.name}@${pkg.version}`);
    }
  }
  return { ok: missing.length === 0, missing, paths };
}

// Starts a Tesseract worker fully offline: local language data, local core, no disk cache, errors routed to a no-op.
export async function startTesseract(paths) {
  const mod = await import(pathToFileURL(paths.tesseract).href);
  const Tesseract = mod.default ?? mod;
  const worker = await Tesseract.createWorker('eng', 1, {
    langPath: path.join(paths.eng, '4.0.0_best_int'),
    corePath: paths.core,
    cacheMethod: 'none',
    gzip: true,
    errorHandler: () => {},
    logger: () => {},
  });
  return {
    recognise: async (bytes) => {
      const { data } = await worker.recognize(Buffer.from(bytes));
      return { text: data.text, confidence: data.confidence };
    },
    terminate: () => worker.terminate(),
  };
}
