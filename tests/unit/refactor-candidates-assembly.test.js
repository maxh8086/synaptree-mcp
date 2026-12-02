import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { assembleRefactorCandidates } from '../../src/refactor-candidates.js';

const REV = 'a'.repeat(40);
const GRAPH_REV = 7;
const NOW = Date.parse('2026-12-02T00:00:00Z');
const exec = promisify(execFile);
const file = (file_path, physical_lines = 10, extra = {}) => ({
  file_path, language: file_path.endsWith('.py') ? 'python' : 'javascript',
  physical_lines, generated_header: false, labels: ['File'], ...extra,
});

function graphDouble({ files = [], pairs = [], states, fileError, pairError, timeoutError, readyError } = {}) {
  const calls = { queries: [], transactions: 0, ready: 0, states: 0 };
  const db = {
    async readTransaction(timeout, work) {
      calls.transactions++;
      calls.timeout = timeout;
      if (timeoutError) throw timeoutError;
      return work({ async run(query, params) {
        calls.queries.push({ query, params });
        if (query.includes('MATCH (f:File')) {
          if (fileError) throw fileError;
          return files;
        }
        if (pairError) throw pairError;
        return pairs;
      } });
    },
    async indexReadState() {
      calls.states++;
      return { revision: typeof states === 'function' ? states(calls.states) : states ?? GRAPH_REV, readiness: 'ready' };
    },
    async withReadyIndex(_key, work) {
      calls.ready++;
      const result = await work();
      if (readyError) throw readyError;
      return result;
    },
  };
  return { db, calls };
}

// Mirrors the real meta(): ctx.store.get('projects', {})[`${user_id}/${project}`].
const ctx = (db, projects = {}) => ({ db, tenant: { user_id: 'tenant-1' }, cfg: { ignore: [] },
  store: { get: (name, fallback) => (name === 'projects' ? projects : fallback) } });
const assemble = (double, indexSha = REV) => assembleRefactorCandidates(ctx(double.db), 'repo', { graphRevision: GRAPH_REV, indexSha }, NOW);

test('scopes calls to eligible paths, de-duplicates peers and counts immediate folder peers', async () => {
  const files = [file('src/a.js', 20), file('src/sub/b.js', 30), file('src/c.js', 10), file('root.js', 5),
    file('docs/readme.md', 500)];
  const pairs = [
    { source: 'root.js', target: 'src/a.js' }, { source: 'root.js', target: 'src/a.js' },
    { source: 'src/a.js', target: 'src/sub/b.js' }, { source: 'src/a.js', target: 'src/sub/b.js' },
    { source: 'src/c.js', target: 'src/a.js' }, { source: 'src/a.js', target: 'src/a.js' },
  ];
  const d = graphDouble({ files, pairs });
  const result = await assemble(d);
  assert.equal(result.status, 'history_unavailable');
  assert.equal(result.reason, 'no_workspace');
  assert.equal(result.order, 'size');
  assert.deepEqual(result.files.find(x => x.path === 'src/a.js'), {
    path: 'src/a.js', physical_lines: 20, recent_commits: null, calling_files: 2, called_files: 1,
  });
  const folder = result.folders.find(x => x.path === 'src');
  assert.equal(folder.physical_lines, 30);
  assert.equal(folder.calling_files, 1); // root.js calls into src
  assert.equal(folder.called_files, 1); // src calls the root file
  assert.equal(d.calls.transactions, 1);
  assert.equal(d.calls.timeout, 2000);
  assert.equal(d.calls.queries.length, 2);
  assert.match(d.calls.queries[0].query, /LIMIT 5001/);
  assert.match(d.calls.queries[1].query, /RETURN DISTINCT[\s\S]*LIMIT 100001/);
  assert.deepEqual(d.calls.queries[1].params.paths, ['src/a.js', 'src/sub/b.js', 'src/c.js', 'root.js']);
});

