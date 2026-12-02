import test from 'node:test';
import assert from 'node:assert/strict';
import { cell, tsv, renderQueryGraph, renderSearchGraph, renderTrace, renderSearchCode, renderSnippet, renderChanges, renderChangeCheck, renderArchitecture } from '../../src/compact.js';

test('cell: null and undefined become empty string', () => {
  assert.equal(cell(null), '');
  assert.equal(cell(undefined), '');
});

test('cell: scalars use String()', () => {
  assert.equal(cell('abc'), 'abc');
  assert.equal(cell(42), '42');
  assert.equal(cell(true), 'true');
});

test('cell: arrays join with comma', () => {
  assert.equal(cell(['Function', 'Method']), 'Function,Method');
  assert.equal(cell([]), '');
});

test('cell: plain objects become JSON', () => {
  assert.equal(cell({ a: 1, b: 'x' }), '{"a":1,"b":"x"}');
});

test('cell: tabs, CR and LF are replaced with a single space', () => {
  assert.equal(cell('a\tb\r\nc\nd'), 'a b  c d');
});

test('tsv: escapes tab/CR/LF in values', () => {
  const out = tsv([{ k: 'x\ty', v: 'l1\nl2\r' }]);
  assert.equal(out, 'k\tv\nx y\tl1 l2 ');
});

test('tsv: empty rows return (0 rows)', () => {
  assert.equal(tsv([]), '(0 rows)');
});

test('tsv: header is union of keys in first-seen order', () => {
  const out = tsv([
    { b: 1, a: 2 },
    { c: 3, a: 4 },
  ]);
  assert.equal(out, 'b\ta\tc\n1\t2\t\n\t4\t3');
});

test('tsv: missing keys render as empty cells', () => {
  const out = tsv([{ x: 'one' }, { x: 'two', y: null }]);
  assert.equal(out, 'x\ty\none\t\ntwo\t');
});

test('renderQueryGraph: tabular rows render as TSV', () => {
  const out = renderQueryGraph({ rows: [{ name: 'f', tags: ['a', 'b'], n: null }], truncated: false });
  assert.equal(out, 'name\ttags\tn\nf\ta,b\t');
});

test('renderQueryGraph: truncation marker appended', () => {
  const out = renderQueryGraph({ rows: [{ n: 1 }], truncated: true });
  assert.equal(out, 'n\n1\n# truncated at 500 rows');
});

test('renderQueryGraph: non-scalar row falls back to JSON', () => {
  const out = { rows: [{ nested: { a: 1 } }], truncated: false };
  assert.equal(renderQueryGraph(out), JSON.stringify(out));
});

test('renderQueryGraph: array containing objects falls back to JSON', () => {
  const out = { rows: [{ list: [{ a: 1 }] }], truncated: false };
  assert.equal(renderQueryGraph(out), JSON.stringify(out));
});

test('renderSearchGraph: renders selected columns and no marker when has_more is false', () => {
  const out = renderSearchGraph({
    results: [{ qualified_name: 'a.b', labels: ['Function'], file_path: 'a.js', start_line: 3, extra: 'ignored' }],
    offset: 0,
    limit: 10,
    has_more: false,
  });
  assert.equal(out, 'qualified_name\tlabels\tfile_path\tstart_line\na.b\tFunction\ta.js\t3');
});

test('renderSearchGraph: has_more appends offset marker', () => {
  const out = renderSearchGraph({
    results: [{ qualified_name: 'q', labels: [], file_path: 'f', start_line: 1 }],
    offset: 20,
    limit: 10,
    has_more: true,
  });
  assert.ok(out.endsWith('\n# has_more offset=30'));
});

test('renderTrace: renders hops first as TSV', () => {
  const out = renderTrace({
    nodes: [
      { hops: 1, qualified_name: 'x', labels: ['Function'], file_path: 'x.js', start_line: 5 },
    ],
  });
  assert.equal(out, 'hops\tqualified_name\tlabels\tfile_path\tstart_line\n1\tx\tFunction\tx.js\t5');
});

