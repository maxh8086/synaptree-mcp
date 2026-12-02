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

// Linked-note scan cost (design task 5). Real checkChanges end to end, serial warmed calls, same fixture as the tests below.
// Baseline: the same call with the note query intercepted and answered with []. Query-only timing and PROFILE db hits use the captured note query.
const LINK_QUERY_MARKER = 'coalesce(n.archived,false)=false';
const LINK_NOTE_COUNTS = [0, 50, 500];
const LINK_WARMUP = 2;
const LINK_SAMPLES = 9;

const toNumber = (value) => Number(value?.toNumber?.() ?? value ?? 0);
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const round = (value) => Number(value.toFixed(3));
const codePoints = (text) => [...text].length;
const utf8FieldBytes = (rows) => rows.reduce((total, row) => total + Object.values(row).reduce((sum, value) =>
  sum + (typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0), 0), 0);

// Representative: one short note per row. Near-limit: 200-code-point title, 485-character id (bound 495),
// link JSON of 8150 code points (bound 8192). The extra link is valid and does not match, so rows are not skipped.
function linkPayloads(project) {
  // Indexer names a top-level function <project>.<dirs>.<file base>.<name>.
  const LINK_MATCH = { type: 'symbol', qualified_name: `${project}.src.lib.alpha`, file_path: 'src/lib.js' };
  const shape = JSON.stringify([LINK_MATCH, { type: 'symbol', qualified_name: 'unrelated.padding', file_path: 'src/lib.js', padding: '' }]);
  const padding = 'x'.repeat(8150 - codePoints(shape));
  return {
    representative: {
      idFor: (i) => `measure-${String(i).padStart(4, '0')}`,
      titleFor: (i) => `Measurement note ${i}`,
      links: JSON.stringify([LINK_MATCH]),
    },
    'near-limit': {
      idFor: (i) => `${String(i).padStart(4, '0')}-${'n'.repeat(480)}`,
      titleFor: (i) => `${String(i).padStart(4, '0')}${'T'.repeat(196)}`,
      links: JSON.stringify([LINK_MATCH, { type: 'symbol', qualified_name: 'unrelated.padding', file_path: 'src/lib.js', padding }]),
    },
  };
}

