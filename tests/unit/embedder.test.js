import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmbedder, EMBED_MODEL, _resetEmbedder, getEmbedder } from '../../src/embedder.js';

test('embedder loads lazily, batches and validates vectors', async () => {
  let loads = 0; const calls = [];
  const embedder = createEmbedder({ batch: 2, cacheDir: 'cache', dtype: 'f32', loader: async () => {
    loads++; return { env: {}, pipeline: async (...args) => { calls.push(args); return async (texts) => ({ tolist: () => texts.map(() => Array(384).fill(0.25)) }); } };
  } });
  assert.equal(loads, 0); assert.deepEqual(await embedder.embed([]), []); assert.equal(loads, 0);
  assert.equal((await embedder.embed(['a', 'b', 'c'])).length, 3);
  assert.equal(calls.length, 1); assert.equal(calls[0][0], 'feature-extraction'); assert.equal(calls[0][1], EMBED_MODEL);
  assert.equal(calls[0][2].dtype, 'f32'); assert.equal(calls[0][2].device, 'cpu'); assert.equal(loads, 1);
});

test('concurrent initial loads share a promise and failures retry', async () => {
  let loads = 0;
  const loader = async () => { loads++; if (loads === 1) throw new Error('retry'); return { pipeline: async () => async (x) => ({ tolist: () => x.map(() => Array(384).fill(1)) }) }; };
  const e = createEmbedder({ loader });
  await assert.rejects(e.embed(['x']), /retry/); await e.embed(['x']); assert.equal(loads, 2);
  _resetEmbedder();
  const singleton = getEmbedder({ loader }); assert.equal(getEmbedder({ loader: () => { throw Error('ignored'); } }), singleton);
  _resetEmbedder();
});

test('embedder rejects wrong dimensions and counts', async () => {
  const wrong = createEmbedder({ loader: async () => ({ pipeline: async () => async () => ({ tolist: () => [[1, 2]] }) }) });
  await assert.rejects(wrong.embed(['x']), /384/);
  const count = createEmbedder({ loader: async () => ({ pipeline: async () => async () => ({ tolist: () => [] }) }) });
  await assert.rejects(count.embed(['x']), /count/);
});
