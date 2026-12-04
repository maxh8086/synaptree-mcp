import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { indexRepository } from '../../src/indexer.js';
import { loadConfig } from '../../src/config.js';
import { documentTokenDigests } from '../../src/document.js';
import { textPdf } from '../helpers/pdf-fixture.js';

const T = { user_id: 'u', repo_name: 'proj' };

function fixture(t, names = ['a.pdf']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-ocr-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of names) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    const marker = name.includes('bad') ? 'bad-native' : name.includes('mixed') ? 'mixed'
      : name.includes('cached') ? 'cached' : name.includes('change-two') ? 'change-two' : 'scanned';
    fs.writeFileSync(path.join(root, name), textPdf([marker]));
  }
  const files = new Map();
  const builds = new Map();
  const key = (tenant, rel) => `${tenant.user_id}/${tenant.repo_name}/${rel}`;
  const pdfPages = async (tenant, rel, hash) => files.get(key(tenant, rel))?.hash === hash
    ? files.get(key(tenant, rel)).pages : [];
  const db = {
    files, pdfState: async (tenant) => new Map([...files].flatMap(([scoped, value]) => {
      const prefix = `${tenant.user_id}/${tenant.repo_name}/`;
      return scoped.startsWith(prefix) ? [[scoped.slice(prefix.length), value.nodes.find((node) => node.label === 'File')]] : [];
    })), pdfPages,
    fileHashes: async (tenant) => new Map([...files].flatMap(([scoped, x]) => scoped.startsWith(`${tenant.user_id}/${tenant.repo_name}/`) ? [[scoped.slice(`${tenant.user_id}/${tenant.repo_name}/`.length), x.hash]] : [])),
    documentVersions: async (tenant) => new Map([...files].flatMap(([scoped, value]) => {
      const rel = scoped.slice(`${tenant.user_id}/${tenant.repo_name}/`.length);
      if (!scoped.startsWith(`${tenant.user_id}/${tenant.repo_name}/`)) return [];
      const version = value.nodes.find((node) => node.label === 'File')?.document_extraction_version;
      return version ? [[rel, version]] : [];
    })),
    staleRefs: async () => new Set(),
    replaceFile: async (tenant, rel, nodes) => {
      const file = nodes.find((n) => n.label === 'File');
      files.set(key(tenant, rel), { hash: file.sha256, nodes, pages: nodes.filter((n) => Number.isSafeInteger(n.page)) });
    },
    deleteFile: async (tenant, rel) => files.delete(key(tenant, rel)),
    nameIndex: async () => [],
    relink: async () => null,
    indexWriteRevision: async (tenant) => builds.get(`${tenant.user_id}/${tenant.repo_name}`)?.revision ?? 0,
    beginIndexBuild: async (tenant, { expectedRevision } = {}) => {
      const id = `${tenant.user_id}/${tenant.repo_name}`;
      const current = builds.get(id) ?? { revision: 0, ready: true };
      if (expectedRevision !== undefined && expectedRevision !== current.revision) return null;
      const token = { id, revision: current.revision + 1 };
      builds.set(id, { ...current, ready: false, token });
      return token;
    },
    finishIndexBuild: async (_tenant, token) => builds.set(token.id, { revision: token.revision, ready: true }),
    failIndexBuild: async (_tenant, token) => builds.set(token.id, { revision: token.revision, ready: false }),
  };
  return { root, db, builds, key };
}

