import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { projectGraph, checkCaps, buildHtml } from '../../src/html-export.js';
import { HttpError } from '../../src/http-error.js';

const VIEWER = '"use strict";window.viewerPlaceholder = 1;';
const L = { maxNodes: 2000, maxEdges: 5000, maxBytes: 5242880 };
const node = (qn, extra = {}) => ({ qualified_name: qn, name: qn.split('.').pop(), label: 'Function', file_path: 'src/a.js', language: 'javascript', start_line: 1, end_line: 2, ...extra });
const edge = (from, to, extra = {}) => ({ from, to, type: 'CALLS', line: 1, ambiguous: false, observed: false, ...extra });
const sha = (s) => crypto.createHash('sha256').update(s).digest('base64');

const HOSTILE = ['</script><script>alert(1)</script>', '"><img src=x onerror=1>', '<!--', '-->', ' ', ' ',
  '__proto__', 'constructor', 'toString', '${x}', '`', `"'`, '&', 'javascript:alert(1)', '', 'a'.repeat(10000),
  'مرحبا ‮abc', 'nul\u0000byte'];

test('node cap is inclusive at 2000 and trips at 2001', () => {
  assert.doesNotThrow(() => checkCaps({ nodes: 1999, edges: 0 }, L));
  assert.doesNotThrow(() => checkCaps({ nodes: 2000, edges: 0 }, L));
  assert.throws(() => checkCaps({ nodes: 2001, edges: 0 }, L), (e) => e.status === 413 && e.extra.code === 'export_too_large'
    && e.extra.tripped === 'nodes' && e.extra.nodes === 2001 && e.extra.limits.maxNodes === 2000 && /folder/.test(e.message));
});

test('edge cap is inclusive at 5000 and trips at 5001', () => {
  assert.doesNotThrow(() => checkCaps({ nodes: 0, edges: 4999 }, L));
  assert.doesNotThrow(() => checkCaps({ nodes: 0, edges: 5000 }, L));
  assert.throws(() => checkCaps({ nodes: 0, edges: 5001 }, L), (e) => e.status === 413 && e.extra.tripped === 'edges');
});

test('caps are checked in order nodes, edges, bytes and the byte cap is inclusive', () => {
  assert.throws(() => checkCaps({ nodes: 2001, edges: 5001, bytes: L.maxBytes + 1 }, L), (e) => e.extra.tripped === 'nodes');
  assert.throws(() => checkCaps({ nodes: 0, edges: 5001, bytes: L.maxBytes + 1 }, L), (e) => e.extra.tripped === 'edges');
  assert.doesNotThrow(() => checkCaps({ nodes: 0, edges: 0, bytes: L.maxBytes }, L));
  assert.throws(() => checkCaps({ nodes: 0, edges: 0, bytes: L.maxBytes + 1 }, L), (e) => e.extra.tripped === 'bytes');
});

test('byte cap is measured on the final string with Buffer.byteLength', () => {
  const base = { project: 'é€', nodes: [], edges: [], viewerSource: VIEWER };
  const html = buildHtml({ ...base, limits: L });
  const size = Buffer.byteLength(html);
  assert.ok(size > html.length);
  assert.equal(buildHtml({ ...base, limits: { ...L, maxBytes: size } }), html);
  assert.throws(() => buildHtml({ ...base, limits: { ...L, maxBytes: size - 1 } }), (e) => e.status === 413 && e.extra.tripped === 'bytes' && e.extra.bytes === size);
});

test('projection keeps only allowlisted fields in fixed order', () => {
  const out = projectGraph([{ ...node('p.b'), source: 'secret', embedding: [1], signature: 'x' }], [{ ...edge('p.b', 'p.b'), refs: 'x' }]);
  assert.deepEqual(Object.keys(out.nodes[0]), ['qualified_name', 'name', 'label', 'file_path', 'language', 'start_line', 'end_line']);
  assert.deepEqual(Object.keys(out.edges[0]), ['from', 'to', 'type', 'line', 'ambiguous', 'observed']);
  assert.equal(JSON.stringify(out).includes('secret'), false);
});

test('projection order does not depend on input order', () => {
  const nodes = ['p.b', 'p.B', 'p.a', 'p.\u{1F600}', 'p.�'].map((qn) => node(qn));
  const edges = [edge('p.b', 'p.a', { line: 2 }), edge('p.a', 'p.b', { type: 'USAGE' }), edge('p.a', 'p.b', { line: null }), edge('p.a', 'p.b', { line: 1 })];
  const a = projectGraph(nodes, edges);
  assert.deepEqual(a, projectGraph([...nodes].reverse(), [...edges].reverse()));
  assert.equal(a.nodes[0].qualified_name, 'p.B');
  assert.deepEqual(a.edges.slice(0, 2).map((e) => e.line), [null, 1]);
  assert.equal(a.edges.at(-1).from, 'p.b');
});

