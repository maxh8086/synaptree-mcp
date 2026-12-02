import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { documentResourceRoot, indexRepository, walk } from '../../src/indexer.js';
import { IMAGE_EXTRACTION_VERSION, IMAGE_LIMITS, resolveOcrPackages } from '../../src/image-ocr.js';
import { documentScope } from '../../src/document.js';

// In-memory stand-in for Db that keeps File nodes so image records can be inspected between runs.
function fakeDb() {
  const files = new Map();
  const fileNode = (rel) => files.get(rel)?.nodes.find((n) => n.label === 'File');
  return {
    files,
    fileNode,
    async fileHashes() { return new Map([...files].map(([p, v]) => [p, v.hash])); },
    async documentVersions() {
      return new Map([...files].flatMap(([p]) => (fileNode(p)?.document_extraction_version ? [[p, fileNode(p).document_extraction_version]] : [])));
    },
    async imageVersions() {
      return new Map([...files].flatMap(([p]) => (fileNode(p)?.language === 'image'
        ? [[p, fileNode(p).image_extraction_version ?? null]] : [])));
    },
    async staleRefs() { return new Set(); },
    async replaceFile(t, rel, nodes) { files.set(rel, { hash: nodes.find((n) => n.label === 'File').sha256, nodes }); },
    async deleteFile(t, rel) { files.delete(rel); },
    async relink() { return null; },
  };
}

const T = { user_id: 'u', repo_name: 'proj' };
const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-index-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const put = (root, rel, body) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); };

function png(width = 40, height = 20, extra = '') {
  const bytes = Buffer.alloc(33 + Buffer.byteLength(extra));
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8); bytes.write('IHDR', 12, 'latin1');
  bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(height, 20); bytes[24] = 8; bytes[25] = 2;
  bytes.write(extra, 33, 'latin1');
  return bytes;
}

// Records every recognition call; `answer(bytes)` returns the recogniser result or throws.
function ocr(answer = () => ({ text: 'Invoice total 4821', confidence: 92 }), limits = {}) {
  const state = { starts: 0, terminated: 0, calls: 0 };
  return {
    state,
    options: {
      limits,
      start: async () => {
        state.starts++;
        return {
          recognise: async (bytes) => { state.calls++; return answer(bytes); },
          terminate: async () => { state.terminated++; },
        };
      },
    },
  };
}

const explicit = (ocrOptions) => ({ imageOcr: true, recogniseImages: true, ocr: ocrOptions });
const implicit = () => ({ imageOcr: true });

test('walk yields images only when asked and drops named ignores', async (t) => {
  const root = tmp(t);
  put(root, 'shot.png', png());
  put(root, 'photo.JPEG', 'x');
  put(root, 'node_modules/skip.png', png());
  const plain = [], withImages = [];
  for await (const f of walk(root, undefined, undefined, { includePdf: true })) plain.push(path.basename(f));
  for await (const f of walk(root, undefined, undefined, { includePdf: true, includeImages: true })) withImages.push(path.basename(f));
  assert.deepEqual(plain, []);
  assert.deepEqual(withImages.sort(), ['photo.JPEG', 'shot.png']);
  const ignored = [];
  for await (const f of walk(root, ['photo.JPEG', 'node_modules'], undefined, { includeImages: true })) ignored.push(path.basename(f));
  assert.deepEqual(ignored, ['shot.png']);
});

test('an explicit run recognises images into one image-only Resource with no line or page', async (t) => {
  const root = tmp(t), db = fakeDb();
  put(root, 'diagram.png', png(40, 20));
  const { state, options } = ocr();
  const stats = await indexRepository(db, T, 'proj', root, explicit(options));
  assert.equal(stats.images_indexed, 1);
  assert.equal(stats.failed, 0);
  assert.equal(state.calls, 1);
  const file = db.fileNode('diagram.png');
  assert.equal(file.document_status, 'indexed');
  assert.equal(file.document_only, true);
  assert.equal(file.image_extraction_version, IMAGE_EXTRACTION_VERSION);
  assert.equal(file.language, 'image');
  const resources = db.files.get('diagram.png').nodes.filter((n) => n.label === 'Resource');
  assert.equal(resources.length, 1);
  const [resource] = resources;
  assert.equal(resource.document_format, 'image');
  assert.equal(resource.document_content, 'Invoice total 4821');
  assert.equal(resource.qualified_name, `${documentResourceRoot('proj', 'diagram.png', 'image')}.image text`);
  assert.equal(resource.document_scope, documentScope(T.user_id, 'proj'));
  assert.equal(resource.start_line, undefined);
  assert.equal(resource.page, undefined);
});

