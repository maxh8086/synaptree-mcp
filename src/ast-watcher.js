import path from 'node:path';
import fs from 'node:fs/promises';
import { watch } from 'chokidar';
import { ingestAst } from './ast-ingest.js';
import { AST_FILE } from './ast.js';
import { AST_LABEL, DEFAULT_IGNORE_DIRS } from './constants.js';
import { WRITE_STABILITY_MS, WRITE_POLL_MS } from './watcher.js';
import { ignoredFiles } from './gitignore.js';

const relOf = (root, full) => path.relative(root, full).split(path.sep).join('/');
function ignored(root, full) {
  const rel = relOf(root, full); const segs = rel.split('/');
  if (rel === '.' || rel === '') return false;
  if (segs.some(s => s.startsWith('.'))) return true;
  return DEFAULT_IGNORE_DIRS.some(x => x.includes('/') ? rel === x || rel.startsWith(x + '/') : segs.includes(x));
}

export function startAstWatcher(ctx, { root = process.cwd(), project = process.env.SYNAPTREE_PROJECT, log = console.error } = {}) {
  root = path.resolve(root); project ||= path.basename(root); const t = { user_id: ctx.tenant.user_id, repo_name: project };
  let queue = Promise.resolve(); let timer; const events = new Map(); let closed = false;
  const enqueue = batch => {
    queue = queue.then(async () => {
      const upserts = []; const removals = [];
      const candidates = batch.filter(([full, type]) => type !== 'unlink' && type !== 'unlinkDir' && AST_FILE.test(relOf(root, full)) && !ignored(root, full)).map(([full]) => full);
      const gitIgnored = new Set((await ignoredFiles(root, candidates)).map(f => path.resolve(f)));
      for (const [full, type] of batch) {
        const rel = relOf(root, full);
        if (type === 'unlink' || type === 'unlinkDir') { removals.push(rel); continue; }
        if (!AST_FILE.test(rel) || ignored(root, full) || gitIgnored.has(path.resolve(full))) continue;
        try { const st = await fs.stat(full); if (st.size > 1_000_000) continue; upserts.push({ rel, source: await fs.readFile(full, 'utf8') }); }
        catch (err) { if (err.code !== 'ENOENT') log(`[synaptree-ast-watch] read ${rel}: ${err.message}`); }
      }
      try {
        const removed = [];
        for (const rel of removals) {
          const clean = rel.replace(/\/$/,'');
          const rows = await ctx.db.run(
            `MATCH (n:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name, kind:'Module'}) WHERE n.file_path=$file OR n.file_path STARTS WITH $prefix RETURN n.file_path AS file_path`,
            { user_id:t.user_id, repo_name:t.repo_name, file:clean, prefix:`${clean}/` },
          );
          removed.push(...rows.map(row => row.file_path));
        }
        if (removed.length || upserts.length) await ingestAst(ctx.db, t, upserts, { removed:[...new Set(removed)] });
      } catch (err) { log(`[synaptree-ast-watch] ingest: ${err.message}`); }
    }).catch(err => log(`[synaptree-ast-watch] queue: ${err.message}`));
    return queue;
  };
  const flush = () => { if (timer) clearTimeout(timer); timer = null; if (!events.size) return queue; const batch=[...events]; events.clear(); return enqueue(batch); };
  const record = (type, full) => {
    if (closed || ignored(root, full)) return;
    if ((type === 'add' || type === 'change') && !AST_FILE.test(full)) return;
    events.set(full, type); if (timer) clearTimeout(timer); timer=setTimeout(flush,250);
  };
  const watcher = watch(root, { persistent:true, ignoreInitial:true, ignorePermissionErrors:true, ignored:p=>ignored(root,path.resolve(p)), awaitWriteFinish:{ stabilityThreshold:WRITE_STABILITY_MS, pollInterval:WRITE_POLL_MS } });
  let readyResolve; const ready = new Promise(resolve => { readyResolve = resolve; });
  watcher.on('ready', readyResolve);
  watcher.on('add',p=>record('add',p)).on('change',p=>record('change',p)).on('unlink',p=>record('unlink',p)).on('unlinkDir',p=>record('unlinkDir',p)).on('error',e=>log(`[synaptree-ast-watch] error: ${e.message}`));
  const ingestor = { upsert(full) { record('change',full); return flush(); }, remove(full) { record('unlink',full); return flush(); }, idle() { return flush().then(()=>queue); } };
  return { ingestor, ready, idle:()=>ingestor.idle(), close:async()=>{closed=true; await watcher.close(); await flush();}, };
}
