const MAX_PATH = 1000;
const MAX_LINK_JSON_CODEPOINTS = 8192;
const MAX_BACKLINK_SCAN = 500;
const MAX_BACKLINKS = 10;
const LINKED_NOTE_LIMIT = 500;
const LINKED_NOTE_DISPLAY = 10;
const LINKED_MATCH_DISPLAY = 3;

export function normalizeSymbolPath(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_PATH || value.includes('\0') || value.includes('\\') || /^[A-Za-z]:/.test(value) || value.startsWith('/')) return null;
  const parts = value.split('/');
  if (parts.some((part) => part === '..')) return null;
  const normalized=parts.filter((part)=>part && part!=='.').join('/');
  if (/^[A-Za-z]:/.test(normalized)) return null;
  return normalized || null;
}

const rowValue = (row, key) => row?.get?.(key) ?? row?.[key];

const ordinal = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const tupleKey = (path, name) => `${path}\0${name}`;

function collisionLink(link, collisions) {
  const path=normalizeSymbolPath(link.file_path);
  if (!path) return false;
  return collisions.some((identity) => {
    if (normalizeSymbolPath(identity.file_path) !== path) return false;
    const segments=Array.isArray(identity.name_path) ? identity.name_path : [];
    if (!segments.length) {
      if (typeof identity.qualified_name !== 'string') return false;
      const escaped=identity.qualified_name.split('.').map((part)=>part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));
      const pattern=escaped.map((part,i)=>`${part}(?:~\\d+)?${i<escaped.length-1?'\\.':'(?:\\.|$)'}`).join('');
      return new RegExp(`^${pattern}`).test(String(link.qualified_name ?? ''));
    }
    const target=String(link.qualified_name ?? '').split('.');
    return target.length>=segments.length && segments.every((part,i) => {
      const literal=String(part).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
      return new RegExp(`^${literal}(?:~\\d+)?$`).test(target[i]);
    });
  });
}

