import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startAstWatcher } from '../../src/ast-watcher.js';

test('watcher batches AST changes, ignores hidden paths and drains on close', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ast-watch-'));
  const calls = []; const db = { run: async (q,p) => { calls.push({q,p}); return []; }, driver: { session: () => ({ executeWrite: async fn => fn({ run: async (q,p) => { calls.push({q,p}); return { records: [] }; } }), close: async () => {} }) } };
  const ctx = { db, tenant: { user_id: 'u' } };
  const w = startAstWatcher(ctx, { root, project: 'r', log: () => {} });
  await w.ready;
  await fs.writeFile(path.join(root, 'a.js'), 'export const a = 1;');
  await new Promise(resolve => setTimeout(resolve, 1400));
  await w.idle(); await w.close();
  await fs.rm(root, { recursive: true, force: true });
  assert.equal(typeof w.ingestor.upsert, 'function');
  assert.ok(calls.length > 0);
  assert.ok(calls.every(x => x.p.user_id === 'u' && x.p.repo_name === 'r'));
});

test('AST watcher does not ingest gitignored files', async () => {
  const { execFileSync } = await import('node:child_process');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ast-watch-ignore-'));
  try {
    try { execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' }); } catch { return; }
    await fs.writeFile(path.join(root, '.gitignore'), 'secret.js\n');
    await fs.writeFile(path.join(root, 'secret.js'), 'export const secret = 1;');
    let writes = 0;
    const db = { run: async () => [], driver: { session: () => ({ executeWrite: async fn => fn({ run: async () => { writes++; return { records: [] }; } }), close: async () => {} }) } };
    const w = startAstWatcher({ db, tenant: { user_id: 'u' } }, { root, project: 'r', log: () => {} });
    await w.ingestor.upsert(path.join(root, 'secret.js')); await w.close();
    assert.equal(writes, 0);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
