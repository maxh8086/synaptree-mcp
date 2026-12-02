import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import { checkChanges } from '../../src/check-changes.js';
import { renderChangeCheck } from '../../src/compact.js';
import { callTool } from '../../src/mcp.js';
import { runCompletionGate, snapshot as realSnapshot } from '../../src/scan-gate.js';
import { git as realGit } from '../../src/git.js';
import { REFS_VERSION } from '../../src/constants.js';
import { extractSource } from '../../src/indexer.js';
import { buildFile } from '../../src/linker.js';
import { langForFile } from '../../src/langs.js';
import { getComparisonObservation } from '../../src/scan-gate.js';

const exec = promisify(execFile);
const short = (sha) => sha.slice(0, 7);
const stubScan = { scan: async (_root, files) => ({ findings: [], scanned: files.filter((f) => f.status !== 'D').map((f) => f.path) }) };
const refreshOk = async () => ({ refreshed: true });
const ZERO = 'A0 M0 D0 | changed 0 removed 0 callers 0 (trusted 0)';
const ev = (sha, counts) => `base ${short(sha)} head ${short(sha)} index ${short(sha)} | ${counts}`;
const DIRTY = '# working tree has uncommitted changes; symbols compared from disk';
const headOf = (root) => (root ? execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() : null);

async function write(root, files) {
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  }
}

async function repo(t, files = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'check-changes-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await exec('git', ['init', '-q', root]);
  await exec('git', ['-C', root, 'config', 'user.email', 'test@example.invalid']);
  await exec('git', ['-C', root, 'config', 'user.name', 'Test']);
  await exec('git', ['-C', root, 'config', 'core.autocrlf', 'false']);
  await write(root, { 'README.md': 'base', ...files });
  await exec('git', ['-C', root, 'add', '.']);
  await exec('git', ['-C', root, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base']);
  const { stdout } = await exec('git', ['-C', root, 'rev-parse', 'HEAD']);
  return { root, base: stdout.trim() };
}

// In-memory stand-ins: the project store, guardrail state (read-only) and the graph queries used here.
function ctxFor(root, { baseline, rows = {}, updates = [], gate = stubScan, index_sha = headOf(root) } = {}) {
  const guard = baseline ? { 'u/p': { baseline, phase: 'implementation' } } : {};
  return {
    tenant: { user_id: 'u' }, cfg: {}, gate,
    store: {
      get: (k, d) => (k === 'projects' ? { 'u/p': { root, index_sha } } : k === 'guardrails' ? guard : d),
      update: () => updates.push('update'),
    },
    db: {
      run: async (cy) => {
        if (cy.includes('count(n) AS count')) return [{ count: rows.count ?? 0 }];
        if (cy.includes('f.refs')) return rows.refs ?? [];
        if (cy.includes('CALL_REFERENCE')) return rows.callers ?? [];
        return [];
      },
      readManifests: async () => {
        if (rows.manifestError) throw new Error(rows.manifestError);
        return rows.manifests ?? [];
      },
    },
  };
}

test('an explicit base must resolve to a commit', async (t) => {
  const { root } = await repo(t);
  await assert.rejects(checkChanges(ctxFor(root), { project: 'p', base: 'not-a-commit' }, refreshOk), (e) => e.status === 400);
});

test('no stored baseline: the first line names the base, the second says finish will block, never clean', async (t) => {
  const { root, base } = await repo(t);
  const expected = `base ${short(base)}, 0 files changed, 0 blocking\n${ev(base, ZERO)}\n# no baseline: finish_project will block`;
  assert.equal(renderChangeCheck(await checkChanges(ctxFor(root), { project: 'p' }, refreshOk)), expected);
  assert.equal(renderChangeCheck(await checkChanges(ctxFor(root), { project: 'p', base }, refreshOk)), expected);
});

test('a stored baseline with no changes is clean', async (t) => {
  const { root, base } = await repo(t);
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base }), { project: 'p' }, refreshOk));
  assert.equal(text, `base ${short(base)}, 0 files changed, clean\n${ev(base, ZERO)}`);
});

test('a refresh failure is named and blocks the word clean', async (t) => {
  const { root, base } = await repo(t);
  const boom = async () => { throw new Error('boom'); };
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base }), { project: 'p' }, boom));
  assert.equal(text, `base ${short(base)}, 0 files changed, 0 blocking\n${ev(base, ZERO)}\n# index not refreshed: boom`);
});

test('gate findings are ordered, counted in full and cut by max_findings', async (t) => {
  const { root, base } = await repo(t);
  await write(root, { 'docs/a.md': '# a\n', 'docs/b.md': '# b\n' });
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base }), { project: 'p', max_findings: 1 }, refreshOk));
  assert.equal(text, `base ${short(base)}, 2 files changed, 2 blocking\n${ev(base, 'A2 M0 D0 | changed 0 removed 0 callers 0 (trusted 0)')}\n${DIRTY}\nERROR manifest_outdated docs/a.md add it to the doc index\n# +1 more, raise max_findings`);
});