/** Scan active authored notes for exact symbol candidates and possible collision references. */
export async function scanLinkedAuthoredNotes(db, tenant, { candidates = [], collisionIdentities = [], reasons: priorReasons = [] } = {}) {
  const candidateMap=new Map();
  for (const candidate of candidates) {
    const path=normalizeSymbolPath(candidate?.file_path);
    if (!path || typeof candidate.qualified_name !== 'string' || !candidate.qualified_name) continue;
    const key=tupleKey(path,candidate.qualified_name);
    if (!candidateMap.has(key)) candidateMap.set(key,{file_path:path,qualified_name:candidate.qualified_name,change:candidate.change});
  }
  const collisions=collisionIdentities.filter((item)=>item && normalizeSymbolPath(item.file_path));
  const reasonSet=new Set(priorReasons);
  if (!candidateMap.size && !collisions.length) return linkedResult(reasonSet,[],0);
  let rows;
  try {
    rows=await db.run(`CALL {
      MATCH (n:AuthoredNote {user_id:$u, repo_name:$p}) WHERE coalesce(n.archived,false)=false
      WITH n ORDER BY n.note_id LIMIT toInteger($scan)
      RETURN collect(n) AS scanned
    }
    WITH [x IN range(0, $cap-1) WHERE x < size(scanned) | scanned[x]] AS notes, size(scanned)>$cap AS scan_more
    UNWIND notes AS n
    WITH n, scan_more,
      CASE WHEN valueType(n.note_id) STARTS WITH 'STRING' THEN n.note_id ELSE null END AS raw_id,
      CASE WHEN valueType(n.title) STARTS WITH 'STRING' THEN n.title ELSE null END AS raw_title,
      CASE WHEN valueType(n.links_json) STARTS WITH 'STRING' THEN n.links_json ELSE null END AS raw_links,
      valueType(n.links_json) <> 'NULL' AND NOT valueType(n.links_json) STARTS WITH 'STRING' AS bad_links_type
    WITH n, scan_more, raw_id, raw_title, raw_links, bad_links_type,
      raw_id IS NULL OR size(raw_id)>$id_limit AS bad_id
    RETURN CASE WHEN bad_id THEN null ELSE raw_id END AS note_id,
      CASE WHEN raw_title IS NULL THEN null WHEN size(raw_title)<=200 THEN raw_title ELSE substring(raw_title,0,200) END AS title,
      CASE WHEN raw_links IS NOT NULL AND size(raw_links)<=$json_limit THEN raw_links ELSE null END AS links_json,
      raw_links IS NOT NULL AND size(raw_links)>$json_limit AS oversized,
      bad_id, bad_links_type, scan_more
    ORDER BY note_id`, {u:tenant.user_id,p:tenant.repo_name,scan:LINKED_NOTE_LIMIT+1,cap:LINKED_NOTE_LIMIT,
      json_limit:MAX_LINK_JSON_CODEPOINTS,id_limit:495});
  } catch {
    reasonSet.add('note_read_failed');
    return linkedResult(reasonSet,[],0);
  }
  let capped=false, skipped=false;
  const perNote=new Map();
  for (const row of rows ?? []) {
    if (rowValue(row,'scan_more')) capped=true;
    const rawId=rowValue(row,'note_id'), rawTitle=rowValue(row,'title');
    if (rowValue(row,'oversized') || rowValue(row,'bad_id') || rowValue(row,'bad_links_type') || typeof rawId!=='string' || !rawId || rawId.length>495 || rawId.length+5>500) { skipped=true; continue; }
    const rawLinks=rowValue(row,'links_json');
    let links;
    if (rawLinks == null || rawLinks === '') links=[];
    else if (typeof rawLinks!=='string' || [...rawLinks].length>MAX_LINK_JSON_CODEPOINTS) { skipped=true; continue; }
    else { try { links=JSON.parse(rawLinks); } catch { skipped=true; continue; } }
    if (!Array.isArray(links)) { skipped=true; continue; }
    const id=`note:${rawId}`;
    const title=typeof rawTitle==='string' && rawTitle.trim() ? [...rawTitle].slice(0,200).join('').trim() || 'Untitled' : 'Untitled';
    const matches=new Map();
    for (const link of links) {
      if (!link || typeof link!=='object' || Array.isArray(link) || typeof link.type!=='string') { skipped=true; continue; }
      if (link.type==='note') {
        if (typeof link.id!=='string' || !link.id.trim() || link.id.length>300) skipped=true;
        continue;
      }
      if (link.type!=='symbol') { skipped=true; continue; }
      const path=normalizeSymbolPath(link.file_path);
      if (typeof link.qualified_name!=='string' || !link.qualified_name.trim() || !path) { skipped=true; continue; }
      if (collisionLink(link,collisions)) { reasonSet.add('files_not_compared'); continue; }
      const candidate=candidateMap.get(tupleKey(path,link.qualified_name));
      if (candidate) matches.set(tupleKey(path,link.qualified_name),{file_path:candidate.file_path,qualified_name:candidate.qualified_name,change:candidate.change});
    }
    if (matches.size) {
      const prior=perNote.get(rawId) ?? {id,title,matches:new Map()};
      if (ordinal(title,prior.title)<0) prior.title=title;
      for (const [key,value] of matches) prior.matches.set(key,value);
      perNote.set(rawId,prior);
    }
  }
  if (capped) reasonSet.add('note_scan_capped');
  if (skipped) reasonSet.add('note_rows_skipped');
  const ordered=[...perNote.values()].sort((a,b)=>ordinal(a.id,b.id));
  const items=ordered.slice(0,LINKED_NOTE_DISPLAY).map((note)=>{
    const matches=[...note.matches.values()].sort((a,b)=>ordinal(a.file_path,b.file_path)||ordinal(a.qualified_name,b.qualified_name));
    return {id:note.id,title:note.title,matches:matches.slice(0,LINKED_MATCH_DISPLAY),more_matches:Math.max(0,matches.length-LINKED_MATCH_DISPLAY)};
  });
  return linkedResult(reasonSet,items,Math.max(0,ordered.length-LINKED_NOTE_DISPLAY));
}

function linkedResult(reasonSet, items, omitted) {
  const order=['no_base','comparison_not_observed','comparison_stale','deletions_not_listed','files_not_compared','note_read_failed','note_scan_capped','note_rows_skipped'];
  const reasons=order.filter((reason)=>reasonSet.has(reason));
  const status=reasons.includes('no_base')||reasons.includes('note_read_failed')?'unavailable':reasons.length?'incomplete':'complete';
  return {status,reasons,items,omitted};
}

