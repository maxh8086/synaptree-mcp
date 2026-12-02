// Read-only viewer for the HTML graph export. Plain browser script: no imports, no network.
// Text is set only with textContent; SVG is built with createElementNS.
(function () {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const MAX_DRAWN_EDGES = 200;
  const SEARCH_LIMIT = 200;
  const SIDE_DRAWN = 8;
  const W = 480;
  const H = 320;

  // Code point comparison, so astral characters sort after the BMP like the server does.
  function cmpCp(a, b) {
    a = String(a ?? '');
    b = String(b ?? '');
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      const x = a.codePointAt(i);
      const y = b.codePointAt(j);
      if (x !== y) return x < y ? -1 : 1;
      i += x > 0xffff ? 2 : 1;
      j += y > 0xffff ? 2 : 1;
    }
    return i < a.length ? 1 : j < b.length ? -1 : 0;
  }

  function push(map, key, value) {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  }

  function buildIndex(data) {
    const nodes = [];
    const byId = new Map();
    const out = new Map();
    const inn = new Map();
    for (const n of Array.isArray(data?.nodes) ? data.nodes : []) {
      if (byId.has(n.qualified_name)) continue;
      byId.set(n.qualified_name, n);
      nodes.push(n);
    }
    for (const e of Array.isArray(data?.edges) ? data.edges : []) {
      if (!byId.has(e.from) || !byId.has(e.to)) continue;
      push(out, e.from, e);
      if (e.from !== e.to) push(inn, e.to, e); // a self-edge is listed once, as a callee
    }
    return { nodes, byId, out, inn };
  }

  function search(index, query, limit = SEARCH_LIMIT) {
    const q = String(query ?? '').toLowerCase();
    let hits = q === ''
      ? index.nodes.slice(0, limit)
      : index.nodes.filter((n) => [n.name, n.qualified_name, n.file_path].some((v) => typeof v === 'string' && v.toLowerCase().includes(q)));
    hits = hits.slice().sort((a, b) => cmpCp(a.qualified_name, b.qualified_name));
    return hits.slice(0, limit);
  }

  function groupByFile(nodes) {
    const folders = new Map();
    for (const n of nodes) {
      const file = typeof n.file_path === 'string' && n.file_path ? n.file_path : '(unknown)';
      const slash = file.lastIndexOf('/');
      const folder = file !== '(unknown)' && slash > 0 ? file.slice(0, slash) : '.';
      if (!folders.has(folder)) folders.set(folder, new Map());
      push(folders.get(folder), file, n);
    }
    return [...folders.keys()].sort(cmpCp).map((folder) => {
      const files = folders.get(folder);
      return {
        folder,
        files: [...files.keys()].sort(cmpCp).map((file) => ({
          file,
          nodes: files.get(file).slice().sort((a, b) => cmpCp(a.qualified_name, b.qualified_name)),
        })),
      };
    });
  }

  // One hop only. Callers are incoming edges, callees outgoing; callers take the cap first.
  function neighbors(index, id, maxDrawn = MAX_DRAWN_EDGES) {
    const node = index.byId.get(id);
    if (!node) return null;
    const order = (a, b) => cmpCp(a.edge.type, b.edge.type) || cmpCp(a.node.qualified_name, b.node.qualified_name);
    const callers = (index.inn.get(id) ?? []).map((edge) => ({ edge, node: index.byId.get(edge.from) })).sort(order);
    const callees = (index.out.get(id) ?? []).map((edge) => ({ edge, node: index.byId.get(edge.to) })).sort(order);
    const total = callers.length + callees.length;
    const keptCallers = callers.slice(0, Math.max(0, maxDrawn));
    const keptCallees = callees.slice(0, Math.max(0, maxDrawn - keptCallers.length));
    const shown = keptCallers.length + keptCallees.length;
    return { node, callers: keptCallers, callees: keptCallees, shown, more: total - shown };
  }

  // DOM layer. State holds only indexes into the rows rendered last, never names.
  const state = { index: null, rows: [], groups: [], links: [], selected: null, query: '', collapsed: new Set() };

  function el(tag, text, attrs) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    for (const k in attrs) node.setAttribute(k, attrs[k]);
    return node;
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS(NS, tag);
    for (const k in attrs) node.setAttribute(k, String(attrs[k]));
    return node;
  }

  function short(value, max) {
    const chars = [...String(value ?? '')];
    return chars.length > max ? chars.slice(0, max - 3).join('') + '...' : chars.join('');
  }

  // The nearest element under the root that carries data-kind (event delegation).
  function clickTarget(event, root) {
    for (let t = event.target; t && t !== root; t = t.parentNode) {
      if (t.getAttribute && t.getAttribute('data-kind') !== null) return t;
    }
    return null;
  }

  // The index identity from the data block, shown as text: "Index " plus the first 7 characters of the sha.
  function showIndex(info) {
    const el = document.getElementById('index');
    const sha = typeof info?.sha === 'string' ? info.sha : '';
    if (el) el.textContent = sha ? `Index ${sha.slice(0, 7)}` : '';
  }

  function renderList() {
    const list = document.getElementById('list');
    const status = document.getElementById('status');
    list.textContent = '';
    state.rows = [];
    state.groups = [];
    const hits = search(state.index, state.query);
    if (!hits.length) {
      status.textContent = state.index.nodes.length ? 'No symbols match this search.' : 'This snapshot has no symbols.';
      return;
    }
    status.textContent = `${hits.length} symbol${hits.length === 1 ? '' : 's'}`
      + (hits.length === SEARCH_LIMIT ? ` (first ${SEARCH_LIMIT} shown; refine the search)` : '');
    for (const g of groupByFile(hits)) {
      const open = !state.collapsed.has(g.folder);
      const section = el('div', undefined, { class: 'group' });
      const gi = state.groups.push(g) - 1;
      section.appendChild(el('button', `${open ? '[-]' : '[+]'} ${g.folder}`, { type: 'button', 'data-kind': 'folder', 'data-row': String(gi), 'aria-expanded': String(open) }));
      if (open) {
        for (const f of g.files) {
          section.appendChild(el('button', f.file, { type: 'button', 'data-kind': 'file', 'data-row': String(state.rows.length), class: 'file' }));
          for (const n of f.nodes) {
            section.appendChild(el('button', n.name || n.qualified_name, { type: 'button', 'data-kind': 'symbol', 'data-row': String(state.rows.length), class: 'symbol' }));
            state.rows.push(n);
          }
        }
      }
      list.appendChild(section);
    }
  }

  function svgFor(nb) {
    const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', class: 'graph', 'aria-label': `${nb.callers.length} callers, ${nb.callees.length} callees` });
    const cx = W / 2;
    const cy = H / 2;
    const center = svgEl('rect', { x: cx - 60, y: cy - 18, width: 120, height: 36, rx: 6 });
    svg.appendChild(center);
    const label = svgEl('text', { x: cx, y: cy + 4, 'text-anchor': 'middle', 'font-size': 12 });
    label.textContent = short(nb.node.name || nb.node.qualified_name, 16);
    svg.appendChild(label);
    const sides = [['in', nb.callers], ['out', nb.callees]];
    for (const [dir, items] of sides) {
      const shown = items.slice(0, SIDE_DRAWN);
      shown.forEach((item, i) => {
        const y = 24 + ((i + 0.5) * (H - 48)) / shown.length;
        const x = dir === 'in' ? 12 : W - 12;
        const [x1, x2] = dir === 'in' ? [x + 6, cx - 60] : [cx + 60, x - 6];
        const line = svgEl('line', { x1, y1: dir === 'in' ? y : cy, x2, y2: dir === 'in' ? cy : y, 'stroke-width': 1 });
        if (item.edge.ambiguous) line.setAttribute('stroke-dasharray', '4 3');
        svg.appendChild(line);
        const dot = svgEl('circle', { id: `n-${dir}-${i}`, cx: x, cy: y, r: 5, fill: 'currentColor' });
        svg.appendChild(dot);
        const text = svgEl('text', { x: dir === 'in' ? x + 10 : x - 10, y: y + 4, 'text-anchor': dir === 'in' ? 'start' : 'end', 'font-size': 11 });
        text.textContent = short(item.node.name || item.node.qualified_name, 18);
        svg.appendChild(text);
        if (item.edge.observed) {
          const tag = svgEl('text', { x: (x1 + x2) / 2, y: (y + cy) / 2 - 4, 'text-anchor': 'middle', 'font-size': 10 });
          tag.textContent = 'observed';
          svg.appendChild(tag);
        }
      });
      if (items.length > SIDE_DRAWN) {
        const more = svgEl('text', { x: dir === 'in' ? 12 : W - 12, y: H - 6, 'text-anchor': dir === 'in' ? 'start' : 'end', 'font-size': 11 });
        more.textContent = `+${items.length - SIDE_DRAWN} more`;
        svg.appendChild(more);
      }
    }
    return svg;
  }

  function addLinks(panel, title, items) {
    if (!items.length) return;
    panel.appendChild(el('h3', title));
    let type;
    let list = null;
    for (const item of items) {
      if (list === null || item.edge.type !== type) {
        type = item.edge.type;
        panel.appendChild(el('h4', String(type)));
        list = el('ul');
        panel.appendChild(list);
      }
      const li = el('li');
      li.appendChild(el('button', item.node.qualified_name, { type: 'button', 'data-kind': 'link', 'data-row': String(state.links.length) }));
      state.links.push(item.node);
      if (item.edge.ambiguous) li.appendChild(el('span', ' ambiguous'));
      if (item.edge.observed) li.appendChild(el('span', ' observed'));
      list.appendChild(li);
    }
  }

  function renderDetail() {
    const panel = document.getElementById('detail');
    panel.textContent = '';
    state.links = [];
    if (state.selected === null) {
      panel.appendChild(el('p', 'Select a symbol to see its callers and callees.'));
      return;
    }
    const nb = neighbors(state.index, state.selected, MAX_DRAWN_EDGES);
    if (!nb) {
      panel.appendChild(el('p', 'That symbol is not in this snapshot.'));
      return;
    }
    panel.appendChild(el('h2', nb.node.name || nb.node.qualified_name));
    const where = [nb.node.file_path, nb.node.start_line == null ? '' : `line ${nb.node.start_line}`].filter(Boolean).join(', ');
    panel.appendChild(el('p', where ? `${nb.node.qualified_name} (${where})` : nb.node.qualified_name));
    panel.appendChild(svgFor(nb));
    if (!nb.callers.length && !nb.callees.length) panel.appendChild(el('p', 'This symbol has no callers or callees.'));
    addLinks(panel, 'Callers', nb.callers);
    addLinks(panel, 'Callees', nb.callees);
    if (nb.more > 0) panel.appendChild(el('p', `+${nb.more} more not drawn`, { class: 'more' }));
  }

  function select(node) {
    state.selected = node.qualified_name;
    renderDetail();
  }

  function onListClick(event) {
    const t = clickTarget(event, document.getElementById('list'));
    if (!t) return;
    const kind = t.getAttribute('data-kind');
    const row = Number(t.getAttribute('data-row'));
    if (kind === 'folder') {
      const folder = state.groups[row].folder;
      if (state.collapsed.has(folder)) state.collapsed.delete(folder);
      else state.collapsed.add(folder);
      renderList();
    } else if (state.rows[row]) {
      select(state.rows[row]);
    }
  }

  function onDetailClick(event) {
    const t = clickTarget(event, document.getElementById('detail'));
    if (!t || t.getAttribute('data-kind') !== 'link') return;
    const node = state.links[Number(t.getAttribute('data-row'))];
    if (node) select(node);
  }

  function onSearch() {
    state.query = document.getElementById('q').value;
    renderList();
  }

  globalThis.__synaptreeViewer = { buildIndex, search, groupByFile, neighbors, MAX_DRAWN_EDGES };

  if (typeof document !== 'undefined' && document.getElementById('data')) {
    const data = JSON.parse(document.getElementById('data').textContent);
    state.index = buildIndex(data);
    showIndex(data.index);
    document.getElementById('list').addEventListener('click', onListClick);
    document.getElementById('detail').addEventListener('click', onDetailClick);
    document.getElementById('q').addEventListener('input', onSearch);
    renderList();
    renderDetail();
  }
})();