test('duplicate bodies are still reported when Semgrep cannot run, and the scan failure still blocks', async (t) => {
  const { root, base } = await repo(t);
  const original = process.env.SYNAPTREE_SEMGREP_CMD;
  t.after(() => { if (original === undefined) delete process.env.SYNAPTREE_SEMGREP_CMD; else process.env.SYNAPTREE_SEMGREP_CMD = original; });
  process.env.SYNAPTREE_SEMGREP_CMD = path.join(root, 'missing-binary');
  const body = '  const y = x * 2;\n  const z = y + 1;\n  return z - x;\n';
  await write(root, { 'src/dup.js': `export function a(x) {\n${body}}\nexport function b(x) {\n${body}}\n` });
  const gate = await runCompletionGate(ctxFor(root, { baseline: base, gate: null }), 'p', undefined, root);
  assert.ok(gate.reasons.some((r) => r.code === 'scan_unavailable'));
  assert.ok(gate.findings.some((f) => f.rule === 'synaptree-duplicate-function-body' && f.path === 'src/dup.js'));
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base, gate: null }), { project: 'p' }, refreshOk));
  assert.match(text, /^ERROR synaptree-duplicate-function-body src\/dup\.js:\d+ /m);
  assert.match(text, /^ERROR scan_unavailable/m);
  assert.match(text, /^# semgrep unavailable or incomplete: rule findings may be missing$/m);
  assert.doesNotMatch(text, /clean/);
});

test('a removed name that is still referenced gives WARNING removed_symbol at the referencing line', async (t) => {
  const { root, base } = await repo(t, {
    'src/lib.js': 'export function gone() {\n  return 1;\n}\n',
    'src/use.js': "import { gone } from './lib.js';\nconsole.log(gone());\n",
  });
  await write(root, { 'src/lib.js': 'export const other = 1;\n' });
  const rows = { refs: [{ file_path: 'src/use.js', refs: JSON.stringify({ v: REFS_VERSION, pending: [{ kind: 'call', name: 'gone', line: 2, from: -1, receiverState: 'absent', receiverSegments: [] }], imports: [] }) }] };
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base, rows }), { project: 'p' }, refreshOk));
  assert.equal(text, `base ${short(base)}, 1 files changed, 0 blocking\n${ev(base, 'A0 M1 D0 | changed 0 removed 1 callers 0 (trusted 0)')}\n${DIRTY}\nWARNING removed_symbol src/use.js:2 gone no longer defined`);
});

test('a changed symbol lists its callers outside the changed files as INFO and writes nothing', async (t) => {
  const { root, base } = await repo(t, {
    'src/lib.js': 'export function f() {\n  return 1;\n}\n',
    'src/use.js': "import { f } from './lib.js';\nf();\n",
  });
  await write(root, { 'src/lib.js': 'export function f() {\n  return 2;\n}\n' });
  const updates = [];
  const rows = { callers: [
    { file_path: 'src/lib.js', name: 'f', start_line: 1, line: 1, lines: null },
    { file_path: 'src/use.js', name: 'use', start_line: 1, line: 2, lines: null },
  ] };
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base, rows, updates }), { project: 'p' }, refreshOk));
  assert.equal(text, `base ${short(base)}, 1 files changed, 0 blocking\n${ev(base, 'A0 M1 D0 | changed 1 removed 0 callers 1 (trusted 0)')}\n${DIRTY}\nINFO caller src/use.js:2 uses f (changed in src/lib.js) [untrusted]`);
  assert.deepEqual(updates, []);
});

// Refs exactly as the indexer stores them, from the real extractor and linker.
async function refsOf(file, source) {
  const extraction = await extractSource(file, source);
  const built = buildFile('p', file, extraction, { lang: langForFile(file)?.id ?? '', source });
  return JSON.stringify({ v: REFS_VERSION, pending: built.pending, imports: built.imports });
}

test('CRLF on disk does not make unchanged symbols look changed', async (t) => {
  const { root, base } = await repo(t, { 'src/crlf.js': 'export function f() {\n  return 1;\n}\nexport function g() {\n  return 2;\n}\n' });
  await write(root, { 'src/crlf.js': 'export function f() {\r\n  return 1;\r\n}\r\nexport function g() {\r\n  return 3;\r\n}\r\n' });
  const rows = { callers: [{ file_path: 'src/use.js', start_line: 1, line: 2, lines: null }] };
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base, rows }), { project: 'p' }, refreshOk));
  assert.equal(text, `base ${short(base)}, 1 files changed, 0 blocking\n${ev(base, 'A0 M1 D0 | changed 1 removed 0 callers 1 (trusted 0)')}\n${DIRTY}\nINFO caller src/use.js:2 uses g (changed in src/crlf.js) [untrusted]`);
});

test('comparison observation retains the raw CRLF bytes read for symbols', async (t) => {
  const source = 'export function f() {\r\n  return 1;\r\n}\r\n';
  const { root, base } = await repo(t, { 'src/raw.js': 'export function f() {\n  return 0;\n}\n' });
  await write(root, { 'src/raw.js': source });
  let captured;
  const gate = {
    ...stubScan,
    snapshot: async (...args) => {
      const state = await (await import('../../src/scan-gate.js')).snapshot(...args);
      captured ??= state;
      return state;
    },
  };
  await checkChanges(ctxFor(root, { baseline: base, gate }), { project: 'p' }, refreshOk);
  const evidence = getComparisonObservation(captured);
  assert.deepEqual(captured.files.map((f) => f.path), ['src/raw.js']);
  assert.equal(evidence.snapshotFiles.get('src/raw.js').toString('utf8'), source);
  assert.equal(evidence.files.get('src/raw.js').toString('utf8'), source);
  assert.equal(typeof evidence.trackedDiff, 'string');
});

