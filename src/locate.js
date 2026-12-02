import fs from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_IGNORE_DIRS, ROOT_LABEL } from './constants.js';
import { HttpError, meta, refreshIndex } from './refresh.js';
import { walk } from './indexer.js';
import { langForFile } from './langs.js';
import { git } from './git.js';
import { provenanceOf, callTrustOf } from './edge-evidence.js';
import { authoredSymbolBacklinks } from './note-symbols.js';

const testFile = /(^|.*\/)(tests?|__tests__|spec)\/.*|.*\.(test|spec)\.[a-z]+$/i;
export const TEST_PATH = '(?i)' + testFile.source.replaceAll('\\/', '/');

async function fileLines(root, rel, onBytes) {
  const base = await fs.realpath(root);
  const file = await fs.realpath(path.resolve(base, rel));
  const relative = path.relative(base, file);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new HttpError(400, 'path escapes project root');
  const bytes = await fs.readFile(file);
  onBytes?.(bytes);
  return bytes.toString('utf8').split(/\r?\n/);
}

export async function readLines(root, rel, from, to, onBytes) {
  return (await fileLines(root, rel, onBytes)).slice(Math.max(0, from - 1), to).join('\n');
}

// Patterns whose JS RegExp meaning differs from POSIX ERE stay on the JS path.
const JS_ONLY =/\(\?|\\[dDtnrfvu0-9xcpk]/;

async function gitGrep(root, pattern, limit, literal) {
  if (!literal && JS_ONLY.test(pattern)) return null;
  const excl = DEFAULT_IGNORE_DIRS.filter((d) => !d.includes('/')).map((d) => `:(exclude)**/${d}/**`);
  const out = await git(root, ['grep', '-n', '-I', '-i', literal ? '-F' : '-E', '--untracked', '-e', pattern, '--', '.', ...excl], 20_000);
  if (out === null) return null;
  const matches = [];
  let more = false;
  for (const line of out.split(/\r?\n/)) {
    const m = /^(.+?):(\d+):(.*)$/.exec(line);
    if (!m || m[3].length > 500 || !langForFile(m[1])) continue;
    if (matches.length >= limit) { more = true; break; }
    matches.push({ file: m[1], line: Number(m[2]), text: m[3].trim().slice(0, 200) });
  }
  return { matches, more };
}

export async function searchText(root, pattern, limit, literal = false) {
  if (literal && /[\r\n\0]/.test(pattern)) return { matches: [] };
  const g = await gitGrep(root, pattern, limit, literal);
  if (g) return { matches: g.matches, ...(g.more ? { truncated: true } : {}) };
  let re;
  try { if (!literal) re = new RegExp(pattern, 'i'); } catch {}
  if (!re) re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const out = [];
  for await (const full of walk(root)) {
    const lines = await fileLines(root, path.relative(root, full)).catch(() => []);
    for (let i = 0; i < lines.length && out.length < limit; i++) {
      if (re.test(lines[i])) out.push({ file: path.relative(root, full).split(path.sep).join('/'), line: i + 1, text: lines[i].trim().slice(0, 200) });
    }
    if (out.length >= limit) break;
  }
  return { matches: out };
}

const scope = 'user_id:$u, repo_name:$r';
const symbols = 'NOT n:File AND NOT n:Folder AND NOT n:Project AND coalesce(n.document_only,false)=false';
const singleLine = text => String(text ?? '').replace(/\s+/g, ' ').trim();

async function callers(ctx, args, includeTests, read) {
  const rows = await ctx.db.run(
    `MATCH (n:${ROOT_LABEL} {${scope}, qualified_name:$q})<-[e:CALLS|CALL_REFERENCE|USAGE]-(c:${ROOT_LABEL} {${scope}})
      WHERE ${symbols} AND coalesce(c.document_only,false)=false
      RETURN c.qualified_name AS qualified_name, c.name AS name, c.file_path AS file_path, c.start_line AS start_line,
             c:File AS is_file, type(e) AS edge_type, e.lines AS lines, e.line AS line, e.ambiguous AS ambiguous, e.inferred AS inferred, e.provenance AS provenance`, args);
  const grouped = new Map();
  for (const r of rows) {
    const key = r.qualified_name;
    if (!grouped.has(key)) grouped.set(key, { name: r.is_file ? path.posix.basename(r.file_path) : r.name,
      file_path: r.file_path, start_line: r.start_line ?? 1, lines: new Set(), provenance: new Set(), call_trust: new Set(), ambiguous: true, inferred: false });
    const row = grouped.get(key);
    row.ambiguous &&= r.ambiguous === true;
    row.inferred ||= r.inferred === true || ['CALL_REFERENCE', 'USAGE'].includes(r.edge_type);
    row.provenance.add(provenanceOf({ type: r.edge_type, inferred: r.inferred, ambiguous: r.ambiguous, provenance: r.provenance }));
    row.call_trust.add(callTrustOf(r.edge_type, true));
    for (const line of r.lines?.length ? r.lines : [r.line]) if (line > 0) row.lines.add(line);
  }
  const visible = [];
  const candidates = [];
  let hidden = 0;
  for (const row of grouped.values()) {
    if (!includeTests && testFile.test(row.file_path)) { hidden++; continue; }
    row.lines = [...row.lines].sort((a, b) => a - b);
    row.provenance = [...row.provenance].sort();
    row.call_trust = [...row.call_trust].sort();
    (row.inferred ? candidates : visible).push(row);
  }
  const first = r => r.lines[0] ?? r.start_line;
  visible.sort((a, b) => (a.file_path < b.file_path ? -1 : a.file_path > b.file_path ? 1 : 0) || first(a) - first(b) || a.name.localeCompare(b.name));
  const listed = visible.slice(0, 10);
  const candidateListed = candidates.slice(0, 10);
  for (const row of listed) if (row.lines.length) {
    const lines = await read(row.file_path);
    row.text = lines?.[row.lines[0] - 1]?.trim().slice(0, 200);
  }
  for (const row of candidateListed) if (row.lines.length) {
    const lines = await read(row.file_path);
    row.text = lines?.[row.lines[0] - 1]?.trim().slice(0, 200);
  }
  return { callers: listed, caller_count: visible.length, hidden,
    ...(candidateListed.length ? { candidate_callers: candidateListed, candidate_caller_count: candidates.length } : {}) };
}

export async function locate(ctx, { project, symbol, include_tests }, refresh = refreshIndex) {
  let note;
  try { await refresh(ctx, project); } catch (e) {
    if (String(e.code ?? '').startsWith('index_')) throw e;
    note = ('# index not refreshed: ' + singleLine(e.message ?? e)).slice(0, 200);
  }
  const t = { user_id: ctx.tenant.user_id, repo_name: project };
  const read = () => locateData(ctx, { project, symbol, include_tests }, note);
  const result=await (ctx.db.withReadyIndex ? ctx.db.withReadyIndex(t, read) : read());
  if (result.qualified_name && result.file_path) {
    try { result.note_backlinks=await authoredSymbolBacklinks(ctx.db,t,{qualified_name:result.qualified_name,file_path:result.file_path}); }
    catch { result.note_backlinks={items:[],has_more:false,partial:true}; }
  }
  return result;
}

async function locateData(ctx, { project, symbol, include_tests }, note) {
  const args = { u: ctx.tenant.user_id, r: project, q: symbol };
  const root = meta(ctx, project).root;
  const lookup = field => ctx.db.run(
    `MATCH (n:${ROOT_LABEL} {${scope}, ${field}:$q}) WHERE ${symbols}
     RETURN n { .qualified_name, .name, .file_path, .start_line, .end_line, .signature } AS n ORDER BY n.qualified_name`, args);
  let matches = await lookup('qualified_name');
  if (!matches.length) matches = await lookup('name');
  if (!matches.length) {
    const found = root ? await searchText(root, symbol, 6, true) : { matches: [] };
    return { note, hits: found.matches.slice(0, 5), more_hits: found.matches.length > 5 };
  }
  if (matches.length > 1) return { note, matches: matches.slice(0, 10).map(({ n }) => ({
    qualified_name: n.qualified_name, file_path: n.file_path, start_line: n.start_line, signature: singleLine(n.signature).slice(0, 200),
  })), more_matches: Math.max(0, matches.length - 10) };

  const { n } = matches[0];
  const files = new Map();
  const read = async file => {
    if (!root || !file) return null;
    if (!files.has(file)) files.set(file, await fileLines(root, file).catch(() => null));
    return files.get(file);
  };
  const disk = await read(n.file_path);
  const start = n.start_line ?? 1, end = n.end_line ?? start;
  const target = { ...args, q: n.qualified_name };
  let lines, stored_cut = false;
  if (disk) lines = disk.slice(start - 1, end);
  else {
    const [row] = await ctx.db.run(`MATCH (n:${ROOT_LABEL} {${scope}, qualified_name:$q}) WHERE ${symbols} RETURN n.source AS source`, target);
    const source = row?.source ?? '';
    stored_cut = source.length >= 8192;
    lines = source.split(/\r?\n/);
  }
  const [names] = await ctx.db.run(`MATCH (n:${ROOT_LABEL} {${scope}, name:$q}) WHERE ${symbols} RETURN count(n) AS count`, { ...args, q: n.name });
  return { note, qualified_name: n.qualified_name, file_path: n.file_path, start_line: start, end_line: end,
    code: lines.slice(0, 120).join('\n'), more_lines: Math.max(0, lines.length - 120), stored_cut,
    definitions: names.count, ...await callers(ctx, target, include_tests, read) };
}
