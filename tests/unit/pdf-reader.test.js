import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readPdfFile } from '../../src/indexer.js';

test('bounded PDF reader retries short FileHandle reads until the original size is complete', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-short-read-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'small.pdf');
  const expected = Buffer.from('%PDF-1.7\n' + 'x'.repeat(180));
  await fs.writeFile(file, expected);

  const originalOpen = fs.open;
  fs.open = async (...args) => {
    const handle = await originalOpen(...args);
    return new Proxy(handle, {
      get(target, key) {
        if (key === 'read') return (buffer, offset, length, position) => target.read(buffer, offset, Math.min(7, length), position);
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  try {
    const result = await readPdfFile(file);
    assert.equal(result.oversize, false);
    assert.equal(result.bytes.length, expected.length);
    assert.deepEqual(result.bytes, expected);
  } finally { fs.open = originalOpen; }
});

test('bounded PDF reader rejects an in-place overwrite during a short read', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-race-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'race.pdf');
  await fs.writeFile(file, Buffer.from('a'.repeat(400)));

  const originalOpen = fs.open;
  let changed = false;
  fs.open = async (...args) => {
    const handle = await originalOpen(...args);
    return new Proxy(handle, {
      get(target, key) {
        if (key === 'read') return async (buffer, offset, length, position) => {
          const result = await target.read(buffer, offset, Math.min(11, length), position);
          if (!changed) { changed = true; await fs.writeFile(file, Buffer.from('b'.repeat(400))); }
          return result;
        };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  try { await assert.rejects(readPdfFile(file), /changed while being read/); }
  finally { fs.open = originalOpen; }
});
