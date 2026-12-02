import { compactSymbolCursorScope, decodeNoteCursor, encodeNoteCursor } from './note-projection.js';

const PAGE_MAX = 50;
const VISUAL_MAX = 120;
const DETAIL_BODY_MAX = 64 * 1024;
const NOTE_EXCERPT = 240;
const groupFor = (note) => note.origin === 'repo'
  ? `repo:${String(note.source_path ?? note.id.slice(5)).split('/').slice(0, -1).join('/') || '.'}`
  : note.origin;
const groupLabel = (key) => key.startsWith('repo:') ? key.slice(5) : key;
const summary = (note) => ({
  id: note.id, title: note.title, origin: note.origin, source_path: note.source_path ?? null,
  revision: note.revision ?? null, archived: !!note.archived, excerpt: String(note.body ?? '').slice(0, NOTE_EXCERPT),
});
const fail = (code, message, status = 400) => Object.assign(new Error(message), { code, status, extra: { code } });
const stableHash = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function pageRows(rows, { limit, cursor, scope, project, generation }) {
  const filters = { project, generation, ...scope };
  const decoded = decodeNoteCursor(cursor ?? '', { v: 1, kind: 'note_graph', ...filters });
  const offset = decoded?.offset ?? 0;
  const items = rows.slice(offset, offset + limit);
  const hasMore = offset + items.length < rows.length;
  return { items, next_cursor: hasMore ? encodeNoteCursor({ v: 1, kind: 'note_graph', ...filters, offset: offset + items.length }) : null, total: rows.length };
}

export function noteGraphResult(projection, { project, action = 'overview', group = '', query = '', id = '', cursor = '', limit = 24, origin = 'all', include_archived = false, outgoing_cursor = '', backlinks_cursor = '', code_generation = null } = {}) {
  const pageLimit = Math.max(1, Math.min(PAGE_MAX, Number(limit) || 24));
  const notes = projection.notes.filter((n) => origin === 'all' || n.origin === origin).filter((n) => include_archived || !n.archived);
  const groupsMap = new Map();
  for (const note of notes) {
    const key = groupFor(note); const value = groupsMap.get(key) ?? { key, label: groupLabel(key), origin: note.origin, note_count: 0 };
    value.note_count++; groupsMap.set(key, value);
  }
  const groups = [...groupsMap.values()].sort((a, b) => a.key.localeCompare(b.key));
  const incomplete=[...new Set(projection.incomplete_sources ?? [])];
  const source_status=incomplete.some((source)=>source.endsWith('_unavailable'))
    ? 'unavailable'
    : incomplete.length || projection.links_truncated ? 'incomplete' : 'current';
  const freshness = source_status === 'current' ? 'current' : 'pending';
  const common = { generation: projection.generation, freshness, source_status, scope: { project, origin, include_archived: !!include_archived },
    incomplete_sources: incomplete, capped: freshness !== 'current', page_limit: pageLimit };
  if (action === 'overview') {
    const page = pageRows(groups, { limit: pageLimit, cursor, scope: { action, origin, include_archived: !!include_archived }, project, generation: projection.generation });
    const canvasNotes=notes.slice(0,VISUAL_MAX);
    const canvasIds=new Set(canvasNotes.map((note)=>note.id));
    const canvasEdges=[];
    for (const note of canvasNotes) for (const edge of projection.outgoing.get(note.id) ?? []) {
      if (edge.status==='resolved' && edge.target_id && canvasIds.has(edge.target_id) && canvasEdges.length<VISUAL_MAX) {
        canvasEdges.push({ id:`${note.id}>${edge.target_id}>${edge.form}>${edge.location?.line ?? 0}:${edge.location?.column ?? 0}`, from:note.id, to:edge.target_id, type:edge.form, origin:note.origin, status:edge.status, location:edge.location ?? null });
      }
    }
    return { ...common, action, totals: { notes: notes.length, groups: groups.length, relationships: projection.link_count }, groups: page.items,
      graph:{nodes:canvasNotes.map(summary),edges:canvasEdges}, visual_limit:VISUAL_MAX, visual_truncated:notes.length>VISUAL_MAX||projection.link_count>VISUAL_MAX,
      next_cursor: page.next_cursor, has_more: !!page.next_cursor };
  }
  if (action === 'notes') {
    if (!groupsMap.has(group)) throw fail('note_group_not_found', 'note group was not found', 404);
    const rows = notes.filter((n) => groupFor(n) === group).sort((a, b) => a.id.localeCompare(b.id)).map(summary);
    const page = pageRows(rows, { limit: pageLimit, cursor, scope: { action, group, origin, include_archived: !!include_archived }, project, generation: projection.generation });
    return { ...common, action, group, items: page.items, total: page.total, next_cursor: page.next_cursor, has_more: !!page.next_cursor };
  }
  if (action === 'search') {
    const q = String(query).trim().toLocaleLowerCase('en-US');
    const rows = notes.filter((n) => (origin === 'all' || n.origin === origin) &&
      (!q || `${n.title}\n${n.body}`.toLocaleLowerCase('en-US').includes(q))).map((note)=>({note,score:!q?0:note.title.toLocaleLowerCase('en-US')===q?3:note.title.toLocaleLowerCase('en-US').startsWith(q)?2:note.title.toLocaleLowerCase('en-US').includes(q)?1:0}))
      .sort((a,b)=>b.score-a.score||a.note.id.localeCompare(b.note.id)).map(({note})=>summary(note));
    const filters = { action, origin, include_archived: !!include_archived, query_digest: stableHash(q) };
    const page = pageRows(rows, { limit: pageLimit, cursor, scope: filters, project, generation: projection.generation });
    return { ...common, action, query, items: page.items, total: page.total, next_cursor: page.next_cursor, has_more: !!page.next_cursor };
  }
  if (action === 'detail') {
    const note = projection.byId.get(id);
    if (!note || note.archived && !include_archived) throw fail('note_not_found', 'note not found', 404);
    const outgoing = projection.outgoing.get(note.id) ?? [];
    const backlinks = projection.backlinks.get(note.id) ?? [];
    const relationPage = (items, direction) => {
      const fullScope = { v: 1, kind: 'note_graph_relation', project, id: note.id, direction, generation: projection.generation,
        ...(direction === 'outgoing' && items.some((edge)=>edge.form==='symbol') ? { code_generation:code_generation ?? 'unavailable' } : {}) };
      const scope=direction==='outgoing' && items.some((edge)=>edge.form==='symbol') ? compactSymbolCursorScope(fullScope) : fullScope;
      const decoded = decodeNoteCursor(direction === 'outgoing' ? outgoing_cursor : backlinks_cursor, scope);
      const offset = decoded?.offset ?? 0;
      const pageItems = items.slice(offset, offset + pageLimit);
      return { items: pageItems, total: items.length, next_cursor: offset + pageItems.length < items.length ? encodeNoteCursor({ ...scope, offset: offset + pageItems.length }) : null };
    };
    const body=String(note.body ?? '');
    return { ...common, action, note: summary(note), body: body.slice(0,DETAIL_BODY_MAX), body_truncated:body.length>DETAIL_BODY_MAX,
      headings: note.headings ?? [], outgoing:{...relationPage(outgoing,'outgoing'),items:relationPage(outgoing,'outgoing').items.map((edge)=>{
        const target=edge.target_id?projection.byId.get(edge.target_id):null;
        return {...edge,target_title:target?.title??null,target_origin:target?.origin??null};
      })}, backlinks: relationPage(backlinks, 'backlinks') };
  }
  throw fail('invalid_note_graph_action', 'action must be overview, notes, search, or detail');
}