test('a scan failure retains the gate snapshot and its comparison observation', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export const a = 1;\n' });
  await write(root, { 'src/a.js': 'export const a = 2;\n' });
  let captured;
  const gate = {
    snapshot: async (...args) => {
      const state = await (await import('../../src/scan-gate.js')).snapshot(...args);
      captured ??= state;
      return state;
    },
    scan: async () => { throw new Error('scanner unavailable'); },
  };
  await checkChanges(ctxFor(root, { baseline: base, gate }), { project: 'p' }, refreshOk);
  assert.ok(captured);
  assert.ok(getComparisonObservation(captured).trackedDiff.includes('src/a.js'));
});

test('the later tracked diff and bytes describe observations after the gate snapshot', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export const a = 1;\n' });
  await write(root, { 'src/a.js': 'export const a = 2;\n' });
  let captured;
  const realGit = (await import('../../src/git.js')).git;
  const gate = {
    snapshot: async (...args) => {
      const state = await (await import('../../src/scan-gate.js')).snapshot(...args);
      captured ??= state;
      return state;
    },
    scan: stubScan.scan,
    git: async (...args) => {
      await fs.writeFile(path.join(root, 'src/a.js'), 'export const a = 3;\n');
      return realGit(...args);
    },
  };
  await checkChanges(ctxFor(root, { baseline: base, gate }), { project: 'p' }, refreshOk);
  const evidence = getComparisonObservation(captured);
  assert.equal(evidence.laterDiff, evidence.trackedDiff);
  assert.equal(evidence.laterDiffMatches, true);
  assert.notEqual(evidence.snapshotFiles.get('src/a.js').toString('utf8'), evidence.files.get('src/a.js').toString('utf8'));
  assert.equal(evidence.files.get('src/a.js').toString('utf8'), 'export const a = 3;\n');
});

test('a failed later Git diff is retained as unavailable evidence without changing the reply', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export const a = 1;\n' });
  await write(root, { 'src/a.js': 'export const a = 2;\n' });
  const expected = await checkChanges(ctxFor(root, { baseline: base }), { project: 'p' }, refreshOk);
  let captured;
  const gate = {
    snapshot: async (...args) => {
      const state = await (await import('../../src/scan-gate.js')).snapshot(...args);
      captured ??= state;
      return state;
    },
    scan: stubScan.scan,
    git: async () => null,
  };
  const result = await checkChanges(ctxFor(root, { baseline: base, gate }), { project: 'p' }, refreshOk);
  assert.deepEqual({ ...result, linked_notes: expected.linked_notes }, expected);
  assert.deepEqual(result.linked_notes.reasons, ['deletions_not_listed']);
  assert.equal(getComparisonObservation(captured).laterDiffFailed, true);
  assert.equal(getComparisonObservation(captured).laterDiffMatches, false);
});

test('a timed out later Git diff is retained as unavailable evidence', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export const a = 1;\n' });
  await write(root, { 'src/a.js': 'export const a = 2;\n' });
  let captured;
  const gate = {
    snapshot: async (...args) => {
      const state = await (await import('../../src/scan-gate.js')).snapshot(...args);
      captured ??= state;
      return state;
    },
    scan: stubScan.scan,
    git: async () => { throw Object.assign(new Error('git timed out'), { timedOut: true }); },
  };
  await checkChanges(ctxFor(root, { baseline: base, gate }), { project: 'p' }, refreshOk);
  assert.equal(getComparisonObservation(captured).laterDiffFailed, true);
});

test('an edit past 8192 characters of a symbol is still compared', async (t) => {
  const pad = '  // filler line padding text\n'.repeat(400);
  const { root, base } = await repo(t, { 'src/big.js': `export function f() {\n${pad}  return 1;\n}\n` });
  await write(root, { 'src/big.js': `export function f() {\n${pad}  return 2;\n}\n` });
  const rows = { callers: [{ file_path: 'src/use.js', start_line: 1, line: 2, lines: null }] };
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base, rows }), { project: 'p' }, refreshOk));
  assert.equal(text, `base ${short(base)}, 1 files changed, 0 blocking\n${ev(base, 'A0 M1 D0 | changed 1 removed 0 callers 1 (trusted 0)')}\n${DIRTY}\nINFO caller src/use.js:2 uses f (changed in src/big.js) [untrusted]`);
});

test('a removed call with a real call reference gives removed_symbol', async (t) => {
  const useSrc = "import { gone } from './lib.js';\nconsole.log(gone());\n";
  const { root, base } = await repo(t, { 'src/lib.js': 'export function gone() {\n  return 1;\n}\n', 'src/use.js': useSrc });
  await write(root, { 'src/lib.js': 'export const other = 1;\n' });
  const rows = { refs: [{ file_path: 'src/use.js', refs: await refsOf('src/use.js', useSrc) }] };
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base, rows }), { project: 'p' }, refreshOk));
  assert.equal(text, `base ${short(base)}, 1 files changed, 0 blocking\n${ev(base, 'A0 M1 D0 | changed 0 removed 1 callers 0 (trusted 0)')}\n${DIRTY}\nWARNING removed_symbol src/use.js:2 gone no longer defined`);
});

test('a removed class still extended gives removed_symbol from a heritage reference', async (t) => {
  const useSrc = "import { Base } from './lib.js';\nexport class Use extends Base {}\n";
  const { root, base } = await repo(t, { 'src/lib.js': 'export class Base {}\n', 'src/use.js': useSrc });
  await write(root, { 'src/lib.js': 'export const other = 1;\n' });
  const rows = { refs: [{ file_path: 'src/use.js', refs: await refsOf('src/use.js', useSrc) }] };
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base, rows }), { project: 'p' }, refreshOk));
  assert.equal(text, `base ${short(base)}, 1 files changed, 0 blocking\n${ev(base, 'A0 M1 D0 | changed 0 removed 1 callers 0 (trusted 0)')}\n${DIRTY}\nWARNING removed_symbol src/use.js:2 Base no longer defined`);
});

