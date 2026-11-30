import test from 'node:test';
import assert from 'node:assert/strict';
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

