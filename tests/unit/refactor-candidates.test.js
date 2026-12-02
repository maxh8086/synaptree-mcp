import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import {
  deriveSourceFacts,
  eligibleSourceFiles,
  isEligibleSourcePath,
  readCommitHistory,
  orderByHistory,
} from '../../src/refactor-candidates.js';

const exec = promisify(execFile);
const NOW = Date.parse('2026-12-02T00:00:00Z');
const WINDOW_START = NOW - 90 * 86_400 * 1000;
const TS = '1790812800';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const IDENTITY = ['-c', 'user.email=t@example.invalid', '-c', 'user.name=T', '-c', 'commit.gpgsign=false'];
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');

async function mkTemp(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function runGit(root, args, date) {
  const env = date ? { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : process.env;
  return exec('git', ['-C', root, ...IDENTITY, ...args], { env });
}

async function historyRepo(t) {
  const root = await mkTemp(t, 'history-');
  await exec('git', ['init', '-q', '-b', 'main', root]);
  await runGit(root, ['config', 'core.autocrlf', 'false']);
  const head = async () => (await runGit(root, ['rev-parse', 'HEAD'])).stdout.trim();
  const commit = async (date, files = {}, { message = 'change', remove = [] } = {}) => {
    for (const name of remove) await fs.rm(path.join(root, name), { force: true });
    for (const [name, value] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), value);
    }
    await runGit(root, ['add', '-A']);
    await runGit(root, ['commit', '-q', '--allow-empty', '-m', message], date);
    return head();
  };
  return { root, commit, head };
}

// Scripted runner: each queued response is a value or a function receiving the call.
function scripted(...responses) {
  const calls = [];
  const runner = async (root, args, options) => {
    calls.push({ root, args, options });
    const next = responses.shift();
    if (typeof next === 'function') return next({ root, args, options });
    return next;
  };
  return { runner, calls };
}
const ok = (stdout) => ({ code: 0, stdout: Buffer.from(stdout), stderr: '', timedOut: false, outputLimit: false });
const failed = (code, stderr) => ({ code, stdout: Buffer.alloc(0), stderr, timedOut: false, outputLimit: false });
const treeOf = (...names) => ok(names.map((name) => `100644 blob ${SHA_A}\t${name}\0`).join(''));
const record = (sha, ts, entries = []) => {
  const body = entries.map(([status, name]) => `${status}\0${name}\0`).join('');
  return `\0${sha}\0${ts}\0${entries.length ? `\n${body}` : ''}`;
};
const logOf = (...records) => ok(records.join(''));
const inWindow = Math.floor(NOW / 1000) - 1000;

test('history counts commits by exact current path across a rename and counts each folder once per commit', async (t) => {
  const { root, commit } = await historyRepo(t);
  await commit('2026-08-01T00:00:00Z', { 'old.js': 'a\n' }, { message: 'base' });
  await commit('2026-09-10T00:00:00Z', { 'src/a.js': 'a\n' }, { message: 'rename', remove: ['old.js'] });
  await commit('2026-10-01T00:00:00Z', { 'src/a.js': 'b\n', 'src/b.js': 'b\n' }, { message: 'touch' });
  const again = await commit('2026-10-02T00:00:00Z', { 'src/a.js': 'c\n' }, { message: 'again' });
  const result = await readCommitHistory({ root, revision: again, paths: ['src/a.js', 'src/b.js'], now: NOW });
  assert.equal(result.status, 'complete', result.reason);
  assert.equal(result.recent.get('src/a.js'), 3);
  assert.equal(result.recent.get('src/b.js'), 1);
  assert.equal(result.folderRecent.get('src'), 3);
  assert.equal(result.window_start, '2026-09-03T00:00:00Z');
  assert.equal(result.window_end, '2026-12-02T00:00:00Z');
});

