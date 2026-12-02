const MAX_PATH = 1000;
const MAX_LINK_JSON_CODEPOINTS = 8192;
const MAX_BACKLINK_SCAN = 500;
const MAX_BACKLINKS = 10;

export function normalizeSymbolPath(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_PATH || value.includes('\0') || value.includes('\\') || /^[A-Za-z]:/.test(value) || value.startsWith('/')) return null;
  const parts = value.split('/');
  if (parts.some((part) => part === '..')) return null;
  const normalized=parts.filter((part)=>part && part!=='.').join('/');
  if (/^[A-Za-z]:/.test(normalized)) return null;
  return normalized || null;
}

const rowValue = (row, key) => row?.get?.(key) ?? row?.[key];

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
