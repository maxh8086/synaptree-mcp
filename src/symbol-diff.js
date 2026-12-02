// Symbol identity and own text for check_overlap stage 2. Parses in memory only: no disk reads, no graph, no writes.
import { langForFile } from './langs.js';
import { parseSource } from './parser.js';
import { extractTree } from './extract.js';

// Only these languages are compared. Everything else is reported as unsupported_language.
const ALLOWED = new Set(['javascript', 'typescript', 'tsx', 'python', 'dart']);
// Lines that belong to the symbol directly below them: decorators, annotations and leading comments.
const LEADING = /^\s*(@|\/\/|\/\*|\*|#(\s|$))/;
const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function symbolLanguage(file) {
  const cfg = langForFile(file);
  return cfg && ALLOWED.has(cfg.id) ? cfg.id : null;
}

// Returns { status: 'ok' | 'parse_failed' | 'unsupported_language', symbols: [{ key, text, start, end }] }.
// key is the qualified name without any project prefix; text is the symbol's own lines (see ownText).
export async function symbolsOf(file, text, { parse = parseSource } = {}) {
  const cfg = langForFile(file);
  if (!cfg || !ALLOWED.has(cfg.id)) return { status: 'unsupported_language', symbols: [] };
  const source = String(text).replace(/\r\n/g, '\n');
  let tree = null;
  try {
    tree = await parse(cfg, source);
    const root = tree?.rootNode;
    const errored = typeof root?.hasError === 'function' ? root.hasError() : root?.hasError;
    if (!tree || errored !== false) return { status: 'parse_failed', symbols: [] };
    const extraction = extractTree(tree, source, cfg);
    if (!extraction) return { status: 'parse_failed', symbols: [] };
    return { status: 'ok', symbols: ownText(extraction.symbols ?? [], source) };
  } catch {
    return { status: 'parse_failed', symbols: [] };
  } finally {
    tree?.delete?.();
  }
}

// Constants and variables (kind Resource) are outside symbols, with anything nested in them. Each kept symbol
// claims its lines from its extended start (leading lines directly above it) to its end, except lines that are
// the start or end line of an ancestor: those stay with the ancestor. A deeper symbol overwrites its parent's claim.
function ownText(raw, source) {
  const lines = source.split('\n');
  const excluded = [];
  raw.forEach((s, i) => { excluded[i] = s.kind === 'Resource' || (s.parent >= 0 && excluded[s.parent] === true); });
  const indexOf = new Map();
  const S = [];
  raw.forEach((s, i) => {
    if (excluded[i]) return;
    indexOf.set(i, S.length);
    S.push({ name: String(s.name).replace(/~\d+$/, ''), start: s.start, end: s.end, parent: s.parent >= 0 ? (indexOf.get(s.parent) ?? -1) : -1 });
  });

  const qn = [];
  const extStart = [];
  const ancestorLines = [];
  S.forEach((s, k) => {
    qn[k] = s.parent >= 0 ? `${qn[s.parent]}.${s.name}` : s.name;
    const headers = new Set();
    for (let p = s.parent; p >= 0; p = S[p].parent) { headers.add(S[p].start); headers.add(S[p].end); }
    ancestorLines[k] = headers;
    const floor = s.parent >= 0 ? S[s.parent].start : 0;
    let cs = s.start;
    while (cs - 1 > floor && LEADING.test(lines[cs - 2] ?? '')) cs--;
    extStart[k] = cs;
  });

  const owner = new Map();
  S.forEach((s, k) => {
    for (let line = extStart[k]; line <= s.end; line++) {
      if (!ancestorLines[k].has(line)) owner.set(line, k);
    }
  });

  return S.map((s, k) => {
    const own = [];
    for (let line = extStart[k]; line <= s.end; line++) {
      if (owner.get(line) !== k) continue;
      const value = (lines[line - 1] ?? '').replace(/\s+$/, '');
      if (value !== '') own.push(value);
    }
    return { key: qn[k], text: own.join('\n'), start: s.start, end: s.end };
  });
}

function statusOf(base, side) {
  if (!base && !side) return 'none';
  if (!side) return 'removed';
  if (!base) return 'added';
  return base.text === side.text ? 'none' : 'modified';
}

// base, a and b are lists of { key, text } (an absent side is []). Returns [{ symbol, a, b }] for every symbol that
// both sides changed relative to the base, unless both ended identical. Duplicate names are paired in order of
// appearance; when a name occurs more than once, the symbol is shown with a #n suffix.
export function diffSymbols(base, a, b) {
  const group = (list) => {
    const m = new Map();
    for (const s of list) m.set(s.key, [...(m.get(s.key) ?? []), s]);
    return m;
  };
  const gb = group(base); const ga = group(a); const gz = group(b);
  const keys = [...new Set([...gb.keys(), ...ga.keys(), ...gz.keys()])].sort(byCodePoint);
  const out = [];
  for (const key of keys) {
    const lists = [gb.get(key) ?? [], ga.get(key) ?? [], gz.get(key) ?? []];
    const n = Math.max(...lists.map((l) => l.length));
    for (let k = 0; k < n; k++) {
      const x = lists[0][k]; const y = lists[1][k]; const z = lists[2][k];
      if (!y && !z) continue;
      if (y && z && y.text === z.text) continue;
      const sa = statusOf(x, y); const sb = statusOf(x, z);
      if (sa === 'none' || sb === 'none') continue;
      out.push({ symbol: n > 1 ? `${key} #${k + 1}` : key, a: sa, b: sb });
    }
  }
  return out;
}
