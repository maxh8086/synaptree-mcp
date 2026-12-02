import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { git } from './git.js';
import { sha256 } from './indexer.js';
import { validateTargetPath } from './path-validator.js';
import { DOC_INDEX_ID, parseManifestRecord } from './manifests.js';
import { findDuplicateBodies } from './duplicates.js';
import { getState } from './guardrails.js';

const CODE_EXT = /\.(?:js|jsx|mjs|cjs|ts|tsx|py)$/i;
const INDEXED_EXT = /\.(?:js|mjs|cjs|ts|py|sh|ps1)$/i;
const BATCH = 200;
const comparisonObservations = new WeakMap();
const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const err = (code, detail = {}) => ({ code, ...detail });
const rel = (p) => p.replace(/\\/g, '/');

async function gitText(root, args, timeout) {
  const out = await git(root, args, timeout);
  if (out === null) throw new Error(`git ${args[0]} failed`);
  return out;
}

async function scanSnapshot(root, base) {
  const st = await fs.stat(root).catch(() => null);
  if (!st?.isDirectory()) throw new Error('workspace root is unavailable');
  const top = await git(root, ['rev-parse', '--show-toplevel']);
  if (!top) throw new Error('workspace is not a git repository');
  const head = (await gitText(root, ['rev-parse', 'HEAD'])).trim();
  const mergeBase = (await git(root, ['merge-base', base, head]))?.trim();
  if (!mergeBase) throw Object.assign(new Error('baseline has no merge base with HEAD'), { baseline: true });
  const diff = await gitText(root, ['diff', '--name-status', '-z', '--no-renames', '--relative', mergeBase]);
  const statuses = new Map();
  const parts = diff.split('\0');
  for (let i = 0; i + 1 < parts.length;) {
    const status = parts[i++]; const file = parts[i++];
    if (file) statuses.set(rel(file), status[0]);
  }
  const untracked = await gitText(root, ['ls-files', '-z', '--others', '--exclude-standard']);
  for (const file of untracked.split('\0').filter(Boolean)) if (!statuses.has(rel(file))) statuses.set(rel(file), 'A');
  const files = [];
  const snapshotFiles = new Map();
  for (const [file, status] of [...statuses].sort(([a], [b]) => a.localeCompare(b))) {
    if (status === 'D') continue;
    let digest;
    try {
      const target = path.join(root, ...file.split('/'));
      const st = await fs.stat(target);
      if (!st.isFile()) throw new Error('not a regular file');
      const bytes = await fs.readFile(target);
      digest = sha256(bytes);
      snapshotFiles.set(file, Buffer.from(bytes));
    } catch (e) {
      if (CODE_EXT.test(file) && !/^tests\/fixtures\/semgrep\//i.test(file)) throw Object.assign(new Error(`cannot read ${file}`), { scanUnavailable:true });
      digest = sha256(Buffer.from('synaptree-unreadable-entry-v1'));
    }
    files.push({ path: file, status, sha256: digest });
  }
  const rulesDir = path.resolve(SERVER_DIR, '..', 'rules');
  const rulesHash = await hashTree(rulesDir);
  const result = { base: mergeBase, head, files, rules_sha: rulesHash };
  comparisonObservations.set(result, { trackedDiff: diff, snapshotFiles, files: new Map(), laterDiff: null, laterDiffFailed: false, laterDiffMatches: null });
  return result;
}

// Comparison evidence stays out of the public snapshot and its serialized form.
export function getComparisonObservation(snapshot) {
  return snapshot && comparisonObservations.get(snapshot);
}

export function recordComparisonBytes(snapshot, file, bytes) {
  const observation = getComparisonObservation(snapshot);
  if (observation) observation.files.set(file, Buffer.from(bytes));
}

export function recordLaterTrackedDiff(snapshot, diff, failed = false) {
  const observation = getComparisonObservation(snapshot);
  if (observation) {
    observation.laterDiff = diff;
    observation.laterDiffFailed = failed;
    observation.laterDiffMatches = !failed && diff === observation.trackedDiff;
  }
}

async function hashTree(dir) {
  const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name));
  const chunks = [];
  for (const e of entries) {
    const name = e.name;
    const data = e.isDirectory() ? Buffer.from(await hashTree(path.join(dir, name))) : await fs.readFile(path.join(dir, name));
    chunks.push(Buffer.from(name), Buffer.isBuffer(data) ? data : Buffer.from(data));
  }
  return crypto.createHash('sha256').update(Buffer.concat(chunks)).digest('hex');
}