test('renderTrace: renders directed status and ordered path', () => {
  const out = renderTrace({ status: 'ok', hops: 1, path: [
    { qualified_name: 'a', file_path: 'a.js', start_line: 2, end_line: 3 },
    { qualified_name: 'b', file_path: 'b.js', start_line: 4, end_line: 5 },
  ] });
  assert.equal(out, 'status\tok\nhops\t1\nqualified_name\tfile_path\tstart_line\tend_line\na\ta.js\t2\t3\nb\tb.js\t4\t5');
  assert.equal(renderTrace({ status: 'no_path', hops: null, max_hops: 2, path: [] }), 'status\tno_path\nmax_hops\t2');
  assert.equal(renderTrace({ status: 'hop_limit', hops: null, max_hops: 1, path: [] }), 'status\thop_limit\nmax_hops\t1');
});

test('renderTrace: renders evidence for directed path edges', () => {
  const out = renderTrace({ status: 'ok', hops: 1, path: [{ qualified_name: 'a' }, { qualified_name: 'b' }],
    path_edges: [{ from: 'a', to: 'b', type: 'CALLS', line: 4, provenance: 'resolved', call_trust: 'trusted' }] });
  assert.match(out, /edge evidence\nfrom\tto\ttype\tline\tprovenance\tcall_trust/);
  assert.match(out, /a\tb\tCALLS\t4\tresolved\ttrusted/);
});

test('renderSearchCode: no matches returns 0 matches', () => {
  assert.equal(renderSearchCode({ matches: [] }), '0 matches');
});

test('renderSearchCode: lines are file:line:text', () => {
  const out = renderSearchCode({
    matches: [
      { file: 'a.js', line: 1, text: 'const x' },
      { file: 'b.js', line: 7, text: 'return x' },
    ],
  });
  assert.equal(out, 'a.js:1:const x\nb.js:7:return x');
});

test('renderSearchCode: truncated appends marker', () => {
  const out = renderSearchCode({ matches: [{ file: 'a.js', line: 1, text: 't' }], truncated: true });
  assert.equal(out, 'a.js:1:t\n# truncated, raise limit or narrow pattern');
});

test('renderSnippet: formats header and code', () => {
  const out = renderSnippet({ file_path: 'src/a.js', start_line: 10, end_line: 12, code: 'function f() {}' });
  assert.equal(out, 'src/a.js:10-12\nfunction f() {}');
});

test('renderChanges: clean tree with head sha', () => {
  const out = renderChanges({
    added: [],
    modified: [],
    removed: [],
    git_dirty: [],
    clean: true,
    index_sha: 'abcdef1234',
    head_sha: 'abcdef1234567890',
    stale: false,
  });
  assert.equal(out, 'clean @abcdef1');
});

test('renderChanges: clean with null git_dirty and no head sha', () => {
  const out = renderChanges({ clean: true, git_dirty: null, stale: false });
  assert.equal(out, 'clean');
});

test('renderChanges: dirty output lists A, M, D, then G for unlisted git entries', () => {
  const out = renderChanges({
    added: ['new.js'],
    modified: ['mod.js'],
    removed: ['gone.js'],
    git_dirty: ['new.js', 'mod.js', 'gone.js', 'untracked.txt'],
    clean: false,
    head_sha: 'abc',
    stale: false,
  });
  assert.equal(out, 'A new.js\nM mod.js\nD gone.js\nG untracked.txt');
});

test('renderChanges: G lines do not duplicate A/M/D entries', () => {
  const out = renderChanges({
    added: ['a.js'],
    git_dirty: ['a.js'],
    clean: false,
  });
  assert.equal(out, 'A a.js');
});

test('renderChanges: stale appends warning line', () => {
  const out = renderChanges({ modified: ['m.js'], clean: false, stale: true });
  assert.equal(out, 'M m.js\n# index is behind: run index_repository');
});

test('renderChanges: missing arrays default to empty', () => {
  assert.equal(renderChanges({ clean: false }), '');
});

const changeCheck = (linked_notes, overrides = {}) => ({
  base: 'main', files: 1, clean: false, blocking: 0,
  base_sha: '123456789', head_sha: 'abcdefghi', index_sha: '987654321',
  summary: { files: { A: 0, M: 1, D: 0 }, symbols_changed: 1, symbols_removed: 0, callers: 0, callers_by_trust: { trusted: 0 } },
  notes: [], items: [], max_findings: 1, linked_notes, ...overrides,
});

