import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { langForFile } from './langs.js';
import { parseSource } from './parser.js';
import { extractTree, extractLite, extractResource, extractMarkdown } from './extract.js';
import { buildFile, linkRefs, NameIndex, resolveImports, proveLlmBinding } from './linker.js';
import { DEFAULT_IGNORE_DIRS, REFS_VERSION, currentRefs } from './constants.js';
import { ignoredPaths } from './gitignore.js';
import { DOCUMENT_EXTRACTION_VERSION, documentScope } from './document.js';
import { extractPdf } from './pdf-extract.js';

const MAX_BYTES = 1_000_000;
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

const isPdf = (rel) => path.extname(rel).toLowerCase() === '.pdf';
const isMarkdown = (rel) => ['.md', '.markdown'].includes(path.extname(rel).toLowerCase());
const hasPdfPayload = (entry) => entry?.bytes instanceof Uint8Array || typeof entry?.documentSkip === 'string';
const documentVersionNeeded = (entry) => isPdf(entry.rel) ? hasPdfPayload(entry)
  : isMarkdown(entry.rel) && entry.sourceFromDisk === true && typeof entry.source === 'string' && entry.source.trim().length > 0;
export function documentResourceRoot(project, rel, kind) {
  const normalizedRel = path.posix.normalize(rel);
  const digest = crypto.createHash('sha256').update(`${project}\0${normalizedRel}\0${kind}`).digest('hex').slice(0, 24);
  let namespace = `__synaptree_document_resource__.${digest}.${kind}`;
  while (namespace.startsWith(`${project}.`) || `${project}.`.startsWith(`${namespace}.`)) namespace = `!${namespace}`;
  return namespace;
}

export async function readPdfFile(full) {
  const handle = await fs.open(full, 'r');
  try {
    const snapshot = (stat) => ({ size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, dev: stat.dev, ino: stat.ino });
    const sameSnapshot = (left, right) => left.size === right.size && left.mtimeNs === right.mtimeNs
      && left.ctimeNs === right.ctimeNs && left.dev === right.dev && left.ino === right.ino;
    const beforeStat = await handle.stat({ bigint: true });
    const before = snapshot(beforeStat);
    const verifyStable = async () => {
      const after = snapshot(await handle.stat({ bigint: true }));
      let currentPath;
      try { currentPath = snapshot(await fs.stat(full, { bigint: true })); }
      catch { throw new Error('PDF changed while being read'); }
      if (!sameSnapshot(before, after) || !sameSnapshot(before, currentPath)) throw new Error('PDF changed while being read');
    };
    if (before.size > BigInt(MAX_BYTES)) {
      await verifyStable();
      return { oversize: true, hash: `oversize:${sha256(`${before.size}\0${before.mtimeNs}\0${before.ctimeNs}\0${before.dev}\0${before.ino}`)}` };
    }
    const expectedBytes = Number(before.size);
    const bytes = Buffer.alloc(expectedBytes);
    let offset = 0;
    while (offset < expectedBytes) {
      const { bytesRead } = await handle.read(bytes, offset, expectedBytes - offset, offset);
      if (bytesRead <= 0) throw new Error('PDF changed while being read');
      offset += bytesRead;
    }
    await verifyStable();
    if (offset !== expectedBytes) throw new Error('PDF changed while being read');
    return { bytes, hash: sha256(bytes), oversize: false };
  } finally { await handle.close(); }
}