test('check_changes linked-note scan is measured end to end on a disposable Neo4j', { skip: !uri }, async (t) => {
  const db = new Db({ db: { uri, username: process.env.SYNAPTREE_TEST_NEO4J_USERNAME || '', password: process.env.SYNAPTREE_TEST_NEO4J_PASSWORD || '', database: process.env.SYNAPTREE_TEST_NEO4J_DATABASE || 'neo4j' } });
  const id = crypto.randomUUID();
  const tenant = { user_id: `check-changes-measure-${id}`, repo_name: `check-changes-measure-${id}` };
  const project = tenant.repo_name;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-changes-measure-repo-'));
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-changes-measure-store-'));
  const originalRun = db.run.bind(db);
  await db.init();
  t.after(async () => {
    try {
      db.run = originalRun;
      await originalRun('MATCH (n {repo_name:$r}) WHERE n.user_id = $u DETACH DELETE n', { r: project, u: tenant.user_id }, { write: true });
    } finally {
      await db.close();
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
    gate: { scan: async () => ({ findings: [], scanned: [] }) },
  };
  const baseStats = await refreshIndex(ctx, project, { root });
  assert.deepEqual(baseStats.errors, []);
  assert.equal(baseStats.failed, 0);

  // Head: alpha changes and gone is removed, so alpha is a nonempty linked candidate.
  writeFiles(HEAD_WRITE);
  for (const rel of HEAD_DELETE) fs.rmSync(path.join(root, rel));
  const headSha = commit('head');
  const headStats = await refreshIndex(ctx, project);
  assert.deepEqual(headStats.errors, []);
  assert.equal(headStats.failed, 0);

  let mode = 'scan';
  let noteCalls = 0;
  let noteQuery = null;
  db.run = async (cypher, params, opts) => {
    if (String(cypher).includes(LINK_QUERY_MARKER)) {
      noteCalls++;
      if (mode === 'baseline') return [];
      noteQuery = { cypher, params };
    }
    return originalRun(cypher, params, opts);
  };

  // Refresh is stubbed: the index already points at headSha, so each call measures the comparison and note scan only.
  const runCheck = async (nextMode) => {
    mode = nextMode;
    noteCalls = 0;
    const start = process.hrtime.bigint();
    const result = await checkChanges(ctx, { project, base: baseSha, head: 'HEAD' }, async () => {});
    return { ms: Number(process.hrtime.bigint() - start) / 1e6, result, noteCalls };
  };

  const payloads = linkPayloads(project);
  const table = [];
  for (const [payloadName, payload] of Object.entries(payloads)) {
    for (const count of LINK_NOTE_COUNTS) {
      await originalRun('MATCH (n:AuthoredNote {user_id:$u, repo_name:$p}) DETACH DELETE n', { u: tenant.user_id, p: project }, { write: true });
      if (count) {
        await originalRun(`UNWIND $notes AS x CREATE (:AuthoredNote {
          user_id:$u, repo_name:$p, note_id:x.id, title:x.title, body:'measurement fixture', links_json:$links,
          revision:1, archived:false, created_at:'2026-01-01T00:00:00.000Z', updated_at:'2026-01-01T00:00:00.000Z'})`, {
          u: tenant.user_id, p: project, links: payload.links,
          notes: Array.from({ length: count }, (_, i) => ({ id: payload.idFor(i), title: payload.titleFor(i) })),
        }, { write: true });
      }
      const label = `${payloadName}, ${count} notes`;

      for (let i = 0; i < LINK_WARMUP; i++) { await runCheck('scan'); await runCheck('baseline'); }

      const scanMs = [];
      const baseMs = [];
      let scanResult = null;
      for (let i = 0; i < LINK_SAMPLES; i++) {
        const scan = await runCheck('scan');
        assert.equal(scan.noteCalls, 1, `${label}: one note query per call`);
        scanMs.push(scan.ms);
        scanResult = scan.result;
        const base = await runCheck('baseline');
        assert.equal(base.noteCalls, 1, `${label}: baseline intercepts the note query once`);
        baseMs.push(base.ms);
      }

      const linked = scanResult.linked_notes;
      assert.ok(!linked.reasons.includes('note_read_failed'), `${label}: ${JSON.stringify(linked.reasons)}`);
      assert.ok(!linked.reasons.includes('note_rows_skipped'), `${label}: ${JSON.stringify(linked.reasons)}`);
      assert.equal(linked.items.length, Math.min(count, 10), `${label}: displayed matched notes`);
      assert.equal(linked.omitted, Math.max(0, count - 10), `${label}: omitted matched notes`);
      if (count) assert.ok(linked.items.every((item) => item.matches.length === 1 && item.matches[0].qualified_name === `${project}.src.lib.alpha`), `${label}: matches`);

      const queryMs = [];
      let queryRows = [];
      for (let i = 0; i < LINK_WARMUP + LINK_SAMPLES; i++) {
        const start = process.hrtime.bigint();
        queryRows = await originalRun(noteQuery.cypher, noteQuery.params);
        if (i >= LINK_WARMUP) queryMs.push(Number(process.hrtime.bigint() - start) / 1e6);
      }
      assert.equal(queryRows.length, count, `${label}: rows returned by the note query`);
      assert.ok(queryRows.length <= 500, `${label}: at most 500 rows`);

      const session = db.driver.session({ database: db.database, defaultAccessMode: 'READ' });
      let dbHits;
      try {
        const profiled = await session.run(`PROFILE ${noteQuery.cypher}`, noteQuery.params);
        assert.ok(profiled.summary.profile, `${label}: PROFILE plan`);
        const total = (plan) => toNumber(plan?.dbHits) + (plan?.children ?? []).reduce((sum, child) => sum + total(child), 0);
        dbHits = total(profiled.summary.profile);
      } finally {
        await session.close();
      }

      table.push({
        notes: count,
        payload: payloadName,
        e2e_without_scan_ms: round(median(baseMs)),
        e2e_with_scan_ms: round(median(scanMs)),
        query_ms: round(median(queryMs)),
        rows: queryRows.length,
        utf8_field_bytes: utf8FieldBytes(queryRows),
        db_hits: dbHits,
        matched_displayed: linked.items.length,
        matched_omitted: linked.omitted,
      });
    }
  }
  assert.equal(table.length, Object.keys(payloads).length * LINK_NOTE_COUNTS.length);
  console.log(`LINKED_NOTE_MEASUREMENTS ${JSON.stringify(table)}`);
  console.table(table);
});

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