test('empty scope has complete zero totals and skips history and the pair query', async () => {
  const d = graphDouble({ files: [file('docs/a.md'), file('vendor/a.js')] });
  const result = await assemble(d);
  assert.equal(result.status, 'complete', JSON.stringify(result));
  assert.equal(result.reason, null);
  assert.equal(result.order, null);
  assert.equal(result.file_median_lines, null);
  assert.equal(result.folder_median_lines, null);
  assert.equal(result.file_total, 0);
  assert.equal(result.folder_total, 0);
  assert.equal(result.omitted_files_without_source_facts, 0);
  assert.equal(d.calls.queries.length, 1);
});

test('missing source facts are omitted and force size ordering, even with no usable rows', async () => {
  const d = graphDouble({ files: [file('src/missing.js', undefined, { physical_lines: undefined })] });
  const result = await assemble(d);
  assert.equal(result.status, 'history_unavailable');
  assert.equal(result.reason, 'source_facts_missing');
  assert.equal(result.omitted_files_without_source_facts, 1);
  assert.equal(result.file_total, 0);
  assert.equal(result.order, 'size');
});

test('file cap and pair cap use the overflow row and return the unavailable shape', async () => {
  const fileCap = graphDouble({ files: Array.from({ length: 5001 }, (_, i) => file(`f${i}.js`)) });
  const fileResult = await assemble(fileCap);
  assert.equal(fileResult.reason, 'graph_file_limit');
  assert.equal(fileResult.file_total, null);
  assert.deepEqual(fileResult.files, []);

  const pairCap = graphDouble({ files: [file('a.js'), file('b.js')], pairs: Array.from({ length: 100001 }, () => ({ source: 'a.js', target: 'b.js' })) });
  const pairResult = await assemble(pairCap);
  assert.equal(pairResult.reason, 'graph_pair_limit');
  assert.equal(pairResult.folder_total, null);
  assert.deepEqual(pairResult.folders, []);
});

test('query errors, timeout and final readiness failures stay inside the candidate boundary', async () => {
  const queryFailure = graphDouble({ fileError: Object.assign(new Error('failed'), { code: 'Neo.ClientError' }) });
  assert.equal((await assemble(queryFailure)).reason, 'graph_error');
  const timeout = graphDouble({ timeoutError: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) });
  assert.equal((await assemble(timeout)).reason, 'graph_timeout');
  const txTimeout = graphDouble({ fileError: Object.assign(new Error('The transaction has been terminated'), { code: 'Neo.ClientError.Transaction.TransactionTimedOut' }) });
  assert.equal((await assemble(txTimeout)).reason, 'graph_timeout');
  const readiness = graphDouble({ files: [file('a.js')], readyError: new Error('index changed') });
  assert.equal((await assemble(readiness)).reason, 'graph_error');
  assert.equal(readiness.calls.ready, 1);
});

test('revision mismatch before or after the candidate queries makes the graph unavailable', async () => {
  const before = graphDouble({ files: [file('a.js')], states: GRAPH_REV + 1 });
  assert.equal((await assemble(before)).reason, 'graph_error');
  assert.equal(before.calls.transactions, 0);
  const after = graphDouble({ files: [file('a.js')], states: n => n === 1 ? GRAPH_REV : GRAPH_REV + 1 });
  assert.equal((await assemble(after)).reason, 'graph_error');
  assert.equal(after.calls.states, 2);
});

test('the git index_sha is never compared with the numeric graph revision', async () => {
  const d = graphDouble({ files: [file('a.js')] });
  const result = await assemble(d, REV);
  assert.equal(result.reason, 'no_workspace');
  assert.equal(result.revision, REV);
  assert.equal(d.calls.states, 2);
});

