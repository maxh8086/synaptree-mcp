import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { git } from './git.js';

const MAX_REPOSITORY_NOTES = 5000;
const MAX_NOTE_BYTES = 256 * 1024;
const MAX_REPOSITORY_BYTES = 16 * 1024 * 1024;
const notePath = (value) => typeof value === 'string' && !value.includes('\\') && !path.posix.isAbsolute(value) && !value.split('/').includes('..');
const normalizeTitle = (value) => String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
const normalizeAnchor = (value) => String(value ?? '').normalize('NFKD').toLocaleLowerCase('en-US')
  .replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-').replace(/-+/g, '-');
const error = (code, message) => Object.assign(new Error(message), { code });
const cursorError = (code, message, status = 400) => Object.assign(new Error(message), { code, status, extra:{ code } });

function scopePath(rel) {
  return rel === 'README.md' || rel.startsWith('docs/') && /\.(?:md|markdown)$/i.test(rel);
}

function maskCode(source) {
  const chars = source.split('');
  let fenced = null;
  let inline = false;
  let i = 0;
  while (i < chars.length) {
    const lineStart = i === 0 || chars[i - 1] === '\n';
    if (lineStart && !inline) {
      let end = source.indexOf('\n', i);
      if (end < 0) end = source.length;
      const line = source.slice(i, end);
      const fence = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (fenced) {
        if (fence && fence[1][0] === fenced.char && fence[1].length >= fenced.size && !line.slice(fence[0].length).trim()) fenced = null;
        for (let p = i; p < end; p++) chars[p] = ' ';
        i = end;
        continue;
      }
      if (fence) {
        fenced = { char: fence[1][0], size: fence[1].length };
        for (let p = i; p < end; p++) chars[p] = ' ';
        i = end;
        continue;
      }
    }
    if (chars[i] === '`') {
      let run = 1;
      while (source[i + run] === '`') run++;
      if (!inline) inline = run;
      else if (run === inline) inline = false;
      for (let p = i; p < i + run; p++) chars[p] = ' ';
      i += run;
      continue;
    }
    if (inline) chars[i] = ' ';
    i++;
  }
  return chars.join('');
}

