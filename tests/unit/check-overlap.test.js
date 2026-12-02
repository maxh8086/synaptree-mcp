import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { checkOverlap } from '../../src/check-overlap.js';
import * as C from '../../src/compact.js';
import { gitRaw } from '../../src/git.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer, CORE_TOOLS, TOOLS } from '../../src/mcp.js';

const exec = promisify(execFile);
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const SCOPE = 'textual, file and symbol evidence; not semantic, build or test';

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

const lines = (n, prefix) => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}\n`).join('');
const withLine = (text, n, value) => text.split('\n').map((l, i) => (i === n - 1 ? value : l)).join('\n');

// Temp repo on branch main. Each test gets its own repo and a fixed set of branches:
//   same-line-a / same-line-b  edit docs.txt line 3 differently (textual conflict)
//   other-a / other-b          edit src/other.js lines 1 and 10 (shared file, merges cleanly)
//   stack-child                built on same-line-a (stacked)
//   add-new                    adds src/new.js only (no shared file)
//   lock-a / lock-b            edit package-lock.json lines 1 and 10 (shared sensitive path, clean)
//   wide                       edits docs.txt and src/lib.js (for the cap test)
//   orphan                     unrelated history, no merge base with main
//   v1                         tag on main
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'check-overlap-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await exec('git', ['init', '-q', '-b', 'main', root]);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'core.autocrlf', 'false']);
  await write(root, {
    'src/lib.js': 'export const a = 1;\n',
    'src/other.js': lines(10, '// other'),
    'docs.txt': lines(10, 'doc'),
    'package-lock.json': lines(10, 'lock'),
  });
  await git(root, ['add', '.']);
  await git(root, ['commit', '-qm', 'base']);

  const branch = async (name, from, edits, message = name) => {
    await git(root, ['checkout', '-q', '-B', name, from]);
    await write(root, edits);
    await git(root, ['add', '-A']);
    await git(root, ['commit', '-qm', message]);
  };
  const docs = lines(10, 'doc');
  const other = lines(10, '// other');
  const lock = lines(10, 'lock');
  await branch('same-line-a', 'main', { 'docs.txt': withLine(docs, 3, 'doc 3 from A') });
  await branch('same-line-b', 'main', { 'docs.txt': withLine(docs, 3, 'doc 3 from B') });
  await branch('other-a', 'main', { 'src/other.js': withLine(other, 1, '// other 1 A') });
  await branch('other-b', 'main', { 'src/other.js': withLine(other, 10, '// other 10 B') });
  await branch('stack-child', 'same-line-a', { 'stacked.txt': 'child\n' });
  await branch('add-new', 'main', { 'src/new.js': 'export const n = 1;\n' });
  await branch('lock-a', 'main', { 'package-lock.json': withLine(lock, 1, 'lock 1 A') });
  await branch('lock-b', 'main', { 'package-lock.json': withLine(lock, 10, 'lock 10 B') });
  await branch('wide', 'main', { 'docs.txt': withLine(docs, 5, 'doc 5 wide'), 'src/lib.js': 'export const a = 2;\n' });
  await git(root, ['checkout', '-q', 'main']);
  const orphan = await git(root, ['commit-tree', EMPTY_TREE, '-m', 'orphan']);
  await git(root, ['update-ref', 'refs/heads/orphan', orphan]);
  await git(root, ['tag', 'v1', 'main']);
  return { root, sha: (ref) => git(root, ['rev-parse', ref]) };
}

function ctxFor(root) {
  return {
    tenant: { user_id: 'u' }, cfg: {},
    store: {
      get: (k, d) => (k === 'projects' ? { 'u/p': { root } } : d),
      update: () => {},
    },
    db: { run: async () => [], readManifests: async () => [] },
  };
}

const code = (c, status = 400) => (e) => e.status === status && e.extra?.code === c;
const pairOf = (out, a, b) => out.pairs.find((p) => p.a === a && p.b === b);

// Records every git call so tests can see the temp object directory used by merge-tree.
function recordingGit(seen, override = () => null) {
  return async (root, args, opts = {}) => {
    seen.calls.push(args);
    if (opts.env?.GIT_OBJECT_DIRECTORY) seen.tempDirs.push(opts.env.GIT_OBJECT_DIRECTORY);
    const forced = await override(args, opts);
    if (forced) return forced;
    return gitRaw(root, args, opts);
  };
}

async function snapshot(root) {
  const run = (args) => exec('git', ['-C', root, '--no-optional-locks', ...args]).then((r) => r.stdout);
  const gitDir = (await run(['rev-parse', '--absolute-git-dir'])).trim();
  return {
    status: await run(['status', '--porcelain']),
    count: await run(['count-objects', '-v']),
    refs: await run(['for-each-ref', '--format=%(refname) %(objectname)']),
    index: (await fs.readFile(path.join(gitDir, 'index'))).toString('hex'),
  };
}

test('two branches that edit the same line conflict: high risk, the file is named', async (t) => {
  const { root } = await fixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['same-line-a', 'same-line-b'] });
  const p = pairOf(out, 'same-line-a', 'same-line-b');
  assert.equal(p.level, 'textual_conflict');
  assert.equal(p.risk, 'high');
  assert.equal(p.stacked, false);
  assert.deepEqual(p.textual_conflicts, ['docs.txt']);
  assert.deepEqual(out.items[0], {
    severity: 'ERROR', rule: 'textual_conflict', where: 'docs.txt',
    message: out.items[0].message, refs: ['same-line-a', 'same-line-b'],
  });
  assert.equal(out.summary.risk, 'high');
  assert.equal(out.scope, SCOPE);
});

test('two branches that edit different lines of one file share it but merge cleanly: low risk', async (t) => {
  const { root } = await fixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['other-a', 'other-b'] });
  const p = pairOf(out, 'other-a', 'other-b');
  assert.equal(p.level, 'shared_file');
  assert.equal(p.risk, 'low');
  assert.deepEqual(p.shared_files, ['src/other.js']);
  assert.deepEqual(p.textual_conflicts, []);
  assert.deepEqual(out.items.map((i) => i.rule), ['shared_file']);
  assert.equal(out.items[0].severity, 'INFO');
});

test('a shared lockfile is shared_sensitive_path: medium risk, no conflict', async (t) => {
  const { root } = await fixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['lock-a', 'lock-b'] });
  const p = pairOf(out, 'lock-a', 'lock-b');
  assert.equal(p.level, 'shared_file');
  assert.equal(p.risk, 'medium');
  assert.deepEqual(p.textual_conflicts, []);
  assert.deepEqual(out.items.map((i) => i.rule).sort(), ['shared_file', 'shared_sensitive_path']);
});

test('a stacked pair reports only stacked, with low risk and no merge-tree conflicts', async (t) => {
  const { root } = await fixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['same-line-a', 'stack-child'] });
  const p = pairOf(out, 'same-line-a', 'stack-child');
  assert.equal(p.stacked, true);
  assert.equal(p.level, 'stacked');
  assert.equal(p.risk, 'low');
  assert.deepEqual(p.shared_files, []);
  assert.deepEqual(out.items.map((i) => i.rule), ['stacked']);
  assert.equal(out.items[0].severity, 'INFO');
});

test('no shared file gives level none and low risk', async (t) => {
  const { root } = await fixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['other-a', 'add-new'] });
  const p = pairOf(out, 'other-a', 'add-new');
  assert.equal(p.level, 'none');
  assert.equal(p.risk, 'low');
  assert.deepEqual(p.shared_files, []);
  assert.deepEqual(out.items, []);
});

test('unrelated histories give no merge base and unknown risk, never low', async (t) => {
  const { root } = await fixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['same-line-a', 'orphan'] });
  const p = pairOf(out, 'same-line-a', 'orphan');
  assert.equal(p.merge_base, null);
  assert.equal(p.risk, 'unknown');
  assert.equal(p.textual_conflicts, null);
});

test('the summary carries the highest pair risk and counts by level for three refs', async (t) => {
  const { root } = await fixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['same-line-a', 'same-line-b', 'other-a'] });
  assert.deepEqual(out.pairs.map((p) => [p.a, p.b]), [
    ['same-line-a', 'same-line-b'], ['same-line-a', 'other-a'], ['same-line-b', 'other-a'],
  ]);
  assert.equal(out.summary.pairs, 3);
  assert.equal(out.summary.risk, 'high');
  assert.equal(out.summary.by_level.textual_conflict, 1);
  assert.equal(out.summary.by_level.none, 2);
  assert.equal(out.summary.files_not_compared, 0);
});

test('refs resolve once to full SHAs; a short SHA and a tag resolve like a branch', async (t) => {
  const { root, sha } = await fixture(t);
  const full = await sha('other-a');
  const mainSha = await sha('main');
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: [full.slice(0, 7), 'v1'] });
  assert.deepEqual(out.refs.map((r) => [r.ref, r.sha]), [[full.slice(0, 7), full], ['v1', mainSha]]);
  const p = pairOf(out, full.slice(0, 7), 'v1');
  assert.equal(p.stacked, true);
  assert.equal(p.merge_base, mainSha);
});

test('a leading dash, an unknown ref and a duplicate ref are rejected with codes', async (t) => {
  const { root } = await fixture(t);
  const ctx = ctxFor(root);
  await assert.rejects(checkOverlap(ctx, { project: 'p', refs: ['-x', 'main'] }), code('invalid_ref'));
  await assert.rejects(checkOverlap(ctx, { project: 'p', refs: ['nope', 'main'] }), code('invalid_ref'));
  await assert.rejects(checkOverlap(ctx, { project: 'p', refs: ['same-line-a', 'same-line-a'] }), code('duplicate_ref'));
  await assert.rejects(checkOverlap(ctx, { project: 'p', refs: ['main', 'v1'] }), code('duplicate_ref'));
});

test('a root that is not a repository, or a subdirectory of one, is rejected', async (t) => {
  const { root } = await fixture(t);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'check-overlap-norepo-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  await assert.rejects(checkOverlap(ctxFor(dir), { project: 'p', refs: ['main', 'v1'] }), code('not_a_repo'));
  await assert.rejects(checkOverlap(ctxFor(path.join(root, 'src')), { project: 'p', refs: ['main', 'v1'] }), code('workspace_not_toplevel'));
  await assert.rejects(checkOverlap(ctxFor(null), { project: 'p', refs: ['main', 'v1'] }), code('workspace_unavailable', 409));
});

test('a per-ref cap of files reports over_cap skips and makes the pair unknown', async (t) => {
  const { root } = await fixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['wide', 'other-a'] }, { maxFiles: 1 });
  const wide = out.refs.find((r) => r.ref === 'wide');
  assert.equal(wide.truncated, true);
  assert.deepEqual(wide.skipped, [{ file: 'src/lib.js', reason: 'over_cap' }]);
  assert.equal(pairOf(out, 'wide', 'other-a').risk, 'unknown');
  assert.equal(out.summary.files_not_compared, 1);
});

test('an elapsed total deadline makes every non-stacked pair unknown with a note', async (t) => {
  const { root } = await fixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['same-line-a', 'same-line-b'] }, { deadlineMs: 0 });
  assert.equal(pairOf(out, 'same-line-a', 'same-line-b').risk, 'unknown');
  assert.ok(out.notes.some((n) => /deadline/.test(n)));
});

test('a git without --write-tree (exit 129) falls back to the legacy merge-tree and labels it possible conflict', async (t) => {
  const { root } = await fixture(t);
  const seen = { calls: [], tempDirs: [] };
  const gitImpl = recordingGit(seen, async (args) => (args.includes('--write-tree') ? { code: 129, stdout: '', stderr: 'usage' } : null));
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['same-line-a', 'same-line-b'] }, { gitRaw: gitImpl });
  const p = pairOf(out, 'same-line-a', 'same-line-b');
  assert.deepEqual(p.textual_conflicts, ['docs.txt']);
  assert.equal(p.risk, 'high');
  assert.match(out.items[0].message, /possible conflict/);
  assert.ok(out.notes.some((n) => /legacy merge-tree/.test(n)));
  assert.ok(seen.calls.some((a) => a[0] === 'merge-tree' && a.length === 4));
});

test('a legacy clean result is not certified: the pair is unknown, not low', async (t) => {
  const { root } = await fixture(t);
  const gitImpl = recordingGit({ calls: [], tempDirs: [] }, async (args) => (args.includes('--write-tree') ? { code: 129, stdout: '', stderr: '' } : null));
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['other-a', 'other-b'] }, { gitRaw: gitImpl });
  assert.equal(pairOf(out, 'other-a', 'other-b').risk, 'unknown');
});

test('an injected merge-tree failure is unknown and still removes the temp object directory', async (t) => {
  const { root } = await fixture(t);
  const seen = { calls: [], tempDirs: [] };
  const gitImpl = recordingGit(seen, async (args) => {
    if (args.includes('--write-tree')) throw new Error('injected failure');
    return null;
  });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['same-line-a', 'same-line-b'] }, { gitRaw: gitImpl });
  assert.equal(pairOf(out, 'same-line-a', 'same-line-b').risk, 'unknown');
  assert.ok(seen.tempDirs.length >= 1);
  for (const dir of seen.tempDirs) assert.equal(existsSync(dir), false, `temp dir left behind: ${dir}`);
});

test('a successful run removes its temp object directory too', async (t) => {
  const { root } = await fixture(t);
  const seen = { calls: [], tempDirs: [] };
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['same-line-a', 'same-line-b'] }, { gitRaw: recordingGit(seen) });
  assert.equal(pairOf(out, 'same-line-a', 'same-line-b').risk, 'high');
  assert.ok(seen.tempDirs.length >= 1);
  for (const dir of seen.tempDirs) assert.equal(existsSync(dir), false, `temp dir left behind: ${dir}`);
});

test('a dirty working tree does not change the verdict: refs are compared by commit only', async (t) => {
  const { root } = await fixture(t);
  const before = await checkOverlap(ctxFor(root), { project: 'p', refs: ['same-line-a', 'same-line-b'] });
  await write(root, { 'docs.txt': 'uncommitted junk\n', 'src/other.js': 'nothing\n' });
  const after = await checkOverlap(ctxFor(root), { project: 'p', refs: ['same-line-a', 'same-line-b'] });
  assert.deepEqual(after.pairs, before.pairs);
  assert.deepEqual(after.items, before.items);
});

test('the call never writes: status, count-objects, refs, index bytes and temp dirs are unchanged', async (t) => {
  const { root } = await fixture(t);
  const before = await snapshot(root);
  const seen = { calls: [], tempDirs: [] };
  await checkOverlap(ctxFor(root), { project: 'p', refs: ['same-line-a', 'same-line-b', 'stack-child'] }, { gitRaw: recordingGit(seen) });
  await checkOverlap(ctxFor(root), { project: 'p', refs: ['lock-a', 'lock-b'] });
  assert.deepEqual(await snapshot(root), before);
  assert.ok(seen.calls.length > 0);
});

test('the max_findings cap keeps the first items and reports how many were omitted', async (t) => {
  const { root } = await fixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['lock-a', 'lock-b'], max_findings: 1 });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].rule, 'shared_file');
  assert.equal(out.truncated, true);
  assert.equal(out.omitted, 1);
});

test('the compact render starts with the scope line and lists the pair and its findings', async (t) => {
  const { root } = await fixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['same-line-a', 'same-line-b'] });
  const text = C.renderOverlapCheck(out);
  assert.equal(text.split('\n')[0], `# ${SCOPE} | 2 refs, 1 pair | high 1`);
  assert.match(text, /^ERROR textual_conflict docs\.txt/m);
});

