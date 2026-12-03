import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPdfOcrFrameValidator, runPdfOcrWorker } from '../../src/pdf-ocr-worker.js';
import { supervisePdfNative, supervisePdfOcr, withPdfOcrRun } from '../../src/pdf-ocr-process.js';
import { openPdfOcrSession } from '../../src/pdf-ocr.js';
import { rasterPagesPdf, scannedPdf, textPdf } from '../helpers/pdf-fixture.js';

function harness(mode, deps = {}) {
  const sent = [];
  let receive;
  let exited = false;
  const transport = { send: (frame) => sent.push(frame), onMessage: (handler) => { receive = handler; },
    exit: () => { exited = true; } };
  const running = runPdfOcrWorker(transport, { ...deps, mode: deps.mode ?? mode });
  return { sent, send: async (frame) => receive(frame), running, get exited() { return exited; }, mode };
}

const nativeResult = (pages = [{ page: 1, text: 'native text' }]) => ({ status: 'ok', pages,
  task: { destroy: async () => {} } });

function fakeClock() {
  let time = 0, next = 1;
  const jobs = new Map();
  const timers = {
    setTimeout(fn, ms) { const id = next++; jobs.set(id, { at: time + ms, fn }); return id; },
    clearTimeout(id) { jobs.delete(id); },
    setInterval(fn, ms) { return this.setTimeout(fn, ms); }, clearInterval(id) { jobs.delete(id); },
  };
  return { now: () => time, timers, advance(ms) {
    const end = time + ms;
    while (true) {
      const found = [...jobs].sort((a, b) => a[1].at - b[1].at)[0];
      if (!found || found[1].at > end) break;
      jobs.delete(found[0]); time = found[1].at; found[1].fn();
    }
    time = end;
  } };
}

function fakeChild(clock, scenario) {
  class Child extends EventEmitter {
    pid = 123; sent = []; killed = false;
    send(frame) { this.sent.push(frame); scenario.onSend?.(this, frame); }
    kill() { this.killed = true; scenario.onKill?.(this); return true; }
    message(frame) { this.emit('message', frame); }
    exit() { this.emit('exit', 0, null); }
  }
  const child = new Child();
  return child;
}
function launchFake(clock, scenario, capture = () => {}) {
  const child = fakeChild(clock, scenario); capture(child);
  queueMicrotask(() => scenario.start?.(child, clock));
  return child;
}

test('fake supervisor uses absolute native and ready deadlines', async () => {
  const clock = fakeClock();
  const nativeScenario = { start: (c) => { c.emit('spawn'); c.message({ type: 'hello', version: 1, mode: 'native' }); }, onKill: (c) => queueMicrotask(() => c.exit()) };
  let nativeChild;
  const nativePromise = supervisePdfNative(Buffer.from('x'), { ...clock, launchChild: () => launchFake(clock, nativeScenario, (c) => nativeChild = c) });
  await new Promise((r) => setImmediate(r));
  clock.advance(30_000);
  const native = await nativePromise;
  assert.equal(native.reason, 'native_timeout'); assert.deepEqual(native.pages, []); assert.equal(native.status, 'retry');

  const c2 = fakeClock();
  const readyScenario = { start: (c) => { c.emit('spawn'); c.message(hello); }, onKill: (c) => queueMicrotask(() => c.exit()) };
  const pending = supervisePdfOcr(Buffer.from('x'), [1], { ...c2, launchChild: () => launchFake(c2, readyScenario) });
  await new Promise((r) => setImmediate(r)); c2.advance(60_000);
  const result = await pending;
  assert.equal(result.status, 'pending'); assert.equal(result.reason, 'startup_timeout');
});

