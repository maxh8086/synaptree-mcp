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

test('push-only refresh needs no database or metadata writes', async (t) => {
  const { ctx } = fixture(t);
  setMeta(ctx, 'proj', { last_sync: 1 });
  const update = t.mock.method(ctx.store, 'update');
  assert.deepEqual(await refreshIndex(ctx, 'proj'), { refreshed: false, reason: 'push_only' });
  assert.equal(update.mock.callCount(), 0);
});

test('refresh uses the stored root and updates last_sync', async (t) => {
  const { dir, ctx } = fixture(t), root = path.join(dir, 'repo');
  fs.mkdirSync(root);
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