test('a changed file whose current text cannot be read is named, and the reply never says clean', async (t) => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'check-changes-out-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  // A different size from the committed file: git compares size and whole-second mtime, so an equal size can look unchanged.
  await fs.writeFile(path.join(outside, 'x.js'), 'export const v = 22222;\n');
  // A directory junction needs no privilege on Windows; the file is then read through the root's edge.
  const { root, base } = await repo(t, { 'src/esc/x.js': 'export const v = 1;\n' });
  await fs.rm(path.join(root, 'src', 'esc'), { recursive: true, force: true });
  try { await fs.symlink(outside, path.join(root, 'src', 'esc'), 'junction'); }
  catch (e) { t.skip(`junctions unavailable: ${e.code}`); return; }
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base }), { project: 'p' }, refreshOk));
  assert.match(text, /^base \w{7}, 1 files changed, 0 blocking$/m);
  assert.match(text, /^# symbols not compared: src\/esc\/x\.js$/m);
  assert.doesNotMatch(text, /clean/);
});

test('workspace_unavailable is reported without a project root', async () => {
  const text = renderChangeCheck(await checkChanges(ctxFor(null, { baseline: 'HEAD' }), { project: 'p' }, refreshOk));
  assert.match(text, /^ERROR workspace_unavailable workspace root is not configured$/m);
  assert.doesNotMatch(text, /clean/);
});

test('baseline_invalid is reported when the stored baseline is not a commit', async (t) => {
  const { root } = await repo(t);
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: '0'.repeat(40) }), { project: 'p' }, refreshOk));
  assert.match(text, /^ERROR baseline_invalid stored baseline is not a valid commit$/m);
  assert.doesNotMatch(text, /clean/);
});

test('scan_incomplete names the paths the scanner missed', async (t) => {
  const { root, base } = await repo(t);
  await write(root, { 'src/a.js': 'export const a = 1;\n' });
  const gate = { scan: async () => { throw Object.assign(new Error('incomplete'), { incomplete: true, paths: ['src/a.js'] }); } };
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base, gate }), { project: 'p' }, refreshOk));
  assert.match(text, /^ERROR scan_incomplete src\/a\.js$/m);
  assert.match(text, /^# semgrep unavailable or incomplete: rule findings may be missing$/m);
  assert.doesNotMatch(text, /clean/);
});

test('path_violation lists each blocked new path with its code', async (t) => {
  const { root, base } = await repo(t);
  await write(root, { 'notes.md': '# notes\n' });
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base }), { project: 'p' }, refreshOk));
  assert.match(text, /^ERROR path_violation notes\.md stray_markdown Put Markdown/m);
});

test('manifest_unavailable is reported when the doc index cannot be read', async (t) => {
  const { root, base } = await repo(t);
  await write(root, { 'docs/a.md': '# a\n' });
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base, rows: { manifestError: 'manifest store down' } }), { project: 'p' }, refreshOk));
  assert.match(text, /^ERROR manifest_unavailable manifest store down$/m);
  assert.doesNotMatch(text, /clean/);
});

test('scan_stale names files that changed while the scan ran', async (t) => {
  const { root, base } = await repo(t);
  await write(root, { 'src/a.js': 'export const a = 1;\n' });
  const gate = { scan: async (r) => { await write(r, { 'src/a.js': 'export const a = 2;\n' }); return { findings: [], scanned: ['src/a.js'] }; } };
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base, gate }), { project: 'p' }, refreshOk));
  assert.match(text, /^ERROR scan_stale src\/a\.js$/m);
  assert.doesNotMatch(text, /clean/);
});

test('scan_findings shows each finding as its own line, with no scan_findings line, and writes nothing', async (t) => {
  const { root, base } = await repo(t);
  await write(root, { 'src/a.js': 'export const a = 1;\n' });
  const updates = [];
  const gate = { scan: async () => ({ findings: [{ rule: 'synaptree-x', path: 'src/a.js', line: 3, severity: 'ERROR', message: 'bad thing' }], scanned: ['src/a.js'] }) };
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base, gate, updates }), { project: 'p' }, refreshOk));
  assert.match(text, /^ERROR synaptree-x src\/a\.js:3 bad thing$/m);
  assert.match(text, /, 1 blocking$/m);
  assert.doesNotMatch(text, /scan_findings/);
  assert.deepEqual(updates, []);
});

test('reports exact historical symbol matches in linked_notes', async (t) => {
  const before = 'export function f() { return 1; }\n';
  const { root, base } = await repo(t, { 'src/a.js': before });
  await write(root, { 'src/a.js': 'export function f() { return 2; }\n' });
  const extracted = await extractSource('src/a.js', before);
  const qualified_name = buildFile('p', 'src/a.js', extracted, { lang: langForFile('src/a.js')?.id ?? '', source: before }).nodes.find((n) => n.name === 'f').qualified_name;
  const ctx = ctxFor(root, { baseline: base });
  const run = ctx.db.run;
  ctx.db.run = async (cy, params) => cy.includes('AuthoredNote')
    ? [{ note_id: 'n42', title: 'Retry policy', links_json: JSON.stringify([{ type: 'symbol', file_path: 'src/a.js', qualified_name }]) }]
    : run(cy, params);
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes, { status: 'complete', reasons: [], items: [{ id: 'note:n42', title: 'Retry policy', matches: [{ file_path: 'src/a.js', qualified_name, change: 'changed' }], more_matches: 0 }], omitted: 0 });
  assert.ok(renderChangeCheck(out).endsWith(`linked authored notes 1\nnote "note:n42" "Retry policy"\n  "src/a.js" ${JSON.stringify(qualified_name)} "changed"`));
  const compact = await callTool(ctx, 'check_changes', { project: 'p' });
  assert.match(compact.content[0].text, /linked authored notes 1\nnote "note:n42" "Retry policy"/);
  const json = await callTool(ctx, 'check_changes', { project: 'p', format: 'json' });
  assert.deepEqual(JSON.parse(json.content[0].text).linked_notes, out.linked_notes);
});

