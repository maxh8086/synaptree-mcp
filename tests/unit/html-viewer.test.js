import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildHtml, loadViewerSource } from '../../src/html-export.js';
import { createFakeDocument } from '../fixtures/fake-dom.js';

const SRC = fs.readFileSync(new URL('../../src/html-viewer.client.js', import.meta.url), 'utf8');
const L = { maxNodes: 2000, maxEdges: 5000, maxBytes: 5242880 };
const HOSTILE = [...new Set(['</script><script>alert(1)</script>', '"><img src=x onerror=1>', '<!--', '-->', ' ',
  '__proto__', 'constructor', 'toString', '${x}', '`', `"'`, '&', 'javascript:alert(1)', '', 'a'.repeat(10000),
  'مرحبا ‮abc', 'nul\u0000byte', '  '])];

const nodeOf = (qn, extra = {}) => ({ qualified_name: qn, name: qn.split('.').pop(), file_path: 'src/a.js', label: 'Function', ...extra });
const edgeOf = (from, to, extra = {}) => ({ from, to, type: 'CALLS', line: 1, ambiguous: false, observed: false, ...extra });
const names = (list) => list.map((n) => n.qualified_name);

// Pure functions: the viewer runs in this realm with no document, so it only exposes its API.
function loadApi() {
  delete globalThis.__synaptreeViewer;
  vm.runInThisContext(SRC, { filename: 'html-viewer.client.js' });
  const api = globalThis.__synaptreeViewer;
  delete globalThis.__synaptreeViewer;
  return api;
}
const V = loadApi();

test('fake DOM refuses HTML sinks', () => {
  const { document } = createFakeDocument();
  const e = document.createElement('div');
  assert.throws(() => { e.innerHTML = 'x'; });
  assert.throws(() => { e.outerHTML = 'x'; });
  assert.throws(() => document.write('x'));
});

test('buildIndex keeps data order, skips dangling edges and lists self-edges once', () => {
  const data = { nodes: [nodeOf('p.b'), nodeOf('p.a'), nodeOf('p.a')], edges: [edgeOf('p.b', 'p.a'), edgeOf('p.a', 'p.a', { type: 'USAGE' }), edgeOf('p.a', 'p.zz')] };
  const idx = V.buildIndex(data);
  assert.deepEqual(names(idx.nodes), ['p.b', 'p.a']);
  assert.equal(idx.byId.get('p.a'), data.nodes[1]);
  assert.equal(idx.out.get('p.b').length, 1);
  assert.equal(idx.out.get('p.a').length, 1);
  assert.equal(idx.inn.get('p.a').length, 1);
  assert.equal(idx.inn.has('p.zz'), false);
  assert.equal(idx.out.has('p.zz'), false);
  assert.equal(V.buildIndex({}).nodes.length, 0);
});

test('neighbors is one hop, handles cycles and reports observed edges', () => {
  const idx = V.buildIndex({ nodes: [nodeOf('p.a'), nodeOf('p.b')], edges: [edgeOf('p.a', 'p.b'), edgeOf('p.b', 'p.a', { type: 'USAGE', observed: true })] });
  const nb = V.neighbors(idx, 'p.a');
  assert.equal(nb.node.qualified_name, 'p.a');
  assert.deepEqual(names(nb.callees.map((x) => x.node)), ['p.b']);
  assert.deepEqual(names(nb.callers.map((x) => x.node)), ['p.b']);
  assert.equal(nb.callers[0].edge.observed, true);
  assert.equal(nb.shown, 2);
  assert.equal(nb.more, 0);
  assert.equal(V.neighbors(idx, 'p.missing'), null);
});

test('neighbors counts a self-edge once and sorts by edge type then qualified name', () => {
  const idx = V.buildIndex({ nodes: [nodeOf('p.a'), nodeOf('p.b'), nodeOf('p.c')], edges: [edgeOf('p.a', 'p.a'), edgeOf('p.a', 'p.c', { type: 'USAGE' }), edgeOf('p.a', 'p.b', { type: 'USAGE' }), edgeOf('p.a', 'p.c')] });
  const nb = V.neighbors(idx, 'p.a');
  assert.deepEqual(nb.callers.length, 0);
  assert.equal(nb.shown, 4);
  assert.deepEqual(nb.callees.map((x) => [x.edge.type, x.node.qualified_name]), [['CALLS', 'p.a'], ['CALLS', 'p.c'], ['USAGE', 'p.b'], ['USAGE', 'p.c']]);
});