export async function lookupNoteSymbols(db, tenant, links) {
  const refs = [...new Map(links.map((link) => {
    const file_path = normalizeSymbolPath(link.file_path);
    return [file_path ? `${link.qualified_name}\0${file_path}` : '', file_path ? { qualified_name:link.qualified_name, file_path } : null];
  }).filter(([key]) => key).map(([key, ref]) => [key, ref])).values()];
  if (!refs.length) return new Map();
  const rows = await db.run(`UNWIND $refs AS ref
    MATCH (n {user_id:$u, repo_name:$p, qualified_name:ref.qualified_name, file_path:ref.file_path})
    WHERE n:CodeNode AND NOT n:File AND NOT n:Folder AND NOT n:Project AND coalesce(n.document_only,false)=false
    RETURN n.qualified_name AS qualified_name, n.file_path AS file_path, labels(n) AS labels,
      n.start_line AS start_line, n.end_line AS end_line, n.signature AS signature
    ORDER BY n.file_path, n.qualified_name, n.start_line, n.end_line, n.signature, elementId(n)`,
  { u:tenant.user_id, p:tenant.repo_name, refs });
  const found = new Map();
  for (const row of rows) {
    const value = Object.fromEntries(['qualified_name','file_path','labels','start_line','end_line','signature'].map((key) => [key,rowValue(row,key)]));
    const key = `${value.qualified_name}\0${value.file_path}`;
    const matches = found.get(key) ?? [];
    matches.push(value);
    found.set(key,matches);
  }
  return found;
}

export function enrichSymbolLinks(links, found, resolvable) {
  return links.map((link) => {
    const path = normalizeSymbolPath(link.file_path);
    if (!resolvable || !path) return { ...link, status:'pending_code_index', target_id:null };
    const rows = found.get(`${link.qualified_name}\0${path}`) ?? [];
    if (!rows.length) return { ...link, status:'unresolved', target_id:null };
    if (rows.length > 1) return { ...link, status:'ambiguous', target_id:null,
      candidates:rows.slice(0,3).map((row) => ({ qualified_name:row.qualified_name, file_path:row.file_path,
        start_line:row.start_line ?? null, end_line:row.end_line ?? null, signature:String(row.signature ?? '').slice(0,200), labels:row.labels ?? [] })) };
    const row = rows[0];
    const canonical_id = `symbol:${row.file_path}::${row.qualified_name}`;
    return { ...link, status:'resolved', target_id:canonical_id,
      symbol:{ canonical_id, qualified_name:row.qualified_name, file_path:row.file_path,
        start_line:row.start_line ?? null, end_line:row.end_line ?? null,
        signature:String(row.signature ?? '').slice(0,200), labels:row.labels ?? [] } };
  });
}

export async function authoredSymbolBacklinks(db, tenant, { qualified_name, file_path }) {
  const normalized = normalizeSymbolPath(file_path);
  if (!normalized || typeof qualified_name !== 'string' || !qualified_name || qualified_name.length > 1000) {
    return { items:[], has_more:false, partial:false };
  }
  const rows = await db.run(`CALL {
      MATCH (n:AuthoredNote {user_id:$u, repo_name:$p}) WHERE coalesce(n.archived,false)=false
      WITH n ORDER BY n.note_id LIMIT toInteger($scan)
      RETURN collect(n) AS scanned
    }
    WITH scanned[0..$cap] AS notes, size(scanned)>$cap AS scan_more
    UNWIND notes AS n
    WITH n, scan_more, coalesce(n.links_json,'') AS links_json
    RETURN n.note_id AS note_id, scan_more, size(links_json)>$json_limit AS oversized,
      CASE WHEN size(links_json)<=$json_limit THEN links_json ELSE null END AS links_json
    ORDER BY note_id`, { u:tenant.user_id, p:tenant.repo_name, scan:MAX_BACKLINK_SCAN+1, cap:MAX_BACKLINK_SCAN, json_limit:MAX_LINK_JSON_CODEPOINTS });
  let partial = rows.some((row) => Boolean(rowValue(row,'scan_more') || rowValue(row,'oversized')));
  const matches = [];
  for (const row of rows) {
    if (rowValue(row,'oversized')) continue;
    const id=String(rowValue(row,'note_id'));
    if (id.length>500) { partial=true; continue; }
    let links;
    try { links = JSON.parse(rowValue(row,'links_json') || '[]'); }
    catch { partial = true; continue; }
    if (!Array.isArray(links)) { partial = true; continue; }
    const found = links.some((link) => link?.type === 'symbol' && link.qualified_name === qualified_name && normalizeSymbolPath(link.file_path) === normalized);
    if (found) matches.push({ id });
  }
  matches.sort((a,b) => a.id.localeCompare(b.id));
  return { items:matches.slice(0,MAX_BACKLINKS), has_more:matches.length>MAX_BACKLINKS, partial };
}