test('page deadline preserves earlier result and kills current page', async () => {
  const clock = fakeClock();
  const scenario = { start: (c) => { c.emit('spawn'); c.message(hello); }, onSend(c, frame) {
    if (frame.type === 'start') queueMicrotask(() => c.message({ type: 'ready' }));
    if (frame.type === 'page' && frame.number === 1) queueMicrotask(() => c.message({ type: 'result', number: 1, outcome: 'no_hit' }));
  }, onKill(c) { queueMicrotask(() => c.exit()); } };
  let child;
  const actual = supervisePdfOcr(Buffer.from('x'), [1, 2], { ...clock, launchChild: () => launchFake(clock, scenario, (c) => child = c), sampleRss: async () => 1 });
  await new Promise((r) => setImmediate(r));
  clock.advance(30_000);
  const result = await actual;
  assert.deepEqual(result.results.map((x) => x.number), [1]);
  assert.equal(result.reason, 'page_timeout'); assert.equal(child.killed, true); assert.equal(result.reaped, true);
});

test('queued time is excluded from the run budget and admission timeout kills and reaps', async () => {
  const clock = fakeClock();
  let release;
  const first = withPdfOcrRun({ ...clock, launchChild: () => fakeChild(clock, { start: (c) => queueMicrotask(() => { c.emit('spawn'); c.message(hello); }) }), sampleRss: async () => 1 }, async () => new Promise((r) => { release = r; }));
  await new Promise((r) => setImmediate(r));
  let secondRun;
  const second = withPdfOcrRun({ ...clock, launchChild: () => {
    const scenario = { start: (c) => { c.emit('spawn'); c.message(hello); }, onSend(c, f) { if (f.type === 'start') queueMicrotask(() => c.message({ type: 'ready' })); }, onKill(c) { c.exit(); } };
    return launchFake(clock, scenario, (c) => secondRun = c);
  }, sampleRss: async () => 1 }, async (run) => run.ocr(Buffer.from('x'), [1]));
  clock.advance(300_000); release(); await first;
  await new Promise((r) => setImmediate(r)); clock.advance(60_000);
  const result = await second;
  assert.equal(result.reason, 'page_timeout'); assert.equal(secondRun.killed, true); assert.equal(result.reaped, true);
});

test('five-minute admitted run budget cancels and reaps the active page', async () => {
  const clock = fakeClock(); let child;
  const scenario = { start: (c) => { c.emit('spawn'); c.message(hello); }, onSend(c, f) {
    if (f.type === 'start') queueMicrotask(() => c.message({ type: 'ready' }));
    if (f.type === 'page') clock.timers.setTimeout(() => c.message({ type: 'result', number: f.number, outcome: 'no_hit' }), 29_000);
  }, onKill(c) { queueMicrotask(() => c.exit()); } };
  const promise = withPdfOcrRun({ ...clock, launchChild: () => launchFake(clock, scenario, (c) => child = c), sampleRss: async () => 1 }, (run) => run.ocr(Buffer.from('x'), Array.from({ length: 11 }, (_, i) => i + 1)));
  for (let i = 0; i < 10; i++) { await new Promise((r) => setImmediate(r)); clock.advance(29_000); }
  await new Promise((r) => setImmediate(r)); clock.advance(10_000);
  const out = await promise;
  assert.equal(out.reason, 'run_budget'); assert.equal(out.results.length, 10); assert.equal(child.killed, true); assert.equal(out.reaped, true);
});

test('RSS above the cap kills and reaps; two failed samples report rss_unavailable', async () => {
  for (const [sample, expected] of [[async () => 513 * 1024 * 1024, 'rss_limit'], [async () => null, 'rss_unavailable']]) {
    const clock = fakeClock(); let child;
    const scenario = { start: (c) => { c.emit('spawn'); c.message(hello); }, onSend(c, f) { if (f.type === 'start') queueMicrotask(() => c.message({ type: 'ready' })); }, onKill(c) { queueMicrotask(() => c.exit()); } };
    const run = withPdfOcrRun({ ...clock, platform: 'linux', launchChild: () => launchFake(clock, scenario, (c) => child = c), sampleRss: sample }, (r) => r.ocr(Buffer.from('x'), [1]));
    await new Promise((r) => setImmediate(r));
    clock.advance(250); await new Promise((r) => setImmediate(r));
    if (expected === 'rss_unavailable') { clock.advance(250); await new Promise((r) => setImmediate(r)); }
    const out = await run;
    assert.equal(out.reason, expected); assert.equal(child.killed, true); assert.equal(out.reaped, true);
  }
});