test('commits at both window endpoints count and commits just outside them do not', async (t) => {
  const { root, commit } = await historyRepo(t);
  await commit(iso(WINDOW_START - 1000), { 'a.js': '1\n' });
  await commit(iso(WINDOW_START), { 'a.js': '2\n' });
  await commit(iso(NOW), { 'a.js': '3\n' });
  const future = await commit(iso(NOW + 1000), { 'a.js': '4\n' });
  const result = await readCommitHistory({ root, revision: future, paths: ['a.js'], now: NOW });
  assert.equal(result.status, 'complete', result.reason);
  assert.equal(result.recent.get('a.js'), 2);
});

test('a child dated outside the window does not stop traversal to an in-window ancestor', async (t) => {
  const { root, commit } = await historyRepo(t);
  await commit('2026-10-01T00:00:00Z', { 'a.js': '1\n' });
  const child = await commit('2026-01-01T00:00:00Z', { 'b.js': '1\n' });
  const result = await readCommitHistory({ root, revision: child, paths: ['a.js', 'b.js'], now: NOW });
  assert.equal(result.status, 'complete', result.reason);
  assert.equal(result.recent.get('a.js'), 1);
  assert.equal(result.recent.get('b.js'), 0);
});

test('merge commits are not counted, root commits are, and repeated touches count per commit', async (t) => {
  const { root, commit } = await historyRepo(t);
  await commit('2026-10-01T00:00:00Z', { 'a.js': 'base\n' }, { message: 'root' });
  await runGit(root, ['checkout', '-q', '-b', 'side']);
  await commit('2026-10-02T00:00:00Z', { 'a.js': 'side\n' });
  await runGit(root, ['checkout', '-q', 'main']);
  await commit('2026-10-03T00:00:00Z', { 'a.js': 'main\n' });
  await assert.rejects(runGit(root, ['merge', '-q', '--no-ff', 'side']));
  const merged = await commit('2026-10-04T00:00:00Z', { 'a.js': 'resolved\n' }, { message: 'merge' });
  const result = await readCommitHistory({ root, revision: merged, paths: ['a.js'], now: NOW });
  assert.equal(result.status, 'complete', result.reason);
  assert.equal(result.recent.get('a.js'), 3);
});

test('dirty tracked files and an advancing HEAD do not change the recorded revision result', async (t) => {
  const { root, commit } = await historyRepo(t);
  const first = await commit('2026-10-01T00:00:00Z', { 'a.js': '1\n' });
  await commit('2026-10-02T00:00:00Z', { 'a.js': '2\n' });
  await fs.writeFile(path.join(root, 'a.js'), 'dirty\n');
  const result = await readCommitHistory({ root, revision: first, paths: ['a.js'], now: NOW });
  assert.equal(result.status, 'complete', result.reason);
  assert.equal(result.recent.get('a.js'), 1);
});

test('LF blobs in a CRLF checkout remain eligible for history', async (t) => {
  const { root, commit } = await historyRepo(t);
  await runGit(root, ['config', 'core.autocrlf', 'true']);
  const rev = await commit('2026-10-01T00:00:00Z', { 'a.js': 'one\r\ntwo\r\n' });
  assert.equal((await runGit(root, ['show', `${rev}:a.js`])).stdout, 'one\ntwo\n');
  const result = await readCommitHistory({ root, revision: rev, paths: ['a.js'], now: NOW });
  assert.equal(result.status, 'complete', result.reason);
  assert.equal(result.recent.get('a.js'), 1);
});

