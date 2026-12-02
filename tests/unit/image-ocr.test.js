import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IMAGE_EXTRACTION_VERSION, IMAGE_LIMITS, createOcrSession, imageHeader, isImageFile, recogniseImage, scoreRecognition,
} from '../../src/image-ocr.js';

function png(width, height) {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'latin1');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes[24] = 8; bytes[25] = 2;
  return bytes;
}

function jpeg(width, height, { padding = 0 } = {}) {
  const app0 = [0xff, 0xe0, 0x00, 0x10, ...Buffer.alloc(14)];
  const dht = [0xff, 0xc4, 0x00, 0x04, 0x00, 0x00];
  const sof = [0xff, 0xc0, 0x00, 0x0b, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x01, 0x01, 0x11, 0x00];
  return Buffer.from([0xff, 0xd8, ...app0, ...Buffer.alloc(padding, 0xff), ...dht, ...sof, 0xff, 0xd9]);
}

// A session whose recogniser is scripted per call; `starts` counts worker creations and `terminated` counts terminations.
function scripted(behaviours, { initDelay = 0 } = {}) {
  const state = { starts: 0, terminated: 0, calls: [] };
  const start = async () => {
    state.starts++;
    if (initDelay) await new Promise((resolve) => setTimeout(resolve, initDelay));
    const worker = {
      recognise: (bytes, options) => {
        state.calls.push(bytes.length);
        const behaviour = behaviours.shift() ?? (() => ({ text: 'ok', confidence: 90 }));
        return behaviour(bytes, options);
      },
      terminate: async () => { state.terminated++; },
    };
    return worker;
  };
  return { start, state };
}

const fast = { imageTimeoutMs: 40, initTimeoutMs: 40 };

test('image extensions are the only PNG and JPEG names accepted', () => {
  assert.equal(isImageFile('shots/a.PNG'), true);
  assert.equal(isImageFile('a.jpeg'), true);
  assert.equal(isImageFile('a.jpg'), true);
  assert.equal(isImageFile('a.gif'), false);
  assert.equal(isImageFile('a.png.md'), false);
});

test('imageHeader reads PNG IHDR and JPEG SOF dimensions and rejects malformed headers', () => {
  assert.deepEqual(imageHeader(png(640, 480)), { format: 'png', width: 640, height: 480 });
  assert.deepEqual(imageHeader(jpeg(320, 200)), { format: 'jpeg', width: 320, height: 200 });
  assert.deepEqual(imageHeader(jpeg(320, 200, { padding: 9 })), { format: 'jpeg', width: 320, height: 200 });
  assert.equal(imageHeader(Buffer.from('not an image at all, just text')), null);
  assert.equal(imageHeader(png(640, 480).subarray(0, 20)), null);
  assert.equal(imageHeader(png(0, 480)), null);
  assert.equal(imageHeader(jpeg(0, 10)), null);
  assert.equal(imageHeader(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), null);
});

test('pixel boundary is inclusive at 20,000,000 and rejects the next value', async () => {
  const session = createOcrSession({ start: async () => ({ recognise: async () => ({ text: 'hi', confidence: 90 }) }) });
  assert.equal((await recogniseImage(png(5000, 4000), { session })).status, 'indexed');
  assert.deepEqual(await recogniseImage(png(5000, 4001), { session }), { status: 'skipped', reason: 'too_many_pixels' });
  assert.deepEqual(await recogniseImage(Buffer.from('bad'), { session }), { status: 'skipped', reason: 'invalid_image' });
  await session.close();
});

test('recognition scoring applies the 50 floor and the 8192 code point cap with Markdown token rules', () => {
  assert.deepEqual(scoreRecognition({ text: 'hello', confidence: 49.99 }), { status: 'no_text' });
  assert.deepEqual(scoreRecognition({ text: 'hello', confidence: 50 }), { status: 'indexed', text: 'hello', tokenText: 'hello', truncated: false });
  assert.deepEqual(scoreRecognition({ text: '  \n ', confidence: 99 }), { status: 'no_text' });
  assert.deepEqual(scoreRecognition({ text: 'x', confidence: Number.NaN }), { status: 'no_text' });
  const long = 'a'.repeat(8190) + ' bb';
  const capped = scoreRecognition({ text: long, confidence: 90 });
  assert.equal(capped.status, 'indexed');
  assert.equal([...capped.text].length, 8192);
  assert.equal(capped.truncated, true);
  assert.equal(capped.tokenText, 'a'.repeat(8190) + ' ', 'a token cut by the cap is dropped from the token text');
});

