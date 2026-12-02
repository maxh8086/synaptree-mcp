import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../src/db.js';
import { Store } from '../../src/store.js';
import { checkChanges } from '../../src/check-changes.js';
import { refreshIndex } from '../../src/refresh.js';

const uri = process.env.SYNAPTREE_TEST_NEO4J_URI;

// Base commit. alpha is called from a.js (plain call, no receiver) and from b.js (method call on a
// parameter, a receiver the indexer cannot prove); gone is called from c.js.
const BASE = {
  'src/lib.js': 'export function alpha(x) {\n  return x + 1;\n}\n\nexport function beta(x) {\n  return x * 2;\n}\n\nexport function gone(x) {\n  return x - 1;\n}\n',
  'src/a.js': "import { alpha } from './lib.js';\n\nexport function runA() {\n  return alpha(1);\n}\n",
  'src/b.js': 'export function runB(lib) {\n  return lib.alpha(2);\n}\n',
  'src/c.js': "import { gone } from './lib.js';\n\nexport function runC() {\n  return gone(3);\n}\n",
  'src/legacy.txt': 'old notes\n',
};

// Head commit: alpha body changes, gone is removed, new.js is added, legacy.txt is deleted.
const HEAD_WRITE = {
  'src/lib.js': 'export function alpha(x) {\n  return x + 100;\n}\n\nexport function beta(x) {\n  return x * 2;\n}\n',
  'src/new.js': 'export function fresh() {\n  return 1;\n}\n',
};
const HEAD_DELETE = ['src/legacy.txt'];

// Third commit, made without re-indexing (stale index case).
const THIRD_WRITE = { 'src/new.js': 'export function fresh() {\n  return 2;\n}\n' };

