import crypto from 'node:crypto';
import { StoreError } from './store.js';

export const NOTE_BODY_MAX_BYTES = 64 * 1024;
export const NOTE_LIMIT_MAX = 50;
export const PORTABLE_NOTES_MAX_BYTES = 10 * 1024 * 1024;
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const scoped = (t) => ({ u: t.user_id, p: t.repo_name });
const noteProps = `n.note_id AS id, n.title AS title, n.body AS body, n.revision AS revision,
  n.archived AS archived, n.links_json AS links_json, n.created_at AS created_at, n.updated_at AS updated_at`;
const number = (v) => v && typeof v.toNumber === 'function' ? v.toNumber() : Number(v);
const asNote = (r) => r && ({ id: r.id, title: r.title, body: r.body, revision: number(r.revision), archived: !!r.archived,
  links: JSON.parse(r.links_json || '[]'), created_at: number(r.created_at), updated_at: number(r.updated_at), origin: 'authored' });
const conflict = (message, code = 'note_conflict', extra = {}) => new StoreError(message, 409, { code, ...extra });
const bad = (message, code = 'invalid_note') => new StoreError(message, 400, { code });
const digest = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');

export function normalizeNoteInput({ title, body, links = [] }) {
  if (typeof title !== 'string' || !title.trim() || title.length > 300) throw bad('title must contain 1 to 300 characters');
  if (typeof body !== 'string' || !body.trim() || Buffer.byteLength(body, 'utf8') > NOTE_BODY_MAX_BYTES) throw bad(`body must contain 1 to ${NOTE_BODY_MAX_BYTES} UTF-8 bytes`);
  if (!Array.isArray(links) || links.length > 50) throw bad('links must be an array with at most 50 items');
  const normalized = links.map((link) => {
    if (!link || typeof link !== 'object' || Array.isArray(link)) throw bad('each link must be a typed object');
    if (link.type === 'note' && typeof link.id === 'string' && link.id.trim() && link.id.length <= 300) return { type: 'note', id: link.id.trim() };
    if (link.type === 'symbol' && typeof link.qualified_name === 'string' && link.qualified_name.trim() &&
      typeof link.file_path === 'string' && link.file_path.trim() && !link.file_path.includes('\\') && !link.file_path.startsWith('/') &&
      !link.file_path.split('/').includes('..') && link.file_path.length <= 1000) {
      return { type: 'symbol', qualified_name: link.qualified_name.trim(), file_path: link.file_path };
    }
    throw bad('link must be {type:"note", id} or {type:"symbol", qualified_name, file_path}');
  });
  return { title: title.trim(), body, links: normalized };
}

export function validatePortableNotes(data, project) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.schema !== 'synaptree-notes/1' || data.project !== project ||
      !Number.isSafeInteger(data.export_revision) || data.export_revision < 0 || !Array.isArray(data.notes) || !Array.isArray(data.request_keys)) {
    throw bad('invalid portable notes envelope or project mismatch', 'invalid_note_backup');
  }
  if (Buffer.byteLength(JSON.stringify(data), 'utf8') > PORTABLE_NOTES_MAX_BYTES) throw bad(`portable notes file exceeds ${PORTABLE_NOTES_MAX_BYTES} bytes`, 'note_backup_too_large');
  const ids = new Set();
  for (const n of data.notes) {
    if (!n || typeof n.id !== 'string' || !n.id || ids.has(n.id) || !Number.isSafeInteger(n.revision) || n.revision < 1 ||
      typeof n.archived !== 'boolean' || !Number.isFinite(n.created_at) || !Number.isFinite(n.updated_at)) throw bad('invalid or duplicate note record in backup', 'invalid_note_backup');
    ids.add(n.id);
    normalizeNoteInput({ title: n.title, body: n.body, links: n.links });
  }
  const keys = new Set();
  for (const k of data.request_keys) {
    if (!k || typeof k.key !== 'string' || !k.key.trim() || k.key.length > 200 || keys.has(k.key) || typeof k.fingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(k.fingerprint) || typeof k.note_id !== 'string' || !ids.has(k.note_id)) throw bad('invalid request-key record in backup', 'invalid_note_backup');
    keys.add(k.key);
  }
  return data;
}

