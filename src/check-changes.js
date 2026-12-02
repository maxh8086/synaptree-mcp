// check_changes: findings for the changes since a base. Read-only: no guardrail, scan or baseline writes.
import { ROOT_LABEL, currentRefs } from './constants.js';
import { HttpError, headSha, meta, refreshIndex } from './refresh.js';
import { git } from './git.js';
import { readLines } from './locate.js';
import { langForFile } from './langs.js';
import { extractSource, sha256 } from './indexer.js';
import { buildFile } from './linker.js';
import { getState } from './guardrails.js';
import { runCompletionGate, utilDirExists, recordComparisonBytes, recordLaterTrackedDiff, getComparisonObservation } from './scan-gate.js';
import { callTrustOf, provenanceOf } from './edge-evidence.js';
import { scanLinkedAuthoredNotes } from './note-symbols.js';
import fs from 'node:fs/promises';
import path from 'node:path';

const scope = 'user_id:$u, repo_name:$r';
const symbols = 'NOT n:File AND NOT n:Folder AND NOT n:Project';
const NOT_SYMBOL = new Set(['Project', 'Folder', 'File', 'Route']);
const ELIGIBLE = new Set(['Function', 'Method', 'Class', 'Interface', 'Enum', 'Type', 'Resource']);
const RANK = { ERROR: 0, WARNING: 1, INFO: 2 };
const TRUST_RANK = { trusted: 1, untrusted: 0 };
const FILE_KIND = { A: 'A', M: 'M', D: 'D', T: 'M' };
const singleLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const clip = (text, n = 200) => singleLine(text).slice(0, n);
const short = (sha) => sha.slice(0, 7);
const rel = (p) => p.replace(/\\/g, '/');
const eol = (text) => text.replace(/\r\n?/g, '\n');
const REF_KINDS = new Set(['call', 'type', 'heritage']);

// Reasons that suppress every linked-note candidate and collision identity.
const SUPPRESSING = new Set(['no_base', 'comparison_not_observed', 'comparison_stale', 'deletions_not_listed']);
const EMPTY_SIDE = { legacy: new Map(), linked: [], collisions: [] };
// A qualified name without the ~line suffixes buildFile adds to repeated names.
const bareName = (qn) => qn.replace(/~\d+(?=\.|$)/g, '');
// True when the bare name, or one of its dotted ancestors, is an excluded collision name.
function underExcluded(bare, excluded) {
  for (let i = bare.length; i > 0; i--) if ((i === bare.length || bare[i] === '.') && excluded.has(bare.slice(0, i))) return true;
  return false;
}

// Same builder the indexer uses, so qualified names and stored source text compare directly. `legacy` keeps the
// HEAD rules. `linked` is null unless the extraction is whole: nullish or thrown extraction, a recovered parse,
// the Bash fallback and invalid JSON all leave it null. Collisions are counted over every node buildFile emits.
async function symbolsOf(ctx, project, file, source) {
  const observe = {};
  let extraction;
  try { extraction = await extractSource(file, source, ctx.cfg?.grammarsDir, observe); } catch { return null; }
  let nodes;
  try { nodes = buildFile(project, file, extraction ?? {}, { lang: langForFile(file)?.id ?? '', source, maxSource: Infinity }).nodes; } catch { return null; }
  const whole = extraction != null && !observe.recovered && !observe.fallback && !observe.invalid;
  const counts = new Map();
  for (const n of nodes) { const bare = bareName(n.qualified_name); counts.set(bare, (counts.get(bare) ?? 0) + 1); }
  return {
    legacy: new Map(nodes.filter((n) => !NOT_SYMBOL.has(n.label) && !n.document_only).map((n) => [n.qualified_name, n])),
    linked: whole ? nodes.filter((n) => !NOT_SYMBOL.has(n.label) && ELIGIBLE.has(n.label) && !n.document_only) : null,
    collisions: whole ? [...counts].filter(([, count]) => count > 1).map(([bare]) => bare) : [],
  };
}

async function sideSymbols(ctx, project, file, text) {
  if (text === null) return null;
  return text ? symbolsOf(ctx, project, file, text) : EMPTY_SIDE;
}

