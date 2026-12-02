import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import { checkChanges } from '../../src/check-changes.js';
import { renderChangeCheck } from '../../src/compact.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/mcp.js';

const exec = promisify(execFile);
const short = (sha) => sha.slice(0, 7);
const refreshOk = async () => ({ refreshed: true });
const stubScan = { scan: async (_root, files) => ({ findings: [], scanned: files.filter((f) => f.status !== 'D').map((f) => f.path) }) };
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

async function git(root, args) {
  const { stdout } = await exec('git', ['-C', root, '-c', 'commit.gpgsign=false', ...args]);
  return stdout.trim();
}

async function write(root, files) {
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  }
}

async function repo(t, files = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'check-impact-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await exec('git', ['init', '-q', root]);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'core.autocrlf', 'false']);
  await write(root, { 'README.md': 'base', ...files });
  await git(root, ['add', '.']);
  await git(root, ['commit', '-qm', 'base']);
  return { root, base: await git(root, ['rev-parse', 'HEAD']) };
}

// In-memory stand-ins as in check-changes.test.js. index_sha defaults to the checked-out HEAD.
const headOf = (root) => (root ? execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() : null);
function ctxFor(root, { baseline, rows = {}, index_sha = headOf(root) } = {}) {
  const guard = baseline ? { 'u/p': { baseline, phase: 'implementation' } } : {};
  return {
    tenant: { user_id: 'u' }, cfg: {}, gate: stubScan,
    store: {
      get: (k, d) => (k === 'projects' ? { 'u/p': { root, index_sha } } : k === 'guardrails' ? guard : d),
      update: () => {},
    },
    db: {
      run: async (cy) => {
        if (cy.includes('count(n) AS count')) return [{ count: 0 }];
        if (cy.includes('f.refs')) return rows.refs ?? [];
        if (cy.includes('CALL_REFERENCE')) return rows.callers ?? [];
        return [];
      },
      readManifests: async () => [],
    },
  };
}

// Hand-counted fixture: lib.js changes f and drops gone; old.js is deleted; new.js is added.
// Callers of f: use.js:2 (CALLS and USAGE on one site, so trusted), app.js:5 (USAGE, untrusted). lib.js is in the change set.
async function diffRepo(t) {
  const { root, base } = await repo(t, {
    'src/lib.js': 'export function f() {\n  return 1;\n}\nexport function gone() {\n  return 1;\n}\n',
    'src/old.js': 'export function old() {\n  return 1;\n}\n',
    'src/use.js': "import { f } from './lib.js';\nf();\n",
  });
  await write(root, { 'src/lib.js': 'export function f() {\n  return 2;\n}\n', 'src/new.js': 'export const n = 1;\n' });
  await fs.rm(path.join(root, 'src', 'old.js'));
  return { root, base };
}

const FIXTURE_ROWS = {
  refs: [{ file_path: 'src/use.js', refs: JSON.stringify({ v: 1, pending: [{ kind: 'call', name: 'gone', line: 2, from: -1, receiverState: 'absent', receiverSegments: [] }], imports: [] }) }],
  callers: [
    { file_path: 'src/use.js', start_line: 1, line: 2, lines: null, type: 'CALLS', provenance: 'resolved' },
    { file_path: 'src/use.js', start_line: 1, line: 2, lines: null, type: 'USAGE', provenance: 'extracted' },
    { file_path: 'src/app.js', start_line: 4, line: 5, lines: null, type: 'USAGE', provenance: 'extracted' },
    { file_path: 'src/lib.js', start_line: 1, line: 1, lines: null, type: 'CALLS', provenance: 'resolved' },
  ],
};

test('summary counts match a hand-counted diff, with one caller per site and trust from the edge type', async (t) => {
  const { root, base } = await diffRepo(t);
  const out = await checkChanges(ctxFor(root, { baseline: base, rows: FIXTURE_ROWS }), { project: 'p' }, refreshOk);
  assert.deepEqual(out.summary, {
    files: { A: 1, M: 1, D: 1, other: 0 }, symbols_changed: 1, symbols_removed: 2,
    callers: 2, callers_by_trust: { trusted: 1, untrusted: 1 }, callers_complete: true,
  });
  const callers = out.items.filter((i) => i.rule === 'caller');
  assert.deepEqual(callers.map((c) => [c.where, c.call_trust, c.provenance]), [
    ['src/app.js:5', 'untrusted', 'extracted'],
    ['src/use.js:2', 'trusted', 'resolved'],
  ]);
  assert.equal(out.working_tree_dirty, true);
  assert.equal(out.clean, false);
});

test('the reply carries the compared SHAs, the index state and a clean flag for an unchanged tree', async (t) => {
  const { root, base } = await repo(t);
  const out = await checkChanges(ctxFor(root, { baseline: base }), { project: 'p' }, refreshOk);
  assert.equal(out.base, short(base));
  assert.equal(out.base_sha, base);
  assert.equal(out.head_sha, base);
  assert.equal(out.index_sha, base);
  assert.equal(out.index_matches_head, true);
  assert.equal(out.working_tree_dirty, false);
  assert.equal(out.clean, true);
  assert.deepEqual(out.summary, {
    files: { A: 0, M: 0, D: 0, other: 0 }, symbols_changed: 0, symbols_removed: 0,
    callers: 0, callers_by_trust: { trusted: 0, untrusted: 0 }, callers_complete: true,
  });
});

