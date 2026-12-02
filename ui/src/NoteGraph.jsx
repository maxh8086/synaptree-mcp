import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Background, Controls, Handle, MarkerType, Position, ReactFlow } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import './trace-graph.css';

const COLORS = { repo: '#4dd0e1', authored: '#8b7bff', legacy: '#ff9a3c' };
const graphSessions = new Map();

function NoteNode({ data, selected }) {
  return (
    <div className={`network-node${selected ? ' selected' : ''}`} style={{ '--accent': COLORS[data.origin] ?? '#4dd0e1' }}>
      <Handle type="target" position={Position.Left} />
      <b>{data.title}</b>
      <small>{data.origin} · {data.source_path ?? data.id}</small>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

const nodeTypes = { note: NoteNode };

function positionNotes(notes) {
  const out = new Map();
  notes.forEach((note, index) => {
    const ring = Math.floor(index / 14);
    const slot = index % 14;
    const count = Math.min(14, notes.length - ring * 14);
    const angle = 2 * Math.PI * slot / count;
    const radius = ring ? 230 + ring * 170 : 0;
    out.set(note.id, ring ? { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius } : { x: 0, y: 0 });
  });
  return out;
}

async function getGraph(project, params, signal) {
  const query = new URLSearchParams({ project, ...params });
  const response = await fetch(`/api/v1/note-graph?${query}`, { signal });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(body.error ?? `Request failed (${response.status})`), {
      status: response.status,
      code: body.code,
    });
  }
  return body;
}

const errorText = (error) => error.code === 'cursor_expired'
  ? 'The note graph changed. Refresh to continue.'
  : error.message;

function addCanvasNote(map, note) {
  if (!note?.id || map.has(note.id)) return;
  map.set(note.id, {
    id: note.id,
    title: note.title ?? note.id,
    origin: note.origin ?? 'repo',
    source_path: note.source_path ?? null,
    excerpt: note.excerpt ?? '',
  });
}

