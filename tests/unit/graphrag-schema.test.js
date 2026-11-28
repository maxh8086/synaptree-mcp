import test from 'node:test';
import assert from 'node:assert/strict';
import { initGraphRagSchema } from '../../src/graphrag-schema.js';
import { SEMANTIC_VECTOR_INDEX } from '../../src/constants.js';

test('warns when the expected semantic vector index is absent', async () => {
  const calls = [];
  const warnings = [];
  const originalError = console.error;
  console.error = (...args) => warnings.push(args.join(' '));
  try {
    await initGraphRagSchema({ run: async (query, params) => { calls.push({ query, params }); return []; } });
  } finally {
    console.error = originalError;
  }

  const check = calls.at(-1);
  assert.equal(check.query, 'SHOW INDEXES YIELD name WHERE name = $name RETURN name');
  assert.deepEqual(check.params, { name: SEMANTIC_VECTOR_INDEX });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], new RegExp(SEMANTIC_VECTOR_INDEX));
  assert.match(warnings[0], /another index on SemanticNode\.embedding probably blocks it and must be dropped by the operator/);
});

test('does not warn when a database stub returns undefined', async () => {
  const originalError = console.error;
  let warningCount = 0;
  console.error = () => { warningCount += 1; };
  try {
    await initGraphRagSchema({ run: async () => undefined });
  } finally {
    console.error = originalError;
  }

  assert.equal(warningCount, 0);
});