test('done reasons pass through and deterministic preflight reasons skip', async () => {
  for (const reason of ['invalid_pdf', 'encrypted', 'oversize', 'too_many_pages', 'too_much_text']) {
    const clock = fakeClock();
    const scenario = { start: (c) => { c.emit('spawn'); c.message(hello); }, onSend(c, f) { if (f.type === 'start') queueMicrotask(() => c.message({ type: 'done', reason })); }, onKill(c) { queueMicrotask(() => c.exit()); } };
    const out = await supervisePdfOcr(Buffer.from('x'), [], { ...clock, launchChild: () => launchFake(clock, scenario), sampleRss: async () => 1 });
    assert.deepEqual([out.status, out.reason], ['skip', reason]);
  }
});

test('duplicate and malformed frames retain earlier results; spawn failure settles', async () => {
  const clock = fakeClock(); let child;
  const scenario = { start: (c) => { c.emit('spawn'); c.message(hello); }, onSend(c, f) { if (f.type === 'start') queueMicrotask(() => c.message({ type: 'ready' })); if (f.type === 'page') queueMicrotask(() => { c.message({ type: 'result', number: f.number, outcome: 'no_hit' }); c.message({ type: 'result', number: f.number, outcome: 'no_hit' }); }); }, onKill(c) { queueMicrotask(() => c.exit()); } };
  const out = await supervisePdfOcr(Buffer.from('x'), [1, 2], { ...clock, launchChild: () => launchFake(clock, scenario, (c) => child = c), sampleRss: async () => 1 });
  assert.deepEqual(out.results.map((x) => x.number), [1]); assert.equal(out.reason, 'protocol_error'); assert.equal(out.reaped, true);
  const failed = await supervisePdfOcr(Buffer.from('x'), [1], { ...clock, launchChild: () => { const c = new EventEmitter(); c.send = () => {}; c.kill = () => true; queueMicrotask(() => c.emit('error', new Error('spawn'))); return c; }, sampleRss: async () => 1 });
  assert.equal(failed.reason, 'worker_exit'); assert.equal(failed.reaped, true);
});

test('successful result has no reason; start pages sort but dispatch preserves caller order', async () => {
  const clock = fakeClock(), sent = []; let child;
  const scenario = { start: (c) => { c.emit('spawn'); c.message(hello); }, onSend(c, frame) {
    sent.push(frame);
    if (frame.type === 'start') queueMicrotask(() => c.message({ type: 'ready' }));
    if (frame.type === 'page') queueMicrotask(() => c.message({ type: 'result', number: frame.number, outcome: 'no_hit' }));
    if (frame.type === 'finish') queueMicrotask(() => { c.message({ type: 'done' }); c.exit(); });
  }, onKill(c) { queueMicrotask(() => c.exit()); } };
  const out = await supervisePdfOcr(Buffer.from('x'), [4, 1, 3], { ...clock, launchChild: () => launchFake(clock, scenario, (c) => child = c), sampleRss: async () => 1 });
  assert.equal(out.status, 'ok'); assert.equal(out.reason, undefined);
  assert.deepEqual(sent[0].pages, [1, 3, 4]);
  assert.deepEqual(sent.filter((f) => f.type === 'page').map((f) => f.number), [4, 1, 3]);
});