test('linked note public IDs include reserved prefixes and reject IDs over 500 UTF-16 units', async (t) => {
  const before = 'export function f() { return 1; }\n';
  const { root, base } = await repo(t, { 'src/a.js': before });
  await write(root, { 'src/a.js': 'export function f() { return 2; }\n' });
  const extracted = await extractSource('src/a.js', before);
  const qualified_name = buildFile('p', 'src/a.js', extracted, { lang: langForFile('src/a.js')?.id ?? '', source: before }).nodes.find((n) => n.name === 'f').qualified_name;
  const notes = [
    ...['repo:stored', 'legacy:stored', 'note:stored'].map((id) => ({ note_id: id, title: id, links_json: JSON.stringify([{ type: 'symbol', file_path: 'src/a.js', qualified_name }]) })),
    { note_id: 'x'.repeat(495), title: 'boundary', links_json: JSON.stringify([{ type: 'symbol', file_path: 'src/a.js', qualified_name }]) },
    { note_id: 'x'.repeat(496), title: 'too long', links_json: JSON.stringify([{ type: 'symbol', file_path: 'src/a.js', qualified_name }]) },
    { note_id: '😀'.repeat(248), title: 'UTF-16 too long', links_json: JSON.stringify([{ type: 'symbol', file_path: 'src/a.js', qualified_name }]) },
  ];
  const { ctx } = linkedCtx(root, { baseline: base, notes });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes.items.map((n) => n.id), ['note:legacy:stored', 'note:note:stored', 'note:repo:stored', `note:${'x'.repeat(495)}`]);
  assert.equal(out.linked_notes.items.at(-1).id.length, 500);
  assert.deepEqual(out.linked_notes.reasons, ['note_rows_skipped']);
});

// ---- Linked authored notes: comparison coverage and exact matches (task 3) ----
async function commitAll(root, message) {
  await exec('git', ['-C', root, 'add', '-A']);
  await exec('git', ['-C', root, '-c', 'commit.gpgsign=false', 'commit', '-qm', message]);
  return (await exec('git', ['-C', root, 'rev-parse', 'HEAD'])).stdout.trim();
}
const linkTo = (file, qualified_name, id = 'n1', title = 'Retry policy') => [{ note_id: id, title, links_json: JSON.stringify([{ type: 'symbol', file_path: file, qualified_name }]) }];
function linkedCtx(root, { baseline, gate = stubScan, notes = [], fail = false, cfg = {} } = {}) {
  const ctx = ctxFor(root, { baseline, gate });
  ctx.cfg = cfg;
  const calls = { notes: 0 };
  const run = ctx.db.run;
  ctx.db.run = async (cy, params) => {
    if (cy.includes('AuthoredNote')) { calls.notes++; if (fail) throw new Error('note store down'); return notes; }
    return run(cy, params);
  };
  return { ctx, calls };
}
test('linked notes: an explicit base that diverged from HEAD compares against the merge base', async (t) => {
  const { root, base: c0 } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\n' });
  await exec('git', ['-C', root, 'checkout', '-q', '-b', 'other']);
  await write(root, { 'src/a.js': 'export function f() { return 2; }\n' });
  const other = await commitAll(root, 'other');
  await exec('git', ['-C', root, 'checkout', '-q', '-']);
  await write(root, { 'src/b.js': 'export const b = 1;\n' });
  await commitAll(root, 'head');
  await write(root, { 'src/a.js': 'export function f() { return 2; }\n' });
  const { ctx } = linkedCtx(root, { baseline: c0, notes: linkTo('src/a.js', 'p.src.a.f') });
  const out = await checkChanges(ctx, { project: 'p', base: other }, refreshOk);
  assert.equal(out.base_sha, c0);
  assert.deepEqual(out.linked_notes.items.map((n) => n.matches), [[{ file_path: 'src/a.js', qualified_name: 'p.src.a.f', change: 'changed' }]]);
});

