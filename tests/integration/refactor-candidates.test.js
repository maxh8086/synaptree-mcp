import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../src/db.js';
import { Store } from '../../src/store.js';
import { callTool, runTool } from '../../src/mcp.js';
import { meta, pkey } from '../../src/refresh.js';
import { ROOT_LABEL } from '../../src/constants.js';

const uri = process.env.SYNAPTREE_TEST_NEO4J_URI;
const WARMUPS = 3;
const SAMPLES = 20;
const MODES = ['default', 'complete', 'fallback'];
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const percentile95 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.ceil(s.length * .95) - 1]; };
const nowMs = () => Number(process.hrtime.bigint()) / 1e6;
const toNumber = (v) => (typeof v?.toNumber === 'function' ? v.toNumber() : Number(v));
const GIT_IDENTITY = { GIT_AUTHOR_NAME: 'Synaptree Test', GIT_AUTHOR_EMAIL: 'synaptree-test@example.invalid', GIT_COMMITTER_NAME: 'Synaptree Test', GIT_COMMITTER_EMAIL: 'synaptree-test@example.invalid' };

test('get_architecture refactor candidates correctness and opt-in cost', { skip: !uri }, async (t) => {
  const db = new Db({ db: { uri, username: process.env.SYNAPTREE_TEST_NEO4J_USERNAME || '', password: process.env.SYNAPTREE_TEST_NEO4J_PASSWORD || '', database: process.env.SYNAPTREE_TEST_NEO4J_DATABASE || 'neo4j' } });
  const id = crypto.randomUUID();
  const tenant = { user_id: `refactor-candidates-${id}` };
  const project = `refactor-candidates-${id}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'refactor-candidates-repo-'));
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refactor-candidates-store-'));
  const ctx = { db, store: new Store(storeDir), cfg: {}, tenant };
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const writeFiles = (files) => { for (const [rel, content] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), content); } };
  const commit = (message, date) => { git('add', '-A'); git('-c', 'commit.gpgsign=false', '-c', `author.date=${date}`, '-c', `committer.date=${date}`, 'commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
  const cleanupDirs = [root, storeDir];
  const projects = [project];
  await db.init();
  t.after(async () => {
    try {
      for (const p of projects) await db.run('MATCH (n {repo_name:$r}) WHERE n.user_id = $u DETACH DELETE n', { r: p, u: tenant.user_id }, { write: true });
    } finally { await db.driver.close(); for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
  });
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Synaptree Test'); git('config', 'user.email', 'synaptree-test@example.invalid'); git('config', 'core.autocrlf', 'false');
  const source = {
    'src/core/a.js': 'export function alpha() {\n return beta();\n}\n',
    'src/core/b.js': 'export function beta() {\n return 1;\n}\n',
    'src/app/run.js': "import { alpha } from '../core/a.js';\nexport function run() {\n return alpha();\n}\n",
    'src/app/idle.js': 'export function idle() {\n return 0;\n}\n',
  };
  writeFiles(source);
  const t0 = new Date(Date.now() - 7 * 86400000).toISOString();
  const t1 = new Date(Date.now() - 6 * 86400000).toISOString();
  commit('base', t0);
  writeFiles({ ...source, 'src/core/a.js': source['src/core/a.js'].replace('beta();', 'beta() + 1;') });
  commit('change alpha', t1);
  const indexed = await runTool(ctx, 'index_repository', { project, root_path: root });
  assert.equal(indexed.failed, 0, JSON.stringify(indexed));
  const defaults = await runTool(ctx, 'get_architecture', { project });
  assert.equal(Object.hasOwn(defaults, 'refactor_candidates'), false);
  const complete = await runTool(ctx, 'get_architecture', { project, include_refactor_candidates: true, format: 'json' });
  const c = complete.refactor_candidates;
  assert.equal(c.status, 'complete');
  assert.equal(c.file_total, 4); assert.equal(c.folder_total, 2);
  assert.deepEqual(Object.fromEntries(c.files.map(x => [x.path, x.physical_lines])), { 'src/core/a.js': 3, 'src/core/b.js': 3, 'src/app/run.js': 4, 'src/app/idle.js': 3 });
  assert.deepEqual(Object.fromEntries(c.files.map(x => [x.path, x.recent_commits])), { 'src/core/a.js': 2, 'src/app/run.js': 1, 'src/core/b.js': 1, 'src/app/idle.js': 1 });
  assert.deepEqual(c.files.find(x => x.path === 'src/core/a.js').calling_files, 1);
  assert.deepEqual(c.files.find(x => x.path === 'src/core/a.js').called_files, 1);
  assert.deepEqual(c.files.map(x => x.path), ['src/core/a.js', 'src/app/run.js', 'src/app/idle.js', 'src/core/b.js']);
  const mcp = await callTool(ctx, 'get_architecture', { project, include_refactor_candidates: true, format: 'json' });
  assert.equal(mcp.isError, undefined);
  const parsed = JSON.parse(mcp.content.find(x => x.type === 'text').text);
  assert.equal(parsed.refactor_candidates.status, 'complete');

  // An untracked eligible source remains in the indexed graph but is absent from HEAD's tree.
  writeFiles({ 'src/new/untracked.js': 'export function newcomer() {\n return 9;\n}\n' });
  await runTool(ctx, 'index_repository', { project, root_path: root });
  const fallback = (await runTool(ctx, 'get_architecture', { project, include_refactor_candidates: true, format: 'json' })).refactor_candidates;
  assert.equal(fallback.status, 'history_unavailable'); assert.equal(fallback.reason, 'path_not_tracked'); assert.equal(fallback.order, 'size');
  assert.deepEqual(fallback.files.map(x => x.physical_lines), [...fallback.files.map(x => x.physical_lines)].sort((a, b) => b - a));

  // Cost measurement. Each fixture is its own tracked git repo and its own indexed project.
  // The history-unavailable mode cannot share a graph with complete mode without re-indexing, so it reads the
  // same project through a store whose recorded index_sha is missing (readCommitHistory -> unknown_revision).
  const buildFixture = async ({ label, count, offsets, folderSize, commits }) => {
    const fxProject = `refactor-candidates-${label}-${id}`;
    projects.push(fxProject);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `refactor-candidates-${label}-repo-`));
    const fxStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), `refactor-candidates-${label}-store-`));
    const fbStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), `refactor-candidates-${label}-fallback-`));
    cleanupDirs.push(dir, fxStoreDir, fbStoreDir);
    const fxCtx = { db, store: new Store(fxStoreDir), cfg: {}, tenant };
    const gitIn = (date, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, ...GIT_IDENTITY, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }).trim();
    const pathOf = (i) => `src/g${Math.floor(i / folderSize)}/m${i}.js`;
    const body = (i, rev) => {
      const targets = offsets.map((o) => (i + o) % count);
      const lines = targets.map((j) => {
        const rel = path.posix.relative(path.posix.dirname(pathOf(i)), pathOf(j));
        return `import { f${j} } from '${rel.startsWith('.') ? rel : `./${rel}`}';`;
      });
      lines.push(`export function f${i}() {`, ` return ${targets.map((j) => `f${j}()`).join(' + ')};`, '}');
      if (rev) lines.push(`// revision ${rev}`);
      return `${lines.join('\n')}\n`;
    };
    const writeAll = (rev, only) => {
      for (let i = 0; i < count; i++) {
        if (only && !only(i)) continue;
        const file = path.join(dir, pathOf(i));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, body(i, rev));
      }
    };
    const now = Date.now();
    gitIn(new Date(now).toISOString(), 'init', '-q', '-b', 'main');
    gitIn(new Date(now).toISOString(), 'config', 'core.autocrlf', 'false');
    writeAll(0);
    gitIn(new Date(now - (commits + 1) * 2 * 86400000).toISOString(), 'add', '-A');
    gitIn(new Date(now - (commits + 1) * 2 * 86400000).toISOString(), '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base');
    for (let k = 1; k <= commits; k++) {
      const date = new Date(now - (commits - k + 1) * 2 * 86400000).toISOString();
      writeAll(k, (i) => i % commits === k - 1);
      gitIn(date, 'add', '-A');
      gitIn(date, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', `change ${k}`);
    }
    const started = nowMs();
    const indexed = await runTool(fxCtx, 'index_repository', { project: fxProject, root_path: dir });
    const indexMs = nowMs() - started;
    assert.equal(indexed.failed, 0, JSON.stringify(indexed).slice(0, 500));
    const fxMeta = meta(fxCtx, fxProject);
    assert.match(fxMeta.index_sha ?? '', /^[0-9a-f]{40}$/);
    const fallbackStore = new Store(fbStoreDir);
    fallbackStore.update('projects', (all) => { all[pkey(fxCtx, fxProject)] = { ...fxMeta, index_sha: null }; return all; });
    const commitCount = Number(execFileSync('git', ['-C', dir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim());
    return { label, count, project: fxProject, ctx: fxCtx, fallbackCtx: { ...fxCtx, store: fallbackStore }, indexMs, commitCount };
  };

  const modeCall = (fx, mode) => {
    if (mode === 'default') return [fx.ctx, {}];
    const args = { include_refactor_candidates: true, format: 'json' };
    return [mode === 'complete' ? fx.ctx : fx.fallbackCtx, args];
  };
  const expectedStatus = { complete: 'complete', fallback: 'history_unavailable' };
  const assertMode = (mode, result) => {
    if (mode === 'default') { assert.equal(Object.hasOwn(result, 'refactor_candidates'), false); return; }
    assert.equal(result.refactor_candidates.status, expectedStatus[mode], JSON.stringify(result.refactor_candidates).slice(0, 300));
  };
  const measure = async (fx) => {
    const samples = Object.fromEntries(MODES.map((m) => [m, []]));
    const bytes = {}; const last = {};
    for (let round = 0; round < WARMUPS + SAMPLES; round++) {
      for (let k = 0; k < MODES.length; k++) {
        const mode = MODES[(k + round) % MODES.length];
        const [ctx, args] = modeCall(fx, mode);
        const start = nowMs();
        const result = await runTool(ctx, 'get_architecture', { project: fx.project, ...args });
        const ms = nowMs() - start;
        assertMode(mode, result);
        if (round >= WARMUPS) samples[mode].push(ms);
        bytes[mode] = Buffer.byteLength(JSON.stringify(result));
        last[mode] = result;
      }
    }
    return { samples, bytes, last };
  };
  const countPairs = async (fx) => {
    const [row] = await db.run(`MATCH (a:${ROOT_LABEL} {user_id:$u, repo_name:$r})-[:CALLS]->(b:${ROOT_LABEL} {user_id:$u, repo_name:$r})
      WHERE a.file_path IS NOT NULL AND b.file_path IS NOT NULL AND a.file_path <> b.file_path
      RETURN count(DISTINCT [a.file_path, b.file_path]) AS pairs`, { u: tenant.user_id, r: fx.project });
    return toNumber(row.pairs);
  };

  const fixtures = {};
  const specs = [
    { label: 'small', count: 5, offsets: [1, 2], folderSize: 5, commits: 3 },
    { label: 'representative', count: 250, offsets: [1, 7, 31], folderSize: 25, commits: 30 },
    { label: 'near-limit', count: 4990, offsets: [1, 7, 31], folderSize: 50, commits: 30 },
  ];
  for (const spec of specs) {
    const fx = await buildFixture(spec);
    fixtures[spec.label] = fx;
    const { samples, bytes, last } = await measure(fx);
    const complete = last.complete.refactor_candidates;
    assert.equal(complete.file_total, spec.count);
    console.log(`REFACTOR_CANDIDATES_FIXTURE ${JSON.stringify({
      fixture: spec.label,
      indexed_files: spec.count,
      eligible_files: complete.file_total,
      call_pairs: await countPairs(fx),
      commits: fx.commitCount,
      index_ms: +fx.indexMs.toFixed(0),
      complete_reason: complete.reason,
      fallback_reason: last.fallback.refactor_candidates.reason,
      modes: Object.fromEntries(MODES.map((m) => [m, { median_ms: +median(samples[m]).toFixed(2), p95_ms: +percentile95(samples[m]).toFixed(2), response_bytes: bytes[m] }])),
    })}`);
  }

  const rep = fixtures.representative;
  const concurrentStart = nowMs();
  const concurrent = await Promise.all(Array.from({ length: 4 }, () => runTool(rep.ctx, 'get_architecture', { project: rep.project, include_refactor_candidates: true, format: 'json' })));
  const concurrentMs = nowMs() - concurrentStart;
  for (const r of concurrent) assert.equal(r.refactor_candidates.status, 'complete');
  console.log(`REFACTOR_CANDIDATES_CONCURRENT ${JSON.stringify({ fixture: 'representative', opt_in_calls: 4, elapsed_ms: +concurrentMs.toFixed(2) })}`);

  // graph_file_limit: seed rows past the 5000-file cap on the near-limit project, then time that case once.
  // Seeded rows are not in git; the limit check runs before any history read.
  const nearLimit = fixtures['near-limit'];
  await db.run(`UNWIND range(0,10) AS i MERGE (f:${ROOT_LABEL}:File {user_id:$u, repo_name:$r, qualified_name:$prefix + toString(i), file_path:'limit-only/f' + toString(i) + '.js'}) SET f.language='javascript', f.physical_lines=20, f.generated_header=false`, { u: tenant.user_id, r: nearLimit.project, prefix: `limit-${id}-` }, { write: true });
  const limitStart = nowMs();
  const limited = await runTool(nearLimit.ctx, 'get_architecture', { project: nearLimit.project, include_refactor_candidates: true, format: 'json' });
  const limitMs = nowMs() - limitStart;
  assert.equal(limited.refactor_candidates.status, 'unavailable');
  assert.equal(limited.refactor_candidates.reason, 'graph_file_limit');
  console.log(`REFACTOR_CANDIDATES_LIMIT ${JSON.stringify({ fixture: 'graph_file_limit', file_rows: 5001, status: limited.refactor_candidates.status, reason: limited.refactor_candidates.reason, elapsed_ms: +limitMs.toFixed(2), response_bytes: Buffer.byteLength(JSON.stringify(limited)) })}`);
});
