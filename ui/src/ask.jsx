import React, { useEffect, useRef, useState } from 'react';

async function call(path, opts) {
  const r = await fetch(`/api/v1${path}`, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
const postJson = (path, body) => call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

// Note + "ask about this flow" for the element picked in the inspector.
// Notes live in the synaptree index only; the repo is never touched.
export function AskPanel({ project, element, isNode, live }) {
  const [note, setNote] = useState('');
  const [saved, setSaved] = useState('');
  const [msg, setMsg] = useState('');
  const [q, setQ] = useState('');
  const [depth, setDepth] = useState(2);
  const [busy, setBusy] = useState(false);
  const [evidence, setEvidence] = useState(null);
  const requestId = useRef(0);

  useEffect(() => {
    requestId.current++; setEvidence(null); setMsg(''); setBusy(false);
    if (!live) { setNote(''); setSaved(''); return () => { requestId.current++; }; }
    call(`/annotations?project=${encodeURIComponent(project)}`)
      .then((r) => { const t = r.annotations?.[element] ?? ''; setNote(t); setSaved(t); })
      .catch(() => {});
    return () => { requestId.current++; };
  }, [project, element, live]);

  if (!live) return <p className="hint">Notes and questions need a connected backend.</p>;

  const saveNote = async () => {
    try { await postJson('/annotations', { project, element, note }); setSaved(note); setMsg(note.trim() ? 'Note saved (index only).' : 'Note removed.'); }
    catch (e) { setMsg(`Not saved: ${e.message}`); }
  };
  const ask = async () => {
    if (!q.trim()) return;
    const id = ++requestId.current;
    setBusy(true); setMsg(''); setEvidence(null);
    try {
      const r = await postJson('/chat', { project, qualified_name: element, question: q, depth });
      if (id !== requestId.current) return;
      if (r.ok === false) { setMsg(r.error || 'Request refused.'); return; }
      setEvidence(r);
    } catch (e) { if (id === requestId.current) setMsg(e.message); } finally { if (id === requestId.current) setBusy(false); }
  };
  const nodes = new Map((evidence?.nodes ?? []).map((node) => [node.id, node]));
  const edges = new Map((evidence?.edges ?? []).map((edge) => [edge.id, edge]));

  return (
    <div className="ask">
      <div className="ins-sec">Note</div>
      <textarea rows={2} value={note} maxLength={2000} placeholder="Add context for this element (kept in synaptree, not in your repo)" onChange={(e) => setNote(e.target.value)} />
      <div className="ins-actions"><button onClick={saveNote} disabled={note === saved}>Save note</button></div>
      {isNode && (
        <>
          <div className="ins-sec">Ask about this flow</div>
          <textarea rows={2} value={q} placeholder="e.g. What happens if this call fails?" onChange={(e) => setQ(e.target.value)} />
          <div className="ins-actions">
            <select value={depth} onChange={(e) => setDepth(+e.target.value)} aria-label="Trace depth">
              {[1, 2, 3].map((d) => <option key={d} value={d}>depth {d}</option>)}
            </select>
            <button onClick={() => ask()} disabled={busy || !q.trim()}>{busy ? 'Asking…' : 'Ask'}</button>
          </div>
        </>
      )}
      {evidence && (
        <div className="flow-evidence" aria-live="polite">
          {evidence.coverage?.status === 'empty' && <p>No eligible relationships were found within this depth.</p>}
          {evidence.coverage?.status === 'partial' && <p role="status">Partial evidence: {(evidence.coverage.reasons ?? []).join(', ')}. This bounded view cannot establish graph-wide absence.</p>}
          {(evidence.paths ?? []).map((path, i) => (
            <div className="flow-evidence-path" key={`${i}-${path.edges.join('-')}`}>
              {path.edges.map((id, j) => {
                const edge = edges.get(id); const from = nodes.get(edge?.from); const to = nodes.get(edge?.to);
                if (!edge) return null;
                return <div key={id}>
                  <span>{from?.qualified_name ?? edge.from} —[{edge.type}; {edge.provenance ?? 'unknown provenance'}{edge.call_trust ? `; ${edge.call_trust}` : ''}]→ {to?.qualified_name ?? edge.to}</span>
                  {edge.source && <small>Source: {edge.source.file_path}:{edge.source.start_line}{edge.source.end_line !== edge.source.start_line ? `-${edge.source.end_line}` : ''}</small>}
                  {j === path.edges.length - 1 && to?.source && <small>Node: {to.source.file_path}:{to.source.start_line}-{to.source.end_line}</small>}
                </div>;
              })}
            </div>
          ))}
          <details><summary>Evidence package</summary><pre className="ins-code">{JSON.stringify(evidence, null, 2)}</pre></details>
        </div>
      )}
      {msg && <p className="hint">{msg}</p>}
    </div>
  );
}
