import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { langForFile } from './langs.js';
import { parseSource } from './parser.js';
import { extractTree, extractLite, extractResource, extractMarkdown } from './extract.js';
import { buildFile, linkRefs, NameIndex, resolveImports, proveLlmBinding } from './linker.js';
import { DEFAULT_IGNORE_DIRS, REFS_VERSION, currentRefs } from './constants.js';
import { ignoredPaths } from './gitignore.js';

const MAX_BYTES = 1_000_000;
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// Read-only walk: never writes into the repo being indexed. Skips gitignored entries (nested repositories use their
// own rules) and configured ignores: a bare directory name (matched anywhere) or a root-relative path such as
// ".claude/worktrees". Directories holding a `.git` *file* (linked worktrees, submodules) are skipped.
export async function* walk(root, ignore = DEFAULT_IGNORE_DIRS, onError) {
  root = path.resolve(root);
  const ignored = await ignoredPaths(root);
  const names = new Set(ignore.filter((i) => !i.includes('/')));
  const paths = new Set(ignore.filter((i) => i.includes('/')).map((i) => i.replace(/^\.?\/+|\/+$/g, '')));
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let ents;
    try { ents = await fs.readdir(dir, { withFileTypes: true }); } catch (err) {
      onError?.(path.relative(root, dir).split(path.sep).join('/') || '.', err);
      continue;
    }
    if (dir !== root && ents.some((e) => e.name === '.git' && e.isFile())) continue;
    for (const e of ents) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (ignored.has(full)) continue;
        if (e.name === '.git') continue;
        if (names.has(e.name)) continue;
        if (paths.size && paths.has(path.relative(root, full).split(path.sep).join('/'))) continue;
        try { if ((await fs.stat(path.join(full, '.git'))).isDirectory()) for (const p of await ignoredPaths(full)) ignored.add(p); } catch {}
        stack.push(full);
      } else if (e.isFile() && !ignored.has(full) && langForFile(e.name)) yield full;
    }
  }
}

