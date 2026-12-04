import { documentTokens, DOCUMENT_TOKEN_RE } from './document.js';

export function validateDocumentQuery(value) {
  const query = String(value ?? '').trim();
  const length = [...query].length;
  const tokens = documentTokens(query);
  if (length < 1 || length > 200 || tokens.length < 1 || tokens.length > 10) return null;
  return { query, tokens };
}

function locateToken(text, wanted) {
  const matches = [...String(text).matchAll(DOCUMENT_TOKEN_RE)];
  for (const token of wanted) {
    const match = matches.find(([value]) => value.normalize('NFKC').toLowerCase() === token);
    if (match) {
      const start = [...String(text).slice(0, match.index)].length;
      return { start, length: [...match[0]].length };
    }
  }
  return null;
}

export function documentExcerpt(text, wanted, maxLength = 240) {
  const points = [...String(text)];
  const found = locateToken(text, wanted);
  if (!found) return null;
  if (found.length > maxLength) {
    const excerpt = points.slice(found.start, found.start + maxLength).join('');
    return { excerpt, offset: found.start };
  }
  const spare = maxLength - found.length;
  let before = Math.min(80, spare);
  let after = Math.min(160, spare - before);
  let start = Math.max(0, found.start - before);
  let end = Math.min(points.length, found.start + found.length + after);
  let unused = maxLength - (end - start);
  if (start === 0 && unused) end = Math.min(points.length, end + unused);
  unused = maxLength - (end - start);
  if (end === points.length && unused) start = Math.max(0, start - unused);
  return { excerpt: points.slice(start, end).join(''), offset: found.start };
}

export function formatDocumentHit(row, wanted) {
  const match = documentExcerpt(row.document_content ?? '', wanted);
  if (!match) return null;
  const result = { file: row.file_path };
  if (row.document_format === 'pdf') result.page = Number(row.page?.toNumber?.() ?? row.page);
  else if (row.document_format !== 'image') {
    let line = Number(row.start_line?.toNumber?.() ?? row.start_line ?? 1);
    const prefix = [...String(row.document_content)].slice(0, match.offset);
    for (const point of prefix) if (point === '\n') line++;
    result.line = line;
  }
  result.excerpt = match.excerpt;
  result.source_truncated = !!row.document_truncated;
  // OCR text has no line or page; the marker tells a reader the text was recognised, not copied from the file.
  if (row.document_format === 'image') result.ocr = true;
  if (row.document_format === 'pdf' && row.document_ocr === true) result.ocr = true;
  return result;
}

export function documentSearchResponse({ rows, limit, truncated_sources = 0, skipped_documents = 0, maxBytes = 128 * 1024 }) {
  const hits = rows.map((row) => row.hit).filter(Boolean);
  const results = hits.slice(0, limit);
  const hasMoreAtLimit = hits.length > limit;
  const response = { results, limit, has_more: hasMoreAtLimit, partial: truncated_sources > 0 || skipped_documents > 0,
    truncated_sources, skipped_documents, truncated: false };
  while (results.length && Buffer.byteLength(JSON.stringify(response), 'utf8') > maxBytes) {
    results.pop();
    response.truncated = true;
    response.has_more = true;
  }
  return response;
}