test('neighbors caps drawn edges with callers first and reports more', () => {
  const nodes = [nodeOf('p.hub'), ...Array.from({ length: 300 }, (_, i) => nodeOf(`p.c${String(i).padStart(3, '0')}`))];
  const edges = nodes.slice(1).map((n) => edgeOf('p.hub', n.qualified_name));
  edges.push(...nodes.slice(1, 6).map((n) => edgeOf(n.qualified_name, 'p.hub', { type: 'USAGE' })));
  const idx = V.buildIndex({ nodes, edges });
  assert.equal(V.MAX_DRAWN_EDGES, 200);
  const nb = V.neighbors(idx, 'p.hub');
  assert.equal(nb.shown, 200);
  assert.equal(nb.more, 105);
  assert.equal(nb.callers.length, 5);
  assert.equal(nb.callees.length, 195);
  const small = V.neighbors(idx, 'p.hub', 10);
  assert.equal(small.shown, 10);
  assert.equal(small.more, 295);
});

test('__proto__, constructor and toString are ordinary keys', () => {
  const idx = V.buildIndex({ nodes: ['__proto__', 'constructor', 'toString'].map((n) => nodeOf(n)), edges: [edgeOf('constructor', '__proto__'), edgeOf('toString', 'toString')] });
  assert.equal(idx.byId.get('__proto__').name, '__proto__');
  assert.equal(idx.byId.has('hasOwnProperty'), false);
  assert.equal(idx.out.get('toString').length, 1);
  assert.deepEqual(names(V.search(idx, 'constructor')), ['constructor']);
  assert.deepEqual(names(V.neighbors(idx, '__proto__').callers.map((x) => x.node)), ['constructor']);
  assert.equal(V.neighbors(idx, 'constructor').callees[0].node.qualified_name, '__proto__');
  assert.equal(V.neighbors(idx, 'hasOwnProperty'), null);
  assert.deepEqual(V.groupByFile([nodeOf('p.x', { file_path: '__proto__/x.js' })]).map((g) => g.folder), ['__proto__']);
});

test('search is case-insensitive, literal and returns the first limit nodes in order', () => {
  const idx = V.buildIndex({ nodes: [nodeOf('p.z'), nodeOf('p.Alpha', { file_path: 'src/Beta.js' }), nodeOf('p.gamma'), nodeOf('p.(x'), nodeOf('p.a')], edges: [] });
  assert.deepEqual(names(V.search(idx, 'ALPHA')), ['p.Alpha']);
  assert.deepEqual(names(V.search(idx, 'beta')), ['p.Alpha']);
  assert.deepEqual(names(V.search(idx, '.*')), []);
  assert.deepEqual(names(V.search(idx, '(')), ['p.(x']);
  assert.deepEqual(names(V.search(idx, '')), ['p.(x', 'p.Alpha', 'p.a', 'p.gamma', 'p.z']);
  assert.deepEqual(names(V.search(idx, '', 2)), ['p.Alpha', 'p.z']);
  assert.equal(V.search(idx, 'p', 1).length, 1);
  assert.deepEqual(V.search(V.buildIndex({}), ''), []);
});

test('search orders by code point, not UTF-16 code unit', () => {
  const idx = V.buildIndex({ nodes: [nodeOf('p.\u{1F600}'), nodeOf('p.～')], edges: [] });
  assert.deepEqual(names(V.search(idx, '')), ['p.～', 'p.\u{1F600}']);
});