test('executable blobs are tracked, and a symlink entry is not a regular tracked file', async (t) => {
  const { root, commit } = await historyRepo(t);
  await fs.writeFile(path.join(root, 'script.sh'), 'echo\n');
  await fs.writeFile(path.join(root, 'target.txt'), 'x\n');
  await runGit(root, ['add', 'script.sh', 'target.txt']);
  await runGit(root, ['update-index', '--chmod=+x', 'script.sh']);
  const target = (await runGit(root, ['hash-object', '-w', 'target.txt'])).stdout.trim();
  await runGit(root, ['update-index', '--add', '--cacheinfo', `120000,${target},link.js`]);
  await runGit(root, ['commit', '-q', '-m', 'modes'], '2026-10-01T00:00:00Z');
  const rev = (await runGit(root, ['rev-parse', 'HEAD'])).stdout.trim();
  const executable = await readCommitHistory({ root, revision: rev, paths: ['script.sh'], now: NOW });
  assert.equal(executable.status, 'complete', executable.reason);
  assert.equal(executable.recent.get('script.sh'), 1);
  const symlink = await readCommitHistory({ root, revision: rev, paths: ['link.js'], now: NOW });
  assert.equal(symlink.reason, 'path_not_tracked');
});

test('history validates tree membership and reports missing revision and layouts', async t => {
  const { root, commit, head } = await historyRepo(t);
  const rev = await commit('2026-10-01T00:00:00Z', { 'a.js': 'x' });
  assert.equal((await readCommitHistory({ root, revision: rev, paths: ['missing.js'], now: NOW })).reason, 'path_not_tracked');
  assert.equal((await readCommitHistory({ root, revision: 'nope', paths: ['a.js'], now: NOW })).reason, 'unknown_revision');
  assert.equal((await readCommitHistory({ root, revision: rev.toUpperCase(), paths: ['a.js'], now: NOW })).reason, 'unknown_revision');
  assert.equal((await readCommitHistory({ root, revision: SHA_B, paths: ['a.js'], now: NOW })).reason, 'unknown_revision');
  const tree = (await runGit(root, ['rev-parse', `${await head()}^{tree}`])).stdout.trim();
  assert.equal((await readCommitHistory({ root, revision: tree, paths: ['a.js'], now: NOW })).reason, 'unknown_revision');
  await fs.writeFile(path.join(root, '.git', 'shallow'), rev + '\n');
  assert.equal((await readCommitHistory({ root, revision: rev, paths: ['a.js'], now: NOW })).reason, 'shallow_history');
});

test('an inherited GIT_DIR or index override does not redirect history reads', async (t) => {
  const { root, commit } = await historyRepo(t);
  const rev = await commit('2026-10-01T00:00:00Z', { 'a.js': 'x\n' });
  const names = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  t.after(() => { for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; } });
  process.env.GIT_DIR = path.join(root, 'no-such-dir');
  process.env.GIT_WORK_TREE = path.join(root, 'no-such-dir');
  process.env.GIT_INDEX_FILE = path.join(root, 'no-such-index');
  process.env.GIT_OBJECT_DIRECTORY = path.join(root, 'no-such-objects');
  process.env.GIT_SHALLOW_FILE = path.join(root, 'no-such-shallow');
  process.env.GIT_GRAFT_FILE = path.join(root, 'no-such-grafts');
  const result = await readCommitHistory({ root, revision: rev, paths: ['a.js'], now: NOW });
  assert.equal(result.status, 'complete', result.reason);
  assert.equal(result.recent.get('a.js'), 1);
});

test('real git output limit and deadline are reported without partial results', async (t) => {
  const { root, commit } = await historyRepo(t);
  const rev = await commit('2026-10-01T00:00:00Z', { 'a.js': 'x\n', 'b.js': 'y\n' });
  const capped = await readCommitHistory({ root, revision: rev, paths: ['a.js'], now: NOW, maxBuffer: 8 });
  assert.equal(capped.reason, 'git_output_limit');
  assert.equal(capped.recent, null);
  const slow = await readCommitHistory({ root, revision: rev, paths: ['a.js'], now: NOW, timeout: 1 });
  assert.equal(slow.reason, 'git_timeout');
});