function fakeChildren(scripts) {
  let activeOcr = 0, maxOcr = 0;
  const launchChild = (mode) => {
    class Child extends EventEmitter {
      pid = 99;
      mode = mode;
      killed = false;
      bytes;
      script;
      send(frame) {
        if (frame.type === 'start') {
          this.bytes = frame.bytes;
          const marker = ['bad-native', 'scanned', 'mixed', 'change-one', 'change-two', 'cached']
            .find((value) => this.bytes.toString().includes(value));
          this.script = scripts[marker] ?? scripts.default ?? {};
          if (mode === 'native') this.script.native?.(this);
          else {
            activeOcr++;
            maxOcr = Math.max(maxOcr, activeOcr);
            queueMicrotask(() => this.emit('message', { type: 'ready' }));
          }
        } else if (frame.type === 'page') {
          this.script.page?.(this, frame.number);
        } else if (frame.type === 'finish') {
          this.emit('message', { type: 'done' });
          this.exit();
        }
      }
      exit() {
        if (this.exited) return;
        this.exited = true;
        if (mode === 'ocr' && this.bytes) activeOcr--;
        this.emit('exit', 0, null);
      }
      kill() { this.killed = true; queueMicrotask(() => this.exit()); return true; }
    }
    const child = new Child();
    queueMicrotask(() => {
      child.emit('spawn');
      child.emit('message', { type: 'hello', version: 1, mode });
    });
    return child;
  };
  return { launchChild, sampleRss: async () => 1024, get maxOcr() { return maxOcr; } };
}

const nativeOk = (pages) => (child) => queueMicrotask(() => {
  child.emit('message', { type: 'native', pages });
  child.emit('message', { type: 'done' });
  child.exit();
});
const nativeLost = (child) => queueMicrotask(() => {
  child.emit('error', new Error('fake worker lost'));
});
const scannedPage = (text = 'scanned page words') => (child, number) => queueMicrotask(() => {
  child.emit('message', { type: 'result', number, outcome: 'indexed', text, tokenText: text, truncated: false });
});
const noHitPage = (child, number) => queueMicrotask(() => child.emit('message', { type: 'result', number, outcome: 'no_hit' }));

test('PDF OCR config is independently opt-in and uses image OCR boolean syntax', () => {
  for (const value of ['', '0', 'false', 'no', 'off']) {
    assert.equal(loadConfig({ SYNAPTREE_PDF_OCR: value }).pdfOcr, false);
  }
  for (const value of ['1', 'true', 'yes', 'on', 'ON']) {
    assert.equal(loadConfig({ SYNAPTREE_PDF_OCR: value }).pdfOcr, true);
  }
  assert.equal(loadConfig({ SYNAPTREE_IMAGE_OCR: 'yes' }).pdfOcr, false);
});

test('implicit PDF indexing leaves OCR unattempted and unchanged scans are no-ops', async (t) => {
  const { root, db } = fixture(t);
  const workers = fakeChildren({ default: { native: nativeOk([{ page: 1, text: 'native searchable words' }]) } });
  const first = await indexRepository(db, T, 'proj', root, { pdfOcr: true, pdfOcrDeps: workers });
  assert.equal(first.pdf_ocr.attempted_pages, 0);
  assert.equal(first.pdf_ocr_unavailable, undefined);
  assert.equal(db.files.size, 1);
  const second = await indexRepository(db, T, 'proj', root, { pdfOcr: true, pdfOcrDeps: workers });
  assert.equal(second.indexed, 0);
  assert.equal(second.indexed, 0);
});

test('a cold OCR failure does not block the later mixed-native PDF', async (t) => {
  const { root, db, key } = fixture(t, ['01-scanned.pdf', '02-mixed.pdf']);
  const work = fakeChildren({
    scanned: { native: nativeOk([{ page: 1, text: '...' }]), page: nativeLost },
    mixed: { native: nativeOk([{ page: 1, text: 'mixed has searchable words' }, { page: 2, text: '' }]), page: noHitPage },
  });
  const first = await indexRepository(db, T, 'proj', root, { pdfOcr: true, recognisePdfs: true, pdfOcrDeps: work });
  assert.ok(first.files >= 2);
  assert.equal(db.files.get(key(T, '02-mixed.pdf')).nodes.find((n) => n.label === 'File').pdf_native_pending, false);
  const mixedPages = db.files.get(key(T, '02-mixed.pdf')).pages;
  assert.ok(mixedPages.some((page) => page.document_content === 'mixed has searchable words'));
  assert.ok(mixedPages.some((page) => page.document_content === ''));
});

