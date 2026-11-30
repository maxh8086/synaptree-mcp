import test from 'node:test';
import assert from 'node:assert/strict';
import { EDGE_PROVENANCE, provenanceOf, callTrustOf } from '../../src/edge-evidence.js';

const labelled = [
  { type: 'CONTAINS_FILE', expected: 'extracted' },
  { type: 'IMPORTS', expected: 'extracted' },
  { type: 'CALLS', expected: 'resolved' },
  { type: 'USES_TYPE', expected: 'resolved' },
  { type: 'CALL_REFERENCE', inferred: true, expected: 'inferred' },
  { type: 'USAGE', ambiguous: true, expected: 'ambiguous' },
  // Ambiguity is the more precise state when a candidate is also inferred.
  { type: 'CALL_REFERENCE', inferred: true, ambiguous: true, expected: 'ambiguous' },
];

test('small labeled edge provenance evaluation maps every evidence class', () => {
  const results = labelled.map((row) => ({ ...row, actual: provenanceOf(row) }));
  const correct = results.filter((row) => row.actual === row.expected).length;
  assert.equal(results.length, 7);
  assert.equal(correct, 7);
  assert.deepEqual([...new Set(results.map((row) => row.actual))].sort(), [...EDGE_PROVENANCE].sort());
});

test('call trust is independent of provenance and requires the current ready-index policy', () => {
  assert.equal(provenanceOf({ type: 'CALLS', provenance: 'resolved' }), 'resolved');
  assert.equal(callTrustOf('CALLS', true), 'trusted');
  assert.equal(callTrustOf('CALLS', false), 'untrusted');
  assert.equal(callTrustOf('CALL_REFERENCE', true), 'untrusted');
});
