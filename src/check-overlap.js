// check_overlap: textual and file-level overlap between 2 to 4 local refs of one checkout. Read-only.
// Writes nothing: merge-tree writes to a temp object directory (removed in finally), and every other call is a read.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HttpError, meta } from './refresh.js';
import { gitRaw } from './git.js';

export const OVERLAP_SCOPE = 'textual + file evidence only; not semantic, build or test';
const DEFAULT_MAX_FILES = 200;
const DEFAULT_DEADLINE_MS = 60_000;
const GIT_TIMEOUT_MS = 30_000;
const RENAME_NOTE_CAP = 5;
const SEVERITY_RANK = { ERROR: 0, WARNING: 1, INFO: 2 };
// Worst first. unknown outranks medium and low, but not high.
const RISK_RANK = { high: 0, unknown: 1, medium: 2, low: 3 };
const LEVELS = ['textual_conflict', 'stacked', 'shared_file', 'none'];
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
async function changedSince(run, root, mergeBase, sha, maxFiles, timeout) {
  const res = await run(root, ['diff', '--name-status', '-z', '--no-renames', mergeBase, sha], { timeout });
  if (res.code !== 0) throw new Error(`git diff exited ${res.code}`);
  const parts = res.stdout.split('\0');
  const entries = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i]; const file = parts[i + 1];
    if (status && file) entries.push([file, status[0]]);
  }
  entries.sort(([a], [b]) => byCodePoint(a, b));
  return { kept: entries.slice(0, maxFiles), skipped: entries.slice(maxFiles).map(([file]) => file) };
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

// One pair, in input order. Returns the pair record, its items and the per-side file lists it used.
async function comparePair(run, root, st, ref, i, j) {
  const a = ref[i].ref; const b = ref[j].ref;
  const label = `${a} ~ ${b}`;
  const unknownPair = (reason, mergeBase, shared = []) => ({
    merge_base: mergeBase, level: shared.length ? 'shared_file' : 'none', risk: 'unknown', risk_reason: reason,
    stacked: false, textual_conflicts: null, shared_files: shared,
  });

  const mb = await run(root, ['merge-base', ref[i].sha, ref[j].sha]);
  if (mb.code !== 0 && mb.code !== 1) return { pair: unknownPair(`merge_base_failed:${mb.code}`, null), items: [] };
  const mergeBase = mb.code === 0 ? mb.stdout.trim() : null;
  if (!mergeBase) return { pair: unknownPair('no_merge_base', null), items: [] };

  if (mergeBase === ref[i].sha || mergeBase === ref[j].sha) {
    const items = [{ severity: 'INFO', rule: 'stacked', where: label, message: `${mergeBase === ref[i].sha ? a : b} is contained in ${mergeBase === ref[i].sha ? b : a}`, refs: [a, b] }];
    return { pair: { merge_base: mergeBase, level: 'stacked', risk: 'low', risk_reason: 'stacked', stacked: true, textual_conflicts: [], shared_files: [] }, items };
  }

  if (Date.now() >= st.deadline) return { pair: unknownPair('deadline', mergeBase), items: [] };
  const timeout = Math.min(GIT_TIMEOUT_MS, Math.max(1000, st.deadline - Date.now()));
  let sideA; let sideB;
  try {
    sideA = await changedSince(run, root, mergeBase, ref[i].sha, st.maxFiles, timeout);
    sideB = await changedSince(run, root, mergeBase, ref[j].sha, st.maxFiles, timeout);
  } catch (error) {
    st.notes.push(clip(`# ${label}: could not list changed files: ${error.message}`, 300));
    return { pair: unknownPair('diff_failed', mergeBase), items: [] };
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

  const conflicts = merged.ran ? merged.conflicts : null;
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

  let level = 'none';
  if (conflicts?.length) level = 'textual_conflict';
  else if (shared.length) level = 'shared_file';

  let risk; let reason;
  if (conflicts?.length) { risk = 'high'; reason = 'textual_conflict'; }
  else if (!merged.ran) { risk = 'unknown'; reason = merged.reason ?? 'merge_tree_not_run'; }
  else if (merged.legacy) { risk = 'unknown'; reason = 'legacy_unverified'; }
  else if (skipped) { risk = 'unknown'; reason = 'files_skipped'; }
  else if (shared.some(isSensitive)) { risk = 'medium'; reason = 'sensitive_path'; }
  else if (shared.length) { risk = 'low'; reason = 'shared_file'; }
  else { risk = 'low'; reason = 'no_shared_file'; }

  return {
    pair: { merge_base: mergeBase, level, risk, risk_reason: reason, stacked: false, textual_conflicts: conflicts, shared_files: shared },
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
  };

  const pairs = []; const items = [];
  for (let i = 0; i < resolved.length; i++) {
    for (let j = i + 1; j < resolved.length; j++) {
      const { pair, items: found } = await comparePair(run, root, st, resolved, i, j);
      pairs.push({
        a: resolved[i].ref, b: resolved[j].ref, ...pair,
        order_hint: null, order_hint_status: 'not_computed',
      });
      items.push(...found);
    }
  }
  if (pairs.some((p) => p.risk_reason === 'deadline')) st.notes.push('# total deadline reached: pairs not compared are unknown');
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