async function runSemgrep(root, files) {
  if (!files.length) return [];
  const command = process.env.SYNAPTREE_SEMGREP_CMD || 'semgrep';
  const timeout = Number(process.env.SYNAPTREE_SCAN_TIMEOUT_MS || 45_000);
  const rulesDir = path.resolve(SERVER_DIR, '..', 'rules');
  const started = Date.now(); const findings = []; const scanned = new Set();
  for (let i = 0; i < files.length; i += BATCH) {
    const batch = files.slice(i, i + BATCH);
    const remaining = timeout - (Date.now() - started);
    if (remaining <= 0) throw new Error('Semgrep timed out');
    const { execFile } = await import('node:child_process');
    const result = await new Promise((resolve, reject) => execFile(command,
      semgrepArgs(batch, rulesDir),
      { cwd: root, timeout: remaining, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
        if (error && error.code !== 1) return reject(error);
        try { resolve(JSON.parse(stdout)); } catch { reject(new Error('Semgrep output is not valid JSON')); }
      }));
    if (!Array.isArray(result.results) || !Array.isArray(result.errors) || !Array.isArray(result.paths?.scanned)) throw new Error('Semgrep output is incomplete');
    if (result.errors.length) throw new Error('Semgrep reported errors');
    for (const file of result.paths.scanned) scanned.add(normalizeScanPath(file));
    findings.push(...result.results.map((r) => ({ rule:String(r.check_id).split(/[/.]/).filter((part) => part.startsWith('synaptree-')).pop() ?? r.check_id, path:normalizeScanPath(r.path), line:r.start?.line ?? 1, severity:r.extra?.severity ?? 'WARNING', message:r.extra?.message ?? '' })));
  }
  return { findings, scanned };
}

export function semgrepArgs(files, rulesDir) {
  return ['scan', '--config', rulesDir, '--json', '--metrics=off', '--disable-version-check', '--disable-nosem', '--', ...files];
}