test('unsupported layouts are reported before any Git read', async (t) => {
  const { root, commit } = await historyRepo(t);
  const rev = await commit('2026-10-01T00:00:00Z', { 'a.js': 'x\n' });
  const worktree = path.join(await mkTemp(t, 'history-wt-'), 'wt');
  await runGit(root, ['worktree', 'add', '-q', '--detach', worktree, rev]);
  t.after(() => runGit(root, ['worktree', 'remove', '--force', worktree]).catch(() => {}));
  const linked = scripted();
  assert.equal((await readCommitHistory({ root: worktree, revision: rev, paths: ['a.js'], now: NOW, gitRaw: linked.runner })).reason, 'unsupported_git_layout');

  const submodule = await mkTemp(t, 'history-sub-');
  await fs.writeFile(path.join(submodule, '.git'), 'gitdir: ../elsewhere\n');
  const sub = scripted();
  assert.equal((await readCommitHistory({ root: submodule, revision: rev, paths: ['a.js'], now: NOW, gitRaw: sub.runner })).reason, 'unsupported_git_layout');

  for (const marker of [['commondir'], ['info', 'grafts']]) {
    const dir = await mkTemp(t, 'history-marker-');
    await fs.mkdir(path.join(dir, '.git', ...marker.slice(0, -1)), { recursive: true });
    await fs.writeFile(path.join(dir, '.git', ...marker), 'x\n');
    const s = scripted();
    assert.equal((await readCommitHistory({ root: dir, revision: rev, paths: ['a.js'], now: NOW, gitRaw: s.runner })).reason, 'unsupported_git_layout', marker.join('/'));
    assert.equal(s.calls.length, 0);
  }
  assert.equal(linked.calls.length, 0);
  assert.equal(sub.calls.length, 0);
});

test('a non-ENOENT metadata error is git_error and a missing root is no_workspace', async (t) => {
  const dir = await mkTemp(t, 'history-meta-');
  // A NUL in the path makes stat fail with a non-ENOENT error on every platform.
  const s = scripted();
  assert.equal((await readCommitHistory({ root: path.join(dir, 'bad\0root'), revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: s.runner })).reason, 'git_error');
  assert.equal((await readCommitHistory({ root: path.join(dir, 'missing'), revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: s.runner })).reason, 'no_workspace');
  assert.equal(s.calls.length, 0);
  // Windows reports a path through a regular file as ENOENT, so only POSIX sees ENOTDIR here.
  const file = path.join(dir, 'plain');
  await fs.writeFile(file, 'x\n');
  const expected = process.platform === 'win32' ? 'no_workspace' : 'git_error';
  assert.equal((await readCommitHistory({ root: path.join(file, 'child'), revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: s.runner })).reason, expected);
  assert.equal(s.calls.length, 0);
});

test('no eligible paths means complete with no Git reads at all', async (t) => {
  const dir = await mkTemp(t, 'history-empty-');
  const s = scripted();
  const result = await readCommitHistory({ root: dir, revision: 'nope', paths: [], now: NOW, gitRaw: s.runner });
  assert.equal(result.status, 'complete');
  assert.equal(result.recent.size, 0);
  assert.equal(s.calls.length, 0);
});

test('a missing git executable is git_missing after one read and never reaches the log', async (t) => {
  const { root } = await historyRepo(t);
  const thrown = scripted(() => { throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }); });
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: thrown.runner })).reason, 'git_missing');
  assert.equal(thrown.calls.length, 1);
  const reported = scripted({ code: null, stdout: Buffer.alloc(0), stderr: '', timedOut: false, outputLimit: false, spawnError: 'ENOENT' });
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: reported.runner })).reason, 'git_missing');
});

test('a timeout or output overrun on either read is reported and discards partial output', async (t) => {
  const { root } = await historyRepo(t);
  const slowTree = scripted({ ...failed(null, ''), timedOut: true });
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: slowTree.runner })).reason, 'git_timeout');
  assert.equal(slowTree.calls.length, 1);
  const slowLog = scripted(treeOf('a.js'), { ...failed(null, ''), timedOut: true, stdout: Buffer.from(record(SHA_A, TS)) });
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: slowLog.runner })).reason, 'git_timeout');
  assert.equal(slowLog.calls.length, 2);
  const overrun = scripted(treeOf('a.js'), { ...failed(null, ''), outputLimit: true });
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: overrun.runner })).reason, 'git_output_limit');
});