test('implicit refreshes never start recognition, mark new images pending and keep unchanged records', async (t) => {
  const root = tmp(t), db = fakeDb();
  put(root, 'a.png', png(40, 20, 'alpha'));
  const first = ocr();
  await indexRepository(db, T, 'proj', root, explicit(first.options));
  assert.equal(db.fileNode('a.png').image_extraction_version, 1);
  put(root, 'b.png', png(30, 30, 'beta'));
  const implicitRun = ocr();
  const stats = await indexRepository(db, T, 'proj', root, { ...implicit(), ocr: implicitRun.options });
  assert.equal(implicitRun.state.starts, 0);
  assert.equal(implicitRun.state.calls, 0);
  assert.equal(stats.skipped, 1, 'unchanged indexed image is kept');
  assert.equal(db.fileNode('a.png').document_status, 'indexed');
  assert.equal(db.fileNode('b.png').document_status, 'skipped');
  assert.equal(db.fileNode('b.png').document_skip_reason, 'implicit_refresh');
  assert.equal(db.fileNode('b.png').image_extraction_version, undefined);
  assert.equal(db.files.get('b.png').nodes.filter((n) => n.label === 'Resource').length, 0);
  assert.equal(stats.images_skipped_by_reason.implicit_refresh, 1);
});

test('a changed image loses its old text on an implicit refresh and is recognised on the next explicit run', async (t) => {
  const root = tmp(t), db = fakeDb();
  put(root, 'shot.png', png(40, 20, 'v1'));
  await indexRepository(db, T, 'proj', root, explicit(ocr().options));
  assert.equal(db.files.get('shot.png').nodes.filter((n) => n.label === 'Resource').length, 1);
  put(root, 'shot.png', png(40, 20, 'v2'));
  await indexRepository(db, T, 'proj', root, implicit());
  assert.equal(db.files.get('shot.png').nodes.filter((n) => n.label === 'Resource').length, 0, 'old text removed');
  const retry = ocr(() => ({ text: 'Retry text', confidence: 80 }));
  const stats = await indexRepository(db, T, 'proj', root, explicit(retry.options));
  assert.equal(stats.images_indexed, 1);
  assert.equal(db.files.get('shot.png').nodes.find((n) => n.label === 'Resource').document_content, 'Retry text');
});

test('explicit reruns skip unchanged recognised images and recognise pending ones', async (t) => {
  const root = tmp(t), db = fakeDb();
  put(root, 'ok.png', png(40, 20, 'ok'));
  const run = ocr();
  await indexRepository(db, T, 'proj', root, explicit(run.options));
  const again = await indexRepository(db, T, 'proj', root, explicit(run.options));
  assert.equal(run.state.calls, 1);
  assert.equal(again.skipped, 1);
  put(root, 'later.png', png(40, 20, 'later'));
  await indexRepository(db, T, 'proj', root, implicit());
  const retry = ocr();
  await indexRepository(db, T, 'proj', root, explicit(retry.options));
  assert.equal(retry.state.calls, 1, 'only the pending image is retried');
  assert.equal(db.fileNode('later.png').document_status, 'indexed');
});

test('off removes image records on refresh, including an image-only root, and search never sees them', async (t) => {
  const root = tmp(t), db = fakeDb();
  put(root, 'only.png', png());
  await indexRepository(db, T, 'proj', root, explicit(ocr().options));
  assert.ok(db.fileNode('only.png'));
  const stats = await indexRepository(db, T, 'proj', root, {});
  assert.equal(db.fileNode('only.png'), undefined, 'the next refresh with the switch off deletes it');
  assert.equal(stats.removed, 1);
  assert.equal(stats.images_indexed ?? 0, 0);
});

