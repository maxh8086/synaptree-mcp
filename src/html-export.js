// Pure HTML export: allowlisted projection, deterministic order, caps and the single-file page. No I/O.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { HttpError } from './http-error.js';

export const FORMAT = 'synaptree-html/1';
export const DEFAULT_LIMITS = Object.freeze({ maxNodes: 2000, maxEdges: 5000, maxBytes: 5242880 });

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const s = (v) => v ?? '';
const num = (v) => (v && typeof v.toNumber === 'function' ? v.toNumber() : typeof v === 'number' ? v : null);
const str = (v) => (v == null ? null : String(v));

// A caller may lower a cap but never raise it above the hard ceiling.
export function resolveLimits(input = {}) {
  const out = { ...DEFAULT_LIMITS };
  for (const k of Object.keys(DEFAULT_LIMITS)) {
    const v = input?.[k];
    if (v === undefined) continue;
    if (!Number.isInteger(v) || v < 0 || v > DEFAULT_LIMITS[k]) throw new HttpError(400, `${k} must be an integer from 0 to ${DEFAULT_LIMITS[k]}`, { code: 'invalid_argument' });
    out[k] = v;
  }
  return out;
}

export function tooLarge({ nodes, edges, bytes }, limits, tripped) {
  const extra = { code: 'export_too_large', nodes, edges, limits, tripped };
  if (bytes !== undefined) extra.bytes = bytes;
  return new HttpError(413, `HTML export too large (${tripped} over cap); narrow it with folder, file, language or edge_types`, extra);
}

// Checks run in order nodes, edges, bytes; each limit is inclusive.
export function checkCaps({ nodes, edges, bytes }, limits = DEFAULT_LIMITS) {
  const L = resolveLimits(limits);
  const checks = [['nodes', nodes, L.maxNodes], ['edges', edges, L.maxEdges], ['bytes', bytes, L.maxBytes]];
  for (const [tripped, value, max] of checks) {
    if (value > max) throw tooLarge({ nodes, edges, bytes }, L, tripped);
  }
}

const projectNode = (n) => ({
  qualified_name: str(n.qualified_name), name: str(n.name), label: str(n.label), file_path: str(n.file_path),
  language: str(n.language), start_line: num(n.start_line), end_line: num(n.end_line),
});
const projectEdge = (e) => ({
  from: str(e.from), to: str(e.to), type: str(e.type), line: num(e.line), ambiguous: e.ambiguous === true, observed: e.observed === true,
});

// Allowlist projection and a total order: nodes by qualified_name, edges by from, to, type, line, then flags.
export function projectGraph(nodes, edges) {
  const outNodes = nodes.map(projectNode).sort((a, b) => cmp(s(a.qualified_name), s(b.qualified_name)));
  const outEdges = edges.map(projectEdge).sort((a, b) => cmp(s(a.from), s(b.from)) || cmp(s(a.to), s(b.to))
    || cmp(s(a.type), s(b.type)) || cmp(a.line ?? -1, b.line ?? -1) || cmp(a.ambiguous, b.ambiguous) || cmp(a.observed, b.observed));
  return { nodes: outNodes, edges: outEdges };
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ESC[c]).replace(/\u0000/g, '�');