test('supervisor handles real child exit without handoff', async () => {
  const child = fork(fileURLToPath(new URL('./fixtures/pdf-ocr-exit.js', import.meta.url)), [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const result = await supervisePdfNative(Buffer.from('x'), { launchChild: () => child, now: () => performance.now() });
  assert.equal(result.status, 'retry'); assert.equal(result.reason, 'worker_exit'); assert.equal(result.reaped, true);
});

const hello = { type: 'hello', version: 1, mode: 'ocr' };
const clockDeps = (clock, scenario, rss = async () => 1) => ({ ...clock,
  launchChild: () => fakeChild(clock, scenario), sampleRss: rss });

test('native handler emits hello, native pages, done and exits', async () => {
  const h = harness('native', { mode: 'native', preflight: async () => nativeResult() });
  await h.running;
  assert.deepEqual(h.sent, [{ type: 'hello', version: 1, mode: 'native' }]);
  await h.send({ type: 'start', bytes: Buffer.from('pdf') });
  assert.equal(h.sent[1].type, 'native');
  assert.deepEqual(h.sent[1].pages, [{ page: 1, text: 'native text' }]);
  assert.deepEqual(h.sent[2], { type: 'done' });
  assert.equal(h.exited, true);
});

test('OCR handler permits out-of-order results and early finish', async () => {
  const calls = [];
  const h = harness('ocr', { preflight: async () => nativeResult(), createRecognizer: async () => ({
    recognize: async (number) => { calls.push(number); return { outcome: 'indexed', text: 'text', tokenText: 'text' }; },
    close: async () => calls.push('closed'),
  }) });
  await h.running;
  await h.send({ type: 'start', bytes: Buffer.from('pdf'), pages: [2, 4] });
  assert.deepEqual(h.sent[1], { type: 'ready' });
  await h.send({ type: 'page', number: 4 });
  assert.equal(h.sent[2].number, 4);
  await h.send({ type: 'page', number: 2 });
  assert.equal(h.sent[3].number, 2);
  await h.send({ type: 'finish' });
  assert.deepEqual(h.sent.slice(2, 4).map(({ type, number }) => [type, number]), [['result', 4], ['result', 2]]);
  assert.deepEqual(h.sent[4], { type: 'done' });
  assert.deepEqual(calls, [4, 2, 'closed']);
});

test('native output beyond protocol page limit sends done(too_many_pages)', async () => {
  const h = harness('native', { preflight: async () => nativeResult(Array.from({ length: 101 }, (_, i) => ({ page: i + 1, text: '' }))) });
  await h.running;
  await h.send({ type: 'start', bytes: Buffer.from('pdf') });
  assert.deepEqual(h.sent[1], { type: 'done', reason: 'too_many_pages' });
  assert.equal(h.sent.some(({ type }) => type === 'native'), false);
});

test('runtime startup failure sends a reason-coded done before ready', async () => {
  const h = harness('ocr', { createRecognizer: async () => { throw new Error('runtime_unavailable'); } });
  await h.running;
  await h.send({ type: 'start', bytes: Buffer.from('pdf') });
  assert.deepEqual(h.sent[1], { type: 'done', reason: 'runtime_unavailable' });
  assert.equal(h.exited, true);
});

test('validators reject malformed, oversized and out-of-order frames', () => {
  const native = createPdfOcrFrameValidator('native');
  assert.equal(native('toParent', { type: 'hello', version: 1, mode: 'native' }), true);
  assert.equal(native('toParent', { type: 'native', pages: [] }), false);
  assert.equal(native('toChild', { type: 'start', bytes: Buffer.alloc(1_000_001) }), false);
  assert.equal(native('toChild', { type: 'start', bytes: Buffer.from('x'), pages: [2, 1] }), true);
  assert.equal(native('toChild', { type: 'native', pages: [] }), false);

  const incoming = createPdfOcrFrameValidator('ocr');
  assert.equal(incoming('toParent', { type: 'hello', version: 1, mode: 'ocr' }), true);
  assert.equal(incoming('toChild', { type: 'start', bytes: Buffer.from('x'), pages: [2, 4] }), true);
  assert.equal(incoming('toChild', { type: 'ready' }), false);
  assert.equal(incoming('toParent', { type: 'ready' }), true);
  assert.equal(incoming('toParent', { type: 'page', number: 2 }), false);
  assert.equal(incoming('toChild', { type: 'page', number: 4 }), true);
  assert.equal(incoming('toChild', { type: 'page', number: 4 }), false);
  assert.equal(incoming('toParent', { type: 'result', number: 4, outcome: 'indexed', text: 'x'.repeat(8193), tokenText: 'x' }), false);
  assert.equal(incoming('toParent', { type: 'result', number: 4, outcome: 'indexed', text: 'ok', tokenText: 'ok' }), true);
  assert.equal(incoming('toChild', { type: 'finish' }), true);
  assert.equal(incoming('toParent', { type: 'done' }), true);

  const child = createPdfOcrFrameValidator('ocr');
  child('toParent', { type: 'hello', version: 1, mode: 'ocr' });
  child('toChild', { type: 'start', bytes: Buffer.from('x') });
  child('toParent', { type: 'ready' });
  assert.equal(child('toChild', { type: 'finish' }), true);
  assert.equal(child('toParent', { type: 'done' }), true);
});

test('real OCR session uses OCR PDF options and reports oversized raster pixel_limit', async () => {
  const pdf = rasterPagesPdf([{ content: 'q 10 0 0 10 0 0 cm /Big Do Q',
    images: { Big: { width: 5000, height: 5000 } } }]);
  const h = harness('ocr', { createRecognizer: (bytes) => openPdfOcrSession(bytes, {
    recognizerFactory: async () => ({ recognise: async () => ({ text: 'unused', confidence: 99 }), terminate: async () => {} }),
  }) });
  await h.running;
  await h.send({ type: 'start', bytes: pdf, pages: [1] });
  await h.send({ type: 'page', number: 1 });
  assert.deepEqual(h.sent[2], { type: 'result', number: 1, outcome: 'pixel_limit' });
  await h.send({ type: 'finish' });
  assert.deepEqual(h.sent[3], { type: 'done' });
});

test('OCR PDF open failure is render_error and no-hit causes are preserved', async () => {
  const invalid = harness('ocr');
  await invalid.running;
  await invalid.send({ type: 'start', bytes: Buffer.from('not a pdf') });
  assert.deepEqual(invalid.sent[1], { type: 'done', reason: 'render_error' });
  const outcomes = [
    { outcome: 'no_paint' },
    { outcome: 'low_confidence' },
    { outcome: 'no_tokens' },
  ];
  for (const expected of outcomes) {
    const h = harness('ocr', { createRecognizer: async () => ({ recognize: async () => expected, close: async () => {} }) });
    await h.running;
    await h.send({ type: 'start', bytes: Buffer.from('pdf'), pages: [1] });
    await h.send({ type: 'page', number: 1 });
    assert.equal(h.sent[2].outcome, expected.outcome);
  }
});

test('forked native worker returns a text PDF over advanced IPC serialization', async () => {
  const childPath = fileURLToPath(new URL('../../src/pdf-ocr-worker.js', import.meta.url));
  const child = fork(childPath, ['native'], { serialization: 'advanced', execArgv: [],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP } });
  const output = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error('worker timeout')); }, 20_000);
    child.on('message', (frame) => {
      output.push(frame);
      if (frame.type === 'hello') child.send({ type: 'start', bytes: textPdf(['child pdf']) });
    });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`worker exit ${code}`)); });
  });
  assert.deepEqual(output[0], { type: 'hello', version: 1, mode: 'native' });
  assert.equal(output[1].type, 'native');
  assert.equal(output[1].pages[0].text, 'child pdf');
  assert.deepEqual(output[2], { type: 'done' });
});

test('supervisor reaps a batch of native children without parent RSS growth', async (t) => {
  const rss = () => process.memoryUsage().rss;
  const startup = rss();
  const pdf = textPdf(['batch page']);
  const outcomes = [];
  for (let index = 0; index < 16; index++) outcomes.push(await supervisePdfNative(pdf));
  const after = rss();
  t.diagnostic(`parent RSS startup=${startup} post-reap=${after} growth=${after - startup}`);
  assert.equal(outcomes.length, 16);
  assert.deepEqual(outcomes.map(({ status, reason, reaped, pages }) => [status, reason, reaped, pages[0]?.text]),
    Array(16).fill(['ok', undefined, true, 'batch page']));
  assert.ok(after - startup <= 64 * 1024 * 1024);
});

test('supervisor runs a real OCR child on a scanned page', async () => {
  const pdf = await scannedPdf(1);
  const result = await supervisePdfOcr(pdf, [1]);
  assert.equal(result.reaped, true);
  assert.equal(result.status, 'ok');
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].number, 1);
  assert.equal(result.results[0].outcome, 'indexed');
  assert.match(result.results[0].text, /invoice/i);
});