const SHELL_LITE = { lite: [
  { re: /^[ 	]*(?:function[ 	]+)?([A-Za-z_][w.-]*)[ 	]*(?:([ 	]*))?[ 	]*{/m, nameGroup: 1, kind: 'Function', end: "block" },
] };

export async function extractSource(filePath, source, grammarsDir) {
  const cfg = langForFile(filePath);
  if (!cfg) return null;
  if (cfg.id === 'markdown') return extractMarkdown(source);
  if (cfg.lite) return extractLite(source, cfg);
  if (cfg.resource) return extractResource(source, cfg);
  let tree;
  try { tree = await parseSource(cfg, source, grammarsDir); } catch (err) {
    // The bundled bash WASM grammar can crash on some scripts; fall back to pattern extraction so the file still indexes.
    if (cfg.id === 'bash') return extractLite(source, SHELL_LITE);
    throw err;
  }
  return tree ? extractTree(tree, source, cfg) : null;
}

const runs = new Map();
function runProject(t, work) {
  const key = JSON.stringify([t.user_id, t.repo_name]);
  const prev = runs.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(work);
  runs.set(key, run);
  return run.finally(() => { if (runs.get(key) === run) runs.delete(key); });
}

function buildLinks(files, names) {
  const index = new NameIndex(names);
  const paths = new Map(files.map((f) => [f.file_path, f.qualified_name]));
  const edges = [];
  const trustedReceivers = new Map();
  for (const f of files) {
    const refs = currentRefs(f.refs);
    for (const p of refs?.trustedReceivers ?? []) trustedReceivers.set(`${f.file_path}:${p.line}:${p.name}:${p.recv}`, { owner: p.owner });
  }
  for (const f of [...files].sort((a, b) => a.file_path < b.file_path ? -1 : a.file_path > b.file_path ? 1 : 0)) {
    const refs = currentRefs(f.refs);
    if (!refs) continue;
    edges.push(...linkRefs(refs.pending, index, { trustedReceivers }));
    for (const path of resolveImports(f.file_path, refs.imports, paths)) {
      edges.push({ type: 'IMPORTS', from: f.qualified_name, to: paths.get(path), provenance: 'extracted' });
    }
  }
  return edges;
}

function enqueueChanges(db, t, project, files, removals, opts = {}) {
  return runProject(t, () => {
    const work = (writerToken) => applyChanges(db, t, project, files, removals, { ...opts, writerToken });
    const meta = { files, removals, opts, emptyResult: { indexed: 0, skipped: files.length, failed: 0, errors: [], removed: 0, files: files.length } };
    return withIndexWriter(db, t, work, meta);
  });
}

async function withIndexWriter(db, t, work, meta = null) {
  if (!db.beginIndexBuild || !db.finishIndexBuild) return work();
  if (meta) {
    const known = meta.known ?? await db.fileHashes(t);
    const stale = meta.files.length && db.staleRefs ? await db.staleRefs(t) : new Set();
    const changed = !!meta.opts.force || meta.removals.some((p) => known.has(p)) || meta.files.some((f) => {
      const hash = f.hash ?? sha256(f.source ?? JSON.stringify(f.ast));
      return known.get(f.rel) !== hash || stale.has(f.rel);
    });
    if (!changed) {
      try { await db.indexReadState(t); return meta.emptyResult; } catch { /* v1, failed, or absent state needs a rebuild */ }
    }
  }
  const token = await db.beginIndexBuild(t);
  try {
    const value = await work(token);
    if (value?.failed > 0 || meta?.incomplete) {
      await db.failIndexBuild?.(t, token);
      return value;
    }
    await db.finishIndexBuild(t, token);
    return value;
  } catch (err) {
    await db.failIndexBuild?.(t, token).catch(() => {});
    throw err;
  }
}

export { enqueueChanges as applyChanges };

export function indexFiles(db, t, project, files, opts) {
  return enqueueChanges(db, t, project, files, [], opts);
}

async function applyChanges(db, t, project, files, removals, { force, grammarsDir, embed, maxSource = 8192, prune, writerToken }, known) {
  known ??= files.length || removals.length ? await db.fileHashes(t) : new Map();
  const stale = !force && files.length ? await db.staleRefs(t) : new Set();
  const composed = /(^|\/)(cli|server|llm)\.js$/;
  const compositionChanged = files.some((f) => composed.test(f.rel) && known.get(f.rel) !== (f.hash ?? sha256(f.source ?? JSON.stringify(f.ast)))) || removals.some((p) => composed.test(p));
  if (compositionChanged) {
    const server = files.find((f) => /(^|\/)server\.js$/.test(f.rel));
    if (server) stale.add(server.rel);
    await db.invalidateTrustedReceivers?.(t, writerToken);
  }
  const stats = { indexed: 0, skipped: 0, failed: 0, errors: [] };
  const built = [];
  const proven = proveLlmBinding(files);
  for (const { rel, source, ast, hash: given } of files) {
    const hash = given ?? sha256(source ?? JSON.stringify(ast));
    if (!force && known.get(rel) === hash && !stale.has(rel)) { stats.skipped++; continue; }
    try {
      const x = ast ?? await extractSource(rel, source, grammarsDir);
      if (!x) { stats.skipped++; continue; }
      const f = buildFile(project, rel, x, { lang: langForFile(rel)?.id ?? '', source, maxSource });
      const file = f.nodes.find((n) => n.label === 'File');
      file.sha256 = hash;
      const trustedReceivers = proven.filter((p) => p.filePath === rel).map((p) => ({ line: p.line, name: p.name, recv: p.recv, owner: 'Llm' }));
      file.refs = JSON.stringify({ v: REFS_VERSION, pending: f.pending, imports: f.imports, trustedReceivers });
      await db.replaceFile(t, rel, f.nodes, f.edges, writerToken);
      built.push(f);
      stats.indexed++;
    } catch (err) { stats.failed++; stats.errors.push(`${rel}: ${err.message}`.slice(0, 200)); }
  }
  const deleted = removals.filter((rel) => known.has(rel));
  for (const rel of deleted) await db.deleteFile(t, rel, writerToken);
  const links = await db.relink(t, buildLinks, writerToken);
  if (links !== null) stats.links = links;
  if (prune && (links !== null || built.length || deleted.length)) {
    const keep = new Set([project]);
    for (const rel of (await db.fileHashes(t)).keys()) {
      let acc = project;
      for (const seg of rel.split('/').slice(0, -1)) keep.add((acc = `${acc}.${seg}`));
    }
    await db.pruneFolders?.(t, keep, writerToken);
  }
  if (embed && built.length) embed(t, built).catch(() => {});
  return stats;
}

export function indexRepository(db, t, project, root, opts = {}) {
  return runProject(t, () => indexDisk(db, t, project, root, opts));
}

async function indexDisk(db, t, project, root, opts) {
  const files = [];
  let listed = 0, readErrors = 0, firstError;
  const onError = (rel, err) => {
    readErrors++;
    firstError ??= `${rel}: ${err.message}`;
  };
  for await (const full of walk(root, opts.ignore, onError)) {
    listed++;
    const rel = path.relative(root, full).split(path.sep).join('/');
    try {
      if ((await fs.stat(full)).size > MAX_BYTES) continue;
      files.push({ rel, source: await fs.readFile(full, 'utf8') });
    } catch (err) { onError(rel, err); }
  }
  const known = await db.fileHashes(t);
  let reason;
  if (readErrors || (!listed && known.size)) {
    reason = readErrors ? `${readErrors} read error${readErrors === 1 ? '' : 's'} (${firstError})` : `no files found, but the index has ${known.size}`;
  }
  const present = new Set(files.map((f) => f.rel));
  const removals = reason ? [] : [...known.keys()].filter((p) => !present.has(p));
  const work = (writerToken) => applyChanges(db, t, project, files, removals, { ...opts, writerToken, prune: !reason }, known);
  const meta = { files, removals, known, opts, incomplete: reason, emptyResult: { indexed: 0, skipped: files.length, failed: 0, errors: [], removed: 0, files: files.length } };
  const stats = await withIndexWriter(db, t, work, meta);
  if (reason) stats.not_removed = (`nothing deleted: ${reason}`).slice(0, 200);
  return { ...stats, removed: removals.length, files: files.length };
}