function headingIndex(body) {
  const headings = [];
  const counts = new Map();
  const found=[];
  for (const match of body.matchAll(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/gm)) found.push({title:match[1],offset:match.index});
  for (const match of body.matchAll(/^([^\n]+)\r?\n {0,3}(?:=+|-+)\s*$/gm)) found.push({title:match[1],offset:match.index});
  found.sort((a,b)=>a.offset-b.offset);
  for (const row of found) {
    const title = row.title.replace(/\\([\\`*_{}\[\]()#+.!>\-])/g, '$1').trim();
    const base = normalizeAnchor(title);
    const count = (counts.get(base) ?? 0) + 1;
    counts.set(base, count);
    headings.push({ title, anchor: count === 1 ? base : `${base}-${count}`, offset: row.offset });
  }
  return headings;
}

function sourceLocation(body, offset) {
  const before = body.slice(0, offset);
  const line = before.split('\n').length;
  const last = before.lastIndexOf('\n');
  return { line, column: offset - last };
}

function sourceDescriptor(note) {
  return { id: note.id, title: note.title, origin: note.origin, source_path: note.source_path ?? note.source?.source_path ?? null,
    revision:note.revision ?? null, archived: !!note.archived, body: String(note.body ?? ''), links:note.links ?? [], aliases:note.aliases ?? [],
    id_aliases:note.id_aliases ?? [], source:note.source ?? null, created_at:note.created_at, updated_at:note.updated_at,
    headings: headingIndex(maskCode(String(note.body ?? ''))) };
}

function parseIntents(note) {
  const masked = maskCode(note.body);
  const intents = [];
  const push = (target, offset, form, label = null) => intents.push({ target: target.trim(), form, label, location: sourceLocation(note.body, offset) });
  for (const m of masked.matchAll(/\[\[([^\]]+)\]\]/g)) {
    const raw = m[1];
    const bar = raw.indexOf('|');
    const core = (bar < 0 ? raw : raw.slice(0, bar)).trim();
    if (core) push(core, m.index, 'wikilink', bar < 0 ? null : raw.slice(bar + 1).trim());
  }
  for (const m of masked.matchAll(/\[[^\]]*\]\(([^\s)]+)(?:\s+[^)]*)?\)/g)) {
    const target = m[1].replace(/^<|>$/g, '');
    if (!target || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(target) || target.startsWith('/')) continue;
    push(target, m.index, 'markdown');
  }
  return intents;
}

function resolveIntent(source, intent, notes, byId, byTitle) {
  let target = intent.target;
  let heading = null;
  const hash = target.indexOf('#');
  if (hash >= 0) { heading = target.slice(hash + 1); target = target.slice(0, hash); }
  let candidates = [];
  const explicit = /^(repo:|note:|legacy:)/.test(target);
  if (intent.form === 'pinned') {
    const selected = byId.get(target);
    if (selected) candidates = [selected];
  } else if (intent.form === 'markdown') {
    const pathname = decodeURIComponentSafe(target.split(/[?#]/, 1)[0]);
    const rel = path.posix.normalize(path.posix.join(path.posix.dirname(source.source_path ?? ''), pathname));
    if (!notePath(rel)) return { ...intent, target, status: 'unresolved', candidates: [] };
    const byPath = notes.find((n) => n.origin === 'repo' && n.source_path === rel);
    if (byPath) candidates = [byPath];
  } else if (explicit) {
    const id = target.replace(/^(?:repo:|note:)/, target.startsWith('repo:') ? '' : '');
    const selected = byId.get(target) ?? byId.get(id);
    if (selected) candidates = [selected];
  } else {
    const title = normalizeTitle(target);
    candidates = byTitle.get(title) ?? [];
    if (source.source_path) {
      const dir = path.posix.dirname(source.source_path);
      const local = candidates.filter((n) => n.source_path && path.posix.dirname(n.source_path) === dir);
      if (local.length) candidates = local;
    }
  }
  if (!candidates.length) return { ...intent, target:intent.target, status:'unresolved', target_id:null, heading:null, candidates:[] };
  if (candidates.length > 1) return { ...intent, status:'ambiguous', target_id:null, heading:null,
    candidates:candidates.slice(0,5).map((n)=>n.id), candidate_count:candidates.length };
  const found = candidates[0];
  if (found.archived) return { ...intent, status:'archived', target_id:found.id, heading:null, candidates:[] };
  let resolvedHeading = null;
  if (heading) {
    const wanted = normalizeAnchor(decodeURIComponentSafe(heading));
    const match = found.headings.find((h) => h.anchor === wanted) ?? found.headings.filter((h) => normalizeTitle(h.title) === normalizeTitle(heading));
    if (Array.isArray(match)) {
      if (match.length > 1) return { ...intent, status:'ambiguous', target_id:found.id, candidates:match.slice(0,5).map((h)=>`${found.id}#${h.anchor}`), candidate_count:match.length };
      resolvedHeading = match[0];
    } else resolvedHeading = match;
    if (!resolvedHeading) return { ...intent, status:'unresolved_heading', target_id:found.id, heading:null, candidates:[] };
  }
  return { ...intent, status:'resolved', target_id:found.id, heading:resolvedHeading?.anchor ?? null, candidates:[] };
}

function decodeURIComponentSafe(value) { try { return decodeURIComponent(value); } catch { return value; } }

export async function listRepositoryNotes(root) {
  const incomplete_sources=[];
  if (!root) return { notes:[], incomplete_sources:['repository_root_unavailable'] };
  const stdout = await git(root, ['ls-files', '-z', '--', 'README.md', 'docs']);
  if (stdout === null) return { notes:[], incomplete_sources:['repository_listing_unavailable'] };
  const paths = stdout.toString('utf8').split('\0').filter((p) => p && scopePath(p)).sort();
  if (paths.length > MAX_REPOSITORY_NOTES) incomplete_sources.push('repository_note_cap_reached');
  let base;
  try { base=await fs.realpath(root); }
  catch { return { notes:[], incomplete_sources:[...incomplete_sources,'repository_root_unavailable'] }; }
  const notes = [];
  let totalBytes=0;
  for (const rel of paths.slice(0,MAX_REPOSITORY_NOTES)) {
    if (!notePath(rel)) continue;
    const filename = path.resolve(root, ...rel.split('/'));
    if (filename !== path.resolve(root) && !filename.startsWith(`${path.resolve(root)}${path.sep}`)) continue;
    let real;
    try { real = await fs.realpath(filename); } catch (e) { incomplete_sources.push(e.code==='ENOENT'?'repository_tracked_file_missing':'repository_file_unreadable'); continue; }
    if (real !== base && !real.startsWith(`${base}${path.sep}`)) { incomplete_sources.push('repository_path_outside_root'); continue; }
    let stat;
    try { stat=await fs.stat(real); } catch { incomplete_sources.push('repository_file_unreadable'); continue; }
    if (!stat.isFile()) continue;
    if (stat.size > MAX_NOTE_BYTES) { incomplete_sources.push('repository_file_over_size_cap'); continue; }
    if (totalBytes + stat.size > MAX_REPOSITORY_BYTES) { incomplete_sources.push('repository_byte_cap_reached'); break; }
    let body;
    try { body=await fs.readFile(real,'utf8'); } catch { incomplete_sources.push('repository_file_unreadable'); continue; }
    totalBytes+=stat.size;
    const firstHeading = headingIndex(maskCode(body))[0]?.title;
    const title = firstHeading ?? path.posix.basename(rel, path.posix.extname(rel));
    notes.push({ id:`repo:${rel}`, origin:'repo', title, body, revision:cryptoDigest(body), archived:false, source_path:rel,
      source:{ kind:'repository_markdown', source_path:rel } });
  }
  return { notes, incomplete_sources:[...new Set(incomplete_sources)] };
}

function cryptoDigest(value) { return createHash('sha256').update(value).digest('hex'); }

export function buildNoteProjection(inputs, { max_links = 5000 } = {}) {
  const byRepoPath = new Map(inputs.filter((n)=>n.origin==='repo').map((n)=>[n.source_path ?? n.source?.source_path,n]));
  const canonicalInputs=[];
  for (const input of inputs) {
    const aliasPath=input.origin==='legacy' ? input.source?.repo_path : null;
    const canonical=aliasPath ? byRepoPath.get(aliasPath) : null;
    if (canonical) canonical.id_aliases=[...new Set([...(canonical.id_aliases ?? []),input.id])];
    else canonicalInputs.push(input);
  }
  const notes = [...canonicalInputs,...[...byRepoPath.values()].filter((n)=>!canonicalInputs.includes(n))].map(sourceDescriptor).sort((a,b)=>a.id.localeCompare(b.id));
  const generation = createHash('sha256').update(JSON.stringify(notes.map((n)=>[n.id,n.id_aliases,n.title,n.origin,n.source_path,n.revision,n.archived,n.body,n.links]))).digest('hex');
  const byId = new Map();
  const byTitle = new Map();
  for (const note of notes) {
    byId.set(note.id, note);
    if (note.origin === 'repo') byId.set(note.id.slice(5), note);
    if (note.origin === 'authored') byId.set(`note:${note.id}`, note);
    for (const alias of note.id_aliases ?? []) byId.set(alias,note);
    const names = new Set([note.title, ...(note.aliases ?? [])]);
    for (const name of names) {
      const key = normalizeTitle(name);
      if (!key) continue;
      const matches = byTitle.get(key) ?? [];
      matches.push(note);
      byTitle.set(key, matches);
    }
  }
  const outgoing = new Map(notes.map((n)=>[n.id,[]]));
  const backlinks = new Map(notes.map((n)=>[n.id,[]]));
  let count = 0;
  for (const source of notes) {
    const raw = parseIntents(source);
    const pinned = source.origin === 'authored' ? (source.links ?? []).filter((x)=>x.type==='note').map((x)=>({ target:x.id, form:'pinned', label:null, location:null })) : [];
    const symbols = source.origin === 'authored' ? (source.links ?? []).filter((x)=>x.type==='symbol').map((x)=>({ ...x, form:'symbol', status:'pending_code_index', target:null, label:null, location:null })) : [];
    const resolved = [...raw, ...pinned].slice(0, max_links).map((intent)=>resolveIntent(source,intent,notes,byId,byTitle)).concat(symbols);
    outgoing.set(source.id,resolved);
    for (const link of resolved) {
      count++;
  if (count > max_links) return { notes, byId, outgoing, backlinks, links_truncated:true, link_count:max_links, generation };
      if (link.status !== 'resolved' || !link.target_id) continue;
      const reverse = backlinks.get(link.target_id) ?? [];
      reverse.push({ source_id:source.id, source_title:source.title, source_origin:source.origin, type:link.form,
        heading:link.heading, label:link.label, location:link.location, target:`${link.target_id}${link.heading ? `#${link.heading}` : ''}` });
      backlinks.set(link.target_id,reverse);
    }
  }
  for (const list of backlinks.values()) list.sort((a,b)=>a.source_id.localeCompare(b.source_id) || (a.location?.line ?? 0)-(b.location?.line ?? 0));
  return { notes, byId, outgoing, backlinks, links_truncated:false, link_count:count, generation };
}

export function encodeNoteCursor(value) { return Buffer.from(JSON.stringify(value)).toString('base64url'); }

export function decodeNoteCursor(cursor, expected) {
  if (!cursor) return null;
  let value;
  try { value = JSON.parse(Buffer.from(cursor,'base64url').toString('utf8')); }
  catch { throw cursorError('invalid_note_cursor','invalid note cursor'); }
  if (!value || value.v !== 1 || !(Number.isSafeInteger(value.offset) && value.offset >= 0) && typeof value.last_id !== 'string') throw cursorError('invalid_note_cursor','invalid note cursor');
  if (Object.keys(expected).some((key)=>value[key] !== expected[key])) throw cursorError('cursor_expired','note cursor scope changed; restart with the same filters',409);
  return value;
}

export function compactSymbolCursorScope(scope) {
  const token=createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  return { v:scope.v, kind:scope.kind, token };
}

export function resolveNotePage(projection, id, { project = '', limit = 50, outgoing_cursor = '', backlinks_cursor = '', code_generation = null } = {}) {
  const pageLimit = Math.max(1, Math.min(50, Number(limit) || 20));
  const note = projection.byId.get(id);
  if (!note) return null;
  const outgoing = projection.outgoing.get(id) ?? [];
  const page = (items, cursor, direction) => {
    const fullScope = { v:1, kind:'relationship', project, id:note.id, direction, generation:projection.generation,
      ...(direction === 'outgoing' && items.some((link)=>link.form==='symbol') ? { code_generation:code_generation ?? 'unavailable' } : {}) };
    const scope=direction==='outgoing' && items.some((link)=>link.form==='symbol') ? compactSymbolCursorScope(fullScope) : fullScope;
    const start = Math.min(decodeNoteCursor(cursor,scope)?.offset ?? 0,items.length);
    const values = items.slice(start,start+pageLimit);
    const more = start+pageLimit < items.length;
    return { items:values, next_cursor:more ? encodeNoteCursor({...scope,offset:start+values.length}) : null, total:items.length };
  };
  return { note, outgoing:page(outgoing, outgoing_cursor,'outgoing'), backlinks:page(projection.backlinks.get(id) ?? [], backlinks_cursor,'backlinks'),
    freshness:projection.links_truncated || projection.incomplete_sources?.length ? 'pending' : 'current',
    relationships_truncated:projection.links_truncated || !!projection.incomplete_sources?.length };
}
