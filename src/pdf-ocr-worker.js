import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preflightPdf } from './pdf-extract.js';
import { openPdfOcrSession } from './pdf-ocr.js';

export const PDF_OCR_PROTOCOL_VERSION = 1;
export const PDF_OCR_LIMITS = Object.freeze({ bytes: 1_000_000, pages: 100,
  nativeCodePoints: 250_000, ocrCodePoints: 8_192 });

export const PDF_OCR_REASONS = new Set(['startup_timeout', 'page_timeout', 'run_budget', 'page_budget',
  'worker_exit', 'protocol_error', 'rss_limit', 'rss_unavailable', 'render_error',
  'runtime_unavailable', 'native_timeout', 'native_error', 'invalid_pdf', 'encrypted',
  'oversize', 'too_many_pages', 'too_much_text']);
const OUTCOMES = new Set(['indexed', 'no_text', 'no_hit', 'pixel_limit', 'invalid_geometry',
  'canvas_limit', 'png_limit', 'render_error', 'runtime_unavailable', 'no_paint', 'low_confidence', 'no_tokens']);
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const exact = (frame, required, optional = []) => isRecord(frame)
  && required.every((key) => Object.hasOwn(frame, key))
  && Object.keys(frame).every((key) => required.includes(key) || optional.includes(key));
const codePoints = (value) => [...value].length;
const validPageNumbers = (pages) => Array.isArray(pages) && pages.length <= PDF_OCR_LIMITS.pages
  && pages.every((page) => Number.isSafeInteger(page) && page > 0);

export function createPdfOcrFrameValidator(mode) {
  if (!['native', 'ocr'].includes(mode)) {
    throw new TypeError('invalid validator configuration');
  }
  let state = 'hello', pages = null, dispatched = new Set(), pending = null;
  return (direction, frame) => {
    if (!['toParent', 'toChild'].includes(direction) || !isRecord(frame) || typeof frame.type !== 'string') return false;
    const from = (type, dir) => frame.type === type && direction === dir;
    const accept = (next) => { state = next; return true; };
    if (state === 'hello' && from('hello', 'toParent') && exact(frame, ['type', 'version', 'mode'])
      && frame.version === PDF_OCR_PROTOCOL_VERSION && frame.mode === mode) return accept('start');
    if (state === 'start' && from('start', 'toChild') && exact(frame, ['type', 'bytes'], ['pages'])
      && Buffer.isBuffer(frame.bytes) && frame.bytes.length <= PDF_OCR_LIMITS.bytes
      && (frame.pages === undefined || (validPageNumbers(frame.pages) && new Set(frame.pages).size === frame.pages.length))) {
      pages = frame.pages ? new Set(frame.pages) : null;
      return accept(mode === 'native' ? 'native' : 'ready');
    }
    if (['start', 'native', 'ready', 'page'].includes(state) && from('done', 'toParent')
      && exact(frame, ['type'], ['reason']) && (frame.reason === undefined || PDF_OCR_REASONS.has(frame.reason))) return accept('done');
    if (state === 'native' && from('native', 'toParent') && exact(frame, ['type', 'pages'])
      && Array.isArray(frame.pages) && frame.pages.length <= PDF_OCR_LIMITS.pages) {
      let total = 0, previous = 0;
      if (!frame.pages.every((item) => exact(item, ['page', 'text']) && Number.isSafeInteger(item.page)
        && item.page > previous && typeof item.text === 'string'
        && ((total += codePoints(item.text)) <= PDF_OCR_LIMITS.nativeCodePoints) && (previous = item.page))) return false;
      return accept('nativeDone');
    }
    if (state === 'nativeDone' && from('done', 'toParent') && exact(frame, ['type'])) return accept('done');
    if (state === 'ready' && from('ready', 'toParent') && exact(frame, ['type'])) return accept('page');
    if (state === 'page' && mode === 'ocr' && from('page', 'toChild') && exact(frame, ['type', 'number'])
      && Number.isSafeInteger(frame.number) && frame.number > 0 && (!pages || pages.has(frame.number))
      && !dispatched.has(frame.number)) { pending = frame.number; dispatched.add(frame.number); return true; }
    if (state === 'page' && mode === 'ocr' && from('result', 'toParent')
      && exact(frame, ['type', 'number', 'outcome'], ['text', 'tokenText', 'truncated'])
      && Number.isSafeInteger(frame.number) && frame.number === pending && OUTCOMES.has(frame.outcome)
      && (frame.text === undefined || (typeof frame.text === 'string' && codePoints(frame.text) <= PDF_OCR_LIMITS.ocrCodePoints))
      && (frame.tokenText === undefined || (typeof frame.tokenText === 'string' && codePoints(frame.tokenText) <= PDF_OCR_LIMITS.ocrCodePoints))
      && (frame.truncated === undefined || typeof frame.truncated === 'boolean')
      && (frame.outcome !== 'indexed' || (typeof frame.text === 'string' && typeof frame.tokenText === 'string'))) {
      pending = null; return true;
    }
    if (state === 'page' && mode === 'ocr' && from('finish', 'toChild') && exact(frame, ['type'])) return accept('finished');
    if (state === 'finished' && from('done', 'toParent') && exact(frame, ['type'])) return accept('done');
    return false;
  };
}

