export const EDGE_PROVENANCE = Object.freeze(['extracted', 'resolved', 'inferred', 'ambiguous']);

export function provenanceOf(edge) {
  if (EDGE_PROVENANCE.includes(edge?.provenance)) return edge.provenance;
  if (edge?.ambiguous === true) return 'ambiguous';
  if (edge?.inferred === true || edge?.type === 'CALL_REFERENCE') return 'inferred';
  if (['CALLS', 'USAGE', 'USES_TYPE', 'IMPLEMENTS', 'INHERITS'].includes(edge?.type)) return 'resolved';
  return 'extracted';
}

// Trust is a property of the ready index policy and relationship type, not of evidence provenance.
export function callTrustOf(type, readyIndex = false) {
  return type === 'CALLS' && readyIndex ? 'trusted' : 'untrusted';
}