test('head must name an existing commit, and it must be the checked-out one', async (t) => {
  const { root, base } = await repo(t);
  await write(root, { 'b.txt': 'second\n' });
  await git(root, ['add', '.']);
  await git(root, ['commit', '-qm', 'second']);
  const head = await git(root, ['rev-parse', 'HEAD']);
  const code = (c) => (e) => e.status === 400 && e.extra.code === c;
  await assert.rejects(checkChanges(ctxFor(root, { baseline: head }), { project: 'p', head: 'not-a-commit' }, refreshOk), code('invalid_head'));
  await assert.rejects(checkChanges(ctxFor(root, { baseline: head }), { project: 'p', head: '-x' }, refreshOk), code('invalid_head'));
  await assert.rejects(checkChanges(ctxFor(root, { baseline: head }), { project: 'p', head: base }, refreshOk), code('head_not_checked_out'));
  await assert.rejects(checkChanges(ctxFor(null, { baseline: head, index_sha: null }), { project: 'p', head: 'HEAD' }, refreshOk), code('invalid_head'));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'check-impact-norepo-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await assert.rejects(checkChanges(ctxFor(dir, { baseline: head, index_sha: null }), { project: 'p', head: 'HEAD' }, refreshOk), code('invalid_head'));
  for (const h of ['HEAD', short(head), head]) {
    const out = await checkChanges(ctxFor(root, { baseline: head }), { project: 'p', head: h }, refreshOk);
    assert.equal(out.head_sha, head);
    assert.equal(out.clean, true);
  }
});

test('a detached HEAD is compared like any other commit', async (t) => {
  const { root, base } = await repo(t);
  await git(root, ['checkout', '-q', '--detach']);
  const out = await checkChanges(ctxFor(root, { baseline: base }), { project: 'p', head: 'HEAD' }, refreshOk);
  assert.equal(out.head_sha, base);
  assert.equal(out.clean, true);
});

test('no merge base with the baseline gives a null base_sha and a zero summary', async (t) => {
  const { root, base } = await repo(t);
  const orphan = await git(root, ['commit-tree', EMPTY_TREE, '-m', 'orphan']);
  const out = await checkChanges(ctxFor(root, { baseline: orphan }), { project: 'p' }, refreshOk);
  assert.equal(out.base_sha, null);
  assert.equal(out.base, null);
  assert.equal(out.head_sha, base);
  assert.deepEqual(out.summary.files, { A: 0, M: 0, D: 0, other: 0 });
  assert.equal(out.summary.callers, 0);
  assert.equal(out.clean, false);
});

test('an index not at head forces clean false, leads the notes, and makes callers incomplete', async (t) => {
  const { root, base } = await repo(t);
  const out = await checkChanges(ctxFor(root, { baseline: base, index_sha: null }), { project: 'p' }, refreshOk);
  assert.equal(out.index_matches_head, false);
  assert.equal(out.clean, false);
  assert.equal(out.summary.callers_complete, false);
  assert.equal(out.notes[0], `# caller data from index @none, head @${short(base)}`);
  const boom = async () => { throw new Error('boom'); };
  const failed = await checkChanges(ctxFor(root, { baseline: base }), { project: 'p' }, boom);
  assert.equal(failed.summary.callers_complete, false);
  assert.equal(failed.clean, false);
});

test('the compact renderer prints the evidence line after the header, and caller lines end with their trust', async (t) => {
  const { root, base } = await diffRepo(t);
  const text = renderChangeCheck(await checkChanges(ctxFor(root, { baseline: base, rows: FIXTURE_ROWS }), { project: 'p' }, refreshOk));
  const sha = short(base);
  assert.equal(text.split('\n')[1], `base ${sha} head ${sha} index ${sha} | A1 M1 D1 | changed 1 removed 2 callers 2 (trusted 1)`);
  assert.match(text, /^INFO caller src\/use\.js:2 uses f \(changed in src\/lib\.js\) \[trusted\]$/m);
  assert.match(text, /^INFO caller src\/app\.js:5 uses f \(changed in src\/lib\.js\) \[untrusted\]$/m);
});

test('MCP check_changes rejects unknown arguments by name and reports a bad head as invalid_head', async (t) => {
  const { root, base } = await repo(t);
  const server = createMcpServer({ ...ctxFor(root, { baseline: base }), cfg: { tools: 'core' } });
  const client = new Client({ name: 'check-changes-test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(async () => { await client.close(); await server.close(); });
  const unknown = await client.callTool({ name: 'check_changes', arguments: { project: 'p', bogus_arg: 1 } });
  assert.equal(unknown.isError, true);
  assert.match(JSON.stringify(unknown.content), /bogus_arg/);
  const badHead = await client.callTool({ name: 'check_changes', arguments: { project: 'p', head: 'not-a-commit' } });
  assert.equal(badHead.isError, true);
  const body = JSON.parse(badHead.content[0].text);
  assert.equal(body.code, 'invalid_head');
  assert.doesNotMatch(badHead.content[0].text, /Unrecognized/);
});
