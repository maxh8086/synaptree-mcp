import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractPdf } from '../../src/pdf-extract.js';
import { recognizePdfPage } from '../../src/pdf-ocr.js';
import { scannedPdf } from '../helpers/pdf-fixture.js';

const require = createRequire(import.meta.url);
async function contents(dir) {
  const rows = [];
  async function walk(base, rel = '') {
    for (const entry of await readdir(base, { withFileTypes: true })) {
      const name = path.join(rel, entry.name);
      rows.push(`${name}:${entry.isDirectory() ? 'dir' : 'file'}`);
      if (entry.isDirectory()) await walk(path.join(base, entry.name), name);
    }
  }
  await walk(dir);
  return rows.sort();
}
function packageVersion(name) {
  let file = require.resolve(`${name}/package.json`);
  return require(file).version;
}

test('offline PDF page OCR recognizes the embedded scan at physical page 2', async () => {
  if (process.platform === 'linux') assert.equal(Number(process.versions.node.split('.')[0]), 22, 'Linux qualification requires Node 22');
  assert.equal(packageVersion('pdfjs-dist'), '4.10.38');
  for (const [name, version] of [['tesseract.js', '7.0.0'], ['tesseract.js-core', '7.0.0'], ['@tesseract.js-data/eng', '1.0.0'], ['@napi-rs/canvas', '0.1.100']]) {
    assert.equal(packageVersion(name), version, `${name} version`);
  }
  const work = await mkdtemp(path.join(os.tmpdir(), 'pdf-ocr-work-'));
  const home = await mkdtemp(path.join(os.tmpdir(), 'pdf-ocr-home-'));
  const beforeWork = await contents(work), beforeHome = await contents(home);
  const oldCwd = process.cwd(), oldHome = process.env.HOME;
  let peak = process.memoryUsage().rss;
  const monitor = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20);
  try {
    process.chdir(work);
    process.env.HOME = home;
    for (const count of [2, 8]) {
      const pdf = await scannedPdf(count);
      const native = await extractPdf(pdf);
      assert.notEqual(native.status, 'ok', 'scan-only PDF must have no native text');
      const result = await recognizePdfPage(pdf, 2);
      assert.equal(result.status, 'indexed');
      assert.ok(result.pngBytes <= 5 * 1024 * 1024, `PNG exceeded limit: ${result.pngBytes}`);
      const tokens = new Set(result.tokenText.toLowerCase().match(/[a-z]+/g) ?? []);
      assert.ok(tokens.has('invoice'), `OCR tokens did not include invoice: ${result.tokenText}`);
      assert.ok(tokens.has('total'), `OCR tokens did not include total: ${result.tokenText}`);
    }
    assert.ok(peak <= 512 * 1024 * 1024, `peak RSS exceeded 512 MiB: ${Math.round(peak / 1024 / 1024)} MiB`);
    assert.deepEqual(await contents(work), beforeWork, 'working directory changed');
    assert.deepEqual(await contents(home), beforeHome, 'home cache directory changed');
  } finally {
    clearInterval(monitor);
    process.chdir(oldCwd);
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    await rm(work, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});
