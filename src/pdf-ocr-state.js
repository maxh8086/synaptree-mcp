import crypto from 'node:crypto';
import { documentTokenDigests, capDocumentText } from './document.js';

const PINNED_POLICY = Object.freeze({
  renderer: 'pdfjs-dist@4.10.38',
  canvas: '@napi-rs/canvas@0.1.100',
  engine: 'tesseract.js@7.0.0',
  core: 'tesseract.js-core@7.0.0',
  languageData: 'eng@1.0.0',
  language: 'eng',
  limits: Object.freeze({ dpi: 200, pixel: 20_000_000, side: 8_192,
    canvasLiveBytes: 160 * 1024 * 1024, png: 5 * 1024 * 1024, confidence: 35,
    pageText: 8_192, documentText: 250_000, fileBytes: 1_000_000, pages: 100 }),
});

export const PDF_OCR_FILE_LIMIT = 100;
export const PDF_OCR_PAGE_BUDGET = 200;
export const PDF_OCR_DOCUMENT_LIMIT = 250_000;
export const PDF_OCR_PAGE_LIMIT = 8192;
export const PAGE_STATES = Object.freeze(['unattempted', 'pending', 'no_hit', 'rejected', 'recognized']);
export const PENDING_REASONS = Object.freeze(['startup_timeout', 'page_timeout', 'run_budget', 'page_budget',
  'worker_exit', 'protocol_error', 'rss_limit', 'rss_unavailable', 'render_error', 'runtime_unavailable']);
export const REJECTED_REASONS = Object.freeze(['pixel_limit', 'invalid_geometry', 'canvas_limit', 'png_limit', 'output_limit']);
export const NO_HIT_REASONS = Object.freeze(['no_paint', 'low_confidence', 'no_tokens', 'no_text', 'no_hit']);
export const NATIVE_REASONS = Object.freeze(['native_timeout', 'native_error', 'invalid_pdf', 'encrypted',
  'oversize', 'too_many_pages', 'too_much_text', 'no_text']);
const reasons = new Set([...PENDING_REASONS, ...REJECTED_REASONS, ...NO_HIT_REASONS, ...NATIVE_REASONS]);
const clone = (value) => value == null ? value : structuredClone(value);
const ordinal = (value) => String(value ?? '').replaceAll('\\', '/');
const points = (value) => [...String(value ?? '')].length;