test('groupByFile sorts folders, files and symbols and buckets missing paths', () => {
  const groups = V.groupByFile([
    nodeOf('p.z', { file_path: 'src/b/x.js' }),
    nodeOf('p.b', { file_path: 'top.js' }),
    nodeOf('p.a', { file_path: 'src/b/x.js' }),
    nodeOf('p.n', { file_path: undefined }),
    nodeOf('p.m', { file_path: '' }),
    nodeOf('p.c', { file_path: 'src/a.js' }),
  ]);
  assert.deepEqual(groups.map((g) => ({ folder: g.folder, files: g.files.map((f) => ({ file: f.file, nodes: names(f.nodes) })) })), [
    { folder: '.', files: [{ file: '(unknown)', nodes: ['p.m', 'p.n'] }, { file: 'top.js', nodes: ['p.b'] }] },
    { folder: 'src', files: [{ file: 'src/a.js', nodes: ['p.c'] }] },
    { folder: 'src/b', files: [{ file: 'src/b/x.js', nodes: ['p.a', 'p.z'] }] },
  ]);
});

test('neighbors lists are sorted by edge type then node name', () => {
  const idx = V.buildIndex({ nodes: [nodeOf('p.a'), nodeOf('p.b'), nodeOf('p.c')], edges: [edgeOf('p.a', 'p.c', { type: 'USAGE' }), edgeOf('p.a', 'p.b', { type: 'USAGE' }), edgeOf('p.a', 'p.c')] });
  assert.deepEqual(V.neighbors(idx, 'p.a').callees.map((x) => [x.edge.type, x.node.qualified_name]), [['CALLS', 'p.c'], ['USAGE', 'p.b'], ['USAGE', 'p.c']]);
});

