// Compact text renderers for MCP tool output. No dependencies.

const SCALAR_TYPES = new Set(['string', 'number', 'boolean']);

function isScalar(v) {
  return SCALAR_TYPES.has(typeof v);
}

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function sanitize(s) {
  return s.replace(/[\t\r\n]/g, ' ');
}

export function cell(v) {
  let s;
  if (v === null || v === undefined) s = '';
  else if (Array.isArray(v)) s = v.map((x) => cell(x)).join(',');
  else if (isPlainObject(v)) s = JSON.stringify(v);
  else s = String(v);
  return sanitize(s);
}

export function tsv(rows) {
  if (!rows || rows.length === 0) return '(0 rows)';
  const header = [];
  const seen = new Set();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        header.push(key);
      }
    }
  }
  const lines = [header.join('\t')];
  for (const row of rows) {
    lines.push(header.map((key) => cell(row[key])).join('\t'));
  }
  return lines.join('\n');
}

function isTabularRow(row) {
  if (!isPlainObject(row)) return false;
  return Object.values(row).every(
    (v) => v === null || isScalar(v) || (Array.isArray(v) && v.every(isScalar)),
  );
}

export function renderQueryGraph(out) {
  const rows = out.rows ?? [];
  if (rows.every(isTabularRow)) {
    return tsv(rows) + (out.truncated ? '\n# truncated at 500 rows' : '');
  }
  return JSON.stringify(out);
}

export function renderSearchGraph(out) {
  const body = tsv(
    (out.results ?? []).map((r) => ({
      qualified_name: r.qualified_name,
      labels: r.labels,
      file_path: r.file_path,
      start_line: r.start_line,
    })),
  );
  return out.has_more ? body + `\n# has_more offset=${out.offset + out.limit}` : body;
}

export function renderTrace(out) {
  if (out && out.status) {
    const lines = [`status\t${out.status}`];
    if (out.hops !== null && out.hops !== undefined) lines.push(`hops\t${out.hops}`);
    if (out.max_hops !== null && out.max_hops !== undefined) lines.push(`max_hops\t${out.max_hops}`);
    if (Array.isArray(out.path) && out.path.length) {
      lines.push(tsv(out.path.map((n) => ({
        qualified_name: n.qualified_name,
        file_path: n.file_path,
        start_line: n.start_line,
        end_line: n.end_line,
      }))));
    }
    if (Array.isArray(out.path_edges) && out.path_edges.length) {
      lines.push('edge evidence', tsv(out.path_edges.map((e) => ({
        from: e.from, to: e.to, type: e.type, line: e.line, provenance: e.provenance, call_trust: e.call_trust,
      }))));
    }
    return lines.join('\n');
  }
  return tsv(
    (out.nodes ?? []).map((n) => ({
      hops: n.hops,
      qualified_name: n.qualified_name,
      labels: n.labels,
      file_path: n.file_path,
      start_line: n.start_line,
      ...(n.edge_evidence ? { edge_evidence: n.edge_evidence } : {}),
    })),
  );
}

export function renderSearchCode(out) {
  const matches = out.matches ?? [];
  if (matches.length === 0) return '0 matches';
  const lines = matches.map((m) => `${m.file}:${m.line}:${m.text}`);
  let body = lines.join('\n');
  if (out.truncated) body += '\n# truncated, raise limit or narrow pattern';
  return body;
}

export function renderSearchDocuments(out) {
  return JSON.stringify({
    results: out.results ?? [],
    limit: out.limit,
    has_more: !!out.has_more,
    partial: !!out.partial,
    truncated_sources: out.truncated_sources ?? 0,
    skipped_documents: out.skipped_documents ?? 0,
    truncated: !!out.truncated,
  });
}

export function renderSnippet(out) {
  return `${out.file_path}:${out.start_line}-${out.end_line}\n${out.code}`;
}

export function renderChanges(out) {
  const added = out.added ?? [];
  const modified = out.modified ?? [];
  const removed = out.removed ?? [];
  const gitDirty = out.git_dirty ?? [];

  if (out.clean && gitDirty.length === 0) {
    return 'clean' + (out.head_sha ? ' @' + out.head_sha.slice(0, 7) : '');
  }

  const lines = [];
  for (const p of added) lines.push('A ' + p);
  for (const p of modified) lines.push('M ' + p);
  for (const p of removed) lines.push('D ' + p);
  const listed = new Set([...added, ...modified, ...removed]);
  for (const p of gitDirty) {
    if (!listed.has(p)) lines.push('G ' + p);
  }
  if (out.stale) lines.push('# index is behind: run index_repository');
  return lines.join('\n');
}

