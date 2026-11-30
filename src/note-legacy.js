import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { getState } from './guardrails.js';
import { pkey } from './refresh.js';
import { StoreError } from './store.js';

export const LEGACY_MANIFEST = '.synaptree/eligible-notes.json';
export const LEGACY_MANIFEST_MAX_BYTES = 256 * 1024;
export const LEGACY_BODY_MAX_BYTES = 64 * 1024;
const fail = (message, code = 'invalid_legacy_manifest') => new StoreError(message, 400, { code });
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');

export function validateLegacyManifest(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.schema !== 'synaptree-eligible-notes/1' ||
      typeof data.owner !== 'string' || !data.owner.trim() || !Number.isSafeInteger(data.revision) || data.revision < 1 ||
      data.owner.length > 300 || !Array.isArray(data.entries) || data.entries.length > 100) throw fail('manifest must use synaptree-eligible-notes/1 with owner, revision, and at most 100 entries');
  const ids = new Set();
  for (const e of data.entries) {
    if (!e || typeof e.id !== 'string' || !e.id.startsWith('legacy:') || typeof e.reason !== 'string' || !e.reason.trim() || e.reason.length > 1000 ||
        !['adr','memory','guardrail'].includes(e.kind) || typeof e.source_id !== 'string' || !e.source_id.trim() || e.source_id.length > 500 || ids.has(e.id)) {
      throw fail('each manifest entry needs a unique legacy ID, supported kind, source_id, and eligibility reason');
    }
    if (e.kind === 'memory' && (e.source_id.includes('\\') || path.posix.isAbsolute(e.source_id) || e.source_id.split('/').includes('..') || !e.source_id.startsWith('.synaptree/memory/'))) {
      throw fail('memory source_id must be a repository relative path under .synaptree/memory');
    }
    if (e.repo_path !== undefined && (e.kind !== 'adr' || typeof e.repo_path !== 'string' || !e.repo_path.startsWith('docs/') ||
        e.repo_path.includes('\\') || path.posix.isAbsolute(e.repo_path) || e.repo_path.split('/').includes('..') || !/\.(?:md|markdown)$/i.test(e.repo_path))) {
      throw fail('repo_path is only valid for an ADR alias to a tracked Markdown file under docs');
    }
    const expected = e.kind === 'adr' ? `legacy:adr:${e.source_id}` : e.kind === 'guardrail' ? `legacy:guardrail:${e.source_id}` : `legacy:memory:${e.source_id}`;
    if (e.id !== expected) throw fail(`manifest ID must match its source: ${expected}`);
    ids.add(e.id);
  }
  return data;
}

async function readManifest(root) {
  if (!root) return { schema:'synaptree-eligible-notes/1', owner:'', revision:0, entries:[] };
  const filename=path.join(root, LEGACY_MANIFEST);
  let raw;
  try {
    const stat=await fs.stat(filename);
    if (!stat.isFile() || stat.size>LEGACY_MANIFEST_MAX_BYTES) throw fail(`eligible legacy manifest exceeds ${LEGACY_MANIFEST_MAX_BYTES} bytes`);
    raw=await fs.readFile(filename,'utf8');
  } catch (e) { if (e.code==='ENOENT') return { schema:'synaptree-eligible-notes/1', owner:'', revision:0, entries:[] }; throw e; }
  let json; try { json=JSON.parse(raw); } catch { throw fail('eligible legacy manifest is not valid JSON'); }
  return validateLegacyManifest(json);
}

function contained(root, rel) {
  const base=path.resolve(root), file=path.resolve(root,rel);
  if (file !== base && !file.startsWith(`${base}${path.sep}`)) throw fail('legacy source escapes the project root','legacy_source_invalid');
  return file;
}

export async function listEligibleLegacyNotes(ctx, project, root) {
  const manifest=await readManifest(root);
  if (!manifest.entries.length) return [];
  const adrs=ctx.store.get('adrs',{})[pkey(ctx,project)] ?? {};
  const guards=getState(ctx,project);
  const out=[];
  for (const e of manifest.entries) {
    let title, body, sourceRevision, sourcePath=null;
    if (e.kind==='adr') {
      const rec=adrs[e.source_id]; if (!rec) continue;
      title=rec.title ?? e.source_id; body=rec.content ?? ''; sourceRevision=String(rec.updated ?? 'unknown');
    } else if (e.kind==='guardrail') {
      const rec=guards.decisions?.[e.source_id];
      // Only a currently DECIDED guardrail record is an effective legacy decision.
      if (!rec || rec.state!=='DECIDED') continue;
      title=rec.title ?? e.source_id; body=rec.summary ?? ''; sourceRevision=String(guards.updated ?? 'unknown');
    } else {
      const filename=contained(root,e.source_id);
      let source; try {
        const stat=await fs.stat(filename);
        if (!stat.isFile()) continue;
        if (stat.size>LEGACY_BODY_MAX_BYTES) throw fail(`eligible memory note exceeds ${LEGACY_BODY_MAX_BYTES} bytes`, 'legacy_source_too_large');
        source=await fs.readFile(filename,'utf8');
      } catch (err) { if (err.code==='ENOENT') continue; throw err; }
      title=path.basename(e.source_id,'.md'); body=source; sourceRevision=digest(source); sourcePath=e.source_id;
    }
    if (Buffer.byteLength(String(body),'utf8')>LEGACY_BODY_MAX_BYTES) throw fail(`eligible ${e.kind} note exceeds ${LEGACY_BODY_MAX_BYTES} bytes`, 'legacy_source_too_large');
    out.push({ id:e.id, origin:'legacy', title, body, revision:sourceRevision, archived:false, links:[], source:{ kind:e.kind, source_id:e.source_id, source_path:sourcePath, repo_path:e.repo_path ?? null,
      manifest_revision:manifest.revision, eligibility_reason:e.reason, owner:manifest.owner } });
  }
  return out.sort((a,b)=>a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export async function getEligibleLegacyNote(ctx, project, root, id) {
  const found=(await listEligibleLegacyNotes(ctx,project,root)).find(n=>n.id===id);
  if (!found) throw new StoreError('eligible legacy note not found',404,{code:'note_not_found'});
  return found;
}

export function legacyNoteExcerpt(note, max = 240) {
  return { id:note.id, origin:'legacy', title:note.title, revision:note.revision, archived:false,
    excerpt:Array.from(String(note.body ?? '')).slice(0,max).join(''), source:note.source };
}