test('linked notes: with no stored baseline the comparison falls back to HEAD', async (t) => {
  const { root } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\n' });
  await write(root, { 'src/a.js': 'export function f() { return 2; }\n' });
  const { ctx } = linkedCtx(root, { notes: linkTo('src/a.js', 'p.src.a.f') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.match(out.notes.join('\n'), /no baseline/);
  assert.equal(out.linked_notes.status, 'complete');
  assert.deepEqual(out.linked_notes.items[0].matches, [{ file_path: 'src/a.js', qualified_name: 'p.src.a.f', change: 'changed' }]);
});

test('linked notes: a dirty disk edit is compared when head names the checked-out commit', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\n' });
  await write(root, { 'src/a.js': 'export function f() { return 2; }\n' });
  const { ctx } = linkedCtx(root, { baseline: base, notes: linkTo('src/a.js', 'p.src.a.f') });
  const out = await checkChanges(ctx, { project: 'p', head: headOf(root) }, refreshOk);
  assert.equal(out.linked_notes.items[0].matches[0].change, 'changed');
  await assert.rejects(checkChanges(ctx, { project: 'p', head: 'not-a-commit' }, refreshOk), (e) => e.status === 400);
});

test('linked notes: an unchanged tree makes no note query and reports complete', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\n' });
  const { ctx, calls } = linkedCtx(root, { baseline: base, notes: linkTo('src/a.js', 'p.src.a.f') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes, { status: 'complete', reasons: [], items: [], omitted: 0 });
  assert.equal(calls.notes, 0);
});

test('linked notes: a stored baseline that is not a commit reports no_base and makes no note query', async (t) => {
  const { root } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\n' });
  await write(root, { 'src/a.js': 'export function f() { return 2; }\n' });
  const { ctx, calls } = linkedCtx(root, { baseline: '0'.repeat(40), notes: linkTo('src/a.js', 'p.src.a.f') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes, { status: 'unavailable', reasons: ['no_base'], items: [], omitted: 0 });
  assert.equal(calls.notes, 0);
});

test('linked notes: a gate that cannot take a snapshot reports comparison_not_observed', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\n' });
  await write(root, { 'src/a.js': 'export function f() { return 2; }\n' });
  const gate = { scan: stubScan.scan, snapshot: async () => { throw new Error('listing failed'); } };
  const { ctx, calls } = linkedCtx(root, { baseline: base, gate, notes: linkTo('src/a.js', 'p.src.a.f') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes.reasons, ['comparison_not_observed']);
  assert.equal(out.linked_notes.status, 'incomplete');
  assert.equal(calls.notes, 0);
});

test('linked notes: a scan that sees the tree change reports comparison_stale and no matches', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\n' });
  await write(root, { 'src/a.js': 'export function f() { return 2; }\n' });
  const gate = { scan: async (r) => { await write(r, { 'src/a.js': 'export function f() { return 3; }\n' }); return { findings: [], scanned: ['src/a.js'] }; } };
  const { ctx, calls } = linkedCtx(root, { baseline: base, gate, notes: linkTo('src/a.js', 'p.src.a.f') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes.reasons, ['comparison_stale', 'files_not_compared']);
  assert.deepEqual(out.linked_notes.items, []);
  assert.equal(calls.notes, 0);
});

test('linked notes: a failed later deletion listing suppresses candidates and collisions and makes no note query', async (t) => {
  const { root, base } = await repo(t, { 'docs/m.md': 'intro\n\n# __synaptree_preamble__\ncontent\n' });
  await write(root, { 'docs/m.md': 'intro\n\n# __synaptree_preamble__\nchanged\n' });
  const gate = { scan: stubScan.scan, git: async (r, args) => (args.includes('--name-status') ? null : realGit(r, args)) };
  const { ctx, calls } = linkedCtx(root, { baseline: base, gate, notes: linkTo('docs/m.md', 'p.docs.m.__synaptree_preamble__') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes, { status: 'incomplete', reasons: ['deletions_not_listed'], items: [], omitted: 0 });
  assert.equal(calls.notes, 0);
});

test('linked notes: a deleted symbol and a renamed or moved symbol are removed at their old tuple', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\nexport function g() { return 2; }\n', 'src/c.js': 'export const c = 1;\n' });
  await fs.rm(path.join(root, 'src/a.js'));
  const { ctx } = linkedCtx(root, { baseline: base, notes: [
    ...linkTo('src/a.js', 'p.src.a.f', 'n1', 'Deleted'), ...linkTo('src/a.js', 'p.src.a.g', 'n2', 'Gone too')] });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes.items.map((n) => n.matches), [
    [{ file_path: 'src/a.js', qualified_name: 'p.src.a.f', change: 'removed' }],
    [{ file_path: 'src/a.js', qualified_name: 'p.src.a.g', change: 'removed' }],
  ]);
});

test('linked notes: a file renamed to another path lists the old tuple as removed and the new one as nothing', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\n' });
  await fs.rename(path.join(root, 'src/a.js'), path.join(root, 'src/b.js'));
  const { ctx } = linkedCtx(root, { baseline: base, notes: [...linkTo('src/a.js', 'p.src.a.f'), ...linkTo('src/b.js', 'p.src.b.f', 'n2')] });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes.items.map((n) => n.matches), [[{ file_path: 'src/a.js', qualified_name: 'p.src.a.f', change: 'removed' }]]);
});

test('linked notes: a symbol moved to another file is removed from its old file only', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\nexport const k = 2;\n' });
  await write(root, { 'src/a.js': 'export const k = 2;\n', 'src/b.js': 'export function f() { return 1; }\n' });
  const { ctx } = linkedCtx(root, { baseline: base, notes: [...linkTo('src/a.js', 'p.src.a.f'), ...linkTo('src/b.js', 'p.src.b.f', 'n2')] });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes.items.map((n) => n.matches), [[{ file_path: 'src/a.js', qualified_name: 'p.src.a.f', change: 'removed' }]]);
  assert.equal(out.linked_notes.status, 'complete');
});

test('linked notes: an edit inside a class marks the class and its method, an edit after it marks neither', async (t) => {
  const { root, base } = await repo(t, { 'src/k.js': 'export class K {\n  m() { return 1; }\n}\n// tail one\n' });
  await write(root, { 'src/k.js': 'export class K {\n  m() { return 2; }\n}\n// tail two\n' });
  const { ctx } = linkedCtx(root, { baseline: base, notes: [...linkTo('src/k.js', 'p.src.k.K', 'n1', 'Class'), ...linkTo('src/k.js', 'p.src.k.K.m', 'n2', 'Method')] });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes.items.map((n) => n.matches[0].qualified_name), ['p.src.k.K', 'p.src.k.K.m']);
  await write(root, { 'src/k.js': 'export class K {\n  m() { return 1; }\n}\n// tail three\n' });
  const second = linkedCtx(root, { baseline: base, notes: linkTo('src/k.js', 'p.src.k.K') });
  assert.deepEqual((await checkChanges(second.ctx, { project: 'p' }, refreshOk)).linked_notes.items, []);
});