test('the requested UTC window is shown on unavailable and source_facts_missing results', async () => {
  const window = { window_start: '2026-09-03T00:00:00Z', window_end: '2026-12-02T00:00:00Z' };
  const unavailable = await assemble(graphDouble({ fileError: new Error('boom') }));
  assert.equal(unavailable.status, 'unavailable');
  assert.deepEqual({ window_start: unavailable.window_start, window_end: unavailable.window_end }, window);
  const missing = await assemble(graphDouble({ files: [file('src/missing.js', undefined, { physical_lines: undefined })] }));
  assert.equal(missing.reason, 'source_facts_missing');
  assert.deepEqual({ window_start: missing.window_start, window_end: missing.window_end }, window);
});

test('malformed eligible facts and out-of-scope call endpoints are rejected', async () => {
  const badFact = graphDouble({ files: [file('a.js', -1)] });
  assert.equal((await assemble(badFact)).reason, 'graph_invalid');
  const badEndpoint = graphDouble({ files: [file('a.js'), file('b.js')], pairs: [{ source: 'a.js', target: 'other.js' }] });
  assert.equal((await assemble(badEndpoint)).reason, 'graph_invalid');
  const overlong = graphDouble({ files: [file(`${'é'.repeat(256)}.js`)] });
  assert.equal((await assemble(overlong)).status, 'complete');
});

test('history ordering counts sibling commits, uses medians and ordinal tie breaks', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'refactor-assembly-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = async (args, date) => exec('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) },
  });
  await exec('git', ['init', '-q', '-b', 'main', root]);
  const commit = async (filePath, content, date, message) => {
    const full = path.join(root, filePath);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content);
    await git(['add', filePath]);
    await git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message], date);
  };
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src/z.js'), 'z\n');
  await fs.writeFile(path.join(root, 'src/zero.js'), 'zero\n');
  await fs.writeFile(path.join(root, 'src/b.js'), 'b0\n');
  await git(['add', 'src/z.js', 'src/zero.js', 'src/b.js']);
  await commit('src/a.js', 'a\n', '2026-09-10T00:00:00Z', 'base');
  await git(['checkout', '-q', '-b', 'sibling']);
  await commit('src/b.js', 'b\n', '2026-10-01T00:00:00Z', 'sibling touch');
  const siblingHead = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  await git(['checkout', '-q', 'main']);
  await commit('src/a.js', 'a2\n', '2026-10-02T00:00:00Z', 'main touch');
  await git(['-c', 'commit.gpgsign=false', 'merge', '-q', '--no-ff', 'sibling', '-m', 'merge']);
  const revision = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  assert.match(siblingHead, /^[0-9a-f]{40}$/);
  const files = [file('src/z.js', 10), file('src/b.js', 10), file('src/a.js', 20), file('src/zero.js', 100)];
  const d = graphDouble({ files });
  const projects = { 'tenant-1/repo': { root, index_sha: revision } };
  const result = await assembleRefactorCandidates(ctx(d.db, projects), 'repo', { graphRevision: GRAPH_REV, indexSha: revision }, NOW);
  assert.equal(result.status, 'complete', JSON.stringify(result));
  assert.equal(result.order, 'history');
  assert.equal(result.file_median_lines, 15);
  assert.deepEqual(result.files.map(x => x.path), ['src/a.js', 'src/zero.js', 'src/b.js', 'src/z.js']);
  assert.equal(result.files[0].recent_commits, 2);
  assert.equal(result.files.find(x => x.path === 'src/b.js').recent_commits, 2);
  assert.equal(result.folders[0].recent_commits, 3); // one count per touched folder per commit
});

test('size ordering has stable ties and applies the top ten after sorting', async () => {
  const files = Array.from({ length: 13 }, (_, i) => file(`src/${String.fromCharCode(122 - i)}.js`, i < 3 ? 50 : i));
  const one = await assemble(graphDouble({ files }));
  const two = await assemble(graphDouble({ files: [...files].reverse() }));
  assert.equal(one.order, 'size');
  assert.deepEqual(one.files, two.files);
  assert.equal(one.file_total, 13);
  assert.deepEqual(one.files.slice(0, 3).map(x => x.path), ['src/x.js', 'src/y.js', 'src/z.js']);
  assert.equal(one.files.length, 10);
});