test('changed PDF hashes discard stale pages and a pending native retry can still OCR', async (t) => {
  const { root, db, key } = fixture(t, ['a.pdf']);
  const first = fakeChildren({ scanned: { native: nativeOk([{ page: 1, text: '...' }]), page: scannedPage('old scanned text') } });
  await indexRepository(db, T, 'proj', root, { pdfOcr: true, recognisePdfs: true, pdfOcrDeps: first });
  const retained = fakeChildren({ scanned: { native: nativeLost, page: nativeLost } });
  await indexRepository(db, T, 'proj', root, { pdfOcr: true, recognisePdfs: true, force: true, pdfOcrDeps: retained });
  const sameHash = db.files.get(key(T, 'a.pdf'));
  const cached = await db.pdfPages(T, 'a.pdf', sameHash.hash);
  assert.ok(cached.some((page) => page.document_content === 'old scanned text'));

  const retry = fakeChildren({ scanned: { native: nativeLost, page: scannedPage('retried page text') } });
  const retried = await indexRepository(db, T, 'proj', root, { pdfOcr: true, recognisePdfs: true, force: true, pdfOcrDeps: retry });
  const retriedStored = db.files.get(key(T, 'a.pdf'));
  const retriedFile = retriedStored.nodes.find((node) => node.label === 'File');
  assert.equal(retried.pdf_ocr.recognized_pages, 1);
  assert.equal(retriedFile.pdf_native_pending, true);
  assert.equal(retriedFile.pdf_ocr_partial, true);
  assert.ok(retriedStored.pages.some((page) => page.document_ocr === true && page.document_content === 'retried page text'));

  fs.writeFileSync(path.join(root, 'a.pdf'), textPdf(['change-two']));
  const changed = fakeChildren({ 'change-two': { native: nativeLost } });
  await indexRepository(db, T, 'proj', root, { pdfOcr: true, recognisePdfs: true, pdfOcrDeps: changed });
  assert.equal(db.files.get(key(T, 'a.pdf')).pages.some((page) => page.document_ocr === true), false);
});

test('OCR success is isolated across projects and leaves graph readiness live during staging', async (t) => {
  const one = fixture(t, ['a.pdf']), two = fixture(t, ['a.pdf']);
  const work = fakeChildren({ scanned: { native: nativeOk([{ page: 1, text: '...' }]), page: scannedPage() } });
  const oldLaunch = work.launchChild;
  work.launchChild = (mode) => {
    const child = oldLaunch(mode);
    const state = one.builds.get('u/proj');
    assert.equal(state?.ready ?? true, true);
    return child;
  };
  const t1 = T, t2 = { user_id: 'u', repo_name: 'other' };
  await Promise.all([
    indexRepository(one.db, t1, 'proj', one.root, { pdfOcr: true, recognisePdfs: true, pdfOcrDeps: work }),
    indexRepository(two.db, t2, 'other', two.root, { pdfOcr: true, recognisePdfs: true, pdfOcrDeps: work }),
  ]);
  assert.equal(work.maxOcr, 1);
});

test('page admission obeys the 200-page run budget and deletes removed PDF state', async (t) => {
  const names = ['01.pdf', '02.pdf', '03.pdf'];
  const { root, db, key } = fixture(t, names);
  const pages = Array.from({ length: 100 }, (_, index) => ({ page: index + 1, text: '...' }));
  const work = fakeChildren({ scanned: { native: nativeOk(pages), page: scannedPage() } });
  const indexed = await indexRepository(db, T, 'proj', root, { pdfOcr: true, recognisePdfs: true, pdfOcrDeps: work });
  assert.equal(indexed.pdf_ocr.attempted_pages, 200);
  assert.equal(indexed.pdf_ocr.pending_pages, 100);
  fs.unlinkSync(path.join(root, names[2]));
  await indexRepository(db, T, 'proj', root, { pdfOcr: true, pdfOcrDeps: work });
  assert.equal(db.files.has(key(T, names[2])), false);
});