// A deleted path counts as absent only when lstat says so (a dangling symlink is present).
async function absentOnDisk(root, file) {
  try { await fs.lstat(path.join(root, file)); return false; }
  catch (e) { return e?.code === 'ENOENT' || e?.code === 'ENOTDIR'; }
}

export async function checkChanges(ctx, { project, base, head, max_findings = 20 }, refresh = refreshIndex) {
  const u = ctx.tenant.user_id;
  const root = meta(ctx, project).root ?? null;
  const state = getState(ctx, project);
  if (base !== undefined) {
    if (!root) throw new HttpError(400, 'workspace root is unavailable', { code: 'invalid_base' });
    if (!(await git(root, ['rev-parse', '--verify', `${base}^{commit}`]))?.trim()) throw new HttpError(400, 'base must be an existing commit', { code: 'invalid_base' });
  }
  if (head !== undefined) {
    if (!root || (await git(root, ['rev-parse', '--is-inside-work-tree']))?.trim() !== 'true') throw new HttpError(400, 'workspace root is not a git repository', { code: 'invalid_head' });
    const resolved = head.startsWith('-') ? null : (await git(root, ['rev-parse', '--verify', `${head}^{commit}`]))?.trim();
    if (!resolved) throw new HttpError(400, 'head must be an existing commit', { code: 'invalid_head' });
    if (resolved !== await headSha(root)) throw new HttpError(400, 'head must be the checked-out commit', { code: 'head_not_checked_out' });
  }
  const stored = !!state?.baseline;
  const notes = stored ? [] : ['# no baseline: finish_project will block'];
  let refreshed = true;
  try { await refresh(ctx, project); } catch (e) { refreshed = false; notes.push(`# index not refreshed: ${clip(e.message ?? e)}`); }
  const index_sha = meta(ctx, project).index_sha ?? null;

  const gate = await runCompletionGate(ctx, project, base ?? state?.baseline ?? 'HEAD', root, root ? await utilDirExists(root) : false);
  const mergeBase = gate.snapshot?.base ?? null;
  const head_sha = gate.snapshot?.head ?? (root ? await headSha(root) : null);
  const index_matches_head = !!(index_sha && head_sha && index_sha === head_sha);
  const readyIndex = refreshed && index_matches_head;
  const porcelain = root ? await git(root, ['status', '--porcelain']) : null;
  const working_tree_dirty = porcelain === null ? null : porcelain.trim() !== '';

  // Changed files: the snapshot (no deletions) plus deleted files from the diff against the merge base.
  const changed = new Map((gate.snapshot?.files ?? []).map((f) => [f.path, f.status]));
  if (mergeBase) {
    const args = ['diff', '--name-status', '-z', '--no-renames', '--relative', mergeBase];
    let trackedDiff = null;
    try { trackedDiff = await (ctx.gate?.git ?? git)(root, args); } catch {}
    recordLaterTrackedDiff(gate.snapshot, trackedDiff, trackedDiff === null);
    const parts = (trackedDiff ?? '').split('\0');
    for (let i = 0; i + 1 < parts.length;) {
      const status = parts[i++]; const file = parts[i++];
      if (file && status[0] === 'D') changed.set(rel(file), 'D');
    }
  }

  const items = [];
  const add = (severity, rule, where, message, extra = {}) => items.push({ severity, rule, where, message: clip(message), ...extra });
  for (const f of gate.findings ?? []) add(f.severity, f.rule, `${f.path}:${f.line}`, f.message);
  for (const reason of gate.reasons ?? []) {
    if (reason.code === 'scan_findings') continue;
    if (reason.code === 'path_violation') for (const item of reason.items ?? []) add('ERROR', 'path_violation', item.path, `${item.code ?? ''} ${item.message ?? ''}`);
    else if (reason.code === 'manifest_outdated') for (const p of reason.paths ?? []) add('ERROR', 'manifest_outdated', p, 'add it to the doc index');
    else if (reason.code === 'baseline_invalid') add('ERROR', 'baseline_invalid', null, 'stored baseline is not a valid commit');
    else add('ERROR', reason.code, null, [reason.cause, reason.paths?.join(', ')].filter(Boolean).join(' ') || 'changed while checking');
  }

  // Symbols: removed names (defined in the base, gone now) and changed symbols (same name, other text).
  const removed = []; const changedSymbols = []; const skipped = [];
  // Linked-note candidates come from tuples both sides saw whole; a file that is not whole contributes none.
  const linkedCandidates = []; const linkedCollisions = []; const linkedIncomplete = new Set();
  if (mergeBase) {
    const evidence = getComparisonObservation(gate.snapshot);
    const digests = new Map((gate.snapshot?.files ?? []).map((f) => [f.path, f.sha256]));
    for (const [file, status] of [...changed].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (!langForFile(file)) continue;
      const baseRaw = status === 'A' ? '' : await git(root, ['show', `${mergeBase}:./${file}`], 20_000);
      const curRaw = status === 'D' ? '' : await readLines(root, file, 1, Infinity, (bytes) => recordComparisonBytes(gate.snapshot, file, bytes)).catch(() => null);
      const baseText = baseRaw === null ? null : eol(baseRaw);
      const curText = curRaw === null ? null : eol(curRaw);
      const before = await sideSymbols(ctx, project, file, baseText);
      const after = await sideSymbols(ctx, project, file, curText);
      const bytes = evidence?.files.get(file);
      const digestOk = !!bytes && !!digests.get(file) && sha256(bytes) === digests.get(file);
      const whole = status !== 'T' && before?.linked != null && after?.linked != null
        && (status === 'D' ? await absentOnDisk(root, file) : digestOk);
      if (!whole) linkedIncomplete.add(file);
      if (!before || !after) { skipped.push(file); continue; }
      if (whole) {
        const excluded = new Set([...before.collisions, ...after.collisions]);
        for (const bare of excluded) linkedCollisions.push({ file_path: file, qualified_name: bare });
        const keep = (nodes) => new Map(nodes.filter((n) => !underExcluded(bareName(n.qualified_name), excluded)).map((n) => [n.qualified_name, n]));
        const beforeLinked = keep(before.linked);
        const afterLinked = keep(after.linked);
        for (const [qn, node] of beforeLinked) {
          const now = afterLinked.get(qn);
          if (!now) linkedCandidates.push({ file_path: file, qualified_name: qn, change: 'removed' });
          else if (now.source !== node.source) linkedCandidates.push({ file_path: file, qualified_name: qn, change: 'changed' });
        }
      }
      // Legacy comparison, unchanged from HEAD.
      for (const [qn, node] of before.legacy) {
        if (after.legacy.has(qn)) { if (after.legacy.get(qn).source !== node.source) changedSymbols.push({ qn, name: node.name, file }); }
        else removed.push({ name: node.name, file });
      }
    }
  }
  if (skipped.length) {
    const shown = skipped.slice(0, 5).join(', ') + (skipped.length > 5 ? ` +${skipped.length - 5} more` : '');
    notes.push(clip(`# symbols not compared: ${shown}`, 300));
  }
  const seen = new Set();
  for (const { name, file } of removed) {
    if (seen.has(`${file}\0${name}`)) continue;
    seen.add(`${file}\0${name}`);
    const [count] = await ctx.db.run(`MATCH (n:${ROOT_LABEL} {${scope}, name:$q}) WHERE ${symbols} RETURN count(n) AS count`, { u, r: project, q: name });
    if (count?.count > 0) continue;
    const files = await ctx.db.run(`MATCH (f:File {${scope}}) WHERE f.refs CONTAINS $q RETURN f.file_path AS file_path, f.refs AS refs`, { u, r: project, q: name });
    let hit = null;
    for (const row of files) {
      for (const ref of currentRefs(row.refs ?? '')?.pending ?? []) {
        if (!REF_KINDS.has(ref.kind) || ref.name !== name) continue;
        const cand = { file: row.file_path, line: ref.line ?? 1 };
        if (!hit || cand.file < hit.file || (cand.file === hit.file && cand.line < hit.line)) hit = cand;
      }
    }
    if (hit) add('WARNING', 'removed_symbol', `${hit.file}:${hit.line}`, `${name} no longer defined`);
  }
  // Callers: one per site (file:line:symbol); the most trusted edge at a site wins.
  const sites = new Map();
  for (const { qn, name, file } of changedSymbols) {
    const rows = await ctx.db.run(`MATCH (n:${ROOT_LABEL} {${scope}, qualified_name:$qn})<-[e:CALLS|CALL_REFERENCE|USAGE]-(c:${ROOT_LABEL} {${scope}})
      RETURN c.file_path AS file_path, c.start_line AS start_line, type(e) AS type, e.line AS line, e.lines AS lines,
             e.provenance AS provenance, e.inferred AS inferred, e.ambiguous AS ambiguous`, { u, r: project, qn });
    for (const row of rows) {
      if (changed.has(rel(row.file_path ?? ''))) continue;
      const lines = [...(row.lines ?? []), row.line].filter((x) => x > 0);
      const line = lines.length ? Math.min(...lines) : (row.start_line ?? 1);
      const call_trust = callTrustOf(row.type, readyIndex);
      const key = `${row.file_path}:${line}:${qn}`;
      if (sites.has(key) && TRUST_RANK[sites.get(key).call_trust] >= TRUST_RANK[call_trust]) continue;
      const provenance = provenanceOf({ type: row.type, inferred: row.inferred, ambiguous: row.ambiguous, provenance: row.provenance });
      sites.set(key, { where: `${row.file_path}:${line}`, message: `uses ${name} (changed in ${file})`, call_trust, provenance });
    }
  }
  for (const site of sites.values()) add('INFO', 'caller', site.where, site.message, { call_trust: site.call_trust, provenance: site.provenance });

  items.sort((a, b) => (RANK[a.severity] ?? 3) - (RANK[b.severity] ?? 3)
    || (a.where ?? '').localeCompare(b.where ?? '') || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
  const blocking = items.filter((i) => i.severity === 'ERROR').length;
  const semgrepDown = (gate.reasons ?? []).some((r) => r.code === 'scan_unavailable' || r.code === 'scan_incomplete');
  if (semgrepDown) notes.push('# semgrep unavailable or incomplete: rule findings may be missing');
  if (working_tree_dirty) notes.push('# working tree has uncommitted changes; symbols compared from disk');
  if (!index_matches_head) notes.unshift(`# caller data from index @${index_sha ? short(index_sha) : 'none'}, head @${head_sha ? short(head_sha) : 'none'}`);

  const fileCounts = { A: 0, M: 0, D: 0, other: 0 };
  for (const status of changed.values()) fileCounts[FILE_KIND[status] ?? 'other']++;
  const callers = [...sites.values()];
  const trusted = callers.filter((c) => c.call_trust === 'trusted').length;
  const summary = {
    files: fileCounts, symbols_changed: changedSymbols.length, symbols_removed: new Set(removed.map(({ name, file }) => `${file}\0${name}`)).size,
    callers: callers.length, callers_by_trust: { trusted, untrusted: callers.length - trusted }, callers_complete: readyIndex,
  };
  const clean = stored && refreshed && !!gate.snapshot && items.length === 0 && (gate.reasons ?? []).length === 0 && skipped.length === 0 && index_matches_head;
  const observation = getComparisonObservation(gate.snapshot);
  const linkedReasons = [];
  if ((gate.reasons ?? []).some((r) => r.code === 'baseline_invalid')) linkedReasons.push('no_base');
  else if (!gate.snapshot || !observation || observation.trackedDiff === null) linkedReasons.push('comparison_not_observed');
  if (observation?.laterDiffFailed) linkedReasons.push('deletions_not_listed');
  if ((observation?.laterDiffMatches === false && !observation.laterDiffFailed) || (gate.reasons ?? []).some((r) => r.code === 'scan_stale')) linkedReasons.push('comparison_stale');
  if (linkedIncomplete.size) linkedReasons.push('files_not_compared');
  // Suppressed candidates also drop collision identities, so no note query runs for them.
  const suppressed = linkedReasons.some((r) => SUPPRESSING.has(r));
  const linked_notes = await scanLinkedAuthoredNotes(ctx.db, { user_id: u, repo_name: project }, {
    candidates: suppressed ? [] : linkedCandidates,
    collisionIdentities: suppressed ? [] : linkedCollisions,
    reasons: linkedReasons,
  });
  return {
    base: mergeBase ? short(mergeBase) : null, base_sha: mergeBase, head_sha, index_sha, index_matches_head, working_tree_dirty,
    files: gate.snapshot ? changed.size : null, blocking, clean, notes, items, max_findings, summary, linked_notes,
  };
}
