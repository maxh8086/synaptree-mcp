import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../src/db.js';
import { indexRepository } from '../../src/indexer.js';
import { runTool } from '../../src/mcp.js';
import { textPdf } from '../helpers/pdf-fixture.js';

const uri = process.env.SYNAPTREE_TEST_NEO4J_URI;
test('Neo4j 5 exact-token document search is scoped, ordered, capped, and updateable', { skip: !uri }, async (t) => {
  const db = new Db({ db: { uri, username: process.env.SYNAPTREE_TEST_NEO4J_USERNAME || '',
    password: process.env.SYNAPTREE_TEST_NEO4J_PASSWORD || '', database: process.env.SYNAPTREE_TEST_NEO4J_DATABASE || 'neo4j' } });
  const user = `document-search-${crypto.randomUUID()}`;
  const project = `documents-${crypto.randomUUID()}`;
  const tenant = { user_id: user, repo_name: project };
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'document-search-integration-'));
  t.after(async () => {
    await db.purgeProject(tenant).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
    await db.close();
  });
  await db.init();
  const fixtures = [
    ['a.md', '# First\n日本語 the AND OR NOT alpha beta'],
    ['b.md', '# Second\n日本語 the AND OR NOT alpha beta'],
    ['first-only.md', '# First only\n日本語 the AND OR NOT alpha'],
    ['manual.pdf', textPdf(['the AND OR NOT alpha beta'])],
    ...Array.from({ length: 6 }, (_, i) => [`scope-${i}.md`, `# Scope ${i}\nshared term`]),
  ];
  const fixtureTimings = [];
  const started = performance.now();
  for (const [rel, content] of fixtures) {
    await fs.writeFile(path.join(root, rel), content);
    const fixtureStart = performance.now();
    await indexRepository(db, tenant, project, root);
    fixtureTimings.push(`${rel}=${(performance.now() - fixtureStart).toFixed(1)}ms`);
  }
  const elapsedMs = performance.now() - started;
  for (let attempt = 0; attempt < 30 && !(await db.documentIndexReady()); attempt++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await db.documentIndexReady(), true);
  const ctx = { db, tenant: { user_id: user }, cfg: {} };
  const result = await runTool(ctx, 'search_documents', { project, query: 'the, AND! OR; NOT alpha beta', limit: 10 });
  const files = result.results.map((hit) => hit.file);
  assert.deepEqual([...files].sort(), ['a.md', 'b.md', 'manual.pdf']);
  assert.ok(files.indexOf('a.md') < files.indexOf('b.md'));
  assert.equal(result.results.find((hit) => hit.file === 'a.md').line, 2);
  assert.equal(result.results.find((hit) => hit.file === 'b.md').line, 2);
  assert.equal(result.results.find((hit) => hit.file === 'manual.pdf').page, 1);
  assert.equal(result.results.some((hit) => hit.file === 'first-only.md'), false);
  assert.equal(result.partial, false);
  const han = await runTool(ctx, 'search_documents', { project, query: '日本語' });
  assert.ok(han.results.some((hit) => hit.file === 'a.md'));
  assert.ok(han.results.some((hit) => hit.file === 'b.md'));
  assert.equal(han.results.some((hit) => hit.file === 'manual.pdf'), false);

  const siblingProject = `documents-sibling-${crypto.randomUUID()}`;
  const siblingTenant = { user_id: user, repo_name: siblingProject };
  const siblingRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'document-search-sibling-'));
  try {
    for (let i = 0; i < 8; i++) await fs.writeFile(path.join(siblingRoot, `sibling-${i}.md`), `# Sibling ${i}\nshared term`);
    await indexRepository(db, siblingTenant, siblingProject, siblingRoot);
    const isolated = await runTool(ctx, 'search_documents', { project, query: 'shared term', limit: 5 });
    assert.deepEqual(isolated.results.map((hit) => hit.file), ['scope-0.md', 'scope-1.md', 'scope-2.md', 'scope-3.md', 'scope-4.md']);
    assert.equal(isolated.has_more, true);
    assert.equal(isolated.results.some((hit) => hit.file.includes('sibling')), false);
  } finally {
    await db.purgeProject(siblingTenant).catch(() => {});
    await fs.rm(siblingRoot, { recursive: true, force: true });
  }

  const oldIndex = await db.run(`SHOW FULLTEXT INDEXES YIELD name WHERE name IN ['code_fulltext_idx','document_fulltext_idx'] RETURN name`, {});
  assert.deepEqual(oldIndex.map((row) => row.name).sort(), ['code_fulltext_idx', 'document_fulltext_idx']);
  const scope = await db.run(`MATCH (n:Resource {user_id:$u,repo_name:$r}) RETURN collect(DISTINCT n.document_scope) AS scopes`, { u: user, r: project });
  assert.equal(scope[0].scopes.length, 1);

  await fs.writeFile(path.join(root, 'a.md'), '# First\nchanged phrase');
  await indexRepository(db, tenant, project, root);
  assert.equal((await runTool(ctx, 'search_documents', { project, query: '日本語 alpha beta' })).results.some((hit) => hit.file === 'a.md'), false);
  await fs.rm(path.join(root, 'b.md'));
  await indexRepository(db, tenant, project, root);
  assert.equal((await runTool(ctx, 'search_documents', { project, query: '日本語 alpha beta' })).results.some((hit) => hit.file === 'b.md'), false);

  const otherUser = `document-search-${crypto.randomUUID()}`;
  const otherProject = `documents-${crypto.randomUUID()}`;
  const otherTenant = { user_id: otherUser, repo_name: otherProject };
  const otherRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'document-search-tenant-'));
  try {
    for (let i = 0; i < 30; i++) await fs.writeFile(path.join(otherRoot, `doc-${i}.md`), `# Match ${i}\nshared term`);
    await indexRepository(db, otherTenant, otherProject, otherRoot);
    const scoped = await runTool(ctx, 'search_documents', { project, query: 'shared term', limit: 5 });
    assert.deepEqual(scoped.results.map((hit) => hit.file), ['scope-0.md', 'scope-1.md', 'scope-2.md', 'scope-3.md', 'scope-4.md']);
    assert.equal(scoped.has_more, true);
    assert.equal(scoped.results.some((hit) => hit.file.startsWith('doc-')), false);
  } finally {
    await db.purgeProject(otherTenant).catch(() => {});
    await fs.rm(otherRoot, { recursive: true, force: true });
  }
  t.diagnostic(`indexed ${fixtureTimings.length} fixtures in ${elapsedMs.toFixed(1)} ms (${fixtureTimings.join(', ')}); structured result ${Buffer.byteLength(JSON.stringify(result))} bytes`);
});