async function locked(db, t, fn) {
  const session = db.driver.session({ database: db.database });
  try {
    return await session.executeWrite(async (tx) => {
      // This property write acquires a real Neo4j write lock held until transaction completion.
      await tx.run(`MERGE (s:AuthoredNoteState {user_id:$u, repo_name:$p}) ON CREATE SET s.sequence = 0 SET s.lock = true`, scoped(t));
      return fn(tx);
    });
  } finally { await session.close(); }
}

export async function initNoteSchema(db) {
  await db.run(`CREATE CONSTRAINT authored_note_scope_id IF NOT EXISTS FOR (n:AuthoredNote) REQUIRE (n.user_id, n.repo_name, n.note_id) IS UNIQUE`, {}, { write: true });
  await db.run(`CREATE CONSTRAINT authored_note_request_key IF NOT EXISTS FOR (k:NoteRequestKey) REQUIRE (k.user_id, k.repo_name, k.key) IS UNIQUE`, {}, { write: true });
  await db.run(`CREATE CONSTRAINT authored_note_state_scope IF NOT EXISTS FOR (s:AuthoredNoteState) REQUIRE (s.user_id, s.repo_name) IS UNIQUE`, {}, { write: true });
  await db.run(`CREATE INDEX authored_note_scope_idx IF NOT EXISTS FOR (n:AuthoredNote) ON (n.user_id, n.repo_name, n.archived, n.note_id)`, {}, { write: true });
}

export async function saveNote(db, tenant, input) {
  const data = normalizeNoteInput(input);
  if (input.id === undefined) {
    const key = input.request_key;
    if (typeof key !== 'string' || !key.trim() || key.length > 200) throw bad('request_key must contain 1 to 200 characters');
    const fingerprint = digest(data);
    return locked(db, tenant, async (tx) => {
      const prev = await tx.run(`MATCH (k:NoteRequestKey {user_id:$u, repo_name:$p, key:$key}) RETURN k.fingerprint AS fingerprint, k.note_id AS id`, { ...scoped(tenant), key });
      if (prev.records.length) {
        const row = prev.records[0];
        if (row.get('fingerprint') !== fingerprint) throw conflict('request_key was already used with a different payload', 'request_key_conflict');
        const got = await tx.run(`MATCH (n:AuthoredNote {user_id:$u, repo_name:$p, note_id:$id}) RETURN ${noteProps}`, { ...scoped(tenant), id: row.get('id') });
        if (!got.records.length) throw conflict('request key points to a missing note', 'note_store_inconsistent');
        return asNote(got.records[0].toObject());
      }
      const id = crypto.randomUUID();
      const now = Date.now();
      await tx.run(`CREATE (n:AuthoredNote {user_id:$u, repo_name:$p, note_id:$id, title:$title, body:$body, links_json:$links,
        revision:1, archived:false, created_at:$now, updated_at:$now})
        WITH n CREATE (k:NoteRequestKey {user_id:$u, repo_name:$p, key:$key, fingerprint:$fingerprint, note_id:$id})
        WITH n MATCH (s:AuthoredNoteState {user_id:$u, repo_name:$p}) SET s.sequence = coalesce(s.sequence,0) + 1
        WITH n RETURN ${noteProps}`,
      { ...scoped(tenant), id, key, fingerprint, title: data.title, body: data.body, links: JSON.stringify(data.links), now });
      const row = await tx.run(`MATCH (n:AuthoredNote {user_id:$u, repo_name:$p, note_id:$id}) RETURN ${noteProps}`, { ...scoped(tenant), id });
      return asNote(row.records[0].toObject());
    });
  }
  const { id, expected_revision } = input;
  if (typeof id !== 'string' || !id || !Number.isSafeInteger(expected_revision) || expected_revision < 1) throw bad('update requires id and a positive expected_revision');
  return locked(db, tenant, async (tx) => {
    const current = await tx.run(`MATCH (n:AuthoredNote {user_id:$u, repo_name:$p, note_id:$id}) RETURN ${noteProps}`, { ...scoped(tenant), id });
    if (!current.records.length) throw new StoreError('note not found', 404, { code: 'note_not_found' });
    const old = asNote(current.records[0].toObject());
    if (old.revision !== expected_revision) throw conflict('note revision changed', 'revision_conflict', { current_revision: old.revision });
    const now = Date.now();
    await tx.run(`MATCH (n:AuthoredNote {user_id:$u, repo_name:$p, note_id:$id}) SET n.title=$title, n.body=$body,
      n.links_json=$links, n.revision=n.revision+1, n.updated_at=$now WITH n
      MATCH (s:AuthoredNoteState {user_id:$u, repo_name:$p}) SET s.sequence=coalesce(s.sequence,0)+1 RETURN n.note_id AS id`,
    { ...scoped(tenant), id, title:data.title, body:data.body, links:JSON.stringify(data.links), now });
    const changed = await tx.run(`MATCH (n:AuthoredNote {user_id:$u, repo_name:$p, note_id:$id}) RETURN ${noteProps}`, { ...scoped(tenant), id });
    return asNote(changed.records[0].toObject());
  });
}