export function pdfOcrCacheKey({ tenant, project, path, sha256, revision = PDF_OCR_REVISION }) {
  return [tenant, project, path, sha256, revision].map((value) => String(value ?? '')).join('\0');
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort()
    .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

export const PDF_OCR_REVISION = pdfOcrPolicyRevision(PINNED_POLICY);

export function pdfOcrPolicyRevision(policy) {
  return `pdf-ocr-${crypto.createHash('sha256').update(stable(policy)).digest('hex').slice(0, 16)}`;
}

export function createPdfOcrPolicy({ renderer, engine, language, limits, canvas, core, languageData }) {
  const policy = { renderer, canvas, engine, core, languageData, language, limits: clone(limits) };
  return Object.freeze({ ...policy, revision: pdfOcrPolicyRevision(policy) });
}

export function serializePdfOcrPages(input) {
  const list = Array.isArray(input) ? input : Object.entries(input ?? {})
    .map(([page, row]) => ({ page: Number(page), ...row }));
  return JSON.stringify(list.filter((row) => Number.isSafeInteger(row.page) && row.page > 0
    && PAGE_STATES.includes(row.state)).sort((a, b) => a.page - b.page).slice(0, PDF_OCR_FILE_LIMIT)
    .map((row) => ({ page: row.page, state: row.state,
      ...(reasons.has(row.reason) ? { reason: row.reason } : {}), attempted: Boolean(row.attempted) })));
}

export function parsePdfOcrPages(json) {
  try {
    const parsed = typeof json === 'string' ? JSON.parse(json) : json;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    return parsed.filter((row) => row && Number.isSafeInteger(row.page) && row.page > 0
      && !seen.has(row.page) && PAGE_STATES.includes(row.state) && (seen.add(row.page), true))
      .slice(0, PDF_OCR_FILE_LIMIT).map((row) => ({ page: row.page, state: row.state,
        reason: reasons.has(row.reason) ? row.reason : undefined, attempted: Boolean(row.attempted) }));
  } catch {
    return [];
  }
}

function pageHasOcr(resource) {
  return resource?.document_ocr === true && typeof resource.document_ocr_revision === 'string';
}

export function selectDuePdfOcrPages(file, { revision = PDF_OCR_REVISION, force = false } = {}) {
  const rows = parsePdfOcrPages(file?.pdf_ocr_pages);
  if (force) return orderPdfOcrPages(rows, true).filter((row) =>
    ['unattempted', 'pending', 'recognized', 'rejected', 'no_hit'].includes(row.state));
  return orderPdfOcrPages(rows).filter((row) => row.state === 'unattempted' || row.state === 'pending'
    || file?.pdf_ocr_revision !== revision);
}

export function hasPdfOcrWork(file, { enabled = true, revision = PDF_OCR_REVISION, force = false,
  resources = [] } = {}) {
  if (!file) return false;
  const rows = parsePdfOcrPages(file.pdf_ocr_pages);
  if (file.pdf_native_pending) return true;
  if (!enabled) return resources.some(pageHasOcr);
  return file.pdf_ocr_revision !== revision || selectDuePdfOcrPages(file, { revision, force }).length > 0;
}

function nativeText(resource) {
  return typeof resource?.pdf_ocr_native_text === 'string'
    ? resource.pdf_ocr_native_text : String(resource?.documentContent ?? '');
}

function restoreResource(resource) {
  const next = clone(resource);
  if (pageHasOcr(next)) {
    if (typeof next.pdf_ocr_native_text === 'string') {
      next.documentContent = next.pdf_ocr_native_text;
      next.documentTokenContent = next.pdf_ocr_native_text;
      next.document_terms = documentTokenDigests(next.pdf_ocr_native_text).join(' ');
    }
    delete next.document_ocr;
    delete next.document_ocr_revision;
    delete next.pdf_ocr_native_text;
    delete next.documentTruncated;
  }
  return next;
}

function resourceFor(resources, page) {
  return resources.find((resource) => resource?.page === page);
}

function clipResult(text, tokenText, budget) {
  const clippedText = capDocumentText(text, Math.min(PDF_OCR_PAGE_LIMIT, Math.max(0, budget)));
  const clippedTokens = capDocumentText(tokenText, Math.min(PDF_OCR_PAGE_LIMIT, Math.max(0, budget)));
  return { text: clippedText.text, tokenText: clippedTokens.tokenText,
    truncated: clippedText.truncated || clippedTokens.truncated || points(text) > clippedText.text.length };
}

export function mergePageResult(rows, resources, page, result,
  { limit = PDF_OCR_DOCUMENT_LIMIT } = {}) {
  const target = resourceFor(resources, page);
  if (!target) return { state: 'rejected', reason: 'output_limit', attempted: true, resources };
  const otherNative = resources.reduce((sum, resource) => sum + points(nativeText(resource)), 0);
  const otherOcr = resources.reduce((sum, resource) => sum + (resource.page !== page
    && pageHasOcr(resource) ? points(resource.documentContent) : 0), 0);
  const available = Math.max(0, limit - otherNative - otherOcr);
  const clipped = clipResult(result.text ?? '', result.tokenText ?? result.text ?? '', available);
  const tokenDigests = documentTokenDigests(result.tokenText ?? result.text ?? '');
  if (tokenDigests.length > 0 && documentTokenDigests(clipped.tokenText).length === 0
    && documentTokenDigests(capDocumentText(result.tokenText ?? result.text ?? '', PDF_OCR_PAGE_LIMIT).tokenText).length > 0) {
    return { state: 'rejected', reason: 'output_limit', attempted: true, resources };
  }
  if (tokenDigests.length === 0 || documentTokenDigests(clipped.tokenText).length === 0) {
    return { state: 'no_hit', reason: 'no_tokens', attempted: true,
      resources: resources.map((resource) => resource.page === page ? restoreResource(resource) : resource) };
  }
  const updated = resources.map((resource) => resource.page === page ? {
    ...resource,
    ...(typeof resource.pdf_ocr_native_text === 'string'
      ? {} : { pdf_ocr_native_text: String(resource.documentContent ?? '') }),
    documentContent: clipped.text,
    documentTokenContent: clipped.tokenText,
    document_terms: documentTokenDigests(clipped.tokenText).join(' '),
    documentTruncated: Boolean(result.truncated || clipped.truncated),
    document_ocr: true,
    document_ocr_revision: result.revision ?? PDF_OCR_REVISION,
  } : resource);
  return { state: 'recognized', resources: updated };
}

export function transitionPdfOcr(file, resources, event, data = {}) {
  const next = clone(file ?? {});
  let pages = (resources ?? []).map(clone);
  let rows = parsePdfOcrPages(next.pdf_ocr_pages);
  const reset = (dropOcr) => {
    if (dropOcr) pages = pages.map(restoreResource);
    next.pdf_ocr_attempted = false;
    next.pdf_ocr_partial = true;
    next.pdf_ocr_revision = data.revision ?? PDF_OCR_REVISION;
    next.pdf_ocr_pages = serializePdfOcrPages((data.pages ?? rows.map((row) => row.page))
      .map((page) => ({ page, state: 'unattempted', attempted: false })));
  };
  if (event === 'disable') return { file: next, resources: pages };
  if (event === 'delete') return { file: {}, resources: [] };
  if (event === 'purge' || event === 'refresh_disabled') {
    pages = pages.map(restoreResource);
    delete next.pdf_ocr_revision;
    delete next.pdf_ocr_attempted;
    delete next.pdf_ocr_partial;
    delete next.pdf_ocr_pages;
    return { file: next, resources: pages };
  }
  if (event === 'hash_changed') {
    rows = [];
    next.pdf_ocr_pages = '[]';
    delete next.pdf_ocr_revision;
    delete next.pdf_ocr_attempted;
    pages = pages.map(restoreResource);
    next.sha256 = data.sha256;
    next.pdf_ocr_attempted = false;
    next.pdf_ocr_partial = true;
    return { file: next, resources: pages };
  }
  if (event === 'revision_changed') {
    reset(true);
    return { file: next, resources: pages };
  }
  if (event === 'force') return { file: next, resources: pages };
  if (event === 'enumeration_failed') {
    next.pdf_ocr_attempted = true;
    next.pdf_ocr_partial = true;
    return { file: next, resources: pages };
  }
  if (event === 'native_failed') {
    next.document_status = 'skipped';
    next.document_skip_reason = NATIVE_REASONS.includes(data.reason) ? data.reason : 'native_error';
    next.pdf_native_pending = true;
    next.pdf_ocr_partial = true;
    return { file: next, resources: pages };
  }
  if (event === 'native_result') {
    next.document_status = data.status;
    next.document_skip_reason = NATIVE_REASONS.includes(data.reason) ? data.reason : undefined;
    next.pdf_native_pending = data.pending === true;
    return { file: next, resources: pages };
  }
  if (event === 'enumerated') {
    next.pdf_ocr_revision = data.revision ?? PDF_OCR_REVISION;
    next.pdf_ocr_pages = serializePdfOcrPages(data.pages.map((page) =>
      ({ page, state: 'unattempted', attempted: false })));
    return { file: next, resources: pages };
  }
  if (event === 'page_result') {
    const { page, outcome, reason, text = '', tokenText = text } = data;
    const prior = rows.find((row) => row.page === page) ?? { page, state: 'unattempted', attempted: false };
    const terminalNoHit = ['no_paint', 'no_hit', 'low_confidence', 'no_tokens', 'no_text'].includes(outcome);
    const result = outcome === 'indexed'
      ? mergePageResult(rows, pages, page, { text, tokenText, truncated: data.truncated, revision: data.revision },
        { limit: data.documentLimit ?? PDF_OCR_DOCUMENT_LIMIT })
      : null;
    const terminalReject = ['pixel_limit', 'invalid_geometry', 'canvas_limit', 'png_limit', 'output_limit']
      .includes(outcome) || result?.reason === 'output_limit';
    const state = result?.state === 'recognized' ? 'recognized'
      : result?.state === 'no_hit' || terminalNoHit ? 'no_hit'
      : terminalReject ? 'rejected' : 'pending';
    if (result?.state === 'recognized') pages = result.resources;
    else if (result?.state === 'no_hit' || terminalNoHit || terminalReject) pages = pages.map((resource) =>
      resource.page === page ? restoreResource(resource) : resource);
    const code = result?.reason ?? reason ?? outcome;
    const row = { page, state, attempted: data.dispatched === false ? prior.attempted : true,
      ...(reasons.has(code) ? { reason: code } : {}) };
    next.pdf_ocr_pages = serializePdfOcrPages([...rows.filter((row) => row.page !== page), row]);
    next.pdf_ocr_attempted = true;
    next.pdf_ocr_partial = parsePdfOcrPages(next.pdf_ocr_pages)
      .some((row) => ['unattempted', 'pending', 'rejected'].includes(row.state)) || Boolean(next.pdf_native_pending);
    return { file: next, resources: pages };
  }
  return { file: next, resources: pages };
}

export function orderPdfOcrFiles(files) {
  return [...files].sort((a, b) => Number(Boolean(a.pdf_ocr_attempted))
    - Number(Boolean(b.pdf_ocr_attempted)) || (ordinal(a.path ?? a.relativePath) < ordinal(b.path ?? b.relativePath)
      ? -1 : ordinal(a.path ?? a.relativePath) > ordinal(b.path ?? b.relativePath) ? 1 : 0));
}

export function orderPdfOcrPages(rows, force = false) {
  return [...rows].sort((a, b) => Number(a.attempted || (!force && a.state !== 'unattempted'))
    - Number(b.attempted || (!force && b.state !== 'unattempted')) || a.page - b.page);
}

export function createPdfOcrSlotCounter(limit = PDF_OCR_PAGE_BUDGET) {
  let used = 0;
  return Object.freeze({
    reserve() { if (used >= limit) return false; used++; return true; },
    settle(outcome) { if (outcome === 'no_paint' && used > 0) used--; },
    get used() { return used; },
    get remaining() { return limit - used; },
  });
}

export function countPdfOcrCoverage(files, { enabled = true } = {}) {
  const out = { pending_pages: 0, rejected_pages: 0, partial_files: 0, rejected_by_reason: {} };
  if (!enabled) return out;
  for (const file of files) {
    const rows = parsePdfOcrPages(file.pdf_ocr_pages);
    out.pending_pages += rows.filter((row) => ['unattempted', 'pending'].includes(row.state)).length;
    for (const row of rows.filter((entry) => entry.state === 'rejected')) {
      out.rejected_pages++;
      if (REJECTED_REASONS.includes(row.reason)) {
        out.rejected_by_reason[row.reason] = (out.rejected_by_reason[row.reason] ?? 0) + 1;
      }
    }
    if (file.pdf_ocr_partial || rows.some((row) => ['unattempted', 'pending', 'rejected'].includes(row.state))) {
      out.partial_files++;
    }
  }
  return out;
}
