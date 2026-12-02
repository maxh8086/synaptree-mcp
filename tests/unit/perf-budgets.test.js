import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { benchmark } from '../../scripts/perf-budgets.mjs';

test('benchmark returns the documented JSON data shape', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'synaptree-perf-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'entry.js'), 'import { value } from "./value.js";\nexport const answer = value;\n');
  await fs.writeFile(path.join(root, 'value.js'), 'export const value = 42;\n');

  const result = await benchmark(root);
  assert.equal(result.files, 2);
  assert.ok(result.bytes > 0);
  for (const stage of ['discovery', 'extraction', 'linking', 'total']) {
    assert.equal(typeof result.stages[stage].wall_time_ms, 'number');
    assert.ok(result.stages[stage].wall_time_ms >= 0);
    assert.equal(typeof result.stages[stage].files_per_second, 'number');
  }
  assert.equal(typeof result.peak_memory_bytes.rss, 'number');
  assert.equal(typeof result.peak_memory_bytes.heapUsed, 'number');
  assert.equal(typeof result.extracted.symbols, 'number');
  assert.equal(typeof result.extracted.imports, 'number');
  assert.equal(typeof result.stages.linking.edges, 'number');
});
