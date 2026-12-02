// check_overlap: textual, file and symbol overlap between 2 to 4 local refs of one checkout. Read-only.
// Writes nothing: merge-tree writes to a temp object directory (removed in finally), and every other call is a read.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HttpError, meta } from './refresh.js';
import { gitRaw } from './git.js';
import { diffSymbols, symbolLanguage, symbolsOf } from './symbol-diff.js';
import { createImportOrder } from './overlap-import-order.js';

export const OVERLAP_SCOPE = 'textual, file and symbol evidence; not semantic, build or test';
const DEFAULT_MAX_FILES = 200;
const DEFAULT_DEADLINE_MS = 60_000;
const GIT_TIMEOUT_MS = 30_000;
const RENAME_NOTE_CAP = 5;
const SYMBOL_CAP = 100;
const MAX_BLOB_BYTES = 1_000_000;
const SEVERITY_RANK = { ERROR: 0, WARNING: 1, INFO: 2 };
// Worst first. unknown outranks medium and low, but not high.
const RISK_RANK = { high: 0, unknown: 1, medium: 2, low: 3 };
const LEVELS = ['textual_conflict', 'stacked', 'symbol_both_changed', 'imports_removed_symbol', 'shared_file', 'none'];
// Symbol reasons that mean an allowlisted file was not compared, so the pair is unknown.
const UNCOMPARED_UNKNOWN = new Set(['read_failed', 'parse_failed', 'too_large', 'deadline']);
const SENSITIVE = [
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum)$/,
  /(^|\/)(package\.json|Cargo\.toml|go\.mod|pyproject\.toml|Gemfile|pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|requirements[^/]*\.txt)$/,
  /(^|\/)(migrations?|alembic|db\/migrate)\//i,
  /(^|\/)(config\/|\.env[^/]*|[^/]*\.config\.[cm]?[jt]s|[^/]*\.(ya?ml|toml|ini)|tsconfig[^/]*\.json|\.[^/]+rc(\.[^/]+)?)$/i,
];

const clip = (text, n = 200) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const isSensitive = (file) => SENSITIVE.some((re) => re.test(file));
const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

