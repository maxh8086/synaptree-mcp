import test from 'node:test';
import assert from 'node:assert/strict';
import { runTool } from '../../src/mcp.js';
import { Db } from '../../src/db.js';
import { DOC_INDEX_ID, DIRECTORY_MANIFEST_ID, SHARED_PRIMITIVES_ID, initialManifestRows, validateManifest } from '../../src/manifests.js';
import { recordLookup } from '../../src/guardrails.js';

function makeCtx() {
  const data = {};
  const audit = [];
  const store = {
    get: (key, fallback = {}) => structuredClone(data[key] ?? fallback),
    set: (key, value) => { data[key] = structuredClone(value); },
    update: (key, fn, fallback = {}) => { const next = structuredClone(data[key] ?? fallback); const out = fn(next); data[key] = next; return out; },
    audit: (event) => audit.push(event),
  };
  const records = new Map();
  const db = {
    unavailable: false,
    seeded: 0,
    deleted: 0,
    async seedManifests(_t, rows) {
      if (this.unavailable) throw Error('fake neo4j unavailable');
      this.seeded++;
      for (const row of rows) if (!records.has(row.id)) records.set(row.id, structuredClone(row));
      return [];
    },
    async readManifests() {
      if (this.unavailable) throw Error('fake neo4j unavailable');
      return [...records.values()].map((x) => structuredClone(x));
    },
    async updateManifest(_t, a) {
      if (this.unavailable) throw Error('fake neo4j unavailable');
      const row = records.get(a.id);
      if (!row || row.version !== a.expectedVersion) return [{ matched: false, version: row?.version, updated: row?.updated }];
      row.content = a.content;
      row.version++;
      row.updated = a.updated;
      return [{ matched: true, version: row.version, updated: row.updated }];
    },
    async run() { return [{ c: 0 }]; },
    async purgeProject() { throw Error('must not purge a graph project with zero nodes'); },
    async deleteManifests() { this.deleted++; records.clear(); },
  };
  return { ctx: { store, db, audit, cfg: {}, tenant: { user_id: 'u' } }, data, audit, db, records };
}
const call = (ctx, name, args = {}) => runTool(ctx, name, { project: 'p', ...args });

test('get_repo_contracts seeds two mutable manifests idempotently and records only successful lookups', async () => {
  const { ctx, db, records } = makeCtx();
  const first = await call(ctx, 'get_repo_contracts', { session_id: 's1' });
  assert.equal(db.seeded, 1);
  assert.equal(records.size, 2);
  assert.equal(first.manifests[DIRECTORY_MANIFEST_ID].pinned, true);
  assert.equal(first.manifests[DIRECTORY_MANIFEST_ID].version, undefined);
  assert.deepEqual(first.manifests[SHARED_PRIMITIVES_ID].content, { rule_of_three: 'Extract a shared primitive at the third use.', entries: [] });
  assert.deepEqual(first.manifests[DOC_INDEX_ID].content, { entries: [] });
  records.get(DOC_INDEX_ID).content = JSON.stringify({ entries: [{ topic: 'Build', path: 'docs/build.md' }] });
  records.get(DOC_INDEX_ID).version = 2;
  const second = await call(ctx, 'get_repo_contracts');
  assert.equal(db.seeded, 2);
  assert.equal(second.manifests[DOC_INDEX_ID].version, 2);
  assert.equal(second.manifests[DOC_INDEX_ID].content.entries[0].topic, 'Build');
  assert.equal(ctx.store.get('guardrails', {})['u/p'].lookups.s1.tool, 'get_repo_contracts');
  assert.equal(ctx.store.get('guardrails', {})['u/p'].lookups.undefined, undefined);
});

test('upsert uses expected versions, audits committed writes, and remains available in complete', async () => {
  const { ctx, audit } = makeCtx();
  await call(ctx, 'get_repo_contracts');
  recordLookup(ctx, 'p', 'phase-seed', 'search_graph');
  ctx.store.update('guardrails', (all) => { all['u/p'].phase = 'complete'; return all; });
  const out = await call(ctx, 'upsert_manifest', {
    id: DOC_INDEX_ID,
    expected_version: 1,
    content: { entries: [{ topic: 'Deploy', path: 'docs/deploy.md' }] },
  });
  assert.equal(out.version, 2);
  assert.equal(audit.at(-1).event, 'manifest_updated');
  assert.equal(audit.at(-1).id, DOC_INDEX_ID);
  await assert.rejects(call(ctx, 'upsert_manifest', { id: DOC_INDEX_ID, expected_version: 1, content: { entries: [] } }), (e) => e.status === 409 && e.extra.code === 'version_conflict');
});

test('directory manifest is read-only and malformed ids or contents are rejected', async () => {
  const { ctx, db } = makeCtx();
  await assert.rejects(call(ctx, 'upsert_manifest', { id: DIRECTORY_MANIFEST_ID, expected_version: 1, content: {} }), (e) => e.status === 400 && e.extra.code === 'manifest_readonly');
  await assert.rejects(call(ctx, 'upsert_manifest', { id: DOC_INDEX_ID, expected_version: 1, content: { entries: [{ topic: 'A', path: 'docs/a.md' }, { topic: 'a', path: 'docs/b.md' }] } }), (e) => e.status === 400 && e.extra.code === 'invalid_manifest');
  assert.equal(db.seeded, 0);
  assert.throws(() => validateManifest(DOC_INDEX_ID, { entries: [{ topic: 'A', path: 'docs/a.md' }, { topic: 'B', path: 'docs/./a.md' }] }), { code: 'invalid_manifest' });
  assert.throws(() => validateManifest(SHARED_PRIMITIVES_ID, { rule_of_three: 'x', entries: [{ name: 'n'.repeat(121), kind: 'logger', path: 'src/log.js' }] }), { code: 'invalid_manifest' });
});

