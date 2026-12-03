import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extractPdf } from '../../src/pdf-extract.js';
import { imageOnlyPdf, japaneseCidPdf, repeatedTextPdf, textPdf } from '../helpers/pdf-fixture.js';

if (process.env.SYNAPTREE_TEST_DISABLE_GETBUILTIN === '1') delete process.getBuiltinModule;

test('extractPdf reads raw bytes in page order with local legacy PDF.js', async () => {
  const result = await extractPdf(textPdf(['first page', 'second page']));
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.pages.map(({ page, text }) => [page, text]), [[1, 'first page'], [2, 'second page']]);
  assert.equal(result.totalCodePoints, 21);
  if (process.env.SYNAPTREE_TEST_DISABLE_GETBUILTIN === '1') assert.equal(typeof process.getBuiltinModule, 'undefined');
});

test('extractPdf bounds bytes, pages, and Unicode text and classifies malformed input', async () => {
  const valid = textPdf(['small text']);
  assert.deepEqual(await extractPdf(valid, { maxBytes: valid.length - 1 }), { status: 'skipped', reason: 'oversize' });
  assert.deepEqual(await extractPdf(textPdf(['one', 'two']), { maxPages: 1 }), { status: 'skipped', reason: 'too_many_pages' });
  assert.deepEqual(await extractPdf(textPdf(['long text']), { maxCodePoints: 4 }), { status: 'skipped', reason: 'too_much_text' });
  assert.deepEqual(await extractPdf(Buffer.from('not a PDF')), { status: 'skipped', reason: 'invalid_pdf' });
  assert.deepEqual(await extractPdf(imageOnlyPdf()), { status: 'skipped', reason: 'no_text' });
});

test('extractPdf rejects both AES-128 password states without prompting', async () => {
  const emptyPassword = readFileSync(new URL('../fixtures/documents/empty-password-aes128.pdf', import.meta.url));
  const passwordRequired = readFileSync(new URL('../fixtures/documents/password-required-aes128.pdf', import.meta.url));
  assert.deepEqual(await extractPdf(emptyPassword), { status: 'skipped', reason: 'encrypted' });
  assert.deepEqual(await extractPdf(passwordRequired), { status: 'skipped', reason: 'encrypted' });
});

test('invalid, encrypted, oversized, and native-text extraction works without Skia', () => {
  const script = `
    const Module = require('node:module');
    const load = Module._load;
    Module._load = function (request, ...args) {
      if (request === '@napi-rs/canvas') throw new Error('Skia must not be loaded by native extraction');
      return load.call(this, request, ...args);
    };
    Promise.all([import('./src/pdf-extract.js'), import('./tests/helpers/pdf-fixture.js')]).then(async ([extract, fixture]) => {
      const emptyPassword = require('node:fs').readFileSync('./tests/fixtures/documents/empty-password-aes128.pdf');
      const invalid = await extract.extractPdf(Buffer.from('not a PDF'));
      const encrypted = await extract.extractPdf(emptyPassword);
      const oversized = await extract.extractPdf(fixture.textPdf(['large']), { maxBytes: 1 });
      const nativeText = await extract.extractPdf(fixture.textPdf(['native text']));
      if (invalid.reason !== 'invalid_pdf' || encrypted.reason !== 'encrypted' || oversized.reason !== 'oversize'
        || nativeText.status !== 'ok' || nativeText.pages[0].text !== 'native text') process.exitCode = 1;
    }).catch((error) => { console.error(error); process.exitCode = 1; });
  `;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr || child.stdout);
});

test('extractPdf decodes Japanese CID text through the bundled CMap and standard font readers', async () => {
  const result = await extractPdf(japaneseCidPdf());
  assert.equal(result.status, 'ok');
  assert.equal(result.pages[0].text, '中文');
});

test('extractPdf accepts exact byte, page, and text limits and skips the next value', async () => {
  const small = textPdf(['limit']);
  const exactByte = Buffer.concat([small, Buffer.alloc(1_000_000 - small.length, 32)]);
  assert.equal(exactByte.length, 1_000_000);
  assert.equal((await extractPdf(exactByte)).status, 'ok');
  assert.deepEqual(await extractPdf(Buffer.concat([exactByte, Buffer.from(' ')])), { status: 'skipped', reason: 'oversize' });

  const hundredPages = await extractPdf(textPdf(Array.from({ length: 100 }, (_, i) => `page${i + 1}`)));
  assert.equal(hundredPages.status, 'ok');
  assert.equal(hundredPages.pages.length, 100);
  assert.deepEqual(await extractPdf(textPdf(Array.from({ length: 101 }, (_, i) => `page${i + 1}`))),
    { status: 'skipped', reason: 'too_many_pages' });

  const exactText = await extractPdf(repeatedTextPdf(250_000));
  assert.equal(exactText.status, 'ok');
  assert.equal(exactText.totalCodePoints, 250_000);
  assert.deepEqual(await extractPdf(repeatedTextPdf(250_001)), { status: 'skipped', reason: 'too_much_text' });
});