async function checkRepo(run, root) {
  if (!root) throw new HttpError(409, 'No workspace root is available for this project', { code: 'workspace_unavailable' });
  const inside = await run(root, ['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') throw new HttpError(400, 'workspace root is not a git repository', { code: 'not_a_repo' });
  const prefix = await run(root, ['rev-parse', '--show-prefix']);
  if (prefix.code !== 0 || prefix.stdout.trim() !== '') {
    throw new HttpError(400, 'workspace root is a subdirectory of the repository; point the project at the repository top level', { code: 'workspace_not_toplevel' });
  }
}

// Each ref resolves once to a full commit SHA. A leading dash is refused before git sees it.
async function resolveRef(run, root, ref) {
  const bad = (message) => new HttpError(400, message, { code: 'invalid_ref' });
  if (ref.startsWith('-')) throw bad(`ref ${clip(ref, 80)} must not start with a dash`);
  const res = await run(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const sha = res.code === 0 ? res.stdout.trim() : '';
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) throw bad(`ref ${clip(ref, 80)} does not name a commit`);
  return sha;
}

// Object dirs the temp object directory reads through: the repo's own objects, then its alternates.
async function alternatesFor(run, root) {
  const res = await run(root, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
  const objects = res.stdout.trim();
  const dirs = [objects];
  try {
    const text = await fs.readFile(path.join(objects, 'info', 'alternates'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const entry = line.trim();
      if (entry && !entry.startsWith('#')) dirs.push(path.resolve(objects, entry));
    }
  } catch { /* no alternates file */ }
  return dirs;
}

// Changed files from the merge base to one commit, sorted by path. Commit-to-commit only; never the work tree.
// --raw gives each file's old and new mode, so a submodule (160000) is seen without another git call.
async function changedSince(run, root, mergeBase, sha, maxFiles, timeout) {
  const res = await run(root, ['diff', '--raw', '-z', '--no-renames', mergeBase, sha], { timeout });
  if (res.code !== 0) throw new Error(`git diff exited ${res.code}`);
  const parts = res.stdout.split('\0');
  const entries = []; const modes = new Map();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i].split(' '); const file = parts[i + 1];
    if (meta.length === 5 && file) {
      entries.push([file, meta[4][0]]);
      modes.set(file, [meta[0].slice(1), meta[1]]);
    }
  }
  entries.sort(([a], [b]) => byCodePoint(a, b));
  return { kept: entries.slice(0, maxFiles), skipped: entries.slice(maxFiles).map(([file]) => file), modes };
}

// Paths git itself calls binary (numstat "-\t-") between the merge base and one ref. Commit-to-commit, one call.
async function binaryPaths(run, root, mergeBase, sha, timeout) {
  const res = await run(root, ['diff', '--numstat', '-z', '--no-renames', mergeBase, sha], { timeout });
  if (res.code !== 0) throw new Error(`git diff --numstat exited ${res.code}`);
  const binary = new Set();
  for (const entry of res.stdout.split('\0')) {
    if (entry.startsWith('-\t-\t')) binary.add(entry.slice(4));
  }
  return binary;
}

// merge-tree --write-tree with objects going to a temp dir. Returns { unsupported } on exit 129.
async function writeTreeMerge(run, root, a, b, alternates, timeout) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'synaptree-overlap-'));
  try {
    const env = { GIT_OBJECT_DIRECTORY: tmp, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates.join(path.delimiter) };
    const res = await run(root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', a, b], { env, timeout });
    if (res.code === 0) return { ran: true, conflicts: [] };
    if (res.code === 1) {
      // First field is the result tree id; the rest are conflicted file names.
      const names = res.stdout.split('\0').filter(Boolean).slice(1);
      return { ran: true, conflicts: [...new Set(names)].sort(byCodePoint) };
    }
    if (res.code === 129) return { unsupported: true };
    return { ran: false, reason: `merge-tree exited ${res.code}` };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

// Legacy three-argument merge-tree (git before 2.38). It writes nothing. Its "changed in both" header also
// appears for clean merges, so a file counts as conflicted only when its hunk carries conflict markers.
// A "removed in local|remote" section is a conflict only when the surviving side's blob differs from the base:
// an equal blob is a clean delete.
function parseLegacy(stdout) {
  const files = new Set();
  let current = null;
  let removed = null; // { survivor: 'our' | 'their', blobs: { base, our, their }, path }
  const flush = () => {
    if (removed?.path && removed.blobs.base && removed.blobs[removed.survivor]
      && removed.blobs.base !== removed.blobs[removed.survivor]) files.add(removed.path);
    removed = null;
  };
  for (const line of stdout.split('\n')) {
    const gone = /^removed in (local|remote)$/.exec(line);
    if (gone) {
      flush(); current = null;
      removed = { survivor: gone[1] === 'remote' ? 'our' : 'their', blobs: {}, path: null };
      continue;
    }
    const side = /^ {2}(base|our|their)\s+\d+ ([0-9a-f]+) (.+)$/.exec(line);
    if (removed && side) { removed.blobs[side[1]] = side[2]; removed.path = side[3]; continue; }
    if (removed) flush();
    if (line === 'changed in both') { current = null; continue; }
    const our = /^ {2}our\s+\d+ \S+ (.+)$/.exec(line);
    if (our) { current = our[1]; continue; }
    if (/^[a-z]/i.test(line)) { current = null; continue; }
    if (current && /^\+*(<{7}|={7}|>{7})( |$)/.test(line)) files.add(current);
  }
  flush();
  return [...files].sort(byCodePoint);
}

async function mergeTree(run, root, st, a, b, mergeBase, timeout) {
  if (st.mode === 'write-tree') {
    const res = await writeTreeMerge(run, root, a, b, st.alternates, timeout);
    if (!res.unsupported) return res;
    st.mode = 'legacy';
    st.notes.push('# git has no merge-tree --write-tree: legacy merge-tree used, conflicts are possible conflicts and clean results are unknown');
  }
  const res = await run(root, ['merge-tree', mergeBase, a, b], { timeout });
  if (res.code !== 0) return { ran: false, reason: `legacy merge-tree exited ${res.code}` };
  return { ran: true, legacy: true, conflicts: parseLegacy(res.stdout) };
}

// Renames on one side, for notes only: the comparison above still uses --no-renames. Commit-to-commit, and a
// failure here never changes risk. Each distinct rename of one ref is recorded once.
async function noteRenames(run, root, st, ref, mergeBase, sha, timeout) {
  if (Date.now() >= st.deadline) return;
  let res;
  try {
    res = await run(root, ['diff', '--name-status', '-z', '-M', '--diff-filter=R', mergeBase, sha], { timeout });
  } catch (error) {
    res = { code: null, stderr: String(error?.message ?? error) };
  }
  if (res.code !== 0) {
    const note = clip(`# ${ref}: renames not detected`, 300);
    if (!st.notes.includes(note)) st.notes.push(note);
    return;
  }
  const parts = res.stdout.split('\0');
  for (let i = 0; i + 2 < parts.length; i += 3) {
    if (!parts[i].startsWith('R')) continue;
    const from = parts[i + 1]; const to = parts[i + 2];
    const key = `${ref}\0${from}\0${to}`;
    if (st.renameKeys.has(key)) continue;
    st.renameKeys.add(key);
    st.renames.push({ ref, from, to });
  }
}

function renameNotes(renames) {
  const notes = renames.slice(0, RENAME_NOTE_CAP).map(({ ref, from, to }) => clip(
    `# ${ref}: renamed ${from} -> ${to}, compared as delete plus add; shared files do not follow renames`, 300,
  ));
  if (renames.length > RENAME_NOTE_CAP) notes.push(`# +${renames.length - RENAME_NOTE_CAP} more renames not listed`);
  return notes;
}

// Stage 1 for one pair, in input order. Returns the finished pair for stacked and unknown pairs, or a work item
// whose risk, level and items are finished after the symbol pass (finishPair).
async function comparePair(run, root, st, ref, i, j) {
  const a = ref[i].ref; const b = ref[j].ref;
  const label = `${a} ~ ${b}`;
  const unknownPair = (reason, mergeBase, shared = []) => ({
    merge_base: mergeBase, level: shared.length ? 'shared_file' : 'none', risk: 'unknown', risk_reason: reason,
    stacked: false, textual_conflicts: null, shared_files: shared,
  });

  const mb = await run(root, ['merge-base', ref[i].sha, ref[j].sha]);
  if (mb.code !== 0 && mb.code !== 1) return { pair: unknownPair(`merge_base_failed:${mb.code}`, null), items: [], work: null };
  const mergeBase = mb.code === 0 ? mb.stdout.trim() : null;
  if (!mergeBase) return { pair: unknownPair('no_merge_base', null), items: [], work: null };

  if (mergeBase === ref[i].sha || mergeBase === ref[j].sha) {
    const items = [{ severity: 'INFO', rule: 'stacked', where: label, message: `${mergeBase === ref[i].sha ? a : b} is contained in ${mergeBase === ref[i].sha ? b : a}`, refs: [a, b] }];
    const first = mergeBase === ref[i].sha ? a : b;
    const then = first === a ? b : a;
    return {
      pair: { merge_base: mergeBase, level: 'stacked', risk: 'low', risk_reason: 'stacked', stacked: true, textual_conflicts: [], shared_files: [] },
      items, work: null, order: { first, then },
    };
  }

  if (Date.now() >= st.deadline) return { pair: unknownPair('deadline', mergeBase), items: [], work: null };
  const timeout = Math.min(GIT_TIMEOUT_MS, Math.max(1000, st.deadline - Date.now()));
  let sideA; let sideB;
  try {
    sideA = await changedSince(run, root, mergeBase, ref[i].sha, st.maxFiles, timeout);
    sideB = await changedSince(run, root, mergeBase, ref[j].sha, st.maxFiles, timeout);
  } catch (error) {
    st.notes.push(clip(`# ${label}: could not list changed files: ${error.message}`, 300));
    return { pair: unknownPair('diff_failed', mergeBase), items: [], work: null };
  }
  for (const [side, index] of [[sideA, i], [sideB, j]]) {
    for (const file of side.skipped) st.skipped[index].set(file, 'over_cap');
    for (const [file] of side.kept) st.files[index].add(file);
  }
  await noteRenames(run, root, st, a, mergeBase, ref[i].sha, timeout);
  await noteRenames(run, root, st, b, mergeBase, ref[j].sha, timeout);
  const skipped = sideA.skipped.length > 0 || sideB.skipped.length > 0;
  const namesA = new Set(sideA.kept.map(([file]) => file));
  const shared = sideB.kept.map(([file]) => file).filter((file) => namesA.has(file)).sort(byCodePoint);

  let merged;
  if (Date.now() >= st.deadline) {
    merged = { ran: false, reason: 'deadline' };
  } else {
    try {
      merged = await mergeTree(run, root, st, ref[i].sha, ref[j].sha, mergeBase, Math.min(GIT_TIMEOUT_MS, Math.max(1000, st.deadline - Date.now())));
    } catch (error) {
      merged = { ran: false, reason: `merge-tree threw: ${clip(error.message, 120)}` };
    }
  }

  return {
    pair: null, items: [], order: null,
    work: {
      a, b, sha: [ref[i].sha, ref[j].sha], mergeBase, shared, skipped, merged,
      conflicts: merged.ran ? merged.conflicts : null,
      statusA: new Map(sideA.kept), statusB: new Map(sideB.kept),
      modesA: sideA.modes, modesB: sideB.modes,
    },
  };
}

// Symbol pass for one work item. Runs after every stage 1 comparison. Each read and parse checks the deadline.
async function loadSymbols(run, root, st, rev, file, absent) {
  if (absent) return { status: 'ok', symbols: [] };
  const key = `${rev}\0${file}`;
  if (st.symbolCache.has(key)) return st.symbolCache.get(key);
  if (Date.now() >= st.deadline) return { status: 'deadline', symbols: [] };
  const out = await readBlobSymbols(run, root, st, rev, file);
  if (out.status !== 'deadline') st.symbolCache.set(key, out);
  return out;
}

async function readBlobSymbols(run, root, st, rev, file) {
  const fail = (status) => ({ status, symbols: [] });
  const deadlinePassed = () => Date.now() >= st.deadline;
  const timeout = Math.min(GIT_TIMEOUT_MS, Math.max(1000, st.deadline - Date.now()));
  const tree = await run(root, ['ls-tree', '-z', rev, '--', file], { timeout });
  if (tree.code !== 0) return fail('read_failed');
  const mode = /^(\d{6}) /.exec(tree.stdout)?.[1];
  if (!mode) return fail('read_failed');
  if (mode === '120000') return fail('not_regular');
  if (mode === '160000') return fail('submodule');
  if (deadlinePassed()) return fail('deadline');
  const size = await run(root, ['cat-file', '-s', `${rev}:${file}`], { timeout });
  if (size.code !== 0) return fail('read_failed');
  if (Number(size.stdout.trim()) > MAX_BLOB_BYTES) return fail('too_large');
  if (deadlinePassed()) return fail('deadline');
  const blob = await run(root, ['cat-file', 'blob', `${rev}:${file}`], { timeout });
  if (blob.code !== 0) return fail('read_failed');
  if (blob.stdout.includes('\0')) return fail('binary');
  if (deadlinePassed()) return fail('deadline');
  const parsed = await symbolsOf(file, blob.stdout);
  if (parsed.status !== 'ok') return fail(parsed.status);
  return { status: 'ok', symbols: parsed.symbols };
}

// Binary shared files, from git's numstat on each ref against the merge base. status is 'ok', 'read_failed' (a git
// call failed) or 'deadline'. Binary is checked before the extension, so a binary file of any type is reported as such.
async function classifyShared(run, root, st, w) {
  const binary = new Set();
  let status = 'ok';
  for (const sha of w.sha) {
    if (Date.now() >= st.deadline) return { binary, status: 'deadline' };
    const timeout = Math.min(GIT_TIMEOUT_MS, Math.max(1000, st.deadline - Date.now()));
    try {
      for (const file of await binaryPaths(run, root, w.mergeBase, sha, timeout)) binary.add(file);
    } catch {
      status = 'read_failed';
    }
  }
  return { binary, status };
}

async function symbolPass(run, root, st, w) {
  const findings = []; const notCompared = [];
  const cls = await classifyShared(run, root, st, w);
  // A gitlink on either ref or the merge base. Both sides carry the base mode for a file both sides changed.
  const isSubmodule = (file) => [w.modesA.get(file), w.modesB.get(file)]
    .some((m) => m && (m[0] === '160000' || m[1] === '160000'));
  for (const file of w.shared) {
    if (isSubmodule(file)) { notCompared.push({ file, reason: 'submodule' }); continue; }
    if (cls.binary.has(file)) { notCompared.push({ file, reason: 'binary' }); continue; }
    if (!symbolLanguage(file)) {
      notCompared.push({ file, reason: cls.status === 'deadline' ? 'deadline' : 'unsupported_language' });
      continue;
    }
    if (cls.status !== 'ok') { notCompared.push({ file, reason: cls.status }); continue; }
    const base = await loadSymbols(run, root, st, w.mergeBase, file, w.statusA.get(file) === 'A' || w.statusB.get(file) === 'A');
    const a = await loadSymbols(run, root, st, w.sha[0], file, w.statusA.get(file) === 'D');
    const b = await loadSymbols(run, root, st, w.sha[1], file, w.statusB.get(file) === 'D');
    const bad = [base, a, b].find((r) => r.status !== 'ok');
    if (bad) { notCompared.push({ file, reason: bad.status }); continue; }
    for (const f of diffSymbols(base.symbols, a.symbols, b.symbols)) findings.push({ file, symbol: f.symbol, a: f.a, b: f.b });
  }
  return { findings, notCompared };
}

// Builds the pair record, its items, level and risk once the symbol pass has run for it.
function finishPair(w, sym, imp) {
  const { a, b, mergeBase, shared, skipped, conflicts, merged } = w;
  const items = [];
  for (const file of conflicts ?? []) {
    const message = merged.legacy
      ? `possible conflict: both branches changed ${file} (legacy merge-tree)`
      : `both branches changed ${file} in conflicting ways`;
    items.push({ severity: 'ERROR', rule: 'textual_conflict', where: file, message, refs: [a, b] });
  }
  for (const file of shared) {
    items.push({ severity: 'INFO', rule: 'shared_file', where: file, message: `both branches changed ${file} since their merge base`, refs: [a, b] });
    if (isSensitive(file)) items.push({ severity: 'INFO', rule: 'shared_sensitive_path', where: file, message: `${file} is a migration, lockfile, manifest or config`, refs: [a, b] });
  }
  const sharedSymbols = sym.findings.slice(0, SYMBOL_CAP);
  for (const f of sharedSymbols) {
    items.push({ severity: 'WARNING', rule: 'symbol_both_changed', where: f.file, message: `both branches changed ${f.symbol} (${f.a} / ${f.b})`, refs: [a, b] });
  }
  const removedImports = imp.removed;
  for (const r of removedImports) {
    items.push({ severity: 'WARNING', rule: 'imports_removed_symbol', where: r.imported_by, message: `${r.imported_by} imports ${r.symbol} from ${r.file}, which ${r.removed_by} removed`, refs: [a, b] });
  }
  const notCompared = sym.notCompared;

  let level = 'none';
  if (conflicts?.length) level = 'textual_conflict';
  else if (sharedSymbols.length) level = 'symbol_both_changed';
  else if (removedImports.length) level = 'imports_removed_symbol';
  else if (shared.length) level = 'shared_file';

  let risk; let reason;
  if (conflicts?.length) { risk = 'high'; reason = 'textual_conflict'; }
  else if (!merged.ran) { risk = 'unknown'; reason = merged.reason ?? 'merge_tree_not_run'; }
  else if (merged.legacy) { risk = 'unknown'; reason = 'legacy_unverified'; }
  else if (skipped) { risk = 'unknown'; reason = 'files_skipped'; }
  else if (notCompared.some((e) => UNCOMPARED_UNKNOWN.has(e.reason))) { risk = 'unknown'; reason = 'symbols_not_compared'; }
  else if (!imp.complete) { risk = 'unknown'; reason = 'imports_not_checked'; }
  else if (sharedSymbols.length) { risk = 'medium'; reason = 'symbol_both_changed'; }
  else if (removedImports.length) { risk = 'medium'; reason = 'imports_removed_symbol'; }
  else if (shared.some(isSensitive)) { risk = 'medium'; reason = 'sensitive_path'; }
  else if (shared.length) { risk = 'low'; reason = 'shared_file'; }
  else { risk = 'low'; reason = 'no_shared_file'; }

  return {
    pair: {
      merge_base: mergeBase, level, risk, risk_reason: reason, stacked: false, textual_conflicts: conflicts, shared_files: shared,
      shared_symbols: sharedSymbols, shared_symbols_truncated: sym.findings.length > SYMBOL_CAP, symbols_not_compared: notCompared,
      imports_removed_symbols: removedImports,
    },
    items,
  };
}

export async function checkOverlap(ctx, { project, refs, max_findings = 20 }, opts = {}) {
  const run = opts.gitRaw ?? gitRaw;
  const root = meta(ctx, project).root ?? null;
  await checkRepo(run, root);
  const resolved = [];
  for (const ref of refs) resolved.push({ ref, sha: await resolveRef(run, root, ref) });
  for (let i = 0; i < resolved.length; i++) {
    const first = resolved.findIndex((r) => r.sha === resolved[i].sha);
    if (first < i) throw new HttpError(400, `${clip(refs[i], 80)} and ${clip(refs[first], 80)} name the same commit`, { code: 'duplicate_ref' });
  }

  const st = {
    mode: 'write-tree',
    alternates: await alternatesFor(run, root),
    notes: [],
    renames: [],
    renameKeys: new Set(),
    deadline: Date.now() + (opts.deadlineMs ?? DEFAULT_DEADLINE_MS),
    maxFiles: opts.maxFiles ?? DEFAULT_MAX_FILES,
    files: resolved.map(() => new Set()),
    skipped: resolved.map(() => new Map()),
    symbolCache: new Map(),
  };

  // Pass one: every stage 1 comparison, for all pairs.
  const stage = [];
  for (let i = 0; i < resolved.length; i++) {
    for (let j = i + 1; j < resolved.length; j++) {
      const r = await comparePair(run, root, st, resolved, i, j);
      stage.push({ a: resolved[i].ref, b: resolved[j].ref, ...r });
    }
  }
  // Pass two: symbol work for the pairs that were analysed, after all stage 1 comparisons.
  for (const s of stage) {
    if (s.work && s.work.shared.length > 0) s.sym = await symbolPass(run, root, st, s.work);
    else if (s.work) s.sym = { findings: [], notCompared: [] };
  }
  const importOrder = createImportOrder({ run, root, deadline: st.deadline, maxBlobBytes: MAX_BLOB_BYTES, gitTimeoutMs: GIT_TIMEOUT_MS });
  for (const s of stage) if (s.work) s.imp = await importOrder.pass(s.work);
  if (stage.some((s) => s.work && s.work.shared.length > 0)) st.notes.push('# code outside symbols (imports, top-level statements, constants) is not compared');

  const pairs = []; const items = [];
  for (const s of stage) {
    const done = s.work ? finishPair(s.work, s.sym, s.imp) : { pair: { ...s.pair, shared_symbols: null, shared_symbols_truncated: false, symbols_not_compared: null, imports_removed_symbols: null }, items: s.items };
    const pair = done.pair;
    pairs.push({
      a: s.a, b: s.b, ...pair,
      order_hint: s.order ? { first: s.order.first, then: s.order.then, reason: 'stacked' } : (s.imp?.hint ?? null),
      order_hint_status: s.order ? 'from_stacking' : (s.imp ? s.imp.status : 'not_computed'),
    });
    items.push(...done.items);
  }
  if (pairs.some((p) => p.risk_reason === 'deadline')) st.notes.push('# total deadline reached: pairs not compared are unknown');
  if (pairs.some((p) => p.symbols_not_compared?.some((e) => e.reason === 'deadline'))) st.notes.push('# total deadline reached: symbols not compared are unknown');
  if (stage.some((s) => s.imp)) st.notes.push('# import order: only named imports and re-exports of relative paths count; export *, default, namespace, require, dynamic import and bare specifiers do not');
  if (stage.some((s) => s.imp && !s.imp.complete)) st.notes.push('# import order: a changed file could not be read or parsed, or the deadline passed; those pairs have no order hint and are unknown');
  st.notes.push(...renameNotes(st.renames));

  items.sort((x, y) => (SEVERITY_RANK[x.severity] ?? 3) - (SEVERITY_RANK[y.severity] ?? 3)
    || byCodePoint(x.where ?? '', y.where ?? '') || byCodePoint(x.rule, y.rule));
  const cap = Math.max(1, Math.min(100, max_findings));
  const shown = items.slice(0, cap);
  const omitted = items.length - shown.length;

  const refOut = resolved.map((r, k) => {
    const skipped = [...st.skipped[k].entries()].map(([file, reason]) => ({ file, reason })).sort((x, y) => byCodePoint(x.file, y.file));
    return { ref: r.ref, sha: r.sha, files: st.files[k].size, skipped, truncated: skipped.length > 0 };
  });
  const byLevel = Object.fromEntries(LEVELS.map((l) => [l, 0]));
  for (const p of pairs) byLevel[p.level] = (byLevel[p.level] ?? 0) + 1;
  const risk = pairs.reduce((worst, p) => (RISK_RANK[p.risk] < RISK_RANK[worst] ? p.risk : worst), 'low');

  return {
    scope: OVERLAP_SCOPE,
    refs: refOut,
    pairs,
    items: shown,
    summary: {
      pairs: pairs.length, risk, by_level: byLevel,
      files_not_compared: refOut.reduce((sum, r) => sum + r.skipped.length, 0),
    },
    notes: st.notes,
    truncated: omitted > 0,
    omitted,
  };
}