export async function setNoteState(db, tenant, { id, expected_revision, state }) {
  if (typeof id !== 'string' || !id || !Number.isSafeInteger(expected_revision) || expected_revision < 1 || !['archive','restore'].includes(state)) throw bad('id, positive expected_revision, and archive or restore state are required');
  return locked(db, tenant, async (tx) => {
    const current = await tx.run(`MATCH (n:AuthoredNote {user_id:$u, repo_name:$p, note_id:$id}) RETURN ${noteProps}`, { ...scoped(tenant), id });
    if (!current.records.length) throw new StoreError('note not found', 404, { code:'note_not_found' });
    const old = asNote(current.records[0].toObject());
    if (old.revision !== expected_revision) throw conflict('note revision changed', 'revision_conflict', { current_revision: old.revision });
    const archived = state === 'archive';
    if (old.archived === archived) return old;
    const now = Date.now();
    await tx.run(`MATCH (n:AuthoredNote {user_id:$u, repo_name:$p, note_id:$id}) SET n.archived=$archived, n.revision=n.revision+1, n.updated_at=$now
      WITH n MATCH (s:AuthoredNoteState {user_id:$u, repo_name:$p}) SET s.sequence=coalesce(s.sequence,0)+1`, { ...scoped(tenant), id, archived, now });
    const changed = await tx.run(`MATCH (n:AuthoredNote {user_id:$u, repo_name:$p, note_id:$id}) RETURN ${noteProps}`, { ...scoped(tenant), id });
    return asNote(changed.records[0].toObject());
  });
}

export async function getAuthoredNote(db, tenant, id) {
  const [row] = await db.run(`MATCH (n:AuthoredNote {user_id:$u, repo_name:$p, note_id:$id}) RETURN ${noteProps}`, { ...scoped(tenant), id });
  if (!row) throw new StoreError('note not found', 404, { code:'note_not_found' });
  return asNote(row);
}

export async function listAuthoredNotesForProjection(db, tenant, cap = 5000) {
  const take = Math.max(1, Math.min(5000, Number(cap) || 5000));
  const rows = await db.run(`MATCH (n:AuthoredNote {user_id:$u, repo_name:$p})
    RETURN ${noteProps} ORDER BY n.note_id LIMIT toInteger($take)`, { ...scoped(tenant), take:take + 1 });
  return { notes:rows.slice(0,take).map(asNote), truncated:rows.length > take };
}

export async function getAuthoredNoteSequence(db, tenant) {
  const [row] = await db.run(`OPTIONAL MATCH (s:AuthoredNoteState {user_id:$u, repo_name:$p}) RETURN coalesce(s.sequence,0) AS sequence`, scoped(tenant));
  return number(row?.get?.('sequence') ?? row?.sequence ?? 0);
}

