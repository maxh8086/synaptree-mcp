import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Db } from '../../src/db.js';
import { indexRepository } from '../../src/indexer.js';
import { IMAGE_EXTRACTION_VERSION } from '../../src/image-ocr.js';
import { runTool } from '../../src/mcp.js';

const uri = process.env.SYNAPTREE_TEST_NEO4J_URI;
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'images');

// Recogniser stand-in: the integration test checks storage, search and lifecycle, not OCR quality (unit tests do that).
// The blank fixture is 374 bytes and gets no text; the screenshot fixture is about 14 KB and gets the stand-in text.
const ocr = { start: async () => ({ recognise: async (bytes) => ({
  text: bytes.length > 1000 ? 'Connection refused by database server' : '', confidence: 90 }) }) };

test('Neo4j image OCR is indexed explicitly, searched only when enabled, and removed when switched off', { skip: !uri }, async (t) => {
  const db = new Db({ db: { uri, username: process.env.SYNAPTREE_TEST_NEO4J_USERNAME || '',
    password: process.env.SYNAPTREE_TEST_NEO4J_PASSWORD || '', database: process.env.SYNAPTREE_TEST_NEO4J_DATABASE || 'neo4j' } });
  const user = `image-ocr-${crypto.randomUUID()}`;
  const project = `images-${crypto.randomUUID()}`;
  const tenant = { user_id: user, repo_name: project };
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'image-ocr-integration-'));
  t.after(async () => {
    await db.purgeProject(tenant).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
    await db.close();
  });
  await db.init();
  await fs.copyFile(path.join(fixture, 'text-light.png'), path.join(root, 'screenshot.png'));
  await fs.copyFile(path.join(fixture, 'blank.png'), path.join(root, 'blank.png'));

  // Implicit refresh with the switch on: nothing is recognised, new images are pending.
  await indexRepository(db, tenant, project, root, { imageOcr: true, ocr });
  const pending = await db.run(`MATCH (f:File {user_id:$u, repo_name:$r, file_path:'screenshot.png'}) RETURN f.document_status AS status,
    f.document_skip_reason AS reason, f.image_extraction_version AS version`, { u: user, r: project });
  assert.deepEqual(pending[0], { status: 'skipped', reason: 'implicit_refresh', version: null });

  // Explicit run: recognised into one image-only Resource with no line or page.
  const stats = await indexRepository(db, tenant, project, root, { imageOcr: true, recogniseImages: true, ocr });
  assert.equal(stats.failed, 0);
  assert.equal(stats.images_indexed, 1);
  const resources = await db.run(`MATCH (n:Resource {user_id:$u, repo_name:$r, document_format:'image'}) RETURN n.file_path AS file,
    n.document_only AS only, n.start_line AS line, n.page AS page, n.document_scope AS scope`, { u: user, r: project });
  assert.equal(resources.length, 1);
  assert.equal(resources[0].file, 'screenshot.png');
  assert.equal(resources[0].only, true);
  assert.equal(resources[0].line, null);
  assert.equal(resources[0].page, null);
  const versions = await db.imageVersions(tenant);
  assert.equal(versions.get('screenshot.png'), IMAGE_EXTRACTION_VERSION);
  assert.equal(versions.get('blank.png'), IMAGE_EXTRACTION_VERSION);

  const ctx = { db, tenant: { user_id: user }, cfg: { imageOcr: true } };
  const found = await runTool(ctx, 'search_documents', { project, query: 'refused database' });
  assert.deepEqual(found.results.map((hit) => [hit.file, hit.ocr === true, 'line' in hit, 'page' in hit]), [['screenshot.png', true, false, false]]);

  // Switch off: image text is hidden at query time, before any refresh.
  const hidden = await runTool({ ...ctx, cfg: { imageOcr: false } }, 'search_documents', { project, query: 'refused database' });
  assert.deepEqual(hidden.results, []);

  // A refresh with the switch off deletes the image records, including the image-only blank file.
  await indexRepository(db, tenant, project, root, {});
  const left = await db.run(`MATCH (f:File {user_id:$u, repo_name:$r}) WHERE f.language = 'image' RETURN count(f) AS count`, { u: user, r: project });
  assert.equal(Number(left[0].count), 0);
});
