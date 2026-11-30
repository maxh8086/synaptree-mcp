import crypto from 'node:crypto';

export const DOCUMENT_EXTRACTION_VERSION = 1;
export const DOCUMENT_TEXT_LIMIT = 8192;
export const DOCUMENT_TOKEN_RE = /[\p{L}\p{N}]+/gu;

export function documentTokens(text) {
  return [...String(text).matchAll(DOCUMENT_TOKEN_RE)].map(([token]) => token.normalize('NFKC').toLowerCase());
}

export function documentTokenDigests(text) {
  return [...new Set(documentTokens(text).map((token) => crypto.createHash('sha256').update(token, 'utf8').digest('hex')))].sort();
}

export function documentScope(userId, project) {
  return `s${crypto.createHash('sha256').update(`${userId}\0${project}`, 'utf8').digest('hex')}`;
}

export function capDocumentText(text, limit = DOCUMENT_TEXT_LIMIT) {
  const points = [...String(text)];
  if (points.length <= limit) return { text: String(text), tokenText: String(text), truncated: false };
  const clipped = points.slice(0, limit).join('');
  const match = [...clipped.matchAll(DOCUMENT_TOKEN_RE)].at(-1);
  const nextPoint = points[limit];
  if (match && match.index + match[0].length === clipped.length && nextPoint && /[\p{L}\p{N}]/u.test(nextPoint)) {
    return { text: clipped, tokenText: clipped.slice(0, match.index), truncated: true };
  }
  return { text: clipped, tokenText: clipped, truncated: true };
}
