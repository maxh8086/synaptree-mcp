import test from 'node:test';
import assert from 'node:assert/strict';
import { captureTraceSnapshot, isTraceRequestCurrent, restoreTraceSnapshot } from '../../ui/src/trace-snapshot.js';

test('a pending trace response cannot change the snapshot while browsing the project graph', async () => {
  const snapshotRef = { current: null };
  const epochRef = { current: 0 };
  const captured = { nodes: ['entry', 'branch', 'start', 'stepTwo'], edges: ['entry→branch', 'entry→start', 'start→stepTwo'] };
  const lateResponse = { nodes: [...captured.nodes, 'stepThree'], edges: [...captured.edges, 'stepTwo→stepThree'] };
  let full = captured;
  let completeRequest;
  const requestEpoch = epochRef.current;
  const pending = new Promise((resolve) => { completeRequest = resolve; }).then((data) => {
    if (isTraceRequestCurrent(epochRef, requestEpoch)) full = data;
  });

  captureTraceSnapshot(snapshotRef, epochRef, { baseFull: captured });
  completeRequest(lateResponse);
  await pending;

  assert.equal(full, captured);
  assert.deepEqual(restoreTraceSnapshot(snapshotRef, epochRef), { baseFull: captured });
  assert.equal(isTraceRequestCurrent(epochRef, requestEpoch), false);
});
