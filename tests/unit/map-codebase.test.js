import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildTools, HttpError } from '../../src/tools.js';

function fakeDb() {
  const queries = [];
  return {
    queries,
    run: async (q, p = {}) => { queries.push({ q, p }); return []; },
    driver: { session: () => ({ executeWrite: async fn => fn({ run: async (q, p = {}) => { queries.push({ q, p }); return { records: [] }; } }), close: async () => {} }) },
  };
}

test('synaptree_map_codebase maps a directory, defaults project and audits result', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'synaptree-map-'));
  try {
    await fs.writeFile(path.join(root, 'index.js'), 'export function start() {}');
    const events = []; const db = fakeDb();
    const ctx = { cfg: { workspaceRoot: root }, tenant: { user_id: 'u' }, db, store: { audit: event => events.push(event), get:()=>({}), update:(key,fn)=>fn({}) } };
    const tool = buildTools().find(t => t.name === 'synaptree_map_codebase');
    assert.ok(tool);
    const result = await tool.handler(ctx, { targetPath: '.', project: undefined });
    assert.equal(result.project, path.basename(root));
    assert.equal(result.root, root);
    assert.equal(result.files, 1);
    assert.equal(result.watching, false);
    assert.equal(events[0].event, 'map_codebase');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('synaptree_map_codebase rejects missing directories', async () => {
  const ctx = { cfg: { workspaceRoot: os.tmpdir() }, tenant: { user_id: 'u' }, db: fakeDb(), store: { audit() {} } };
  const tool = buildTools().find(t => t.name === 'synaptree_map_codebase');
  await assert.rejects(tool.handler(ctx, { targetPath: path.join(os.tmpdir(), 'no-such-synaptree-dir') }), e => e instanceof HttpError && e.status === 400);
});

test('synaptree_map_codebase shares the optional project schema', () => {
  const tool = buildTools().find(t => t.name === 'synaptree_map_codebase');
  assert.equal(tool.schema.shape.project.isOptional(), true);
  assert.throws(() => tool.schema.shape.project.unwrap().parse(''));
  assert.equal(tool.schema.shape.targetPath.isOptional(), false);
});
