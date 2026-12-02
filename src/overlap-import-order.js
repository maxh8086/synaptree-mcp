// check_overlap import-based order hints (addendum 2026-12-02). Reads blobs and parses them in memory only; writes nothing.
// Evidence is a named import or a named re-export that resolves, through resolveSpec, to a module one ref changed.
// Reads come from the per-call commit reader (commit-objects.js): one listing per commit and at most one blob read per
// file, shared with the symbol pass. Importers are read first; an export target is read only when a named import reaches it.
import { AST_FILE, extractAst, resolveSpec } from './ast.js';

export const ORDER_EVIDENCE_CAP = 100;
const EMPTY_MOD = Object.freeze({ imports: [], exports: [], opaque: false });
const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isJs = (file) => AST_FILE.test(file);
const named = (name) => typeof name === 'string' && name !== '' && name !== 'default' && name !== '*';
const usable = (r) => r.status === 'ok' || r.status === 'absent';
const useKey = (from, use, tree) => `${resolveSpec(from, use.spec, tree) ?? `spec:${use.spec}`}\0${use.name}`;
const evidenceKey = (x) => `${x.file}\0${x.symbol}\0${x.imported_by}`;
const removedKey = (x) => `${evidenceKey(x)}\0${x.removed_by}`;

// Named imports and named re-exports at module level. Default, namespace, require, dynamic import and bare names
// carry no binding here, so they are never listed.
function namedUses(mod) {
  const out = [];
  for (const im of mod.imports) for (const b of im.bindings) if (named(b.imported)) out.push({ spec: im.spec, name: b.imported });
  for (const e of mod.exports) if (e.spec && named(e.local)) out.push({ spec: e.spec, name: e.local });
  return out;
}

const uniqueBy = (list, key) => {
  const seen = new Map();
  for (const x of list) if (!seen.has(key(x))) seen.set(key(x), x);
  return [...seen.values()];
};
const sortBy = (list, key) => list.sort((x, y) => byCodePoint(key(x), key(y)));

// ctx: objects (the per-call commit reader) and deadline (epoch ms). One instance per call.
export function createImportOrder({ objects, deadline }) {
  const blobs = new Map();
  const late = () => Date.now() >= deadline;
  const fail = (status) => ({ status, names: new Set(), star: false, mod: null });
  const ABSENT = { status: 'absent', names: new Set(), star: false, mod: EMPTY_MOD };

  async function readExports(rev, file) {
    if (late()) return fail('deadline');
    const blob = await objects.blobOf(rev, file);
    if (blob.status === 'missing') return ABSENT;
    if (blob.status === 'submodule' || blob.status === 'not_regular') return fail('not_regular');
    if (blob.status !== 'ok') return fail(blob.status);
    if (late()) return fail('deadline');
    let mod;
    try {
      mod = extractAst(file, blob.text).moduleRefs;
    } catch {
      return fail('parse_failed');
    }
    const names = new Set();
    let star = mod.opaque;
    for (const e of mod.exports) {
      if (e.exported === '*') star = true;
      else if (e.exported) names.add(e.exported);
    }
    return { status: 'ok', names, star, mod };
  }

  async function read(rev, file) {
    const key = `${rev}\0${file}`;
    if (blobs.has(key)) return blobs.get(key);
    const out = await readExports(rev, file);
    if (out.status !== 'deadline') blobs.set(key, out);
    return out;
  }

  // One work item from comparePair (stage 1, not stacked). Returns { status, hint, removed, complete }. status is one of
  // cycle, removed_import, incomplete, from_import or no_evidence. complete is false when any needed read failed.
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
    const finish = (added, removed) => {
      const cycle = added[0].length > 0 && added[1].length > 0;
      const from = added[0].length > 0 ? 0 : added[1].length > 0 ? 1 : -1;
      const removedList = sortBy(uniqueBy(removed, removedKey), removedKey);
      // Status counts every removal and every piece of evidence; only the listed evidence is capped.
      const evidence = from >= 0 ? sortBy(uniqueBy(added[from], evidenceKey), evidenceKey) : [];
      let status = 'no_evidence';
      if (cycle) status = 'cycle';
      else if (removedList.length) status = 'removed_import';
      else if (flags.incomplete) status = 'incomplete';
      else if (from >= 0) status = 'from_import';
      const hint = status === 'from_import' ? {
        first: refs[from], then: refs[1 - from], reason: 'imports_added_export',
        evidence: evidence.slice(0, ORDER_EVIDENCE_CAP), evidence_truncated: evidence.length > ORDER_EVIDENCE_CAP,
      } : null;
      return { status, hint, removed: removedList, complete: !flags.incomplete };
    };

    const baseList = await objects.listingOf(w.mergeBase);
    const lists = [await objects.listingOf(sha[0]), await objects.listingOf(sha[1])];
    if (!baseList || !lists[0] || !lists[1]) {
      flags.incomplete = true;
      return finish([[], []], []);
    }

    // p is the ref whose export may have changed, q the ref whose new import is checked. Resolution uses each tree.
    const added = [[], []];
    const removed = [];
    for (const [p, q] of [[0, 1], [1, 0]]) {
      for (const importer of [...changed[q].keys()].filter(isJs).sort(byCodePoint)) {
        const now = await need(sha[q], importer);
        if (!usable(now)) continue;
        const was = await need(w.mergeBase, importer);
        if (!usable(was)) continue;
        const known = new Set(namedUses(was.mod).map((u) => useKey(importer, u, baseList)));
        for (const use of namedUses(now.mod)) {
          if (known.has(useKey(importer, use, baseList))) continue;
          const X = use.name;
          const aM = resolveSpec(importer, use.spec, lists[p]);
          const baseM = resolveSpec(importer, use.spec, baseList);
          const qM = resolveSpec(importer, use.spec, lists[q]);
          // The file the import used from p's tree; a module p deleted is judged by its base copy.
          const used = aM ?? (baseM && changed[p].get(baseM) === 'D' ? baseM : null);
          if (!used) continue;
          // B's own tree resolves the same specifier to a different existing file: the import is ambiguous, so no evidence.
          if (qM && qM !== used) continue;
          const touched = (aM && changed[p].has(aM)) || (baseM && changed[p].has(baseM));
          if (!touched) continue;
          const pE = aM ? await need(sha[p], aM) : ABSENT;
          const bE = baseM ? await need(w.mergeBase, baseM) : ABSENT;
          const qE = qM ? await need(sha[q], qM) : ABSENT;
          if (!usable(pE) || !usable(bE) || !usable(qE)) continue;
          // An opaque module in any of the three trees could supply or drop X, so it makes no claim.
          if (pE.star || bE.star || qE.star) continue;
          // Added: p changed the module that the import resolves to, it exports X, and the base resolution did not.
          // qE is B's own copy: when it exports X there is no evidence.
          if (aM && changed[p].has(aM) && pE.names.has(X) && !bE.names.has(X) && !qE.names.has(X)) {
            added[p].push({ file: aM, symbol: X, imported_by: importer });
          }
          // Removed: the base resolution exported X and p's resolution no longer does. A module p deleted that q changed
          // and still exports X from is not a removal (q supplies X).
          if (baseM && bE.names.has(X) && !pE.names.has(X)) {
            const supplied = !aM && changed[q].has(baseM) && qE.names.has(X);
            if (!supplied) removed.push({ file: baseM, symbol: X, imported_by: importer, removed_by: refs[p] });
          }
        }
      }
    }
    return finish(added, removed);
  }

  return { pass };
}