const normalizeScanPath = (p) => rel(p).replace(/^\.\//, '');

async function scanFiles(root, snapshot) {
  const targets = snapshot.files.filter((f) => f.status !== 'D' && CODE_EXT.test(f.path) && !/^tests\/fixtures\/semgrep\//i.test(f.path));
  if (!targets.length) return { findings: [], scanned: new Set() };
  const targetsPath = targets.map((f) => f.path);
  // Duplicate bodies need no Semgrep, so they are kept even when Semgrep fails (attached to the error).
  const duplicates = []; let duplicateError = null;
  for (const file of targets) {
    let source;
    try { source = await fs.readFile(path.join(root, ...file.path.split('/')), 'utf8'); }
    catch { duplicateError ??= new Error(`cannot read ${file.path}`); continue; }
    try { duplicates.push(...await findDuplicateBodies(file.path, source)); }
    catch { duplicateError ??= new Error(`cannot parse ${file.path}`); }
  }
  const dedupe = (list) => {
    const findings = new Map();
    for (const finding of list) {
      const key = `${finding.rule}\0${finding.path}\0${finding.line}`;
      if (!findings.has(key)) findings.set(key, finding);
    }
    return [...findings.values()];
  };
  let semgrep;
  try {
    semgrep = await runSemgrep(root, targetsPath);
    const missing = targetsPath.filter((file) => !semgrep.scanned.has(normalizeScanPath(file)));
    if (missing.length) throw Object.assign(new Error(`Semgrep did not scan ${missing.join(', ')}`), { incomplete:true, paths:missing });
  } catch (e) { throw Object.assign(e, { findings: dedupe(duplicates) }); }
  if (duplicateError) throw Object.assign(duplicateError, { findings: dedupe(duplicates) });
  return { findings: dedupe([...semgrep.findings, ...duplicates]), scanned: semgrep.scanned };
}

async function manifestPaths(ctx, project) {
  try {
    const rows = await ctx.db.readManifests({ user_id: ctx.tenant.user_id, repo_name: project });
    const row = rows.find((r) => r.id === DOC_INDEX_ID);
    return row ? parseManifestRecord(row).content.entries.map((e) => e.path.replace(/\\/g, '/').toLowerCase()) : [];
  } catch (e) { throw Object.assign(new Error(e.message), { manifestUnavailable: true }); }
}

export async function snapshot(root, base) { return scanSnapshot(root, base); }

export async function scan(root, files) {
  const initial = { files };
  const result = await scanFiles(root, initial);
  return { findings: result.findings, scanned: [...result.scanned] };
}

export async function runCompletionGate(ctx, project, base, root, utilDirExists = false) {
  const state = getState(ctx, project);
  const reasons = [];
  if (!root) return { reasons: [err('workspace_unavailable', { cause: 'workspace root is not configured' })] };
  let before; let chosen;
  try {
    chosen = base ?? state?.baseline;
    if (!chosen) throw Object.assign(new Error('no baseline is set'), { baseline: true });
    before = await (ctx.gate?.snapshot ?? snapshot)(root, chosen);
  } catch (e) { reasons.push(e.baseline ? err('baseline_invalid', { base: base ?? state?.baseline ?? null }) : e.scanUnavailable ? err('scan_unavailable', { cause:e.message }) : err('workspace_unavailable', { cause: e.message })); return { reasons }; }
  let sem = { findings: [], scanned: new Set() };
  const hasTargets = before.files.some((f) => f.status !== 'D' && CODE_EXT.test(f.path) && !/^tests\/fixtures\/semgrep\//i.test(f.path));
  try { const found = hasTargets ? await (ctx.gate?.scan ?? scan)(root, before.files) : { findings:[], scanned:[] }; sem = { findings: found.findings ?? [], scanned: new Set(found.scanned ?? []) }; }
  catch (e) { reasons.push(e.incomplete ? err('scan_incomplete', { paths: e.paths }) : err('scan_unavailable', { cause: e.message })); sem = { findings: e.findings ?? [], scanned: new Set() }; }
  const added = before.files.filter((f) => f.status === 'A');
  const pathItems = added.map((f) => ({ path:f.path, ...validateTargetPath(f.path, 'create', { utilDirExists, hasLookup:true }) })).filter((x) => !x.allowed);
  if (pathItems.length) reasons.push(err('path_violation', { items:pathItems }));
  const needed = added.filter((f) => /^docs?\/.+\.md$/i.test(f.path) || (/^scripts\//i.test(f.path) && INDEXED_EXT.test(f.path))).map((f) => f.path);
  if (needed.length) {
    try { const indexed = await manifestPaths(ctx, project); const missing = needed.filter((p) => !indexed.includes(p.toLowerCase())); if (missing.length) reasons.push(err('manifest_outdated', { paths:missing })); }
    catch (e) { reasons.push(err('manifest_unavailable', { cause:e.message })); }
  }
  if (sem.findings?.length) {
    const blocking = sem.findings.filter((f) => f.severity === 'ERROR').length;
    if (blocking) reasons.push(err('scan_findings', { blocking, findings:sem.findings.slice(0,20) }));
  }
  try {
    const after = await (ctx.gate?.snapshot ?? snapshot)(root, before.base);
    const paths = changedPaths(before, after);
    if (JSON.stringify(before) !== JSON.stringify(after)) reasons.push(err('scan_stale', { paths }));
  } catch { reasons.push(err('scan_stale', { paths:before.files.map((f) => f.path) })); }
  return { snapshot: before, baseline:chosen, findings:sem.findings ?? [], reasons, blocking:(sem.findings ?? []).filter((f) => f.severity === 'ERROR').length };
}

export async function utilDirExists(root) {
  const dirs = await Promise.all(['utils', 'lib'].map(async (name) => {
    const st = await fs.stat(path.join(root, 'src', name)).catch(() => null);
    return !!st?.isDirectory();
  }));
  return dirs.some(Boolean);
}

function changedPaths(before, after) {
  const a = new Map((before?.files ?? []).map((f) => [f.path, JSON.stringify(f)]));
  const b = new Map((after?.files ?? []).map((f) => [f.path, JSON.stringify(f)]));
  return [...new Set([...a.keys(), ...b.keys()])].filter((p) => a.get(p) !== b.get(p)).sort();
}
