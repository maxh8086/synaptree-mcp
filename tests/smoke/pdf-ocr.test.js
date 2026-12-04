import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readdir, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractPdf } from '../../src/pdf-extract.js';
import { recognizePdfPage } from '../../src/pdf-ocr.js';
import { supervisePdfNative, withPdfOcrRun, samplePdfOcrRss } from '../../src/pdf-ocr-process.js';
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
async function removeTreeWithRetry(dir) {
  for (let attempt = 0; ; attempt++) {
    try { await rm(dir, { recursive: true, force: true }); return; }
    catch (error) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code) || attempt >= 9) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}
function packageVersion(name) {
  let file = require.resolve(`${name}/package.json`);
  return require(file).version;
}

test('offline PDF page OCR recognizes the embedded scan at physical page 2', async () => {
  assert.equal(process.arch, 'x64', 'release qualification requires x64');
  assert.equal(Number(process.versions.node.split('.')[0]), 22, 'release qualification requires Node 22');
  assert.ok(['win32', 'linux'].includes(process.platform), 'qualify only Windows or Debian Linux');
  if (process.platform === 'linux') {
    const release = await readFile('/etc/os-release', 'utf8');
    assert.match(release, /^ID=debian$/m, 'Linux qualification requires Debian');
  }
  assert.equal(packageVersion('pdfjs-dist'), '4.10.38');
  for (const [name, version] of [['tesseract.js', '7.0.0'], ['tesseract.js-core', '7.0.0'], ['@tesseract.js-data/eng', '1.0.0'], ['@napi-rs/canvas', '0.1.100']]) {
    assert.equal(packageVersion(name), version, `${name} version`);
  }
  const binding = process.platform === 'win32' ? '@napi-rs/canvas-win32-x64-msvc' : '@napi-rs/canvas-linux-x64-gnu';
  assert.equal(packageVersion(binding), '0.1.100', `${binding} version`);
  const optionalBindingVersion = (name) => { try { return packageVersion(name); } catch { return 'not installed on this target'; } };
  const notices = ['node_modules/pdfjs-dist/LICENSE', 'node_modules/tesseract.js/LICENSE.md', 'node_modules/tesseract.js-core/LICENSE', 'node_modules/@napi-rs/canvas/LICENSE'];
  for (const file of notices) await readFile(new URL(`../../${file}`, import.meta.url));
  process.stdout.write(`PDF_OCR_PACKAGES=${JSON.stringify({ tesseract: packageVersion('tesseract.js'), core: packageVersion('tesseract.js-core'), english: packageVersion('@tesseract.js-data/eng'), canvas: packageVersion('@napi-rs/canvas'), win32Binding: optionalBindingVersion('@napi-rs/canvas-win32-x64-msvc'), linuxBinding: optionalBindingVersion('@napi-rs/canvas-linux-x64-gnu') })}\n`);
  process.stdout.write(`PDF_OCR_NOTICES=${notices.join(',')}\n`);
  const work = await mkdtemp(path.join(os.tmpdir(), 'pdf-ocr-work-'));
  const home = await mkdtemp(path.join(os.tmpdir(), 'pdf-ocr-home-'));
  const beforeWork = await contents(work), beforeHome = await contents(home);
  const oldCwd = process.cwd(), oldHome = process.env.HOME;
  let peak = process.memoryUsage().rss;
  const startedAt = performance.now();
  const monitor = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20);
  try {
    process.chdir(work);
    process.env.HOME = home;
    const samples = { count: 0, failures: 0, totalMs: 0, maxMs: 0, lastPid: null, lastBytes: null };
    let workerPeak = 0;
    const supervised = {
      platform: process.platform,
      async sampleRss(pid) {
        const t = performance.now();
        const value = await samplePdfOcrRss(pid, process.platform);
        const elapsed = performance.now() - t;
        samples.count++;
        samples.lastPid = pid;
        samples.lastBytes = value;
        samples.totalMs += elapsed;
        samples.maxMs = Math.max(samples.maxMs, elapsed);
        if (value == null || !Number.isFinite(value) || value <= 0) { samples.failures++; return null; }
        workerPeak = Math.max(workerPeak, value);
        return value;
      },
    };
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
      const nativeStart = performance.now();
      const handoff = await supervisePdfNative(pdf, { ...supervised, supervisionCallbacks: {
        onSpawn() { process.stdout.write(`PDF_OCR_NATIVE_SPAWN_MS=${(performance.now() - nativeStart).toFixed(1)}\n`); },
      } });
      process.stdout.write(`PDF_OCR_NATIVE_HANDOFF_MS=${(performance.now() - nativeStart).toFixed(1)}\n`);
      assert.equal(handoff.status, 'ok', `native worker handoff failed: ${handoff.reason}`);
      assert.equal(handoff.reaped, true, 'native worker was not reaped');
      assert.equal(handoff.pages.length, count, `native worker must enumerate all ${count} physical pages`);
      assert.ok(handoff.pages.every(({ text }) => !/\S/u.test(text)), 'scan-only pages unexpectedly contained native tokens');
    }
    const [pdf2, pdf8, loadPdf] = await Promise.all([scannedPdf(2), scannedPdf(8), scannedPdf(100, undefined, { repeatImagePages: 24 })]);
    const startupCallbacks = () => {
      let spawnedAt, reported = false;
      return {
        onSpawn() { spawnedAt = performance.now(); },
        onDispatch() {
          if (spawnedAt !== undefined && !reported) {
            reported = true;
            process.stdout.write(`PDF_OCR_STARTUP_TO_DISPATCH_MS=${(performance.now() - spawnedAt).toFixed(1)}\n`);
          }
        },
      };
    };
    const stableSamplingCallbacks = startupCallbacks();
    let heldForSample = false;
    stableSamplingCallbacks.onResult = () => {
      if (heldForSample) return;
      heldForSample = true;
      // Keep the live worker available while its first bounded RSS query starts.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2200);
    };
    const [queuedRun, loadRun] = await Promise.all([
      withPdfOcrRun(supervised, (run) => run.ocr(pdf2, [2], { supervisionCallbacks: startupCallbacks() })),
      withPdfOcrRun(supervised, (run) => run.ocr(loadPdf, Array.from({ length: 100 }, (_, i) => i + 1), { supervisionCallbacks: stableSamplingCallbacks })),
    ]);
    for (const run of [queuedRun, loadRun]) {
      assert.equal(run.status, 'ok', `OCR worker run failed: ${run.reason}`);
      assert.equal(run.reaped, true, 'OCR worker was not reaped');
    }
    const recognized = loadRun.results.find((row) => row.number === 2 && row.outcome === 'indexed');
    assert.ok(recognized, 'supervised worker did not return recognized page 2');
    assert.equal(loadRun.results.filter((row) => row.outcome === 'indexed').length, 24,
      'repeated-raster load fixture must OCR all 24 painted pages');
    const workerTokens = new Set(recognized.tokenText.toLowerCase().match(/[a-z]+/g) ?? []);
    assert.ok(workerTokens.has('invoice') && workerTokens.has('total'), `supervised worker text: ${recognized.tokenText}`);
    const duration = performance.now() - startedAt;
    process.stdout.write(`PDF_OCR_NODE=${process.version} platform=${process.platform}-${process.arch}\n`);
    process.stdout.write(`PDF_OCR_RSS_PEAK_BYTES=${peak} worker_peak_bytes=${workerPeak}\n`);
    process.stdout.write(`PDF_OCR_RSS_SAMPLES=${JSON.stringify({ ...samples, successes: samples.count - samples.failures, workerPeakBytes: workerPeak, meanMs: samples.count ? samples.totalMs / samples.count : 0 })}\n`);
    process.stdout.write(`PDF_OCR_QUALIFICATION_MS=${duration.toFixed(1)}\n`);
    assert.ok(samples.count > 0, 'RSS sampler was never exercised');
    assert.ok(samples.count > samples.failures, 'RSS sampler produced no successful worker RSS payloads');
    assert.ok(workerPeak > 0, 'RSS sampler produced no positive worker RSS measurement');
    assert.ok(workerPeak <= 512 * 1024 * 1024, `worker peak RSS exceeded 512 MiB: ${Math.round(workerPeak / 1024 / 1024)} MiB`);
    assert.ok(peak <= 512 * 1024 * 1024, `peak RSS exceeded 512 MiB: ${Math.round(peak / 1024 / 1024)} MiB`);
    assert.deepEqual(await contents(work), beforeWork, 'working directory changed');
    assert.deepEqual(await contents(home), beforeHome, 'home cache directory changed');
  } finally {
    clearInterval(monitor);
    process.chdir(oldCwd);
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    await removeTreeWithRetry(work);
    await removeTreeWithRetry(home);
  }
});