export function NoteGraph({ project, available, enabled = true, onOpenCodeTrace }) {
  const cached = graphSessions.get(project) ?? {};
  const [overview, setOverview] = useState(() => cached.overview ?? null);
  const [search, setSearch] = useState(() => cached.search ?? '');
  const [results, setResults] = useState(() => cached.results ?? []);
  const [selection, setSelection] = useState(() => cached.selection ?? null);
  const [detail, setDetail] = useState(() => cached.detail ?? null);
  const [group, setGroup] = useState(() => cached.group ?? '');
  const [items, setItems] = useState(() => cached.items ?? []);
  const [groupCursor, setGroupCursor] = useState(() => cached.groupCursor ?? null);
  const [searchCursor, setSearchCursor] = useState(() => cached.searchCursor ?? null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const requestIds = useRef({ overview: 0, browse: 0, search: 0, detail: 0 });
  const projectRef = useRef(project);
  const searchRef = useRef(search);
  const skipCacheWrite = useRef(false);
  projectRef.current = project;
  searchRef.current = search;

  const loadOverview = () => {
    const request = ++requestIds.current.overview;
    const requestedProject = project;
    if (!available) {
      setError('Whole-project note graph is unavailable on this server.');
      return;
    }
    setLoading(true);
    getGraph(requestedProject, { action: 'overview', limit: '24' })
      .then((data) => {
        if (projectRef.current !== requestedProject || requestIds.current.overview !== request) return;
        setOverview(data);
        setError('');
      })
      .catch((err) => {
        if (projectRef.current === requestedProject && requestIds.current.overview === request) setError(errorText(err));
      })
      .finally(() => {
        if (projectRef.current === requestedProject && requestIds.current.overview === request) setLoading(false);
      });
  };

  useEffect(() => {
    skipCacheWrite.current = true;
    requestIds.current.overview++;
    requestIds.current.browse++;
    requestIds.current.search++;
    requestIds.current.detail++;
    const state = graphSessions.get(project) ?? {};
    setOverview(state.overview ?? null);
    setSearch(state.search ?? '');
    setResults(state.results ?? []);
    setItems(state.items ?? []);
    setSelection(state.selection ?? null);
    setDetail(state.detail ?? null);
    setGroup(state.group ?? '');
    setGroupCursor(state.groupCursor ?? null);
    setSearchCursor(state.searchCursor ?? null);
    setError('');
    if (enabled && !state.overview) loadOverview();
    // The request starts from this effect's project and capability snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, available, enabled]);

  useEffect(() => {
    if (skipCacheWrite.current) {
      skipCacheWrite.current = false;
      return;
    }
    graphSessions.set(project, { overview, search, results, selection, detail, group, items, groupCursor, searchCursor });
  }, [project, overview, search, results, selection, detail, group, items, groupCursor, searchCursor]);

  const loadGroup = (key, cursor = '') => {
    const request = ++requestIds.current.browse;
    const requestedProject = project;
    setGroup(key);
    setLoading(true);
    getGraph(requestedProject, { action: 'notes', group: key, limit: '50', ...(cursor ? { cursor } : {}) })
      .then((data) => {
        if (projectRef.current !== requestedProject || requestIds.current.browse !== request) return;
        setItems((old) => cursor ? [...old, ...data.items] : data.items);
        setGroupCursor(data.next_cursor);
        setError('');
      })
      .catch((err) => {
        if (projectRef.current === requestedProject && requestIds.current.browse === request) setError(errorText(err));
      })
      .finally(() => {
        if (projectRef.current === requestedProject && requestIds.current.browse === request) setLoading(false);
      });
  };

  const loadMoreGroups = () => {
    if (!overview?.next_cursor) return;
    const request = ++requestIds.current.overview;
    const requestedProject = project;
    setLoading(true);
    getGraph(requestedProject, { action: 'overview', limit: '24', cursor: overview.next_cursor })
      .then((next) => {
        if (projectRef.current !== requestedProject || requestIds.current.overview !== request) return;
        setOverview((old) => ({ ...next, groups: [...old.groups, ...next.groups] }));
        setError('');
      })
      .catch((err) => {
        if (projectRef.current === requestedProject && requestIds.current.overview === request) setError(errorText(err));
      })
      .finally(() => {
        if (projectRef.current === requestedProject && requestIds.current.overview === request) setLoading(false);
      });
  };

  const runSearch = (cursor = '') => {
    const query = search.trim();
    if (!query) {
      setResults([]);
      setSearchCursor(null);
      return;
    }
    const request = ++requestIds.current.search;
    const requestedProject = project;
    setLoading(true);
    getGraph(requestedProject, { action: 'search', query, origin: 'all', limit: '25', ...(cursor ? { cursor } : {}) })
      .then((data) => {
        if (projectRef.current !== requestedProject || searchRef.current.trim() !== query || requestIds.current.search !== request) return;
        setResults((old) => cursor ? [...old, ...data.items] : data.items);
        setSearchCursor(data.next_cursor);
        setError('');
      })
      .catch((err) => {
        if (projectRef.current === requestedProject && requestIds.current.search === request) setError(errorText(err));
      })
      .finally(() => {
        if (projectRef.current === requestedProject && requestIds.current.search === request) setLoading(false);
      });
  };

  const selectNote = (id) => {
    if (!id) return;
    const request = ++requestIds.current.detail;
    const requestedProject = project;
    setSelection(id);
    setDetail(null);
    setLoading(true);
    getGraph(requestedProject, { action: 'detail', id, limit: '25' })
      .then((data) => {
        if (projectRef.current !== requestedProject || requestIds.current.detail !== request) return;
        setDetail(data);
        setError('');
      })
      .catch((err) => {
        if (projectRef.current === requestedProject && requestIds.current.detail === request) setError(errorText(err));
      })
      .finally(() => {
        if (projectRef.current === requestedProject && requestIds.current.detail === request) setLoading(false);
      });
  };

  const loadRelationships = (direction) => {
    if (!detail) return;
    const cursor = detail[direction]?.next_cursor;
    if (!cursor) return;
    const request = ++requestIds.current.detail;
    const requestedProject = project;
    const requestedId = detail.note.id;
    setLoading(true);
    getGraph(requestedProject, { action: 'detail', id: requestedId, limit: '25', [`${direction}_cursor`]: cursor })
      .then((data) => {
        if (projectRef.current !== requestedProject || requestIds.current.detail !== request || selection !== requestedId) return;
        setDetail((old) => ({
          ...data,
          [direction]: { ...data[direction], items: [...old[direction].items, ...data[direction].items] },
        }));
        setError('');
      })
      .catch((err) => {
        if (projectRef.current === requestedProject && requestIds.current.detail === request) setError(errorText(err));
      })
      .finally(() => {
        if (projectRef.current === requestedProject && requestIds.current.detail === request) setLoading(false);
      });
  };

  const baseNotes = overview?.graph?.nodes ?? [];
  const baseEdges = overview?.graph?.edges ?? [];
  const notes = useMemo(() => {
    const map = new Map(baseNotes.map((note) => [note.id, note]));
    if (detail) {
      addCanvasNote(map, detail.note);
      for (const edge of detail.outgoing.items) {
        if (edge.status === 'resolved' && edge.form !== 'symbol' && edge.target_id) {
          addCanvasNote(map, { id: edge.target_id, title: edge.target_title, origin: edge.target_origin, source_path: edge.target });
        }
      }
      for (const edge of detail.backlinks.items) {
        addCanvasNote(map, { id: edge.source_id, title: edge.source_title, origin: edge.source_origin });
      }
    }
    const rows = [...map.values()];
    if (rows.length > (overview?.visual_limit ?? 120) && detail) {
      const keep = rows.filter((note) => note.id !== selection).slice(0, (overview?.visual_limit ?? 120) - 1);
      const selected = rows.find((note) => note.id === selection);
      return [...keep, ...(selected ? [selected] : [])];
    }
    return rows.slice(0, overview?.visual_limit ?? 120);
  }, [baseNotes, detail, overview?.visual_limit, selection]);
  const positions = useMemo(() => positionNotes(notes), [notes]);
  const graphEdges = useMemo(() => {
    const list = [...baseEdges];
    if (detail) {
      for (const edge of detail.outgoing.items) {
        if (edge.status === 'resolved' && edge.form !== 'symbol' && edge.target_id) {
          list.push({ id: `${detail.note.id}>${edge.target_id}>${edge.form}>${edge.location?.line ?? 0}:${edge.location?.column ?? 0}`, from: detail.note.id, to: edge.target_id, type: edge.form });
        }
      }
      for (const edge of detail.backlinks.items) {
        list.push({ id: `${edge.source_id}>${detail.note.id}>${edge.type}>${edge.location?.line ?? 0}:${edge.location?.column ?? 0}`, from: edge.source_id, to: detail.note.id, type: edge.type });
      }
    }
    const noteIds = new Set(notes.map((note) => note.id));
    return [...new Map(list.filter((edge) => noteIds.has(edge.from) && noteIds.has(edge.to)).map((edge) => [edge.id, edge])).values()];
  }, [baseEdges, detail, notes]);
  const nodes = notes.map((note) => ({
    id: note.id,
    type: 'note',
    position: positions.get(note.id) ?? { x: 0, y: 0 },
    data: note,
    selected: selection === note.id,
    ariaLabel: `${note.title}, ${note.origin}. Enter to inspect.`,
  }));
  const flowEdges = graphEdges.map((edge) => ({
    id: edge.id,
    source: edge.from,
    target: edge.to,
    label: edge.type,
    markerEnd: { type: MarkerType.ArrowClosed, color: '#77859a' },
    style: { stroke: '#77859a' },
    labelStyle: { fill: '#aab4c3', fontSize: 9 },
  }));

  const renderRelation = (edge, direction, index) => {
    if (direction === 'out' && edge.form === 'symbol') {
      if (edge.status === 'resolved' && edge.symbol?.canonical_id && edge.target_id === edge.symbol.canonical_id) {
        return (
          <button className="notegraph-rel" key={`symbol-${edge.file_path}-${edge.qualified_name}-${index}`} onClick={() => onOpenCodeTrace?.(edge.symbol)}>
            <span>Open linked code trace</span>
            <b>{edge.qualified_name}</b>
            <small>{edge.file_path}</small>
          </button>
        );
      }
      return (
        <div className="notegraph-rel notegraph-status" key={`symbol-${edge.file_path}-${edge.qualified_name}-${index}`}>
          <span>Linked symbol · {edge.status ?? 'pending'}</span>
          <b>{edge.qualified_name}</b>
          <small>{edge.file_path}</small>
        </div>
      );
    }
    if (direction === 'out' && edge.status !== 'resolved') {
      return (
        <div className="notegraph-rel notegraph-status" key={`out-${edge.target}-${edge.location?.line ?? index}-${edge.location?.column ?? 0}`}>
          <span>→ {edge.form ?? 'link'} · {edge.status}</span>
          <b>{edge.target ?? 'Unknown target'}</b>
          {edge.candidates?.length > 0 && <small>Candidates: {edge.candidates.join(', ')}</small>}
          {edge.location && <small>line {edge.location.line}</small>}
        </div>
      );
    }
    const targetId = direction === 'out' ? edge.target_id : edge.source_id;
    const title = direction === 'out' ? edge.target_title ?? edge.target_id : edge.source_title ?? edge.source_id;
    return (
      <button className="notegraph-rel" key={`${direction}-${targetId}-${edge.location?.line ?? index}-${edge.location?.column ?? 0}`} onClick={() => selectNote(targetId)}>
        <span>{direction === 'out' ? '→' : '←'} {edge.form ?? edge.type ?? 'link'}</span>
        <b>{title}</b>
        <small>{direction === 'out' ? edge.target_origin ?? '' : edge.source_origin ?? ''}{edge.location ? ` · line ${edge.location.line}` : ''}</small>
      </button>
    );
  };

  return (
    <div className="notegraph-wrap">
      <div className="notegraph-toolbar">
        <strong>Whole project</strong>
        <span className="graph-muted">{overview ? `${overview.totals.notes} notes · ${overview.totals.groups} groups` : ''}</span>
        <span className={`notegraph-fresh ${overview?.freshness === 'current' ? 'current' : 'pending'}`}>
          {overview?.freshness ?? (loading ? 'Loading' : 'unavailable')}
        </span>
        <button onClick={loadOverview} disabled={loading || !available}>Refresh</button>
      </div>
      {error && <div className="banner info" role="status">{error}</div>}
      {!available ? (
        <div className="empty" role="status">
          <b>Whole-project note graph unavailable</b>
          <span>This server does not advertise the note graph capability. Current trace and Table remain available.</span>
        </div>
      ) : (
        <div className="graph-workspace notegraph-workspace">
          <aside className="graph-sidebar graph-filters">
            <h3>Browse notes</h3>
            <label htmlFor="note-graph-search">Search all eligible notes</label>
            <div className="notegraph-search">
              <input
                id="note-graph-search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') runSearch(); }}
                placeholder="Title or note text"
              />
              <button onClick={() => runSearch()} disabled={loading}>Search</button>
            </div>
            {results.length > 0 && (
              <>
                <h4>Search results</h4>
                <ul className="notegraph-list">
                  {results.map((note) => (
                    <li key={note.id}>
                      <button className={selection === note.id ? 'selected' : ''} onClick={() => selectNote(note.id)}>
                        <b>{note.title}</b>
                        <small>{note.origin} · {note.source_path ?? note.id}</small>
                        <span>{note.excerpt}</span>
                      </button>
                    </li>
                  ))}
                </ul>
                {searchCursor && <button onClick={() => runSearch(searchCursor)}>More results</button>}
              </>
            )}
            <h4>Origin and folder groups</h4>
            {(overview?.groups ?? []).map((row) => (
              <button key={row.key} className={`notegraph-group${group === row.key ? ' selected' : ''}`} onClick={() => loadGroup(row.key)}>
                <span>{row.label || row.origin}</span>
                <small>{row.note_count}</small>
              </button>
            ))}
            {overview?.has_more && <button onClick={loadMoreGroups}>More groups</button>}
            {group && (
              <>
                <h4>{group} notes</h4>
                <ul className="notegraph-list">
                  {items.map((note) => (
                    <li key={note.id}>
                      <button className={selection === note.id ? 'selected' : ''} onClick={() => selectNote(note.id)}>
                        <b>{note.title}</b>
                        <small>{note.origin} · {note.source_path ?? note.id}</small>
                        <span>{note.excerpt}</span>
                      </button>
                    </li>
                  ))}
                </ul>
                {groupCursor && <button onClick={() => loadGroup(group, groupCursor)}>More notes</button>}
              </>
            )}
          </aside>
          <section className="network-canvas notegraph-canvas" aria-label="Whole-project note network">
            {nodes.length ? (
              <ReactFlow
                nodes={nodes}
                edges={flowEdges}
                nodeTypes={nodeTypes}
                onNodeClick={(_, node) => selectNote(node.id)}
                onPaneClick={() => { setSelection(null); setDetail(null); requestIds.current.detail++; setLoading(false); }}
                fitView
                fitViewOptions={{ padding: 0.2 }}
                minZoom={0.15}
                nodesConnectable={false}
                proOptions={{ hideAttribution: true }}
              >
                <Background gap={24} size={1} />
                <Controls showInteractive={false} />
              </ReactFlow>
            ) : (
              <div className="graph-empty">{loading ? 'Loading note graph…' : 'No notes in the visual overview. Browse groups or search to find a note.'}</div>
            )}
          </section>
          <aside className="graph-sidebar graph-details" aria-live="polite">
            <h3>Note details</h3>
            {detail ? (
              <>
                <span className="graph-kicker">{detail.note.origin}{detail.note.archived ? ' · archived' : ''}</span>
                <h4>{detail.note.title}</h4>
                <p className="graph-muted">{detail.note.source_path ?? detail.note.id}</p>
                {detail.body_truncated && <p className="graph-notice">Body preview is capped at 64 KiB.</p>}
                <div className="notegraph-body">{detail.body}</div>
                <h4>Relationships ({detail.outgoing.total + detail.backlinks.total})</h4>
                {detail.outgoing.items.map((edge, index) => renderRelation(edge, 'out', index))}
                {detail.outgoing.next_cursor && <button onClick={() => loadRelationships('outgoing')}>More outgoing relationships</button>}
                {detail.backlinks.items.map((edge, index) => renderRelation(edge, 'in', index))}
                {detail.backlinks.next_cursor && <button onClick={() => loadRelationships('backlinks')}>More backlinks</button>}
              </>
            ) : (
              <p className="graph-muted">Select a note from the canvas, group list, or search results.</p>
            )}
          </aside>
        </div>
      )}
      {overview?.visual_truncated && (
        <p className="graph-muted notegraph-cap">
          The canvas shows up to {overview.visual_limit} notes and relationships. Use groups or search to reach every eligible note; paging uses the captured generation.
        </p>
      )}
    </div>
  );
}