test('manifest limits accept 200 bounded entries and reject 201 and oversized fields', () => {
  const entries = Array.from({ length: 200 }, (_, i) => ({ topic: `Topic ${i}`, path: `docs/${i}.md` }));
  assert.equal(validateManifest(DOC_INDEX_ID, { entries }).entries.length, 200);
  assert.throws(() => validateManifest(DOC_INDEX_ID, { entries: [...entries, { topic: 'extra', path: 'docs/extra.md' }] }), { code: 'invalid_manifest' });
  assert.throws(() => validateManifest(DOC_INDEX_ID, { entries: [{ topic: 't'.repeat(201), path: 'docs/a.md' }] }), { code: 'invalid_manifest' });
  assert.throws(() => validateManifest(DOC_INDEX_ID, { entries: [{ topic: 'Topic', path: `docs/${'x'.repeat(300)}.md` }] }), { code: 'invalid_manifest' });
  assert.throws(() => validateManifest(SHARED_PRIMITIVES_ID, { rule_of_three: 'r'.repeat(501), entries: [] }), { code: 'invalid_manifest' });
  const p = validateManifest(SHARED_PRIMITIVES_ID, { rule_of_three: '', entries: [{ name: 'n'.repeat(120), kind: 'validator', path: 'x'.repeat(300) }] });
  assert.equal(p.entries.length, 1);
});

test('manifest_unavailable returns 503 and leaves lookup ledger untouched', async () => {
  const { ctx, db } = makeCtx();
  db.unavailable = true;
  await assert.rejects(call(ctx, 'get_repo_contracts', { session_id: 's1' }), (e) => e.status === 503 && e.extra.code === 'manifest_unavailable');
  assert.equal(ctx.store.get('guardrails', {})['u/p'], undefined);
  await assert.rejects(call(ctx, 'upsert_manifest', { id: DOC_INDEX_ID, expected_version: 1, content: { entries: [] } }), (e) => e.status === 503 && e.extra.code === 'manifest_unavailable');
});

test('Neo4j manifest version comparison and update use one parameterized statement and close the session', async () => {
  const db = new Db({ db: { uri: 'bolt://unused', username: '', password: '', database: 'neo4j' } });
  const calls = [];
  let closed = false;
  db.driver = { session: () => ({
    run: async (cypher, params) => {
      calls.push({ cypher, params });
      return { records: [{ toObject: () => ({ matched: true, version: 2, updated: 42 }) }] };
    },
    close: async () => { closed = true; },
  }) };
  const rows = await db.updateManifest({ user_id: 'u', repo_name: 'p' }, { id: DOC_INDEX_ID, expectedVersion: 1, content: '{"entries":[]}', updated: 42 });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].cypher.indexOf('SET m.lock = true') < calls[0].cypher.indexOf('m.version = $expectedVersion'));
  assert.match(calls[0].cypher, /m\.version = \$expectedVersion/);
  assert.match(calls[0].cypher, /SET m\.content=\$content, m\.version=m\.version \+ 1/);
  assert.deepEqual(calls[0].params, { u: 'u', r: 'p', id: DOC_INDEX_ID, expectedVersion: 1, content: '{"entries":[]}', updated: 42 });
  assert.equal(rows[0].matched, true);
  assert.equal(closed, true);
});

test('complete phase permits contract lookups and guardrail-only project deletion removes manifests', async () => {
  const { ctx, db } = makeCtx();
  await call(ctx, 'get_repo_contracts');
  recordLookup(ctx, 'p', 'phase-seed', 'search_graph');
  ctx.store.update('guardrails', (all) => { all['u/p'].phase = 'complete'; return all; });
  await call(ctx, 'get_repo_contracts', { session_id: 's2' });
  assert.equal(ctx.store.get('guardrails', {})['u/p'].lookups.s2.tool, 'get_repo_contracts');
  const dry = await call(ctx, 'delete_project', { dry_run: true });
  assert.equal(dry.nodes, 0);
  const out = await call(ctx, 'delete_project', { delete_token: dry.delete_token, confirm_name: 'p', confirm_phrase: 'yes, delete the index' });
  assert.equal(out.deleted, true);
  assert.equal(out.nodes_removed, 0);
  assert.equal(db.deleted, 1);
  assert.equal(ctx.store.get('guardrails', {})['u/p'], undefined);
});

test('delete_project accepts manifest-only projects and still returns 404 for empty projects', async () => {
  const { ctx, db } = makeCtx();
  await call(ctx, 'get_repo_contracts');
  // Exercise manifest discovery directly, without guardrail state or a recorded lookup.
  ctx.store.set('guardrails', {});
  const dry = await call(ctx, 'delete_project', { dry_run: true });
  assert.equal(dry.nodes, 0);
  const out = await call(ctx, 'delete_project', { delete_token: dry.delete_token, confirm_name: 'p', confirm_phrase: 'yes, delete the index' });
  assert.equal(out.deleted, true);
  assert.equal(db.deleted, 1);

  const empty = makeCtx();
  await assert.rejects(call(empty.ctx, 'delete_project', { dry_run: true }), (e) => e.status === 404);
});