test('renderChangeCheck appends linked notes after the unchanged legacy prefix and overflow', () => {
  const first =
    { id: 'note:n1', title: 'A"\u0085\u2028B', matches: [
      { file_path: 'src/a.js', qualified_name: 'p.a', change: 'changed' },
      { file_path: 'src/b.js', qualified_name: 'p.b', change: 'removed' },
      { file_path: 'src/c.js', qualified_name: 'p.c', change: 'changed' },
      { file_path: 'src/d.js', qualified_name: 'p.d', change: 'removed' },
    ], more_matches: 1 };
  const notes = [first, ...Array.from({ length: 10 }, (_, i) => ({ id: `note:n${i + 2}`, title: `N${i + 2}`, matches: [], more_matches: 0 }))];
  const out = renderChangeCheck(changeCheck({ status: 'incomplete', reasons: ['files_not_compared', 'note_scan_capped'], omitted: 1, items: notes }, { items: [{ severity: 'WARNING', rule: 'r', where: 'w', message: 'm' }, { severity: 'ERROR', rule: 'x', where: 'y', message: 'z' }], max_findings: 1 }));
  const legacy = 'base main, 1 files changed, 0 blocking\nbase 1234567 head abcdefg index 9876543 | A0 M1 D0 | changed 1 removed 0 callers 0 (trusted 0)\nWARNING r w m\n# +1 more, raise max_findings';
  const escapedTitle = JSON.stringify(first.title).replace(/[\u007f-\u009f\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const prefix = `${legacy}\nlinked authored notes 10\nnote "note:n1" ${escapedTitle}\n  "src/a.js" "p.a" "changed"\n  "src/b.js" "p.b" "removed"\n  "src/c.js" "p.c" "changed"\n  # +1 more matches`;
  assert.equal(out.slice(0, prefix.length), prefix);
  assert.ok(out.endsWith('note "note:n9" "N9"\nnote "note:n10" "N10"\n# +1 more notes\n# linked notes incomplete (files_not_compared, note_scan_capped)'));
});

test('renderChangeCheck omits complete empty notes and prints exceptional empty state', () => {
  assert.equal(renderChangeCheck(changeCheck({ status: 'complete', reasons: [], items: [], omitted: 0 })), 'base main, 1 files changed, 0 blocking\nbase 1234567 head abcdefg index 9876543 | A0 M1 D0 | changed 1 removed 0 callers 0 (trusted 0)');
  assert.equal(renderChangeCheck(changeCheck({ status: 'unavailable', reasons: ['no_base', 'note_read_failed'], items: [], omitted: 0 })), 'base main, 1 files changed, 0 blocking\nbase 1234567 head abcdefg index 9876543 | A0 M1 D0 | changed 1 removed 0 callers 0 (trusted 0)\nlinked authored notes 0\n# linked notes unavailable (no_base, note_read_failed)');
});

test('renderArchitecture preserves legacy JSON and prints candidate details safely', () => {
  const legacy = { labels: [], edges: [], languages: [], hotspots: [] };
  const text = renderArchitecture({ ...legacy, refactor_candidates: {
    status: 'complete', reason: null, order: 'history', revision: 'abc', window_start: 'start', window_end: 'end',
    file_total: 1, folder_total: 1, file_median_lines: 4, folder_median_lines: null, omitted_files_without_source_facts: 2,
    files: [{ path: 'src/\u2028x.js', physical_lines: 4, recent_commits: null, calling_files: 1, called_files: 0 }], folders: [],
  } });
  assert.ok(text.startsWith(JSON.stringify(legacy, null, 2)));
  assert.match(text, /refactor candidates complete order history revision abc window start\.\.end/);
  assert.ok(text.includes('src/\\u2028x.js'));
  assert.match(text, /folders 0\/1 median unknown/);
  assert.match(text, /files omitted without source facts 2/);
  assert.equal(renderArchitecture(legacy), JSON.stringify(legacy, null, 2));
});
