import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOcrSession, recogniseImage, resolveOcrPackages, startTesseract } from '../../src/image-ocr.js';

// Opt-in: runs real Tesseract only when SYNAPTREE_TEST_OCR_MODULES names a node_modules folder that holds the three
// pinned packages. Nothing is installed into the repository, and the worker runs fully offline.
const modulesDir = process.env.SYNAPTREE_TEST_OCR_MODULES;
const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'images');

test('real Tesseract recognises fixture text offline from the named node_modules folder', { skip: !modulesDir, timeout: 180_000 }, async () => {
  const resolved = resolveOcrPackages({ modulesDir });
  assert.equal(resolved.ok, true, `missing packages: ${resolved.missing.join(', ')}`);
  const session = createOcrSession({ start: () => startTesseract(resolved.paths) });
  try {
    const outcome = await recogniseImage(fs.readFileSync(path.join(fixture, 'text-light.png')), { session });
    assert.equal(outcome.status, 'indexed', JSON.stringify(outcome));
    assert.match(outcome.text, /Connection refused/i);
    assert.match(outcome.text, /Invoice total/i);
    const blank = await recogniseImage(fs.readFileSync(path.join(fixture, 'blank.png')), { session });
    assert.equal(blank.status, 'no_text', JSON.stringify(blank));
  } finally {
    await session.close();
  }
});
