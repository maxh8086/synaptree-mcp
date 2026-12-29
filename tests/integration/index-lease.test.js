import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../src/db.js';
import { indexRepository } from '../../src/indexer.js';

const uri = process.env.SYNAPTREE_TEST_NEO4J_URI;

function makeDb() {
  return new Db({ db: { uri, username: process.env.SYNAPTREE_TEST_NEO4J_USERNAME || '', password: process.env.SYNAPTREE_TEST_NEO4J_PASSWORD || '', database: process.env.SYNAPTREE_TEST_NEO4J_DATABASE || 'neo4j' } });
}

// Each case gets its own tenant and temp repo; cleanup removes every node and the state node for that tenant.
async function setup(t) {
  const db = makeDb();
  const tenant = { user_id: `index-lease-test-${crypto.randomUUID()}`, repo_name: `index-lease-test-${crypto.randomUUID()}` };
  await db.init();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'index-lease-'));
  fs.writeFileSync(path.join(root, 'a.js'), 'export function alpha() { return 1; }\n');
  t.after(async () => {
    await db.run('MATCH (n {repo_name:$r}) WHERE n.user_id = $u DETACH DELETE n', { r: tenant.repo_name, u: tenant.user_id }, { write: true });
    await db.run('MATCH (s:ProjectIndexState {repo_name:$r, user_id:$u}) DELETE s', { r: tenant.repo_name, u: tenant.user_id }, { write: true });
    await db.driver.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { db, tenant, root };
}

const setSeen = (db, tenant, seen) => db.run(
  'MATCH (s:ProjectIndexState {user_id:$u, repo_name:$r}) SET s.writer_seen_at = $seen',
  { u: tenant.user_id, r: tenant.repo_name, seen }, { write: true });

test('a stuck legacy token (no writer_seen_at) is replaced by a force re-index', { skip: !uri }, async (t) => {
  const { db, tenant, root } = await setup(t);
  await indexRepository(db, tenant, tenant.repo_name, root, {});
  await db.run(`MATCH (s:ProjectIndexState {user_id:$u, repo_name:$r})
    SET s.writer_token = 'dead', s.readiness = 'building' REMOVE s.writer_seen_at`,
  { u: tenant.user_id, r: tenant.repo_name }, { write: true });
  fs.writeFileSync(path.join(root, 'a.js'), 'export function alpha() { return 2; }\n');
  await indexRepository(db, tenant, tenant.repo_name, root, { force: true });
  const state = await db.indexReadState(tenant);
  assert.equal(state.readiness, 'ready');
});

test('a live writer blocks a conditional begin with index_conflict', { skip: !uri }, async (t) => {
  const { db, tenant } = await setup(t);
  await db.init();
  const A = await db.beginIndexBuild(tenant, { expectedRevision: await db.indexWriteRevision(tenant) });
  assert.ok(A);
  await assert.rejects(
    db.beginIndexBuild(tenant, { expectedRevision: await db.indexWriteRevision(tenant) }),
    { code: 'index_conflict', status: 409 });
});

test('an expired lease is taken over; the old writer is fenced out', { skip: !uri }, async (t) => {
  const { db, tenant } = await setup(t);
  const A = await db.beginIndexBuild(tenant, { expectedRevision: await db.indexWriteRevision(tenant) });
  await setSeen(db, tenant, 0);
  const B = await db.beginIndexBuild(tenant, { expectedRevision: await db.indexWriteRevision(tenant) });
  assert.notEqual(A, B);
  await assert.rejects(db.replaceFile(tenant, 'x.js', [], [], A), { code: 'index_unavailable' });
  assert.equal(await db.finishIndexBuild(tenant, B), true);
  assert.equal((await db.indexReadState(tenant)).readiness, 'ready');
});

test('touchIndexBuild renews the lease for the owning token only', { skip: !uri }, async (t) => {
  const { db, tenant } = await setup(t);
  const A = await db.beginIndexBuild(tenant, { expectedRevision: await db.indexWriteRevision(tenant) });

  await setSeen(db, tenant, 0);
  await db.touchIndexBuild(tenant, A);
  await assert.rejects(
    db.beginIndexBuild(tenant, { expectedRevision: await db.indexWriteRevision(tenant) }),
    { code: 'index_conflict', status: 409 });

  await setSeen(db, tenant, 0);
  await db.touchIndexBuild(tenant, 'not-the-owner');
  const B = await db.beginIndexBuild(tenant, { expectedRevision: await db.indexWriteRevision(tenant) });
  assert.ok(B && B !== A);
});