test('git exit classification: absent revisions are unknown_revision and other failures are git_error', async (t) => {
  const { root } = await historyRepo(t);
  const absent = scripted(failed(128, 'fatal: Not a valid object name aaaa^{commit}\n'));
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: absent.runner })).reason, 'unknown_revision');
  assert.equal(absent.calls.length, 1);
  const other = scripted(failed(128, 'fatal: not a git repository\n'));
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: other.runner })).reason, 'git_error');
  const badLog = scripted(treeOf('a.js'), failed(128, 'fatal: bad object ' + SHA_A + '\n'));
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: badLog.runner })).reason, 'unknown_revision');
  assert.equal(badLog.calls.length, 2);
  const thrownOther = scripted(() => { throw new Error('boom'); });
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: thrownOther.runner })).reason, 'git_error');
});

test('invalid framing or encoding in either read is git_error', async (t) => {
  const { root } = await historyRepo(t);
  const rawUtf8 = (...parts) => ({ code: 0, stdout: Buffer.concat(parts.map((part) => (Buffer.isBuffer(part) ? part : Buffer.from(part)))), stderr: '', timedOut: false, outputLimit: false });
  const cases = [
    ['tree output without its final NUL', [ok(`100644 blob ${SHA_A}\ta.js`)]],
    ['tree output with invalid UTF-8 names', [rawUtf8(Buffer.from(`100644 blob ${SHA_A}\t`), [0xff], [0x00])]],
    ['tree entry without a blob type', [ok(`100644 tree ${SHA_A}\ta.js\0`)]],
    ['bad commit id', [treeOf('a.js'), logOf(`\0${'z'.repeat(40)}\0${TS}\0`)]],
    ['bad timestamp', [treeOf('a.js'), logOf(`\0${SHA_A}\0notatime\0`)]],
    ['unknown status letter', [treeOf('a.js'), logOf(`\0${SHA_A}\0${TS}\0\nQ\0a.js\0`)]],
    ['first status without the newline frame', [treeOf('a.js'), logOf(`\0${SHA_A}\0${TS}\0A\0a.js\0`)]],
    ['later status with a newline frame', [treeOf('a.js'), logOf(`\0${SHA_A}\0${TS}\0\nA\0a.js\0\nM\0b.js\0`)]],
    ['missing path', [treeOf('a.js'), logOf(`\0${SHA_A}\0${TS}\0\nA\0`)]],
    ['output cut before its final NUL', [treeOf('a.js'), logOf(`\0${SHA_A}\0${TS}\0\nA\0a.js`)]],
    ['invalid UTF-8 path bytes in the log', [treeOf('a.js'), rawUtf8([0x00], Buffer.from(SHA_A), [0x00], Buffer.from(TS), [0x00, 0x0a, 0x41, 0x00, 0xff, 0x00])]],
  ];
  for (const [label, responses] of cases) {
    const runner = scripted(...responses);
    const result = await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: runner.runner });
    assert.equal(result.reason, 'git_error', label);
  }
});

test('framing is checked before the commit lookahead and 5001 valid commits is git_commit_limit', async (t) => {
  const { root } = await historyRepo(t);
  const sha = (k) => k.toString(16).padStart(40, '0');
  const many = (count) => Array.from({ length: count }, (_, k) => record(sha(k + 1), inWindow)).join('');
  const over = scripted(treeOf('a.js'), logOf(many(5001)));
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: over.runner })).reason, 'git_commit_limit');
  const exact = scripted(treeOf('a.js'), logOf(many(5000)));
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: exact.runner })).status, 'complete');
  const malformedLast = scripted(treeOf('a.js'), logOf(many(5001) + `\0${'z'.repeat(40)}\0${TS}\0`));
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: malformedLast.runner })).reason, 'git_error');
});