test('buildHtml is byte-identical across runs and shuffled input', () => {
  const nodes = ['p.b', 'p.a', 'p.c'].map((qn) => node(qn));
  const edges = [edge('p.a', 'p.b'), edge('p.b', 'p.c', { line: 4 }), edge('p.c', 'p.a', { type: 'USAGE' })];
  const opts = { project: 'p', limits: L, viewerSource: VIEWER };
  const one = buildHtml({ ...opts, nodes, edges });
  assert.equal(buildHtml({ ...opts, nodes, edges }), one);
  assert.equal(buildHtml({ ...opts, nodes: [...nodes].reverse(), edges: [...edges].reverse() }), one);
});

test('viewer source must not close the script element and must be a string', () => {
  for (const bad of ['x</script>', 'x</SCRIPT >']) {
    assert.throws(() => buildHtml({ project: 'p', nodes: [], edges: [], limits: L, viewerSource: bad }), /<\/script/);
  }
  assert.throws(() => buildHtml({ project: 'p', nodes: [], edges: [], limits: L, viewerSource: 3 }), TypeError);
});

test('hostile names in every field stay inert and round-trip through the data block', () => {
  for (const v of HOSTILE) {
    const qn = `p.${v}`;
    const nodes = [node(qn, { name: v, file_path: v, language: v }), node('p.other')];
    const edges = [edge('p.other', qn, { type: v })];
    const html = buildHtml({ project: v, nodes, edges, limits: L, viewerSource: VIEWER });
    const label = JSON.stringify(v).slice(0, 40);

    const tags = html.match(/<script\b[^>]*>/gi) ?? [];
    assert.equal(tags.length, 2, label);
    assert.equal(tags.filter((t) => !/type="application\/json"/.test(t)).length, 1, label);

    const block = /<script type="application\/json" id="data">([\s\S]*?)<\/script>/.exec(html);
    assert.ok(block, label);
    const payload = JSON.parse(block[1]);
    assert.equal(payload.format, 'synaptree-html/1');
    assert.equal(payload.project, v, label);
    assert.equal(payload.nodes.find((n) => n.qualified_name === qn).name, v, label);
    assert.equal(payload.nodes.find((n) => n.qualified_name === qn).file_path, v, label);
    assert.equal(payload.nodes.find((n) => n.qualified_name === qn).language, v, label);
    assert.equal(payload.edges.find((e) => e.to === qn).type, v, label);

    const csp = /<head>\s*<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(html);
    assert.ok(csp, label);
    assert.ok(csp[1].startsWith("default-src 'none';"), label);
    assert.ok(csp[1].includes(`script-src 'sha256-${sha(VIEWER)}'`), label);
    assert.ok(csp[1].includes("img-src data:") && csp[1].includes("base-uri 'none'") && csp[1].includes("form-action 'none'"), label);

    const outside = html.replace(block[0], '');
    for (const re of [/https?:\/\//i, /url\(/i, /<link/i, /@import/i, /<iframe/i, /<base(?!-)/i, /<img/i]) assert.doesNotMatch(outside, re, label);
  }
});

test('empty graph still has exactly one executable script', () => {
  const html = buildHtml({ project: 'p', nodes: [], edges: [], limits: L, viewerSource: VIEWER });
  assert.ok(html.includes(`<script>${VIEWER}</script>`));
  assert.ok(html.includes(sha(VIEWER)));
});

test('the index identity is in the data block, defaults to nulls and keeps the bytes deterministic', () => {
  const block = (html) => JSON.parse(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/.exec(html)[1]);
  const index = { sha: 'abcdef1234567890', indexed_at: 1700000000000 };
  const opts = { project: 'p', nodes: [node('p.a')], edges: [], limits: L, viewerSource: VIEWER };
  const html = buildHtml({ ...opts, index });
  assert.deepEqual(block(html).index, index);
  assert.ok(html.includes('abcdef1234567890'));
  assert.equal(buildHtml({ ...opts, index }), html);
  assert.deepEqual(block(buildHtml(opts)).index, { sha: null, indexed_at: null });
});

test('checkCaps throws the HttpError class that tools.js gets through refresh.js', () => {
  assert.throws(() => checkCaps({ nodes: 2001, edges: 0 }, L), (e) => e instanceof HttpError && e.status === 413);
  // refresh.js is not imported here (it pulls the indexer); its re-export is checked statically.
  const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  assert.match(read('../../src/refresh.js'), /import \{ HttpError \} from '\.\/http-error\.js';\s*export \{ HttpError \};/);
  assert.match(read('../../src/tools.js'), /import \{[^}]*\bHttpError\b[^}]*\} from '\.\/refresh\.js'/);
  assert.doesNotMatch(read('../../src/http-error.js'), /^import /m);
});

test('a CRLF viewer source is hashed in the LF form the browser sees and emits the same bytes as LF', () => {
  const lf = 'let a = 1;\nlet b = 2;\n';
  const html = buildHtml({ project: 'p', nodes: [], edges: [], viewerSource: lf.replace(/\n/g, '\r\n') });
  assert.equal(html, buildHtml({ project: 'p', nodes: [], edges: [], viewerSource: lf }));
  assert.ok(!html.includes('\r'));
  assert.ok(html.includes(`'sha256-${sha(lf)}'`));
});