// Read-only walk: never writes into the repo being indexed. Skips gitignored entries (nested repositories use their
// own rules) and configured ignores: a bare directory name (matched anywhere) or a root-relative path such as
// ".claude/worktrees". Directories holding a `.git` *file* (linked worktrees, submodules) are skipped.
export async function* walk(root, ignore = DEFAULT_IGNORE_DIRS, onError, { includePdf = false } = {}) {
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
      } else if (e.isFile() && !ignored.has(full)
        && !(includePdf && isPdf(e.name) && (names.has(e.name) || paths.has(path.relative(root, full).split(path.sep).join('/'))))
        && (langForFile(e.name) || (includePdf && isPdf(e.name)))) yield full;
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
  return runProject(t, async () => {
    const [known, documentVersions] = await Promise.all([
      files.length || removals.length ? db.fileHashes(t) : new Map(),
      files.length || removals.length ? (db.documentVersions?.(t) ?? Promise.resolve(new Map())) : new Map(),
    ]);
    const meta = { files, removals, opts, emptyResult: { indexed: 0, skipped: files.length, failed: 0, errors: [], removed: 0, files: files.length } };
    // Push-only updates need the same version snapshot as disk refreshes so unchanged Markdown ASTs
    // do not claim extraction work they did not perform or force a needless writer build.
    const work = (writerToken) => applyChanges(db, t, project, files, removals, { ...opts, writerToken }, known, documentVersions);
    return withIndexWriter(db, t, work, { ...meta, known, documentVersions });
  });
}