test('check_changes impact report matches hand counts on a live index', { skip: !uri }, async (t) => {
  const db = new Db({ db: { uri, username: process.env.SYNAPTREE_TEST_NEO4J_USERNAME || '', password: process.env.SYNAPTREE_TEST_NEO4J_PASSWORD || '', database: process.env.SYNAPTREE_TEST_NEO4J_DATABASE || 'neo4j' } });
  const id = crypto.randomUUID();
  const tenant = { user_id: `check-changes-impact-test-${id}`, repo_name: `check-changes-impact-test-${id}` };
  const project = tenant.repo_name;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-changes-impact-repo-'));
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-changes-impact-store-'));
  await db.init();
  t.after(async () => {
    try {
      await db.run('MATCH (n {repo_name:$r}) WHERE n.user_id = $u DETACH DELETE n', { r: project, u: tenant.user_id }, { write: true });
    } finally {
      await db.driver.close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      fs.rmSync(storeDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const writeFiles = (files) => { for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); } };
  const commit = (message) => { git('add', '-A'); git('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };

  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Synaptree Test');
  git('config', 'user.email', 'synaptree-test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  writeFiles(BASE);
  const baseSha = commit('base');

  const ctx = {
    db, store: new Store(storeDir), cfg: {}, tenant: { user_id: tenant.user_id },
    // Semgrep is not installed here; the gate's scan seam returns no findings so only the impact logic is under test.
    gate: { scan: async () => ({ findings: [], scanned: [] }) },
  };

  // Index the base commit with the real indexer (sets root and index_sha).
  const baseStats = await refreshIndex(ctx, project, { root });
  assert.deepEqual(baseStats.errors, []);
  assert.equal(baseStats.failed, 0);

  // Head commit: edits and deletions on disk, then committed.
  writeFiles(HEAD_WRITE);
  for (const rel of HEAD_DELETE) fs.rmSync(path.join(root, rel));
  const headSha = commit('head');

  // Edge types the real indexer produced into alpha (hand-stated; checked against the graph).
  // a.js: receiver absent -> CALLS (trusted when the index is ready). b.js: parsed, unproven receiver
  // -> CALL_REFERENCE (untrusted, callTrustOf only trusts CALLS).
  const edges = await db.run(`MATCH (c:CodeNode {user_id:$u, repo_name:$r})-[e:CALLS|CALL_REFERENCE|USAGE]->(n:CodeNode {user_id:$u, repo_name:$r, name:'alpha'})
    RETURN c.file_path AS file, type(e) AS type ORDER BY file`, { u: tenant.user_id, r: project });
  assert.deepEqual(edges.map((e) => [e.file, e.type]), [['src/a.js', 'CALLS'], ['src/b.js', 'CALL_REFERENCE']]);

  // Default refresh re-indexes HEAD.
  const res = await checkChanges(ctx, { project, base: baseSha, head: 'HEAD' });
  assert.equal(res.base_sha, baseSha);
  assert.equal(res.head_sha, headSha);
  assert.equal(res.index_sha, headSha);
  assert.equal(res.index_matches_head, true);
  assert.equal(res.working_tree_dirty, false);
  assert.deepEqual(res.summary.files, { A: 1, M: 1, D: 1, other: 0 });
  assert.equal(res.summary.symbols_changed, 1);
  assert.equal(res.summary.symbols_removed, 1);
  assert.equal(res.summary.callers, 2);
  assert.deepEqual(res.summary.callers_by_trust, { trusted: 1, untrusted: 1 });
  assert.equal(res.summary.callers_complete, true);

  const callers = res.items.filter((i) => i.rule === 'caller');
  assert.deepEqual(callers.map((c) => [c.where, c.call_trust]).sort(), [['src/a.js:4', 'trusted'], ['src/b.js:2', 'untrusted']]);

  const warnings = res.items.filter((i) => i.rule === 'removed_symbol');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].severity, 'WARNING');
  assert.equal(warnings[0].where, 'src/c.js:4');
  assert.equal(res.items.filter((i) => i.severity === 'ERROR').length, 0);
  assert.equal(res.clean, false);

  // head must be the checked-out commit: the base commit is rejected before any refresh.
  await assert.rejects(checkChanges(ctx, { project, base: baseSha, head: baseSha }), (e) => e.extra?.code === 'head_not_checked_out');

  // Third commit without re-indexing: the index still points at headSha.
  writeFiles(THIRD_WRITE);
  const staleSha = commit('third');
  const stale = await checkChanges(ctx, { project, base: baseSha }, async () => {});
  assert.equal(stale.index_sha, headSha);
  assert.equal(stale.head_sha, staleSha);
  assert.equal(stale.index_matches_head, false);
  assert.equal(stale.clean, false);
  assert.equal(stale.summary.callers_complete, false);
  assert.equal(stale.notes[0], `# caller data from index @${headSha.slice(0, 7)}, head @${staleSha.slice(0, 7)}`);
});

// Real Semgrep, no scan stub. Runs only when SYNAPTREE_SEMGREP_CMD names a working semgrep binary.
// The head commit adds src/env-use.js, which reads process.env directly; the repo rule
// synaptree-direct-env-access (ERROR) must surface as a check_changes item and block.
const SEMGREP_CMD = process.env.SYNAPTREE_SEMGREP_CMD;
test('check_changes reports real Semgrep findings and counts them as blocking', { skip: !uri || !SEMGREP_CMD }, async (t) => {
  const db = new Db({ db: { uri, username: process.env.SYNAPTREE_TEST_NEO4J_USERNAME || '', password: process.env.SYNAPTREE_TEST_NEO4J_PASSWORD || '', database: process.env.SYNAPTREE_TEST_NEO4J_DATABASE || 'neo4j' } });
  const id = crypto.randomUUID();
  const tenant = { user_id: `check-changes-semgrep-test-${id}`, repo_name: `check-changes-semgrep-test-${id}` };
  const project = tenant.repo_name;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-changes-semgrep-repo-'));
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-changes-semgrep-store-'));
  await db.init();
  t.after(async () => {
    try {
      await db.run('MATCH (n {repo_name:$r}) WHERE n.user_id = $u DETACH DELETE n', { r: project, u: tenant.user_id }, { write: true });
    } finally {
      await db.driver.close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      fs.rmSync(storeDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const writeFiles = (files) => { for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); } };
  const commit = (message) => { git('add', '-A'); git('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };

  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Synaptree Test');
  git('config', 'user.email', 'synaptree-test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  writeFiles({ 'src/app.js': 'export function run() {\n  return 1;\n}\n' });
  const baseSha = commit('base');

  const ctx = { db, store: new Store(storeDir), cfg: {}, tenant: { user_id: tenant.user_id } };
  const baseStats = await refreshIndex(ctx, project, { root });
  assert.deepEqual(baseStats.errors, []);
  assert.equal(baseStats.failed, 0);

  writeFiles({ 'src/env-use.js': 'export function endpoint() {\n  return process.env.API_ENDPOINT;\n}\n' });
  const headSha = commit('head');

  const res = await checkChanges(ctx, { project, base: baseSha, head: 'HEAD' });
  assert.equal(res.head_sha, headSha);
  const envFindings = res.items.filter((i) => i.rule === 'synaptree-direct-env-access');
  assert.equal(envFindings.length, 1, JSON.stringify(res.items));
  assert.equal(envFindings[0].severity, 'ERROR');
  assert.equal(envFindings[0].where, 'src/env-use.js:2');
  assert.ok(res.blocking >= 1, `blocking=${res.blocking}`);
  assert.equal(res.clean, false);
});
