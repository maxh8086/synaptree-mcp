// check_overlap import-based order hints (addendum 2026-12-02). Reads blobs and parses them in memory only; writes nothing.
// Evidence is a named import or a named re-export that resolves, through resolveSpec, to a module one ref changed.
import { AST_FILE, extractAst, resolveSpec } from './ast.js';

const EMPTY_REFS = Object.freeze({ imports: [], exports: [] });
const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isJs = (file) => AST_FILE.test(file);
const named = (name) => typeof name === 'string' && name !== '' && name !== 'default' && name !== '*';
const usable = (r) => r.status === 'ok' || r.status === 'absent';
const useKey = (from, use, tree) => `${resolveSpec(from, use.spec, tree) ?? `spec:${use.spec}`}\0${use.name}`;
const evidenceKey = (x) => `${x.file}\0${x.symbol}\0${x.imported_by}`;
const removedKey = (x) => `${evidenceKey(x)}\0${x.removed_by}`;

// Named imports and named re-exports. Default, namespace, require, dynamic import and bare names carry no
// binding here, so they are never listed.
function namedUses(refs) {
  const out = [];
  for (const im of refs.imports ?? []) for (const b of im.bindings ?? []) if (named(b.imported)) out.push({ spec: im.spec, name: b.imported });
  for (const e of refs.exports ?? []) if (e.spec && named(e.local)) out.push({ spec: e.spec, name: e.local });
  return out;
}

const uniqueBy = (list, key) => {
  const seen = new Map();
  for (const x of list) if (!seen.has(key(x))) seen.set(key(x), x);
  return [...seen.values()];
};
const sortBy = (list, key) => list.sort((x, y) => byCodePoint(key(x), key(y)));

