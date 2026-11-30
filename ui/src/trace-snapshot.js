export function captureTraceSnapshot(snapshotRef, epochRef, snapshot) {
  if (snapshotRef.current) return;
  epochRef.current++;
  snapshotRef.current = snapshot;
}

export function restoreTraceSnapshot(snapshotRef, epochRef) {
  const snapshot = snapshotRef.current;
  if (!snapshot) return null;
  epochRef.current++;
  snapshotRef.current = null;
  return snapshot;
}

export function clearTraceSnapshot(snapshotRef, epochRef) {
  snapshotRef.current = null;
  epochRef.current++;
}

export function isTraceRequestCurrent(epochRef, requestEpoch) {
  return requestEpoch === epochRef.current;
}