test('each recognition outcome is reported without touching the worker when it cannot run', async () => {
  const { start, state } = scripted([]);
  const session = createOcrSession({ start, limits: fast });
  assert.deepEqual(await recogniseImage(png(10, 10), { session: null }), { status: 'pending', reason: 'ocr_unavailable' });
  assert.deepEqual(await recogniseImage(png(5000, 4001), { session }), { status: 'skipped', reason: 'too_many_pixels' });
  assert.equal(state.starts, 0, 'a header rejection must not start a worker');
  const run = { attempts: IMAGE_LIMITS.maxAttempts, startedAt: Date.now() };
  assert.deepEqual(await recogniseImage(png(10, 10), { session, run }), { status: 'pending', reason: 'over_cap' });
  assert.equal(state.starts, 0);
  await session.close();
});

test('the time budget is checked per run and stops further attempts', async () => {
  const { start } = scripted([]);
  const session = createOcrSession({ start, limits: fast });
  let clock = 1_000;
  const run = { attempts: 0, startedAt: clock, now: () => clock };
  clock += IMAGE_LIMITS.budgetMs;
  assert.deepEqual(await recogniseImage(png(10, 10), { session, run }), { status: 'pending', reason: 'time_budget' });
  assert.equal(run.attempts, 0);
  await session.close();
});

test('the attempt cap counts every recognition call', async () => {
  const { start } = scripted([]);
  const session = createOcrSession({ start, limits: fast });
  const run = { attempts: 0, startedAt: Date.now() };
  for (let i = 0; i < IMAGE_LIMITS.maxAttempts; i++) assert.equal((await recogniseImage(png(10, 10), { session, run })).status, 'indexed');
  assert.deepEqual(await recogniseImage(png(10, 10), { session, run }), { status: 'pending', reason: 'over_cap' });
  await session.close();
});

test('a recognition timeout terminates the worker and the next image starts a fresh one', async () => {
  const { start, state } = scripted([
    () => new Promise(() => {}),
    () => ({ text: 'after', confidence: 88 }),
  ]);
  const session = createOcrSession({ start, limits: fast });
  const run = { attempts: 0, startedAt: Date.now() };
  assert.deepEqual(await recogniseImage(png(10, 10), { session, run }), { status: 'pending', reason: 'timeout' });
  assert.equal(state.terminated, 1);
  assert.deepEqual(await recogniseImage(png(10, 10), { session, run }), { status: 'indexed', text: 'after', tokenText: 'after', truncated: false });
  assert.equal(state.starts, 2);
  await session.close();
  assert.equal(state.terminated, 2);
});

test('a recogniser crash or rejection is pending, terminates the worker and never throws', async () => {
  const { start, state } = scripted([
    () => Promise.reject(new Error('corrupt image data')),
    () => ({ text: 'recovered', confidence: 77 }),
  ]);
  const session = createOcrSession({ start, limits: fast });
  const run = { attempts: 0, startedAt: Date.now() };
  assert.deepEqual(await recogniseImage(png(10, 10), { session, run }), { status: 'pending', reason: 'recogniser_error' });
  assert.equal(state.terminated, 1);
  assert.equal((await recogniseImage(png(10, 10), { session, run })).status, 'indexed');
  await session.close();
});

test('worker initialisation has its own limit and a late worker is terminated', async () => {
  const state = { starts: 0, terminated: 0 };
  const session = createOcrSession({
    limits: { ...fast, initTimeoutMs: 20 },
    start: () => {
      state.starts++;
      return new Promise((resolve) => setTimeout(() => resolve({ recognise: async () => ({ text: 'x', confidence: 90 }),
        terminate: () => { state.terminated++; } }), 60));
    },
  });
  assert.deepEqual(await recogniseImage(png(10, 10), { session, run: { attempts: 0, startedAt: Date.now() } }),
    { status: 'pending', reason: 'timeout' });
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(state.terminated, 1, 'the worker that finished after the limit must be terminated');
  await session.close();
});

test('the default limits match the brief and the extraction version is separate from PDF', () => {
  assert.equal(IMAGE_LIMITS.maxBytes, 5 * 1024 * 1024);
  assert.equal(IMAGE_LIMITS.maxPixels, 20_000_000);
  assert.equal(IMAGE_LIMITS.minConfidence, 50);
  assert.equal(IMAGE_LIMITS.maxCodePoints, 8192);
  assert.equal(IMAGE_LIMITS.imageTimeoutMs, 30_000);
  assert.equal(IMAGE_LIMITS.initTimeoutMs, 60_000);
  assert.equal(IMAGE_LIMITS.maxAttempts, 200);
  assert.equal(IMAGE_LIMITS.budgetMs, 5 * 60_000);
  assert.equal(IMAGE_EXTRACTION_VERSION, 1);
});