test('check_overlap is a registered tool outside CORE_TOOLS, with strict args and bounded refs', async (t) => {
  const { root } = await fixture(t);
  assert.ok(TOOLS.some((tool) => tool.name === 'check_overlap'));
  assert.equal(CORE_TOOLS.has('check_overlap'), false);
  const server = createMcpServer({ ...ctxFor(root), cfg: { tools: 'all' } });
  const client = new Client({ name: 'check-overlap-test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  t.after(async () => { await client.close(); await server.close(); });
  const unknown = await client.callTool({ name: 'check_overlap', arguments: { project: 'p', refs: ['main', 'v1'], bogus_arg: 1 } });
  assert.equal(unknown.isError, true);
  assert.match(JSON.stringify(unknown.content), /bogus_arg/);
  for (const refs of [['main'], ['main', 'v1', 'main', 'v1', 'main']]) {
    const bad = await client.callTool({ name: 'check_overlap', arguments: { project: 'p', refs } });
    assert.equal(bad.isError, true, `refs of length ${refs.length} must be rejected`);
  }
  for (const max_findings of [0, 101]) {
    const bad = await client.callTool({ name: 'check_overlap', arguments: { project: 'p', refs: ['main', 'v1'], max_findings } });
    assert.equal(bad.isError, true);
  }
});

// Legacy merge-tree (no --write-tree): modify/delete and clean delete.
async function commitOn(root, name, from, { edit = {}, remove = [] }) {
  await git(root, ['checkout', '-q', '-B', name, from]);
  await write(root, edit);
  for (const file of remove) await git(root, ['rm', '-q', file]);
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-qm', name]);
}

async function modifyDeleteFixture(t) {
  const { root } = await fixture(t);
  await commitOn(root, 'doc-modified', 'main', { edit: { 'docs.txt': withLine(lines(10, 'doc'), 3, 'doc 3 edited') } });
  await commitOn(root, 'doc-deleted', 'main', { remove: ['docs.txt'] });
  await git(root, ['checkout', '-q', 'main']);
  return { root };
}

const legacyGit = (seen = { calls: [], tempDirs: [] }) =>
  recordingGit(seen, async (args) => (args.includes('--write-tree') ? { code: 129, stdout: '', stderr: 'usage' } : null));

test('legacy merge-tree: a modify/delete conflict is reported in either ref order', async (t) => {
  const { root } = await modifyDeleteFixture(t);
  for (const refs of [['doc-modified', 'doc-deleted'], ['doc-deleted', 'doc-modified']]) {
    const out = await checkOverlap(ctxFor(root), { project: 'p', refs }, { gitRaw: legacyGit() });
    const p = pairOf(out, refs[0], refs[1]);
    assert.equal(p.level, 'textual_conflict');
    assert.equal(p.risk, 'high');
    assert.deepEqual(p.textual_conflicts, ['docs.txt']);
    assert.match(out.items.find((i) => i.rule === 'textual_conflict').message, /possible conflict/);
  }
});

test('legacy merge-tree: a clean delete against an unrelated change is not a conflict and stays unknown', async (t) => {
  const { root } = await modifyDeleteFixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['doc-deleted', 'other-a'] }, { gitRaw: legacyGit() });
  const p = pairOf(out, 'doc-deleted', 'other-a');
  assert.deepEqual(p.textual_conflicts, []);
  assert.notEqual(p.level, 'textual_conflict');
  assert.equal(p.risk, 'unknown');
  assert.equal(p.risk_reason, 'legacy_unverified');
  assert.deepEqual(out.items.filter((i) => i.rule === 'textual_conflict'), []);
});