// ctx: run (the git runner), root, deadline (epoch ms), maxBlobBytes and gitTimeoutMs. One instance per call.
export function createImportOrder({ run, root, deadline, maxBlobBytes, gitTimeoutMs }) {
  const trees = new Map();
  const blobs = new Map();
  const late = () => Date.now() >= deadline;
  const timeout = () => Math.min(gitTimeoutMs, Math.max(1000, deadline - Date.now()));
  const fail = (status) => ({ status, names: new Set(), star: false, refs: null });
  const ABSENT = { status: 'absent', names: new Set(), star: false, refs: EMPTY_REFS };

  // File set of one commit, for resolveSpec. null when git cannot list it.
  async function treeOf(sha) {
    if (!trees.has(sha)) {
      const res = await run(root, ['ls-tree', '-r', '-z', '--name-only', sha], { timeout: timeout() });
      trees.set(sha, res.code === 0 ? new Set(res.stdout.split('\0').filter(Boolean)) : null);
    }
    return trees.get(sha);
  }

  async function readExports(rev, file) {
    if (late()) return fail('deadline');
    const tree = await run(root, ['ls-tree', '-z', rev, '--', file], { timeout: timeout() });
    if (tree.code !== 0) return fail('read_failed');
    if (tree.stdout === '') return ABSENT;
    const mode = /^(\d{6}) /.exec(tree.stdout)?.[1];
    if (!mode) return fail('read_failed');
    if (mode === '120000' || mode === '160000') return fail('not_regular');
    if (late()) return fail('deadline');
    const size = await run(root, ['cat-file', '-s', `${rev}:${file}`], { timeout: timeout() });
    if (size.code !== 0) return fail('read_failed');
    if (Number(size.stdout.trim()) > maxBlobBytes) return fail('too_large');
    if (late()) return fail('deadline');
    const blob = await run(root, ['cat-file', 'blob', `${rev}:${file}`], { timeout: timeout() });
    if (blob.code !== 0) return fail('read_failed');
    if (blob.stdout.includes('\0')) return fail('binary');
    if (late()) return fail('deadline');
    let refs;
    try {
      refs = extractAst(file, blob.stdout).refs;
    } catch {
      return fail('parse_failed');
    }
    const names = new Set();
    let star = false;
    for (const e of refs.exports ?? []) {
      if (e.exported === '*') star = true;
      else if (e.exported) names.add(e.exported);
    }
    return { status: 'ok', names, star, refs };
  }

  async function read(rev, file) {
    const key = `${rev}\0${file}`;
    if (blobs.has(key)) return blobs.get(key);
    const out = await readExports(rev, file);
    if (out.status !== 'deadline') blobs.set(key, out);
    return out;
  }

  // One work item from comparePair (stage 1, not stacked). Returns { status, hint, removed } where status is one of
  // cycle, incomplete, from_import or no_evidence. Hints are per pair.
  async function pass(w) {
    const refs = [w.a, w.b];
    const sha = w.sha;
    const changed = [w.statusA, w.statusB];
    const flags = { incomplete: w.skipped === true };
    const need = async (rev, file) => {
      const r = await read(rev, file);
      if (!usable(r)) flags.incomplete = true;
      return r;
    };

    // Every JavaScript or TypeScript file either side changed, in the base and in both refs.
    const files = [...new Set([...w.statusA.keys(), ...w.statusB.keys()])].filter(isJs).sort(byCodePoint);
    for (const file of files) for (const rev of [w.mergeBase, sha[0], sha[1]]) await need(rev, file);

    // p is the ref whose export changed, q the ref whose new import is checked. Resolution uses p's tree.
    const added = [[], []];
    const removed = [];
    for (const [p, q] of [[0, 1], [1, 0]]) {
      const exporter = await treeOf(sha[p]);
      if (!exporter) { flags.incomplete = true; continue; }
      for (const importer of [...changed[q].keys()].filter(isJs).sort(byCodePoint)) {
        const now = await read(sha[q], importer);
        if (now.status !== 'ok') continue;
        const was = await read(w.mergeBase, importer);
        if (!usable(was)) continue;
        const known = new Set(namedUses(was.refs ?? EMPTY_REFS).map((u) => useKey(importer, u, exporter)));
        for (const use of namedUses(now.refs)) {
          if (known.has(useKey(importer, use, exporter))) continue;
          // A specifier that no longer resolves in p's tree may name a module p deleted: resolve it against the base.
          let M = resolveSpec(importer, use.spec, exporter);
          let deleted = false;
          if (!M) {
            const baseTree = await treeOf(w.mergeBase);
            const was = baseTree && resolveSpec(importer, use.spec, baseTree);
            if (was && changed[p].get(was) === 'D') { M = was; deleted = true; }
          }
          if (!M || (!deleted && !changed[p].has(M))) continue;
          const X = use.name;
          const base = await need(w.mergeBase, M);
          const pm = await need(sha[p], M);
          const qm = await need(sha[q], M);
          if (!usable(base) || !usable(pm) || !usable(qm)) continue;
          // A star export in the base, in p or in q could supply X, so only explicit names count.
          if (pm.names.has(X) && !base.names.has(X) && !base.star && !qm.names.has(X) && !qm.star) {
            added[p].push({ file: M, symbol: X, imported_by: importer });
          }
          // A module p deleted is not a removal when q changed the module and its copy still exports X (q supplies it).
          const replaced = deleted && changed[q].has(M) && qm.names.has(X);
          if (base.names.has(X) && !pm.names.has(X) && !pm.star && !replaced) {
            removed.push({ file: M, symbol: X, imported_by: importer, removed_by: refs[p] });
          }
        }
      }
    }

    const cycle = added[0].length > 0 && added[1].length > 0;
    const from = added[0].length > 0 ? 0 : added[1].length > 0 ? 1 : -1;
    let status = 'no_evidence';
    if (cycle) status = 'cycle';
    else if (flags.incomplete) status = 'incomplete';
    else if (from >= 0) status = 'from_import';
    const hint = status === 'from_import' ? {
      first: refs[from], then: refs[1 - from], reason: 'imports_added_export',
      evidence: sortBy(uniqueBy(added[from], evidenceKey), evidenceKey),
    } : null;
    return { status, hint, removed: sortBy(uniqueBy(removed, removedKey), removedKey) };
  }

  return { pass };
}