test('disk changes and revision conflicts discard staged PDF data without committing', async (t) => {
  const disk = fixture(t);
  const untouched = fakeChildren({ scanned: { native: (child) => {
    fs.writeFileSync(path.join(disk.root, 'a.pdf'), textPdf(['change-two']));
    nativeOk([{ page: 1, text: '...' }])(child);
  }, page: scannedPage() } });
  await indexRepository(disk.db, T, 'proj', disk.root, { pdfOcr: true, recognisePdfs: true, pdfOcrDeps: untouched });
  assert.equal(disk.db.files.has(disk.key(T, 'a.pdf')), false);

  const conflicted = fixture(t);
  const work = fakeChildren({ scanned: { native: (child) => {
    conflicted.builds.set('u/proj', { revision: 1, ready: true });
    nativeOk([{ page: 1, text: '...' }])(child);
  }, page: scannedPage() } });
  const writes = [];
  const replace = conflicted.db.replaceFile;
  conflicted.db.replaceFile = async (...args) => { writes.push(args[1]); return replace(...args); };
  await assert.rejects(indexRepository(conflicted.db, T, 'proj', conflicted.root,
    { pdfOcr: true, recognisePdfs: true, pdfOcrDeps: work }), { code: 'index_conflict' });
  assert.deepEqual(writes, []);
});

test('runtime unavailability is reported without a graph failure and disabled refresh purges OCR', async (t) => {
  const { root, db, key } = fixture(t);
  const unavailable = fakeChildren({ scanned: {
    native: nativeOk([{ page: 1, text: '...' }]),
    page: (child) => queueMicrotask(() => { child.emit('message', { type: 'done', reason: 'runtime_unavailable' }); child.exit(); }),
  } });
  unavailable.missing = ['tesseract'];
  const pending = await indexRepository(db, T, 'proj', root, { pdfOcr: true, recognisePdfs: true, pdfOcrDeps: unavailable });
  assert.equal(pending.pdf_ocr_unavailable?.missing?.[0], 'tesseract');

  const success = fakeChildren({ scanned: { native: nativeOk([{ page: 1, text: '...' }]), page: scannedPage() } });
  await indexRepository(db, T, 'proj', root, { pdfOcr: true, recognisePdfs: true, pdfOcrDeps: success });
  assert.ok(db.files.get(key(T, 'a.pdf')).pages.some((page) => page.document_ocr === true));
  await indexRepository(db, T, 'proj', root, { pdfOcr: false, pdfOcrDeps: success });
  assert.equal(db.files.get(key(T, 'a.pdf')).pages.some((page) => page.document_ocr === true), false);
});

test('force retries pending OCR and cached PDF rows retain OCR markers and exact digests', async (t) => {
  const { root, db, key } = fixture(t);
  const pending = fakeChildren({ scanned: { native: nativeOk([{ page: 1, text: '...' }]), page: nativeLost } });
  await indexRepository(db, T, 'proj', root, { pdfOcr: true, recognisePdfs: true, pdfOcrDeps: pending });
  const retry = fakeChildren({ scanned: { native: nativeOk([{ page: 1, text: '...' }]), page: scannedPage('digest check phrase') } });
  await indexRepository(db, T, 'proj', root, { pdfOcr: true, recognisePdfs: true, pdfOcrDeps: retry });
  const stored = db.files.get(key(T, 'a.pdf'));
  const file = stored.nodes.find((node) => node.label === 'File');
  const page = stored.pages.find((node) => node.document_ocr === true);
  assert.ok(file.pdf_ocr_pages);
  assert.equal(page.document_ocr_revision, file.pdf_ocr_revision);
  assert.equal(page.document_terms, documentTokenDigests('digest check phrase').join(' '));
  assert.equal((await db.pdfPages(T, 'a.pdf', stored.hash))[0]?.document_ocr, true);
  const rebuilt = fakeChildren({ scanned: { native: nativeOk([{ page: 1, text: '...' }]), page: nativeLost } });
  await indexRepository(db, T, 'proj', root, { pdfOcr: true, recognisePdfs: true, force: true, pdfOcrDeps: rebuilt });
  const cachedRows = await db.pdfPages(T, 'a.pdf', stored.hash);
  const cachedPage = cachedRows.find((row) => row.document_ocr === true);
  assert.equal(cachedPage.document_terms, documentTokenDigests('digest check phrase').join(' '));
  assert.equal(cachedPage.document_content, 'digest check phrase');
  assert.equal(cachedPage.document_ocr, true);
});