test('linked notes: a deletion whose path still exists on disk makes the file incomplete', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\n' });
  await fs.rm(path.join(root, 'src/a.js'));
  const gate = { scan: stubScan.scan, git: async (r, args) => {
    if (args.includes('--name-status')) { await write(r, { 'src/a.js': 'export function f() { return 2; }\n' }); return 'D\0src/a.js\0'; }
    return realGit(r, args);
  } };
  const { ctx } = linkedCtx(root, { baseline: base, gate, notes: linkTo('src/a.js', 'p.src.a.f') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes, { status: 'incomplete', reasons: ['files_not_compared'], items: [], omitted: 0 });
});

test('linked notes: a type change makes the file incomplete', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\n' });
  await write(root, { 'src/a.js': 'export function f() { return 2; }\n' });
  const gate = { scan: stubScan.scan, snapshot: async (...args) => {
    const state = await realSnapshot(...args);
    state.files = state.files.map((f) => (f.path === 'src/a.js' ? { ...f, status: 'T' } : f));
    return state;
  } };
  const { ctx } = linkedCtx(root, { baseline: base, gate, notes: linkTo('src/a.js', 'p.src.a.f') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes.reasons, ['files_not_compared']);
  assert.deepEqual(out.linked_notes.items, []);
});

test('linked notes: a recovered parse on the current side makes the file incomplete and keeps the legacy result', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\n' });
  await write(root, { 'src/a.js': 'export function f() { return 2;\n' });
  const { ctx } = linkedCtx(root, { baseline: base, notes: linkTo('src/a.js', 'p.src.a.f') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes, { status: 'incomplete', reasons: ['files_not_compared'], items: [], omitted: 0 });
  assert.equal(out.notes.some((n) => /symbols not compared/.test(n)), false);
});