test('a shallow marker that appears during a read wins over that read outcome', async (t) => {
  const { root } = await historyRepo(t);
  const shallow = path.join(root, '.git', 'shallow');
  const appears = async () => { await fs.writeFile(shallow, SHA_A + '\n'); };
  const tree = scripted(async () => { await appears(); return treeOf('a.js'); });
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: tree.runner })).reason, 'shallow_history');
  assert.equal(tree.calls.length, 1);
  await fs.rm(shallow);
  const log = scripted(treeOf('a.js'), async () => { await appears(); return logOf(record(SHA_A, TS, [['A', 'a.js']])); });
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: log.runner })).reason, 'shallow_history');
  assert.equal(log.calls.length, 2);
  await fs.rm(shallow);
  const timedOut = scripted(async () => { await appears(); return { ...failed(null, ''), timedOut: true }; });
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: timedOut.runner })).reason, 'shallow_history');
});

test('subprocess counts: skipped reads are not started and a complete history uses exactly two', async (t) => {
  const { root } = await historyRepo(t);
  const complete = scripted(treeOf('a.js'), logOf(record(SHA_A, inWindow, [['A', 'a.js']])));
  const result = await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: complete.runner });
  assert.equal(result.status, 'complete', result.reason);
  assert.equal(complete.calls.length, 2);
  const untracked = scripted(treeOf('other.js'));
  assert.equal((await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: untracked.runner })).reason, 'path_not_tracked');
  assert.equal(untracked.calls.length, 1, 'the log read is skipped when membership fails');
});

test('the two reads use the explicit repository, a pinned window, and sanitised environment', async (t) => {
  const { root } = await historyRepo(t);
  const s = scripted(treeOf('a.js'), logOf());
  await readCommitHistory({ root, revision: SHA_A, paths: ['a.js'], now: NOW, gitRaw: s.runner });
  const [tree, log] = s.calls;
  assert.deepEqual(tree.args.slice(0, 2), [`--git-dir=${path.join(root, '.git')}`, `--work-tree=${root}`]);
  assert.deepEqual(tree.args.slice(2), ['ls-tree', '-r', '-z', '--full-tree', `${SHA_A}^{commit}`]);
  for (const flag of ['log', '--no-merges', '--root', '--since-as-filter=2026-09-03T00:00:00Z', '--until=2026-12-02T00:00:00Z', '--name-status', '-z', '--no-renames', '5001', '--no-notes']) {
    assert.ok(log.args.includes(flag), flag);
  }
  assert.equal(log.options.encoding, null);
  assert.equal(log.options.timeout, 2000);
  assert.equal(log.options.maxBuffer, 8 * 1024 * 1024);
  assert.equal(log.options.env.GIT_NO_REPLACE_OBJECTS, '1');
  assert.equal(log.options.env.GIT_NO_LAZY_FETCH, '1');
  assert.equal(log.options.env.LC_ALL, 'C');
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE', 'GIT_COMMON_DIR']) {
    assert.ok(log.options.unsetEnv.includes(name), name);
  }
});

test('source facts count physical lines across CRLF, LF, bare CR, blank lines and endings', () => {
  assert.deepEqual(deriveSourceFacts(''), { physical_lines: 0, generated_header: false });
  assert.deepEqual(deriveSourceFacts('a\r\nb\nc\rd'), { physical_lines: 4, generated_header: false });
  assert.deepEqual(deriveSourceFacts('a\n\n'), { physical_lines: 2, generated_header: false });
});

test('generated header recognizes supported comment markers in first five physical lines', () => {
  for (const header of ['// @generated file', '# code generated by tool', '/* auto-generated */',
    '* automatically generated output', '<!-- @generated -->', '-- code generated', '; auto-generated']) {
    assert.equal(deriveSourceFacts('\n\n  ' + header + '\nbody').generated_header, true, header);
  }
  assert.equal(deriveSourceFacts(Array(5).fill('ordinary').concat('// @generated').join('\n')).generated_header, false);
  assert.equal(deriveSourceFacts('// autogenerated').generated_header, false);
});

