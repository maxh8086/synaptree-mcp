import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runTool } from '../../src/mcp.js';
import { refreshIndex } from '../../src/refresh.js';
import { meta, setMeta } from '../../src/tools.js';
import { Store } from '../../src/store.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ctx = { cfg: {}, tenant: { user_id: 'u' }, store: new Store(dir), db: {} };
  return { dir, ctx };
}

test('a missing directory rejects refresh before touching the index', async (t) => {
  const { dir, ctx } = fixture(t), root = path.join(dir, 'missing');
  await assert.rejects(refreshIndex(ctx, 'proj', { root }), { status: 400, message: `root_path is not a directory: ${root}` });
  assert.deepEqual(meta(ctx, 'proj'), {});
});

test('clean push-only refresh needs no node or metadata writes', async (t) => {
  const { ctx } = fixture(t);
  ctx.db.relink = async () => null;
  setMeta(ctx, 'proj', { last_sync: 1 });
  const update = t.mock.method(ctx.store, 'update');
  assert.deepEqual(await refreshIndex(ctx, 'proj'), { refreshed: false, reason: 'push_only' });
  assert.equal(update.mock.callCount(), 0);
});

test('refresh uses the stored root and updates last_sync', async (t) => {
  const { dir, ctx } = fixture(t), root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  ctx.db.relink = async () => null;
  ctx.db.staleRefs = async () => new Set();
  ctx.db.fileHashes = async () => new Map();
  setMeta(ctx, 'proj', { root, last_sync: 1 });
  const stats = await refreshIndex(ctx, 'proj');
  assert.equal(stats.files, 0);
  const saved = meta(ctx, 'proj');
  assert.equal(saved.root, root);
  assert.ok(saved.last_sync > 1);
  assert.equal(saved.index_sha, null);
});

test('index_repository requires root_path for an unknown project', async (t) => {
  const { ctx } = fixture(t);
  await assert.rejects(runTool(ctx, 'index_repository', { project: 'unknown' }), {
    status: 404, message: 'No local path known for "unknown"; run index_repository with root_path first',
  });
});

test('read tools attempt refresh before querying and tolerate its failure', async (t) => {
  const {dir,ctx} = fixture(t), events = [];
  setMeta(ctx,'proj',{root:dir});
  const n = {qualified_name:'proj.fn',file_path:'sample.js',start_line:2,end_line:2,source:'x'.repeat(8192)};
  ctx.db.fileHashes = async () => { events.push('refresh'); throw Error('offline'); };
  ctx.db.run = async () => { events.push('read'); return [{n}]; };
  fs.writeFileSync(path.join(dir,'sample.js'),'first\nlive\nlast');
  for (const name of ['search_graph','trace_path','get_code_snippet']) {
    events.length = 0;
    const reply = await runTool(ctx,name,{project:'proj',qualified_name:n.qualified_name});
    assert.deepEqual(events,['refresh','read']);
    if (name === 'get_code_snippet') assert.equal(reply.code,'live');
  }
  fs.unlinkSync(path.join(dir,'sample.js'));
  const snippet = () => runTool(ctx,'get_code_snippet',{project:'proj',qualified_name:n.qualified_name});
  assert.equal((await snippet()).code,n.source+'\n# stored copy cut at 8192 characters');
  n.source = 'short'; assert.equal((await snippet()).code,'short');
});