test('linked notes: a Bash parser fallback makes the file incomplete', async (t) => {
  const grammars = await fs.mkdtemp(path.join(os.tmpdir(), 'grammars-'));
  t.after(() => fs.rm(grammars, { recursive: true, force: true }));
  await fs.writeFile(path.join(grammars, 'tree-sitter-bash.wasm'), 'not wasm');
  const { root, base } = await repo(t, { 'scripts/run.sh': 'run() {\n  echo 1\n}\n' });
  await write(root, { 'scripts/run.sh': 'run() {\n  echo 2\n}\n' });
  const { ctx } = linkedCtx(root, { baseline: base, cfg: { grammarsDir: grammars }, notes: linkTo('scripts/run.sh', 'p.scripts.run.run') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes, { status: 'incomplete', reasons: ['files_not_compared'], items: [], omitted: 0 });
});

test('linked notes: an extraction that throws makes the file incomplete while the legacy skip is unchanged', async (t) => {
  const grammars = await fs.mkdtemp(path.join(os.tmpdir(), 'grammars-'));
  t.after(() => fs.rm(grammars, { recursive: true, force: true }));
  await fs.writeFile(path.join(grammars, 'tree-sitter-python.wasm'), 'not wasm');
  const { root, base } = await repo(t, { 'src/p.py': 'def f():\n    return 1\n' });
  await write(root, { 'src/p.py': 'def f():\n    return 2\n' });
  const { ctx } = linkedCtx(root, { baseline: base, cfg: { grammarsDir: grammars }, notes: linkTo('src/p.py', 'p.src.p.f') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.ok(out.notes.includes('# symbols not compared: src/p.py'));
  assert.deepEqual(out.linked_notes, { status: 'incomplete', reasons: ['files_not_compared'], items: [], omitted: 0 });
});

test('linked notes: invalid JSON absorbed by the resource extractor makes the file incomplete', async (t) => {
  const { root, base } = await repo(t, { 'config/app.json': '{"a": 1}\n' });
  await write(root, { 'config/app.json': '{"a": \n' });
  const { ctx } = linkedCtx(root, { baseline: base, notes: linkTo('config/app.json', 'p.config.app.a') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes, { status: 'incomplete', reasons: ['files_not_compared'], items: [], omitted: 0 });
});

test('linked notes: an unreadable current side makes the file incomplete', async (t) => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'check-changes-out-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, 'x.js'), 'export function v() { return 22; }\n');
  const { root, base } = await repo(t, { 'src/esc/x.js': 'export function v() { return 1; }\n' });
  await fs.rm(path.join(root, 'src', 'esc'), { recursive: true, force: true });
  try { await fs.symlink(outside, path.join(root, 'src', 'esc'), 'junction'); }
  catch (e) { t.skip(`junctions unavailable: ${e.code}`); return; }
  const { ctx } = linkedCtx(root, { baseline: base, notes: linkTo('src/esc/x.js', 'p.src.esc.x.v') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes, { status: 'incomplete', reasons: ['files_not_compared'], items: [], omitted: 0 });
});

test('linked notes: a digest mismatch makes the file incomplete without changing the legacy skipped list', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\n' });
  await write(root, { 'src/a.js': 'export function f() { return 2; }\n' });
  const gate = { scan: stubScan.scan, git: async (r, args) => {
    if (args.includes('--name-status')) await write(r, { 'src/a.js': 'export function f() { return 3; }\n' });
    return realGit(r, args);
  } };
  const { ctx } = linkedCtx(root, { baseline: base, gate, notes: linkTo('src/a.js', 'p.src.a.f') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.equal(out.notes.some((n) => /symbols not compared/.test(n)), false);
  assert.deepEqual(out.linked_notes, { status: 'incomplete', reasons: ['files_not_compared'], items: [], omitted: 0 });
});

test('linked notes: a duplicate present only at the base excludes the group, its descendants and unobserved suffixes', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\nexport function f() { return 2; }\nexport function g() { return 1; }\n' });
  await write(root, { 'src/a.js': 'export function f() { return 3; }\nexport function g() { return 2; }\n' });
  const { ctx } = linkedCtx(root, { baseline: base, notes: [
    ...linkTo('src/a.js', 'p.src.a.f', 'n1', 'Dup'), ...linkTo('src/a.js', 'p.src.a.f~99', 'n2', 'Suffix'), ...linkTo('src/a.js', 'p.src.a.g', 'n3', 'Exact')] });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes.reasons, ['files_not_compared']);
  assert.deepEqual(out.linked_notes.items.map((n) => [n.id, n.matches]), [['note:n3', [{ file_path: 'src/a.js', qualified_name: 'p.src.a.g', change: 'changed' }]]]);
});

test('linked notes: a duplicate present only on disk excludes the group', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\n' });
  await write(root, { 'src/a.js': 'export function f() { return 2; }\nexport function f() { return 3; }\n' });
  const { ctx } = linkedCtx(root, { baseline: base, notes: linkTo('src/a.js', 'p.src.a.f') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes, { status: 'incomplete', reasons: ['files_not_compared'], items: [], omitted: 0 });
});

test('linked notes: a filtered document-only sibling still excludes its same-name heading', async (t) => {
  const { root, base } = await repo(t, { 'docs/m.md': 'intro\n\n# __synaptree_preamble__\ncontent\n' });
  await write(root, { 'docs/m.md': 'intro\n\n# __synaptree_preamble__\nchanged\n' });
  const { ctx } = linkedCtx(root, { baseline: base, notes: linkTo('docs/m.md', 'p.docs.m.__synaptree_preamble__') });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes, { status: 'incomplete', reasons: ['files_not_compared'], items: [], omitted: 0 });
});

test('linked notes: a query failure leaves the legacy result identical to a successful read', async (t) => {
  const { root, base } = await repo(t, { 'src/a.js': 'export function f() { return 1; }\nexport function g() { return 1; }\n' });
  await write(root, { 'src/a.js': 'export function f() { return 2; }\n' });
  const ok = linkedCtx(root, { baseline: base, notes: linkTo('src/a.js', 'p.src.a.f') });
  const failed = linkedCtx(root, { baseline: base, fail: true, notes: linkTo('src/a.js', 'p.src.a.f') });
  const good = await checkChanges(ok.ctx, { project: 'p' }, refreshOk);
  const bad = await checkChanges(failed.ctx, { project: 'p' }, refreshOk);
  const { linked_notes: goodLinked, ...goodLegacy } = good;
  const { linked_notes: badLinked, ...badLegacy } = bad;
  assert.deepEqual(badLegacy, goodLegacy);
  assert.deepEqual(badLinked, { status: 'unavailable', reasons: ['note_read_failed'], items: [], omitted: 0 });
  assert.equal(goodLinked.status, 'complete');
});

test('linked notes: interface, enum and type symbols are compared and unsupported files are ignored', async (t) => {
  const { root, base } = await repo(t, { 'src/t.ts': 'export interface I { a: number }\nexport enum E { A }\nexport type T = string;\n', 'docs/x.txt': 'one\n' });
  await write(root, { 'src/t.ts': 'export interface I { a: string }\nexport enum E { B }\nexport type T = number;\n', 'docs/x.txt': 'two\n' });
  const { ctx } = linkedCtx(root, { baseline: base, notes: [
    ...linkTo('src/t.ts', 'p.src.t.I', 'n1', 'I'), ...linkTo('src/t.ts', 'p.src.t.E', 'n2', 'E'),
    ...linkTo('src/t.ts', 'p.src.t.T', 'n3', 'T'), ...linkTo('docs/x.txt', 'p.docs.x', 'n4', 'x')] });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes.items.map((n) => n.matches[0].qualified_name), ['p.src.t.I', 'p.src.t.E', 'p.src.t.T']);
  assert.equal(out.linked_notes.status, 'complete');
});

test('linked notes: a duplicate parent excludes its children, and a sibling outside the group still matches', async (t) => {
  const src = 'export class A {\n  m() { return 1; }\n}\nexport class A {\n  n() { return 1; }\n}\nexport function B() { return 1; }\n';
  const { root, base } = await repo(t, { 'src/a.js': src });
  await write(root, { 'src/a.js': src.replace(/return 1/g, 'return 2') });
  const { ctx } = linkedCtx(root, { baseline: base, notes: [
    ...linkTo('src/a.js', 'p.src.a.A.m~9', 'n1', 'Child'), ...linkTo('src/a.js', 'p.src.a.B', 'n2', 'B')] });
  const out = await checkChanges(ctx, { project: 'p' }, refreshOk);
  assert.deepEqual(out.linked_notes.reasons, ['files_not_compared']);
  assert.deepEqual(out.linked_notes.items.map((n) => [n.id, n.matches[0].qualified_name]), [['note:n2', 'p.src.a.B']]);
});