export function renderLocate(o) {
  const lines = o.note ? [o.note] : [];
  if (o.hits) {
    lines.push('# no match', ...o.hits.map(h => `${h.file}:${h.line}: ${h.text}`));
    if (o.more_hits) lines.push('# more text matches');
  } else if (o.matches) {
    for (const m of o.matches) lines.push(`${m.qualified_name}\t${m.file_path}:${m.start_line} ${m.signature}`.trimEnd());
    if (o.more_matches) lines.push(`# +${o.more_matches} more matches`);
  } else {
    lines.push(`${o.file_path}:${o.start_line}-${o.end_line} ${o.qualified_name}`, o.code);
    if (o.more_lines) lines.push(`# ... ${o.more_lines} more lines`);
    if (o.stored_cut) lines.push('# stored copy cut at 8192 characters');
    lines.push(`callers ${o.caller_count}` + (o.hidden ? ` (+${o.hidden} in tests)` : ''));
    for (const c of o.callers) {
      lines.push(`${c.file_path}:${c.lines.join(',') || c.start_line} ${c.name}${c.ambiguous ? '?' : ''}` + (c.text ? ': ' + c.text : '') +
        ` [evidence: ${(c.provenance ?? []).join(',') || 'extracted'}; call trust: ${(c.call_trust ?? []).join(',') || 'untrusted'}]`);
    }
    if (o.caller_count > o.callers.length) lines.push(`# +${o.caller_count - o.callers.length} more callers`);
    if (o.candidate_callers?.length) {
      lines.push(`inferred candidates ${o.candidate_caller_count}`);
      for (const c of o.candidate_callers) lines.push(`${c.file_path}:${c.lines.join(',') || c.start_line} ${c.name}?` + (c.text ? ': ' + c.text : '') +
        ` [evidence: ${(c.provenance ?? []).join(',') || 'inferred'}; call trust: ${(c.call_trust ?? []).join(',') || 'untrusted'}]`);
      if (o.candidate_caller_count > o.candidate_callers.length) lines.push(`# +${o.candidate_caller_count - o.candidate_callers.length} more inferred candidates`);
    }
    if (o.definitions > 3) lines.push(`# callers may be incomplete: ${o.definitions} definitions share this name; check search_code`);
  }
  if (o.note_backlinks) {
    lines.push(`note backlinks ${o.note_backlinks.items.length}${o.note_backlinks.has_more ? '+' : ''}`);
    for (const note of o.note_backlinks.items) lines.push(`note:${JSON.stringify(String(note.id)).slice(1,-1)}`);
    if (o.note_backlinks.partial) lines.push('# note backlinks are partial');
  }
  return lines.join('\n');
}