// JSON for an inline data block: no raw < > & or line separators, so no tag or comment can open.
const UNSAFE_JSON = new RegExp(`[<>&${String.fromCharCode(0x2028, 0x2029)}]`, 'g');
const jsonScript = (v) => JSON.stringify(v).replace(UNSAFE_JSON, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const CSP = (hash) => `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`;
// The viewer is a plain file so it can be read, linted and run under test.
export function loadViewerSource() { return fs.readFileSync(new URL('./html-viewer.client.js', import.meta.url), 'utf8'); }

const STYLE = ':root{--fg:#1b1b1b;--bg:#fff;--muted:#555;--line:#888;--warn:#b26a00;--warn-bg:#fff7e6;--accent:#0b5cad}'
  + '@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){--fg:#e8e8e8;--bg:#16181c;--muted:#aaa;--line:#777;--warn:#e0a040;--warn-bg:#3a2d12;--accent:#7ab8ff}}'
  + ':root[data-theme="dark"]{--fg:#e8e8e8;--bg:#16181c;--muted:#aaa;--line:#777;--warn:#e0a040;--warn-bg:#3a2d12;--accent:#7ab8ff}'
  + 'body{font:14px system-ui,sans-serif;margin:0;padding:16px;color:var(--fg);background:var(--bg)}'
  + '.banner{border-left:4px solid var(--warn);padding:8px 12px;background:var(--warn-bg)}'
  + '#q{width:100%;max-width:420px;padding:6px;font:inherit;color:var(--fg);background:var(--bg)}'
  + '.panes{display:flex;flex-wrap:wrap;gap:16px;margin-top:12px}'
  + '#list{flex:1 1 260px;max-height:70vh;overflow:auto}#detail{flex:2 1 320px;min-width:0}'
  + '#list button,#detail button{display:block;font:inherit;color:var(--accent);background:none;border:0;padding:2px 0;text-align:left;cursor:pointer;word-break:break-all}'
  + '#list button.file{color:var(--muted);font-style:italic}#list button.symbol{padding-left:14px}'
  + '#list button[data-kind="folder"]{font-weight:600;color:var(--fg)}'
  + 'svg.graph{width:100%;max-width:480px;height:auto}svg.graph line{stroke:var(--line)}'
  + 'svg.graph rect{fill:none;stroke:var(--accent)}svg.graph text{fill:var(--fg)}'
  + ':focus-visible{outline:2px solid var(--accent)}';

export function buildHtml({ project, nodes, edges, limits, index, viewerSource: rawViewer = loadViewerSource() }) {
  if (typeof project !== 'string') throw new TypeError('project must be a string');
  if (typeof rawViewer !== 'string') throw new TypeError('viewerSource must be a string');
  // Browsers turn CR and CRLF into LF inside script text before the CSP hash check, so hash that form (Windows checkouts have CRLF).
  const viewerSource = rawViewer.replace(/\r\n?/g, '\n');
  if (/<\/script/i.test(viewerSource)) throw new Error('viewerSource must not contain </script');
  const L = resolveLimits(limits);
  const graph = projectGraph(nodes, edges);
  checkCaps({ nodes: graph.nodes.length, edges: graph.edges.length }, L);
  const payload = { format: FORMAT, project, index: { sha: index?.sha ?? null, indexed_at: index?.indexed_at ?? null }, nodes: graph.nodes, edges: graph.edges };
  const hash = crypto.createHash('sha256').update(viewerSource, 'utf8').digest('base64');
  const title = esc(`Synaptree snapshot: ${project}`);
  const html = [
    '<!doctype html>',
    '<html lang="en"><head>',
    `<meta http-equiv="Content-Security-Policy" content="${CSP(hash)}">`,
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${title}</title>`,
    `<style>${STYLE}</style>`,
    '</head><body>',
    `<h1>${title}</h1>`,
    '<p class="banner">Read-only snapshot of a code graph. It contains file paths and symbol names and cannot be imported. <span id="index"></span></p>',
    '<main id="app">',
    '<label for="q">Search symbols</label>',
    '<input id="q" type="search" autocomplete="off" spellcheck="false">',
    '<p id="status" role="status"></p>',
    '<div class="panes"><nav id="list" aria-label="Symbols"></nav><section id="detail" aria-live="polite"></section></div>',
    '</main>',
    `<script type="application/json" id="data">${jsonScript(payload)}</script>`,
    `<script>${viewerSource}</script>`,
    '</body></html>',
  ].join('\n');
  checkCaps({ nodes: graph.nodes.length, edges: graph.edges.length, bytes: Buffer.byteLength(html, 'utf8') }, L);
  return html;
}