export async function searchAuthoredNotePage(db, tenant, { query = '', include_archived = false, after = '', limit = 50 } = {}) {
  if (typeof query !== 'string' || query.length > 1000 || typeof after !== 'string' || after.length > 500) throw bad('invalid note search scope');
  const take=Math.max(1,Math.min(NOTE_LIMIT_MAX,Number(limit)||50));
  const rows=await db.run(`MATCH (n:AuthoredNote {user_id:$u, repo_name:$p})
    WHERE ($include_archived OR NOT n.archived) AND n.note_id > $after AND
      ($q = '' OR toLower(n.title) CONTAINS toLower($q) OR toLower(n.body) CONTAINS toLower($q))
    RETURN ${noteProps} ORDER BY n.note_id LIMIT toInteger($take)`,
  { ...scoped(tenant), include_archived:!!include_archived, after, q:query, take:take+1 });
  return { notes:rows.slice(0,take).map(asNote), has_more:rows.length>take };
}

export async function searchAuthoredNotes(db, tenant, { query = '', include_archived = false, limit = 20, cursor = '' } = {}) {
  const n = Math.min(NOTE_LIMIT_MAX, Math.max(1, Number(limit) || 20));
  if (typeof query !== 'string' || query.length > 1000) throw bad('query must be at most 1000 characters');
  const after = cursor ? Buffer.from(cursor, 'base64url').toString('utf8') : '';
  if (after && after.length > 300) throw bad('invalid cursor', 'invalid_note_cursor');
  const rows = await db.run(`MATCH (n:AuthoredNote {user_id:$u, repo_name:$p})
    WHERE ($include_archived OR NOT n.archived) AND n.note_id > $after AND
      ($q = '' OR toLower(n.title) CONTAINS toLower($q) OR toLower(n.body) CONTAINS toLower($q))
    RETURN ${noteProps} ORDER BY n.note_id LIMIT toInteger($take)`, { ...scoped(tenant), include_archived: !!include_archived, after, q:query, take:n + 1 });
  const more = rows.length > n;
  const page = rows.slice(0,n).map(asNote);
  return { notes: page.map((x) => ({ id:x.id, title:x.title, origin:'authored', revision:x.revision, archived:x.archived, excerpt:x.body.slice(0,240) })), next_cursor: more ? Buffer.from(page.at(-1).id).toString('base64url') : null,
    scope: { project: tenant.repo_name, origin:'authored', archived: include_archived ? 'included' : 'excluded' } };
}

export async function exportNotes(db, tenant) {
  return locked(db, tenant, async (tx) => {
    const notes = await tx.run(`MATCH (n:AuthoredNote {user_id:$u, repo_name:$p}) RETURN ${noteProps} ORDER BY n.note_id`, scoped(tenant));
    const keys = await tx.run(`MATCH (k:NoteRequestKey {user_id:$u, repo_name:$p}) RETURN k.key AS key, k.fingerprint AS fingerprint, k.note_id AS note_id ORDER BY k.key`, scoped(tenant));
    const state = await tx.run(`MATCH (s:AuthoredNoteState {user_id:$u, repo_name:$p}) RETURN coalesce(s.sequence,0) AS sequence`, scoped(tenant));
    const data = { schema:'synaptree-notes/1', project:tenant.repo_name, export_revision:Number(state.records[0]?.get('sequence') ?? 0),
      notes:notes.records.map(r => { const n=asNote(r.toObject()); return { id:n.id,title:n.title,body:n.body,revision:n.revision,archived:n.archived,links:n.links,created_at:n.created_at,updated_at:n.updated_at }; }),
      request_keys:keys.records.map(r=>r.toObject()) };
    const json=JSON.stringify(data,null,2);
    if (Buffer.byteLength(json,'utf8') > PORTABLE_NOTES_MAX_BYTES) throw bad(`portable notes export exceeds ${PORTABLE_NOTES_MAX_BYTES} bytes`, 'note_backup_too_large');
    return data;
  });
}