export async function runPdfOcrWorker({ send, onMessage, exit }, {
  preflight = preflightPdf, createRecognizer = openPdfOcrSession,
  mode = process.env.SYNAPTREE_PDF_OCR_MODE === 'native' ? 'native' : 'ocr',
} = {}) {
  if (typeof send !== 'function' || typeof onMessage !== 'function' || typeof exit !== 'function') {
    throw new TypeError('transport requires send, onMessage and exit');
  }
  const validate = createPdfOcrFrameValidator(mode);
  let session;
  let ended = false;
  const finish = async (reason, success = false) => {
    if (ended) return;
    ended = true;
    try { await session?.close?.(); } catch { /* cleanup errors are not sent over IPC */ }
    try {
      const frame = reason ? { type: 'done', reason } : { type: 'done' };
      if (reason || success) { if (validate('toParent', frame)) send(frame); }
    } finally { exit(0); }
  };
  const hello = { type: 'hello', version: PDF_OCR_PROTOCOL_VERSION, mode };
  if (validate('toParent', hello)) send(hello);
  onMessage(async (frame) => {
    if (ended || !validate('toChild', frame)) {
      await finish('protocol_error');
      return;
    }
    if (frame.type !== 'start') {
      if (mode === 'ocr' && frame.type === 'page') {
        try {
          const result = await session.recognize(frame.number);
          const outcome = result.outcome === 'indexed' ? 'indexed' : result.outcome;
          const reply = { type: 'result', number: frame.number, outcome };
          if (outcome === 'indexed') Object.assign(reply, { text: result.text, tokenText: result.tokenText,
            truncated: Boolean(result.truncated) });
          if (!validate('toParent', reply)) await finish('render_error');
          else send(reply);
        } catch {
          const reply = { type: 'result', number: frame.number, outcome: 'render_error' };
          if (!validate('toParent', reply)) await finish('render_error');
          else send(reply);
        }
      } else if (frame.type === 'finish') {
        await finish(undefined, true);
      }
      return;
    }
    try {
      if (mode === 'ocr') {
        session = await createRecognizer(frame.bytes);
        const ready = { type: 'ready' };
        if (!validate('toParent', ready)) await finish('protocol_error');
        else send(ready);
        return;
      }
      const result = await preflight(frame.bytes);
      if (result.status !== 'ok') {
        const reason = PDF_OCR_REASONS.has(result.reason) ? result.reason : 'native_error';
        await finish(reason);
        return;
      }
      {
        const native = { type: 'native', pages: result.pages };
        const count = Array.isArray(result.pages) ? result.pages.length : 0;
        const chars = Array.isArray(result.pages) ? result.pages.reduce((sum, page) =>
          sum + (typeof page?.text === 'string' ? codePoints(page.text) : 0), 0) : 0;
        try {
          if (count > PDF_OCR_LIMITS.pages) await finish('too_many_pages');
          else if (chars > PDF_OCR_LIMITS.nativeCodePoints) await finish('too_much_text');
          else if (!validate('toParent', native)) await finish('native_error');
          else { send(native); await finish(undefined, true); }
        } finally { await result.task.destroy().catch(() => {}); }
      }
    } catch (error) {
      await finish(error?.message === 'runtime_unavailable' ? 'runtime_unavailable'
        : mode === 'ocr' ? 'render_error' : 'native_error');
    }
  });
}

if (process.send && process.on && isAbsolute(process.argv[1] ?? '')
  && fileURLToPath(import.meta.url) === process.argv[1]) {
  const mode = process.argv[2] === 'native' ? 'native' : 'ocr';
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  process.env.SYNAPTREE_PDF_OCR_MODE = mode;
  runPdfOcrWorker({ send: (frame) => process.send(frame),
    onMessage: (handler) => process.on('message', handler), exit: (code) => process.exit(code) })
    .catch(() => process.exit(1));
}
