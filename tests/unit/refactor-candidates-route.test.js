import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../src/server.js';

test('REST architecture parses only exact candidate booleans', async (t) => {
  const calls = [];
  const ctx = {
    cfg: {}, tenant: { user_id: 'u' },
    store: { get: () => ({}) },
    db: {
      async run(cy) { calls.push(cy); return []; },
      async withReadyIndex(_key, work) { return work(); },
    },
  };
  const server = createApp(ctx).listen(0);
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/v1/architecture?project=p`;
  for (const value of ['true', 'false']) {
    const response = await fetch(`${base}&include_refactor_candidates=${value}`);
    assert.equal(response.status, 200);
  }
  const omitted = await fetch(base);
  assert.equal(omitted.status, 200);
  for (const value of ['', 'TRUE', '0', 'yes']) {
    const response = await fetch(`${base}&include_refactor_candidates=${encodeURIComponent(value)}`);
    assert.equal(response.status, 400, value);
  }
});