test('shared eligibility validates paths, tests, languages and generated or vendor sources', () => {
  const accept = (file_path, language = 'javascript', extra = {}) =>
    isEligibleSourcePath({ file_path, language, ...extra });
  assert.equal(accept('src/main.js'), true);
  assert.equal(accept('src/view.html', 'html'), true);
  assert.equal(accept('src/app.css', 'css'), true);
  assert.equal(accept('src/query.sql', 'sql'), true);
  for (const file of ['', '/root/a.js', 'C:a.js', 'src/../a.js', 'src\\a.js', 'src/has\nnewline.js']) {
    assert.equal(accept(file), false, file);
  }
  assert.equal(accept('src/' + 'é'.repeat(260) + '.js'), false);
  for (const file of ['tests/a.js', 'src/a.test.js', 'src/test_thing.py', 'src/thing_test.py',
    'src/thing_test.go', 'src/generated/a.js', 'src/__generated__/a.js',
    'src/vendor/a.js', 'src/third_party/a.js', 'src/foo.generated.js', 'src/foo.gen.js',
    'src/foo.g.js', 'src/foo.pb.js', 'src/foo.min.css', 'src/foo_pb2.py', 'src/foo_pb2_grpc.py',
    'src/CHANGELOG.js', 'src/changes.css', 'src/package.lock.js']) {
    const language = file.endsWith('.css') ? 'css' : file.endsWith('.py') ? 'python' : file.endsWith('.go') ? 'go' : 'javascript';
    assert.equal(accept(file, language), false, file);
  }
  for (const language of ['markdown', 'json', 'yaml', 'toml']) {
    assert.equal(accept('src/data.js', language), false, language);
  }
  assert.equal(accept('manual.md', 'markdown', { document_only: true }), false);
});

test('multi-segment exclusions match from the root at root and nested depths', () => {
  const opts = { ignoreDirs: ['src/assets'] };
  assert.equal(isEligibleSourcePath({ file_path: 'src/assets/a.js', language: 'javascript' }, opts), false);
  assert.equal(isEligibleSourcePath({ file_path: 'src/app/src/assets/a.js', language: 'javascript' }, opts), true);
  const nested = { ignoreDirs: ['app/src/assets'] };
  assert.equal(isEligibleSourcePath({ file_path: 'app/src/assets/a.js', language: 'javascript' }, nested), false);
  assert.equal(isEligibleSourcePath({ file_path: 'x/app/src/assets/a.js', language: 'javascript' }, nested), true);
});

test('eligible file population rejects ambiguous aliases and reports missing facts for fallback', () => {
  const rows = [
    { file_path: 'src/a.js', language: 'javascript', physical_lines: 7, generated_header: false },
    { file_path: 'src/legacy.js', language: 'javascript' },
    { file_path: 'src/alias.js', language: 'javascript', physical_lines: 1, generated_header: false },
    { file_path: 'src\\alias.js', language: 'javascript', physical_lines: 1, generated_header: false },
  ];
  const result = eligibleSourceFiles(rows);
  assert.deepEqual(result.files.map((row) => row.file_path), ['src/a.js']);
  assert.equal(result.omitted_files_without_source_facts, 1);
  assert.equal(result.invalid, true);
});

test('orderByHistory puts recently changed rows at or above the median first', () => {
  const ordered = orderByHistory([{path:'a', physical_lines:850, recent_commits:5},{path:'b',physical_lines:70,recent_commits:12},{path:'c',physical_lines:1400,recent_commits:0}], 'history');
  assert.equal(ordered.median, 850);
  assert.deepEqual(ordered.rows.map(x=>x.path), ['a','b','c']);
});