test('invalid and too large images are versioned skips that never reach recognition', async (t) => {
  const root = tmp(t), db = fakeDb();
  put(root, 'bad.png', Buffer.from('not really'));
  put(root, 'huge-pixels.png', png(5000, 4001));
  put(root, 'big.png', Buffer.concat([png(), Buffer.alloc(IMAGE_LIMITS.maxBytes)]));
  const run = ocr();
  const stats = await indexRepository(db, T, 'proj', root, explicit(run.options));
  assert.equal(run.state.calls, 0);
  assert.equal(run.state.starts, 0);
  assert.deepEqual(stats.images_skipped_by_reason, { invalid_image: 1, too_many_pixels: 1, oversize: 1 });
  for (const rel of ['bad.png', 'huge-pixels.png', 'big.png']) {
    const file = db.fileNode(rel);
    assert.equal(file.document_status, 'skipped');
    assert.equal(file.image_extraction_version, IMAGE_EXTRACTION_VERSION);
  }
  assert.match(db.fileNode('big.png').sha256, /^oversize:/);
});

test('blank and low confidence images are indexed without text', async (t) => {
  const root = tmp(t), db = fakeDb();
  put(root, 'blank.png', png(40, 20, 'blank'));
  const run = ocr(() => ({ text: 'QR', confidence: 26 }));
  const stats = await indexRepository(db, T, 'proj', root, explicit(run.options));
  assert.equal(db.fileNode('blank.png').document_status, 'indexed');
  assert.equal(db.fileNode('blank.png').image_extraction_version, 1);
  assert.equal(db.files.get('blank.png').nodes.filter((n) => n.label === 'Resource').length, 0);
  assert.equal(stats.failed, 0);
});

test('the per-run attempt cap leaves the rest pending in sorted order', async (t) => {
  const root = tmp(t), db = fakeDb();
  for (let i = 0; i < IMAGE_LIMITS.maxAttempts + 1; i++) put(root, `s/${String(i).padStart(3, '0')}.png`, png(10, 10, `n${i}`));
  const run = ocr();
  const stats = await indexRepository(db, T, 'proj', root, explicit(run.options));
  assert.equal(run.state.calls, IMAGE_LIMITS.maxAttempts);
  assert.equal(stats.images_skipped_by_reason.over_cap, 1);
  assert.equal(db.fileNode('s/200.png').document_skip_reason, 'over_cap');
  assert.equal(db.fileNode('s/199.png').document_status, 'indexed');
});

test('timeouts and crashes are pending, terminate the worker, and do not fail the build', async (t) => {
  const root = tmp(t), db = fakeDb();
  put(root, 'slow.png', png(40, 20, 'slow'));
  put(root, 'crash.png', png(40, 20, 'crash'));
  const run = ocr((bytes) => {
    if (bytes.includes('slow')) return new Promise(() => {});
    throw new Error('corrupt');
  }, { imageTimeoutMs: 20, initTimeoutMs: 1000 });
  const stats = await indexRepository(db, T, 'proj', root, explicit(run.options));
  assert.equal(stats.failed, 0);
  assert.equal(db.fileNode('slow.png').document_skip_reason, 'timeout');
  assert.equal(db.fileNode('crash.png').document_skip_reason, 'recogniser_error');
  assert.ok(run.state.terminated >= 2);
  assert.equal(run.state.starts, 2, 'each failure starts a fresh worker for the next image');
});

test('force never replaces good text with a pending state', async (t) => {
  const root = tmp(t), db = fakeDb();
  put(root, 'good.png', png(40, 20, 'good'));
  await indexRepository(db, T, 'proj', root, explicit(ocr(() => ({ text: 'Keep me', confidence: 95 })).options));
  const failing = ocr(() => { throw new Error('boom'); });
  const stats = await indexRepository(db, T, 'proj', root, { ...explicit(failing.options), force: true });
  assert.equal(stats.failed, 0);
  assert.equal(db.fileNode('good.png').document_status, 'indexed');
  assert.equal(db.files.get('good.png').nodes.find((n) => n.label === 'Resource').document_content, 'Keep me');
});

test('a missing package set is reported by index_repository and kept text survives', async (t) => {
  const root = tmp(t), db = fakeDb();
  put(root, 'x.png', png(40, 20, 'x'));
  const resolved = resolveOcrPackages();
  const stats = await indexRepository(db, T, 'proj', root, { imageOcr: true, recogniseImages: true });
  if (resolved.ok) assert.equal(stats.ocr_unavailable, undefined);
  else {
    assert.ok(stats.ocr_unavailable?.missing?.length > 0);
    assert.equal(db.fileNode('x.png').document_skip_reason, 'ocr_unavailable');
  }
});