test('viewer source has no HTML sinks, network, eval or module syntax', () => {
  for (const token of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval', 'Function(', 'fetch',
    'XMLHttpRequest', 'WebSocket', 'url(', '@import', '<link', '<iframe', '<base', '<img', '<!--', '</script', '<script']) {
    assert.equal(SRC.includes(token), false, token);
  }
  assert.doesNotMatch(SRC, /^\s*(import|export)\s/m);
  assert.deepEqual(SRC.match(/https?:\/\/[^\s'"]*/g), ['http://www.w3.org/2000/svg']);
  assert.doesNotMatch(SRC, /["'`(=\s]\/\/[^\s/]/);
  assert.ok(SRC.split('\n').length <= 300, 'viewer is over 300 lines');
  assert.match(SRC, /globalThis\.__synaptreeViewer = \{ buildIndex, search, groupByFile, neighbors, MAX_DRAWN_EDGES \}/);
});

const DATA_RE = /<script type="application\/json" id="data">([\s\S]*?)<\/script>/;
const CODE_RE = /<script>([\s\S]*?)<\/script>/;

// Runs the real inline viewer from buildHtml output against the fake DOM.
function mount(html) {
  const fake = createFakeDocument();
  const { document } = fake;
  const data = document.createElement('script');
  data.setAttribute('id', 'data');
  data.textContent = DATA_RE.exec(html)[1];
  const make = (tag, id) => { const e = document.createElement(tag); e.setAttribute('id', id); return e; };
  const q = make('input', 'q');
  const status = make('p', 'status');
  const list = make('nav', 'list');
  const detail = make('section', 'detail');
  const index = make('span', 'index');
  vm.runInNewContext(CODE_RE.exec(html)[1], { document });
  return { ...fake, q, status, list, detail, index };
}

function walk(root, fn) {
  for (const c of root.children) { fn(c); walk(c, fn); }
}
function findButton(root, text, kind) {
  let found = null;
  walk(root, (n) => { if (!found && n.tagName === 'button' && n.textContent === text && n.getAttribute('data-kind') === kind) found = n; });
  return found;
}
function findTag(root, tag) {
  let found = null;
  walk(root, (n) => { if (!found && n.tagName === tag) found = n; });
  return found;
}

test('buildHtml exposes the containers the viewer uses and the default viewer source', () => {
  const html = buildHtml({ project: 'p', nodes: [], edges: [], limits: L });
  for (const id of ['data', 'q', 'status', 'list', 'detail', 'index']) assert.match(html, new RegExp(`id="${id}"`));
  assert.equal(CODE_RE.exec(html)[1], loadViewerSource().replace(/\r\n?/g, '\n'));
  assert.equal(loadViewerSource(), SRC);
});

test('the viewer banner shows the short index sha from the data block, and nothing when absent', () => {
  const withSha = buildHtml({ project: 'p', nodes: [], edges: [], limits: L, viewerSource: SRC, index: { sha: 'abcdef1234567890', indexed_at: null } });
  assert.equal(mount(withSha).index.textContent, 'Index abcdef1');
  const without = buildHtml({ project: 'p', nodes: [], edges: [], limits: L, viewerSource: SRC });
  assert.equal(mount(without).index.textContent, '');
});

test('the real inline script renders hostile data as text only and selection renders the panel', () => {
  const nodes = [nodeOf('p.hub', { name: 'hub', file_path: 'src/hub.js' })];
  const edges = [];
  for (const v of HOSTILE) {
    nodes.push({ qualified_name: `p.${v}`, name: v, file_path: v, label: 'Function', language: v });
    edges.push({ from: `p.${v}`, to: 'p.hub', type: v, line: 1, ambiguous: true, observed: false });
    edges.push({ from: 'p.hub', to: `p.${v}`, type: 'CALLS', line: 2, ambiguous: false, observed: true });
  }
  const html = buildHtml({ project: HOSTILE[0], nodes, edges, limits: L, viewerSource: loadViewerSource() });
  assert.equal((html.match(/<script\b/gi) ?? []).length, 2);

  const page = mount(html);
  const { q, list, detail } = page;
  for (const e of page.created) {
    if (e.getAttribute('id') === 'data') continue; // the fixture copy of the data block, not made by the viewer
    assert.ok(!['script', 'img', 'iframe', 'object', 'embed', 'link', 'base'].includes(e.tagName), e.tagName);
    for (const v of e.attributes.values()) assert.doesNotMatch(v, /[<>]|^javascript:/i);
  }

  q.value = 'hub';
  page.dispatch(q, 'input');
  page.dispatch(findButton(list, 'hub', 'symbol'), 'click');
  assert.equal(findTag(detail, 'h2').textContent, 'hub');
  assert.match(detail.textContent, /Callers/);
  assert.match(detail.textContent, /Callees/);
  for (const v of HOSTILE) assert.ok(detail.textContent.includes(`p.${v}`), JSON.stringify(v).slice(0, 40));

  q.value = '';
  page.dispatch(q, 'input');
  page.dispatch(findButton(list, HOSTILE[0], 'symbol'), 'click');
  assert.equal(findTag(detail, 'h2').textContent, HOSTILE[0]);
  assert.match(detail.textContent, /Callers/);

  q.value = '__proto__';
  page.dispatch(q, 'input');
  page.dispatch(findButton(list, '__proto__', 'symbol'), 'click');
  assert.equal(findTag(detail, 'h2').textContent, '__proto__');
  assert.match(detail.textContent, /Callers/);

  q.value = 'no-such-symbol-zz';
  page.dispatch(q, 'input');
  assert.equal(page.status.textContent, 'No symbols match this search.');
});

test('a 2,000-node, 5,000-edge graph indexes and expands the hub in under a second', () => {
  const nodes = Array.from({ length: 2000 }, (_, i) => nodeOf(`p.f${i}`, { file_path: `src/f${i % 50}.js` }));
  const edges = [];
  for (let i = 1; i < 2000; i++) {
    edges.push(edgeOf('p.f0', `p.f${i}`));
    edges.push(edgeOf(`p.f${i}`, 'p.f0', { type: 'USAGE' }));
  }
  for (let i = 0; i < 1002; i++) edges.push(edgeOf(`p.f${i}`, `p.f${(i * 13 + 5) % 2000}`, { line: i }));
  const t0 = performance.now();
  const idx = V.buildIndex({ nodes, edges });
  const nb = V.neighbors(idx, 'p.f0');
  const ms = performance.now() - t0;
  assert.equal(edges.length, 5000);
  assert.equal(nb.shown, 200);
  assert.ok(nb.more > 0);
  assert.ok(ms < 1000, `took ${ms.toFixed(1)} ms`);
});