// check_changes: header, notes, then findings (already ordered) cut at max_findings.
const sha7 = (sha) => (sha ? sha.slice(0, 7) : 'none');
const quoteOutput = (value) => JSON.stringify(String(value)).replace(/[\u007f-\u009f\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function renderArchitecture(out) {
  if (!out.refactor_candidates) return JSON.stringify(out, null, 2);
  const c = out.refactor_candidates;
  const legacy = Object.fromEntries(Object.entries(out).filter(([key]) => key !== 'refactor_candidates'));
  const lines = [JSON.stringify(legacy, null, 2)];
  lines.push(`refactor candidates ${c.status}${c.reason ? ` reason ${c.reason}` : ''} order ${c.order ?? 'unknown'} revision ${c.revision ?? 'unknown'} window ${c.window_start ?? 'unknown'}..${c.window_end ?? 'unknown'}`);
  const metric = (v) => v === null || v === undefined ? 'unknown' : v;
  lines.push(`files ${c.files?.length ?? 0}/${c.file_total ?? 0} median ${metric(c.file_median_lines)}`);
  for (const f of c.files ?? []) lines.push(`${quoteOutput(f.path)} lines ${metric(f.physical_lines)} commits ${metric(f.recent_commits)} calling files ${metric(f.calling_files)} called files ${metric(f.called_files)}`);
  lines.push(`folders ${c.folders?.length ?? 0}/${c.folder_total ?? 0} median ${metric(c.folder_median_lines)}`);
  for (const f of c.folders ?? []) lines.push(`${quoteOutput(f.path)} lines ${metric(f.physical_lines)} commits ${metric(f.recent_commits)} calling files ${metric(f.calling_files)} called files ${metric(f.called_files)}`);
  if (c.omitted_files_without_source_facts > 0) lines.push(`files omitted without source facts ${c.omitted_files_without_source_facts}`);
  return lines.join('\n');
}
export function renderChangeCheck(o) {
  const head = `base ${o.base ?? 'unknown'}, ${o.files ?? 'unknown'} files changed, ${o.clean ? 'clean' : `${o.blocking} blocking`}`;
  const s = o.summary;
  const evidence = `base ${sha7(o.base_sha)} head ${sha7(o.head_sha)} index ${sha7(o.index_sha)} | A${s.files.A} M${s.files.M} D${s.files.D} | ` +
    `changed ${s.symbols_changed} removed ${s.symbols_removed} callers ${s.callers} (trusted ${s.callers_by_trust.trusted})`;
  const lines = [head, evidence, ...(o.notes ?? [])];
  const shown = o.items.slice(0, o.max_findings);
  for (const i of shown) lines.push([i.severity, i.rule, i.where, i.message].filter(Boolean).join(' ') + (i.call_trust ? ` [${i.call_trust}]` : ''));
  if (o.items.length > shown.length) lines.push(`# +${o.items.length - shown.length} more, raise max_findings`);
  const linked = o.linked_notes;
  if (linked && (linked.items?.length || linked.status !== 'complete')) {
    const shownNotes = (linked.items ?? []).slice(0, 10);
    lines.push(`linked authored notes ${shownNotes.length}`);
    for (const note of shownNotes) {
      lines.push(`note ${quoteOutput(note.id)} ${quoteOutput(note.title)}`);
      for (const match of (note.matches ?? []).slice(0, 3)) {
        lines.push(`  ${quoteOutput(match.file_path)} ${quoteOutput(match.qualified_name)} ${quoteOutput(match.change)}`);
      }
      if (note.more_matches) lines.push(`  # +${note.more_matches} more matches`);
    }
    if (linked.omitted) lines.push(`# +${linked.omitted} more notes`);
    if (linked.status !== 'complete') lines.push(`# linked notes ${linked.status} (${(linked.reasons ?? []).join(', ')})`);
  }
  return lines.join('\n');
}

// check_overlap: scope line with pair risk counts, one line per pair, notes, then findings (already capped).
const RISK_ORDER = ['high', 'unknown', 'medium', 'low'];
export function renderOverlapCheck(o) {
  const counts = {};
  for (const p of o.pairs) counts[p.risk] = (counts[p.risk] ?? 0) + 1;
  const risks = RISK_ORDER.filter((r) => counts[r]).map((r) => `${r} ${counts[r]}`).join(' ') || 'none';
  const pairWord = o.pairs.length === 1 ? 'pair' : 'pairs';
  const lines = [`# ${o.scope} | ${o.refs.length} refs, ${o.pairs.length} ${pairWord} | ${risks}`];
  for (const p of o.pairs) {
    const mb = p.merge_base ? p.merge_base.slice(0, 7) : 'none';
    lines.push(`PAIR ${p.a} ${p.b} risk ${p.risk} level ${p.level}${p.stacked ? ' stacked' : ''} merge-base ${mb} (${p.risk_reason})`);
    for (const s of p.shared_symbols ?? []) lines.push(`symbols both changed: ${s.file} ${s.symbol} (${s.a}/${s.b})`);
    if (p.shared_symbols_truncated) lines.push('symbols both changed: more not listed (cap 100 per pair)');
    for (const e of p.symbols_not_compared ?? []) lines.push(`symbols not compared: ${e.file} (${e.reason})`);
    if (p.order_hint) lines.push(`order: ${p.order_hint.first} before ${p.order_hint.then} (${p.order_hint.reason})`);
    else if (p.order_hint_status === 'cycle') lines.push('order: cycle, no hint (imports go both ways)');
    else if (p.order_hint_status === 'incomplete') lines.push('order: incomplete, no hint (a changed file was not read or parsed, or the deadline passed)');
    else if (p.order_hint_status === 'removed_import') lines.push('order: no hint (an import uses an export that a ref removed)');
    if (p.order_hint?.evidence_truncated) lines.push('order evidence: more not listed (cap 100 per pair)');
    if (p.imports_removed_symbols_truncated) lines.push('imports of removed symbols: more not listed (cap 100 per pair)');
  }
  lines.push(...(o.notes ?? []));
  for (const i of o.items) lines.push([i.severity, i.rule, i.where, i.message].filter(Boolean).join(' '));
  if (o.omitted) lines.push(`# +${o.omitted} more, raise max_findings`);
  return lines.join('\n');
}
