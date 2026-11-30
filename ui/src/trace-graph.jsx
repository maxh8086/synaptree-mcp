import React, { useMemo, useState } from 'react';
import { Background, Controls, Handle, MarkerType, Position, ReactFlow } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import './trace-graph.css';
import { traceEdgeKey } from './graph-keys.js';

const colors = {
  CALLS: '#ff7a4d',
  CALL_REFERENCE: '#4dd0e1',
  USAGE: '#8b7bff',
  IMPLEMENTS: '#3ddc97',
  INHERITS: '#3ddc97',
  USES_TYPE: '#b0b6c3',
};

function GraphNode({ data, selected }) {
  return (
    <div className={`network-node${selected ? ' selected' : ''}`} style={{ '--accent': data.color }}>
      <Handle type="target" position={Position.Left} />
      <b>{data.name}</b>
      <small>{data.kind} · {data.file || 'no file'}</small>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

const nodeTypes = { graphNode: GraphNode };

export function layoutNetwork(trace) {
  const ids = trace.nodes.map((node) => node.id);
  const root = trace.rootId && ids.includes(trace.rootId) ? trace.rootId : ids[0];
  const adjacency = new Map(ids.map((id) => [id, new Set()]));
  for (const edge of trace.edges) {
    adjacency.get(edge.from)?.add(edge.to);
    adjacency.get(edge.to)?.add(edge.from);
  }

  const distance = new Map(root ? [[root, 0]] : []);
  let frontier = root ? [root] : [];
  while (frontier.length) {
    const next = [];
    for (const id of frontier) {
      for (const target of [...(adjacency.get(id) ?? [])].sort()) {
        if (distance.has(target)) continue;
        distance.set(target, distance.get(id) + 1);
        next.push(target);
      }
    }
    frontier = next;
  }

  const rings = new Map();
  for (const id of ids) {
    const ring = distance.get(id) ?? 99;
    const values = rings.get(ring) ?? [];
    values.push(id);
    rings.set(ring, values);
  }

  const positions = new Map();
  for (const [ring, values] of [...rings].sort(([a], [b]) => a - b)) {
    values.sort();
    const radius = ring === 0 ? 0 : Math.min(740, 190 + ring * 125);
    const phase = (ring % 2) * Math.PI / values.length;
    values.forEach((id, index) => {
      const angle = 2 * Math.PI * index / values.length + phase;
      positions.set(id, ring === 0 ? { x: 0, y: 0 } : { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius });
    });
  }
  return positions;
}

export function TraceGraph({ trace, selected, selEdge, onSelectNode, onSelectEdge, onReroot, project, theme = 'dark' }) {
  const [query, setQuery] = useState('');
  const [kinds, setKinds] = useState(new Set());
  const [types, setTypes] = useState(new Set());
  const nodeById = useMemo(() => new Map(trace.nodes.map((node) => [node.id, node])), [trace.nodes]);
  const allKinds = useMemo(() => [...new Set(trace.nodes.map((node) => node.kind))].sort(), [trace.nodes]);
  const allTypes = useMemo(() => [...new Set(trace.edges.map((edge) => edge.type))].sort(), [trace.edges]);
  const visibleNodes = useMemo(() => trace.nodes.filter((node) => (
    (!kinds.size || kinds.has(node.kind))
      && `${node.name} ${node.file}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())
  )), [trace.nodes, kinds, query]);
  const visibleIds = new Set(visibleNodes.map((node) => node.id));
  const visibleEdges = trace.edges
    .map((edge, index) => ({ edge, index }))
    .filter(({ edge }) => (!types.size || types.has(edge.type)) && visibleIds.has(edge.from) && visibleIds.has(edge.to));
  const positions = useMemo(() => layoutNetwork(trace), [trace]);
  const nodes = visibleNodes.map((node) => ({
    id: node.id,
    type: 'graphNode',
    position: positions.get(node.id) ?? { x: 0, y: 0 },
    data: { ...node, color: node.id === trace.rootId ? '#ff7a4d' : (colors[node.kind] ?? '#4dd0e1') },
    selected: node.id === selected,
    ariaLabel: `${node.kind} ${node.name} in ${node.file}. Enter to select; double-click to re-root.`,
  }));
  const edges = visibleEdges.map(({ edge, index }) => {
    const key = traceEdgeKey(edge);
    const color = colors[edge.type] ?? '#b0b6c3';
    return {
      id: `current-edge-${key}`,
      source: edge.from,
      target: edge.to,
      selected: selEdge === key,
      markerEnd: { type: MarkerType.ArrowClosed, color },
      style: { stroke: color, strokeWidth: selEdge === key ? 3 : 1.5 },
      label: edge.type,
      labelStyle: { fill: color, fontSize: 10 },
      data: { key, index },
    };
  });
  const pickedEdge = selEdge == null ? null : trace.edges.find((edge) => traceEdgeKey(edge) === selEdge);
  const picked = pickedEdge ? null : nodeById.get(selected);
  const toggle = (set, setValue, key) => {
    const next = new Set(set);
    next.has(key) ? next.delete(key) : next.add(key);
    setValue(next);
  };
  const hiddenSelected = selected && !visibleIds.has(selected);
  const hiddenSelectedEdge = selEdge && !visibleEdges.some(({ edge }) => traceEdgeKey(edge) === selEdge);

  return (
    <div className="graph-workspace" aria-label={`Current trace graph for ${project}`}>
      <aside className="graph-sidebar graph-filters">
        <h3>Explore trace</h3>
        <label htmlFor="trace-graph-search">Find in trace</label>
        <input id="trace-graph-search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Symbol or file" />
        <fieldset>
          <legend>Node kinds</legend>
          {allKinds.map((kind) => (
            <label className="graph-check" key={kind}>
              <input type="checkbox" checked={!kinds.size || kinds.has(kind)} onChange={() => toggle(kinds, setKinds, kind)} />
              {kind}
            </label>
          ))}
        </fieldset>
        <fieldset>
          <legend>Relationships</legend>
          {allTypes.map((type) => (
            <label className="graph-check" key={type}>
              <input type="checkbox" checked={!types.size || types.has(type)} onChange={() => toggle(types, setTypes, type)} />
              <i style={{ '--edge-color': colors[type] ?? '#b0b6c3' }} />
              {type}
            </label>
          ))}
        </fieldset>
        <p className="graph-muted">{visibleNodes.length} of {trace.nodes.length} nodes · {visibleEdges.length} relationships</p>
        {(hiddenSelected || hiddenSelectedEdge) && (
          <div role="status" className="graph-notice">
            Selected item is filtered out.
            <button onClick={() => { setQuery(''); setKinds(new Set()); setTypes(new Set()); }}>Clear filters</button>
          </div>
        )}
      </aside>
      <section className="network-canvas" aria-label="Interactive relationship network">
        {nodes.length ? (
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodeClick={(_, node) => onSelectNode(node.id)}
            onNodeDoubleClick={(_, node) => onReroot(node.id)}
            onEdgeClick={(_, edge) => onSelectEdge(edge.data.key)}
            onPaneClick={() => { onSelectNode(null); onSelectEdge(null); }}
            fitView
            fitViewOptions={{ padding: 0.2 }}
            minZoom={0.15}
            nodesConnectable={false}
            colorMode={theme}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={24} size={1} />
            <Controls showInteractive={false} />
          </ReactFlow>
        ) : (
          <div className="graph-empty">No visible nodes match these filters.</div>
        )}
      </section>
      <aside className="graph-sidebar graph-details" aria-live="polite">
        <h3>Details</h3>
        {pickedEdge ? (
          <>
            <span className="graph-kicker">Relationship</span>
            <h4>{pickedEdge.type}</h4>
            <p>{nodeById.get(pickedEdge.from)?.name ?? pickedEdge.from}</p>
            <p className="graph-muted">to</p>
            <p>{nodeById.get(pickedEdge.to)?.name ?? pickedEdge.to}</p>
            <button onClick={() => onReroot(pickedEdge.from)}>Trace from source</button>
          </>
        ) : picked ? (
          <>
            <span className="graph-kicker">{picked.kind}</span>
            <h4>{picked.name}</h4>
            <p>{picked.file}</p>
            <p className="graph-muted">
              {trace.edges.filter((edge) => edge.to === picked.id).length} incoming · {trace.edges.filter((edge) => edge.from === picked.id).length} outgoing
            </p>
            <button onClick={() => onReroot(picked.id)}>Set as trace root</button>
          </>
        ) : (
          <p className="graph-muted">Select a node or relationship to inspect it.</p>
        )}
      </aside>
    </div>
  );
}