// Renames: base has f1..f6; rename-one moves f1, rename-many moves all six, rename-other edits src/other.js.
async function renameFixture(t) {
  const { root } = await fixture(t);
  const names = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'];
  await write(root, Object.fromEntries(names.map((n) => [`src/${n}.js`, `export const ${n} = 1;\n`])));
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-qm', 'files to rename']);
  await git(root, ['branch', '-f', 'rename-base', 'HEAD']);
  await git(root, ['checkout', '-q', '-B', 'rename-one', 'rename-base']);
  await git(root, ['mv', 'src/f1.js', 'src/g1.js']);
  await git(root, ['commit', '-qm', 'rename one']);
  await git(root, ['checkout', '-q', '-B', 'rename-many', 'rename-base']);
  for (const n of names) await git(root, ['mv', `src/${n}.js`, `src/${n.replace('f', 'g')}.js`]);
  await git(root, ['commit', '-qm', 'rename many']);
  await git(root, ['checkout', '-q', '-B', 'rename-other', 'rename-base']);
  await write(root, { 'src/other.js': withLine(lines(10, 'other'), 10, 'other 10 R') });
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-qm', 'rename other']);
  await git(root, ['checkout', '-q', 'main']);
  return root;
}

const renameNotes = (out) => out.notes.filter((n) => /renamed |renames not|more renames/.test(n));