export async function importNotes(db, tenant, input) {
  const data = validatePortableNotes(input, tenant.repo_name);
  return locked(db, tenant, async (tx) => {
    const conflicts=[];
    const existingNotes=new Map();
    if (data.notes.length) {
      const rows=await tx.run(`UNWIND $items AS item OPTIONAL MATCH (n:AuthoredNote {user_id:$u, repo_name:$p, note_id:item.id})
        RETURN item.id AS requested_id, n.note_id AS id, n.title AS title, n.body AS body, n.revision AS revision,
        n.archived AS archived, n.links_json AS links_json, n.created_at AS created_at, n.updated_at AS updated_at`,
      {...scoped(tenant),items:data.notes.map(n=>({id:n.id}))});
      for (const row of rows.records) if (row.get('id')!==null) existingNotes.set(row.get('id'),asNote({
        id:row.get('id'),title:row.get('title'),body:row.get('body'),revision:row.get('revision'),archived:row.get('archived'),
        links_json:row.get('links_json'),created_at:row.get('created_at'),updated_at:row.get('updated_at'),
      }));
    }
    for (const note of data.notes) {
      const current=existingNotes.get(note.id); if (!current) continue;
      const same=current.title===note.title && current.body===note.body && current.revision===note.revision && current.archived===note.archived && JSON.stringify(current.links)===JSON.stringify(note.links) && current.created_at===note.created_at && current.updated_at===note.updated_at;
      if (!same) conflicts.push({ id:note.id, reason:'note_conflict' });
    }
    const existingKeys=new Map();
    if (data.request_keys.length) {
      const rows=await tx.run(`UNWIND $items AS item OPTIONAL MATCH (k:NoteRequestKey {user_id:$u, repo_name:$p, key:item.key})
        RETURN item.key AS requested_key, k.key AS key, k.fingerprint AS fingerprint, k.note_id AS note_id`,
      {...scoped(tenant),items:data.request_keys.map(k=>({key:k.key}))});
      for (const row of rows.records) if (row.get('key')!==null) existingKeys.set(row.get('key'),{fingerprint:row.get('fingerprint'),note_id:row.get('note_id')});
    }
    for (const item of data.request_keys) {
      const old=existingKeys.get(item.key);
      if (old && (old.fingerprint!==item.fingerprint || old.note_id!==item.note_id)) conflicts.push({ id:item.note_id, request_key:item.key, reason:'request_key_conflict' });
    }
    if (conflicts.length) throw conflict('portable import conflicts with existing records', 'note_import_conflict', { conflicts });
    const missingNotes=data.notes.filter(n=>!existingNotes.has(n.id));
    const missingKeys=data.request_keys.filter(k=>!existingKeys.has(k.key));
    if (missingNotes.length) await tx.run(`UNWIND $items AS item CREATE (:AuthoredNote {user_id:$u, repo_name:$p, note_id:item.id, title:item.title, body:item.body,
      links_json:item.links_json, revision:item.revision, archived:item.archived, created_at:item.created_at, updated_at:item.updated_at})`,
    {...scoped(tenant),items:missingNotes.map(n=>({id:n.id,title:n.title,body:n.body,links_json:JSON.stringify(n.links),revision:n.revision,archived:n.archived,created_at:n.created_at,updated_at:n.updated_at}))});
    if (missingKeys.length) await tx.run(`UNWIND $items AS item CREATE (:NoteRequestKey {user_id:$u, repo_name:$p, key:item.key, fingerprint:item.fingerprint, note_id:item.note_id})`,
    {...scoped(tenant),items:missingKeys.map(k=>({key:k.key,fingerprint:k.fingerprint,note_id:k.note_id}))});
    const added=missingNotes.length;
    await tx.run(`MATCH (s:AuthoredNoteState {user_id:$u, repo_name:$p}) SET s.sequence=coalesce(s.sequence,0)+$added`, {...scoped(tenant),added});
    return { project:tenant.repo_name, imported:added, unchanged:data.notes.length-added, request_keys:data.request_keys.length };
  });
}