async function withIndexWriter(db, t, work, meta = null) {
  if (!db.beginIndexBuild || !db.finishIndexBuild) return work();
  if (meta) {
    const known = meta.known ?? await db.fileHashes(t);
    const documentVersions = meta.documentVersions ?? new Map();
    const stale = meta.files.length && db.staleRefs ? await db.staleRefs(t) : new Set();
    const changed = !!meta.opts.force || meta.removals.some((p) => known.has(p)) || meta.files.some((f) => {
      const hash = f.hash ?? sha256(f.source ?? JSON.stringify(f.ast));
      return known.get(f.rel) !== hash || stale.has(f.rel) ||
        (documentVersionNeeded(f) && documentVersions.get(f.rel) !== DOCUMENT_EXTRACTION_VERSION);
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

async function applyChanges(db, t, project, files, removals, { force, grammarsDir, embed, maxSource = 8192, prune, writerToken, pdfExtractor = extractPdf }, known, documentVersions) {
  known ??= files.length || removals.length ? await db.fileHashes(t) : new Map();
  documentVersions ??= await db.documentVersions?.(t) ?? new Map();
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
  for (const entry of files) {
    const { rel, source, ast, hash: given } = entry;
    const hash = given ?? sha256(source ?? JSON.stringify(ast));
    const documentVersionOld = documentVersionNeeded(entry) && documentVersions.get(rel) !== DOCUMENT_EXTRACTION_VERSION;
    if (!force && known.get(rel) === hash && !stale.has(rel) && !documentVersionOld) { stats.skipped++; continue; }
    try {
      if (isPdf(rel) && hasPdfPayload(entry)) {
        const extracted = entry.documentSkip ? { status: 'skipped', reason: entry.documentSkip } : await pdfExtractor(entry.bytes);
        const symbols = extracted.status === 'ok' ? extracted.pages.map(({ page, text }) => ({ name: `page ${page}`, kind: 'Resource',
          parent: -1, page, documentContent: text, documentTokenContent: text, documentTruncated: false,
          documentOnly: true, documentFormat: 'pdf' })) : [];
        const f = buildFile(project, rel, { symbols, imports: [], refs: [], routes: [] }, { lang: 'pdf', documentRoot: documentResourceRoot(project, rel, 'pdf') });
        const file = f.nodes.find((n) => n.label === 'File');
        file.sha256 = hash;
        file.document_only = true;
        file.document_extraction_version = DOCUMENT_EXTRACTION_VERSION;
        file.document_status = extracted.status === 'ok' ? 'indexed' : 'skipped';
        file.refs = JSON.stringify({ v: REFS_VERSION, pending: f.pending, imports: f.imports, trustedReceivers: [] });
        if (extracted.status === 'skipped') {
          file.document_skip_reason = extracted.reason;
          stats.documents_skipped ??= 0;
          stats.documents_skipped_by_reason ??= {};
          stats.documents_skipped++;
          stats.documents_skipped_by_reason[extracted.reason] = (stats.documents_skipped_by_reason[extracted.reason] ?? 0) + 1;
        } else {
          const scope = documentScope(t.user_id, project);
          for (const node of f.nodes) if (node.label === 'Resource' && node.document_format === 'pdf') node.document_scope = scope;
        }
        await db.replaceFile(t, rel, f.nodes, f.edges, writerToken);
        built.push(f);
        stats.indexed++;
        continue;
      }
      const x = ast ?? await extractSource(rel, source, grammarsDir);
      if (!x) { stats.skipped++; continue; }
      const trustedDiskMarkdown = isMarkdown(rel) && entry.sourceFromDisk === true;
      const hasMarkdownDocument = trustedDiskMarkdown
        && (x.symbols ?? []).some((s) => typeof s.documentContent === 'string' && s.documentContent.length > 0);
      let symbols = x.symbols ?? [];
      // Raw Markdown sources are parsed here for the legacy push API. Keep real heading Resources,
      // but do not add the newer synthetic preamble/body nodes to that legacy graph path.
      if (isMarkdown(rel) && !trustedDiskMarkdown && !ast) symbols = symbols.filter((symbol) => !symbol.documentOnly);
      const extraction = trustedDiskMarkdown ? x : {
        ...x,
        symbols: symbols.map(({ documentContent, documentTokenContent, documentTruncated, documentOnly, documentFormat, page, ...symbol }) => symbol),
      };
      const f = buildFile(project, rel, extraction, { lang: langForFile(rel)?.id ?? '', source, maxSource,
        documentRoot: hasMarkdownDocument ? documentResourceRoot(project, rel, 'markdown') : null });
      const file = f.nodes.find((n) => n.label === 'File');
      file.sha256 = hash;
      if (hasMarkdownDocument) {
        file.document_extraction_version = DOCUMENT_EXTRACTION_VERSION;
        const scope = documentScope(t.user_id, project);
        for (const node of f.nodes) if (node.label === 'Resource' && node.document_format === 'markdown') node.document_scope = scope;
      }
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
  if (embed && built.length) {
    const modelInput = built.map((f) => ({ ...f, nodes: f.nodes.filter((node) => !node.document_only).map(({ document_content, document_terms, document_scope, document_truncated, page, ...node }) =>
      node.document_format ? { ...node, source: '' } : node) }));
    embed(t, modelInput).catch(() => {});
  }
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
  for await (const full of walk(root, opts.ignore, onError, { includePdf: true })) {
    listed++;
    const rel = path.relative(root, full).split(path.sep).join('/');
    try {
      if (isPdf(rel)) {
        const result = await readPdfFile(full);
        files.push({ rel, hash: result.hash, bytes: result.bytes, documentSkip: result.oversize ? 'oversize' : null });
        continue;
      }
      if ((await fs.stat(full)).size > MAX_BYTES) continue;
      files.push({ rel, source: await fs.readFile(full, 'utf8'), sourceFromDisk: true });
    } catch (err) { onError(rel, err); }
  }
  const known = await db.fileHashes(t);
  const documentVersions = await db.documentVersions?.(t) ?? new Map();
  const emptyUnregisteredWalk = !listed && known.size > 0 && !opts.sameRegisteredRoot;
  let reason;
  if (readErrors || emptyUnregisteredWalk) {
    reason = readErrors ? `${readErrors} read error${readErrors === 1 ? '' : 's'} (${firstError})` : `no files found, but the index has ${known.size}`;
  }
  const present = new Set(files.map((f) => f.rel));
  const removals = readErrors || emptyUnregisteredWalk ? [] : [...known.keys()].filter((p) => !present.has(p)
    && (listed > 0 || isMarkdown(p) || isPdf(p)));
  const work = (writerToken) => applyChanges(db, t, project, files, removals, { ...opts, writerToken, prune: !reason }, known, documentVersions);
  const meta = { files, removals, known, documentVersions, opts, incomplete: reason, emptyResult: { indexed: 0, skipped: files.length, failed: 0, errors: [], removed: 0, files: files.length, documents_skipped: 0, documents_skipped_by_reason: {} } };
  const stats = await withIndexWriter(db, t, work, meta);
  stats.documents_skipped ??= 0;
  stats.documents_skipped_by_reason ??= {};
  if (reason) stats.not_removed = (`nothing deleted: ${reason}`).slice(0, 200);
  return { ...stats, removed: removals.length, files: files.length };
}