test('a rename on one side adds one note that names both paths', async (t) => {
  const root = await renameFixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['rename-one', 'rename-other'] });
  assert.ok(out.notes.includes('# rename-one: renamed src/f1.js -> src/g1.js, compared as delete plus add; shared files do not follow renames'));
  assert.equal(renameNotes(out).length, 1);
});

test('no rename on either side adds no rename note', async (t) => {
  const { root } = await fixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['other-a', 'other-b'] });
  assert.deepEqual(renameNotes(out), []);
});

test('a rename of a ref in several pairs is noted once', async (t) => {
  const root = await renameFixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['rename-one', 'rename-other', 'rename-many'] });
  assert.equal(out.notes.filter((n) => n.startsWith('# rename-one: renamed ')).length, 1);
});

test('at most five rename notes are listed, then a count of the rest', async (t) => {
  const root = await renameFixture(t);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['rename-many', 'rename-other'] });
  assert.equal(out.notes.filter((n) => n.includes(': renamed ')).length, 5);
  assert.ok(out.notes.includes('# +1 more renames not listed'));
});

test('a failed rename check adds a note and leaves the risk unchanged', async (t) => {
  const root = await renameFixture(t);
  const refs = ['rename-one', 'rename-other'];
  const base = await checkOverlap(ctxFor(root), { project: 'p', refs });
  const failing = recordingGit({ calls: [], tempDirs: [] }, async (args) => (args.includes('-M') ? { code: 1, stdout: '', stderr: 'boom' } : null));
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs }, { gitRaw: failing });
  assert.equal(out.pairs[0].risk, base.pairs[0].risk);
  assert.equal(out.notes.filter((n) => n === '# rename-one: renames not detected').length, 1);
});
