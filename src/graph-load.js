// Shared graph reads: the export_graph query (output unchanged) and the filtered, capped load for the HTML export.
import { ROOT_LABEL, NODE_LABELS, assertEdge } from './constants.js';
import { HttpError } from './http-error.js';
import { checkCaps, projectGraph, resolveLimits } from './html-export.js';
import { meta } from './refresh.js';

export const CALL_FLOW_EDGES = ['CALLS', 'CALL_REFERENCE', 'USAGE', 'IMPLEMENTS', 'INHERITS', 'USES_TYPE'];
const LANGUAGE_RE = /^[A-Za-z0-9+#._-]{1,40}$/;
const bad = (message) => new HttpError(400, message, { code: 'invalid_argument' });

// Export as before: every node (minus document-only) and every edge whose endpoints both survived.
export async function loadProjectGraph(db, p) {
  const nodes = await db.run(`MATCH (n:${ROOT_LABEL} {user_id:$u, repo_name:$r}) WHERE coalesce(n.document_only,false)=false RETURN properties(n) AS p, labels(n) AS l`, p);
  const candidateEdges = await db.run(`MATCH (a:${ROOT_LABEL} {user_id:$u, repo_name:$r})-[e]->(b:${ROOT_LABEL} {user_id:$u, repo_name:$r})
        WHERE coalesce(a.document_only,false)=false AND coalesce(b.document_only,false)=false
        RETURN a.qualified_name AS \`from\`, b.qualified_name AS \`to\`, type(e) AS type, e.line AS line, e.lines AS lines, e.observed AS observed, e.ambiguous AS ambiguous`, p);
  const names = new Set(nodes.map((x) => x.p.qualified_name));
  return { nodes, edges: candidateEdges.filter((e) => names.has(e.from) && names.has(e.to)) };
}

// Repo-relative path: forward slashes, no drive letter, no "..", no NUL, at most 500 characters.
export function repoPath(value, field) {
  if (typeof value !== 'string' || !value.length || value.length > 500) throw bad(`${field} must be a repo-relative path of 1 to 500 characters`);
  if (/[\\\0]/.test(value) || value.startsWith('/') || /^[A-Za-z]:/.test(value)) throw bad(`${field} must be a repo-relative path with forward slashes`);
  const parts = value.split('/').filter((x) => x !== '' && x !== '.');
  if (parts.includes('..')) throw bad(`${field} must not contain ".."`);
  if (!parts.length) throw bad(`${field} must name a path`);
  return parts.join('/');
}

function edgeTypes(list) {
  if (list === undefined) return CALL_FLOW_EDGES;
  if (!Array.isArray(list) || !list.length || list.length > 30) throw bad('edge_types must be a non-empty array of up to 30 edge types');
  return [...new Set(list.map((t) => {
    try { return assertEdge(t); } catch { throw bad(`unknown edge type: ${typeof t === 'string' ? t : typeof t}`); }
  }))];
}

// Node predicate for one alias. document_only, File/Folder/Project and the narrowing filters live here, so
// node and edge queries share it. Language is read from the File node with the same file_path.
const nodeWhere = (v, f) => [
  `coalesce(${v}.document_only,false)=false`,
  `NOT ${v}:File`, `NOT ${v}:Folder`, `NOT ${v}:Project`,
  f.folder && `${v}.file_path STARTS WITH $folder`,
  f.file && `${v}.file_path = $file`,
  f.language && `EXISTS { MATCH (lf:File {user_id:$u, repo_name:$r, file_path:${v}.file_path}) WHERE lf.language = $language }`,
].filter(Boolean).join(' AND ');

const countNodesQuery = (f) => `MATCH (n:${ROOT_LABEL} {user_id:$u, repo_name:$r}) WHERE ${nodeWhere('n', f)} RETURN count(n) AS c`;
const countEdgesQuery = (f) => `MATCH (a:${ROOT_LABEL} {user_id:$u, repo_name:$r})-[e]->(b:${ROOT_LABEL} {user_id:$u, repo_name:$r})
  WHERE type(e) IN $types AND ${nodeWhere('a', f)} AND ${nodeWhere('b', f)} RETURN count(e) AS c`;
const fetchNodesQuery = (f) => `MATCH (n:${ROOT_LABEL} {user_id:$u, repo_name:$r}) WHERE ${nodeWhere('n', f)}
  OPTIONAL MATCH (lf2:File {user_id:$u, repo_name:$r, file_path:n.file_path})
  RETURN n.qualified_name AS qualified_name, n.name AS name, labels(n) AS labels, n.file_path AS file_path,
  lf2.language AS language, n.start_line AS start_line, n.end_line AS end_line LIMIT toInteger($nodeLimit)`;
const fetchEdgesQuery = (f) => `MATCH (a:${ROOT_LABEL} {user_id:$u, repo_name:$r})-[e]->(b:${ROOT_LABEL} {user_id:$u, repo_name:$r})
  WHERE type(e) IN $types AND ${nodeWhere('a', f)} AND ${nodeWhere('b', f)}
  RETURN a.qualified_name AS \`from\`, b.qualified_name AS \`to\`, type(e) AS type, e.line AS line,
  e.ambiguous AS ambiguous, e.observed AS observed LIMIT toInteger($edgeLimit)`;

const toNum = (v) => (v && typeof v.toNumber === 'function' ? v.toNumber() : Number(v ?? 0));

// Validates arguments, counts first (413 before any row is read), then fetches with LIMIT cap+1 as a backstop.
export async function loadHtmlGraph(ctx, args = {}) {
  const { project } = args;
  if (typeof project !== 'string' || !project) throw bad('project is required');
  const f = {};
  if (args.folder !== undefined) f.folder = `${repoPath(args.folder, 'folder')}/`;
  if (args.file !== undefined) {
    if (typeof args.file === 'string' && args.file.endsWith('/')) throw bad('file must not end with "/"');
    f.file = repoPath(args.file, 'file');
  }
  if (args.language !== undefined) {
    if (typeof args.language !== 'string' || !LANGUAGE_RE.test(args.language)) throw bad('language must be a short language id');
    f.language = args.language;
  }
  const types = edgeTypes(args.edge_types);
  const limits = resolveLimits(args.limits);
  const base = { u: ctx.tenant.user_id, r: project, types, ...f };

  const nodeCount = toNum(((await ctx.db.run(countNodesQuery(f), base)) ?? [])[0]?.c);
  const edgeCount = toNum(((await ctx.db.run(countEdgesQuery(f), base)) ?? [])[0]?.c);
  checkCaps({ nodes: nodeCount, edges: edgeCount }, limits);

  const nodeRows = (await ctx.db.run(fetchNodesQuery(f), { ...base, nodeLimit: limits.maxNodes + 1 })) ?? [];
  const edgeRows = (await ctx.db.run(fetchEdgesQuery(f), { ...base, edgeLimit: limits.maxEdges + 1 })) ?? [];
  checkCaps({ nodes: nodeRows.length, edges: edgeRows.length }, limits);

  const nodes = nodeRows.map((r) => ({
    qualified_name: r.qualified_name, name: r.name, file_path: r.file_path, language: r.language,
    start_line: r.start_line, end_line: r.end_line,
    label: (r.labels ?? []).find((l) => NODE_LABELS.includes(l)) ?? null,
  }));
  const names = new Set(nodes.map((n) => n.qualified_name));
  const edges = edgeRows.filter((e) => names.has(e.from) && names.has(e.to));
  const m = meta(ctx, project);
  return { ...projectGraph(nodes, edges), index: { sha: m.index_sha ?? null, indexed_at: m.last_sync ?? null } };
}

// Export arguments from query-string or MCP input (edge_types as a comma list or an array). Shared by the route and export_html.
export function htmlExportArgs(input = {}) {
  const list = (v) => (v === undefined || v === '' ? undefined : Array.isArray(v) ? v : String(v).split(',').map((t) => t.trim()).filter(Boolean));
  const num = (v) => (v === undefined || v === '' ? undefined : Number(v));
  return {
    project: input.project, folder: input.folder || undefined, file: input.file || undefined, language: input.language || undefined,
    edge_types: list(input.edge_types), limits: { maxNodes: num(input.max_nodes), maxEdges: num(input.max_edges) },
  };
}

// Download name: the project with every character outside [A-Za-z0-9._-] replaced by "_".
export const htmlFilename = (project) => `${String(project).replace(/[^A-Za-z0-9._-]/g, '_')}-graph.html`;
