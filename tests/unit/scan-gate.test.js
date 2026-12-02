import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { snapshot, scan, semgrepArgs, getComparisonObservation } from '../../src/scan-gate.js';

const exec = promisify(execFile);
async function repo(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'scan-gate-'));
  t.after(() => fs.rm(root, { recursive:true, force:true }));
  await exec('git', ['init', '-q', root]);
  await exec('git', ['-C', root, 'config', 'user.email', 'test@example.invalid']);
  await exec('git', ['-C', root, 'config', 'user.name', 'Test']);
  await fs.writeFile(path.join(root, 'base.txt'), 'base');
  await exec('git', ['-C', root, 'add', '.']);
  await exec('git', ['-C', root, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base']);
  const { stdout:base } = await exec('git', ['-C', root, 'rev-parse', 'HEAD']);
  return { root, base:base.trim() };
}

test('snapshot captures modified and untracked files and reset base is accepted', async (t) => {
  const { root, base } = await repo(t);
  await fs.writeFile(path.join(root, 'base.txt'), 'changed');
  await fs.writeFile(path.join(root, 'new.js'), 'export const x = 1;');
  const result = await snapshot(root, base);
  assert.deepEqual(result.files.map((f) => [f.path, f.status]), [['base.txt','M'],['new.js','A']]);
  assert.equal(result.base, base);
  assert.match(result.files[1].sha256, /^[a-f0-9]{64}$/);
});

test('snapshot keeps the raw tracked listing privately, without changing its serialized shape', async (t) => {
  const { root, base } = await repo(t);
  await fs.writeFile(path.join(root, 'base.txt'), 'changed\r\n');
  const state = await snapshot(root, base);
  const observation = getComparisonObservation(state);
  assert.equal(typeof observation.trackedDiff, 'string');
  assert.ok(observation.trackedDiff.includes('base.txt'));
  assert.deepEqual(Object.keys(state), ['base', 'head', 'files', 'rules_sha']);
  assert.equal(JSON.stringify(state).includes('trackedDiff'), false);
});

test('merge-base preserves the baseline across a rebase', async (t) => {
  const { root, base } = await repo(t);
  await fs.writeFile(path.join(root, 'change.js'), 'export const x = 1;');
  await exec('git', ['-C', root, 'add', '.']);
  await exec('git', ['-C', root, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'change']);
  const before = await snapshot(root, base);
  await exec('git', ['-C', root, '-c', 'commit.gpgsign=false', 'commit', '--amend', '-qm', 'rebased change']);
  const after = await snapshot(root, base);
  assert.deepEqual(after.files.map((f) => f.path), before.files.map((f) => f.path));
  assert.equal(after.base, base);
});

test('invalid baseline fails and no targets skip Semgrep', async (t) => {
  const { root } = await repo(t);
  await assert.rejects(snapshot(root, 'not-a-commit'));
  assert.deepEqual(await scan(root, []), { findings:[], scanned:[] });
});

test('non-regular changed non-code entries receive a stable marker; unreadable code is unavailable', async (t) => {
  const { root, base } = await repo(t);
  try { await fs.symlink('missing-target', path.join(root, 'dangling-link')); }
  catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') return t.skip('symlink creation is not permitted'); throw e; }
  const state = await snapshot(root, base);
  assert.match(state.files.find((f) => f.path === 'dangling-link').sha256, /^[a-f0-9]{64}$/);
  await fs.symlink('missing-code', path.join(root, 'broken.js'));
  await assert.rejects(snapshot(root, base), (e) => e.scanUnavailable === true);
});

test('Semgrep is explicitly passed nosemgrep suppression disable flag', () => {
  const args = semgrepArgs(['ignored.js'], '/server/rules');
  assert.ok(args.includes('--disable-nosem'));
  assert.deepEqual(args.slice(-2), ['--', 'ignored.js']);
});

test('default scan handles Semgrep results, findings, errors, incomplete output and process failures', async (t) => {
  const { root } = await repo(t);
  const originalCmd = process.env.SYNAPTREE_SEMGREP_CMD;
  const originalTimeout = process.env.SYNAPTREE_SCAN_TIMEOUT_MS;
  const originalMode = process.env.FAKE_SCAN_MODE;
  t.after(() => {
    if (originalCmd === undefined) delete process.env.SYNAPTREE_SEMGREP_CMD; else process.env.SYNAPTREE_SEMGREP_CMD = originalCmd;
    if (originalTimeout === undefined) delete process.env.SYNAPTREE_SCAN_TIMEOUT_MS; else process.env.SYNAPTREE_SCAN_TIMEOUT_MS = originalTimeout;
    if (originalMode === undefined) delete process.env.FAKE_SCAN_MODE; else process.env.FAKE_SCAN_MODE = originalMode;
  });
  const script = path.join(root, 'scan');
  const target = 'new.js';
  await fs.writeFile(path.join(root, target), 'function first(x) { return x + 1; }\nfunction second(x) { return x + 1; }');
  const scanner = `
const fs = require('node:fs');
const mode = process.env.FAKE_SCAN_MODE;
const args = process.argv.slice(2);
const targets = args.slice(args.indexOf('--') + 1);
if (mode === 'timeout') { setTimeout(() => process.exit(0), 500); }
else if (mode === 'invalid-json') { process.stdout.write('no json'); }
else {
 const scanned = mode === 'missing-path' ? [] : targets.map(p => './' + p);
 const findings = mode === 'finding' || mode === 'exit-one' || mode === 'errors'
  ? [{check_id:'work.rules.synaptree-test-rule',path:targets[0],start:{line:1},extra:{severity:'WARNING',message:'sample'}}] : [];
 if (mode === 'merged') findings.push({check_id:'work.rules.synaptree-duplicate-function-body',path:targets[0],start:{line:2},extra:{severity:'ERROR',message:'semgrep duplicate'}});
 process.stdout.write(JSON.stringify({results:findings,errors:mode === 'errors' ? [{message:'bad'}] : [],paths:{scanned}}));
 if (mode === 'exit-one') process.exitCode = 1;
}
`;
  await fs.writeFile(script, scanner);
  process.env.SYNAPTREE_SEMGREP_CMD = process.execPath;
  const run = async (mode, timeout) => {
    process.env.FAKE_SCAN_MODE = mode;
    if (timeout) process.env.SYNAPTREE_SCAN_TIMEOUT_MS = String(timeout);
    else delete process.env.SYNAPTREE_SCAN_TIMEOUT_MS;
    return scan(root, [{ path:target, status:'A' }]);
  };
  const finding = await run('finding');
  assert.equal(finding.findings[0].rule, 'synaptree-test-rule');
  assert.deepEqual(finding.scanned, [target]);
  assert.equal((await run('exit-one')).findings.length, 2);
  const merged = await run('merged');
  assert.equal(merged.findings.filter((f) => f.rule === 'synaptree-duplicate-function-body' && f.line === 2).length, 1, JSON.stringify(merged.findings));
  await assert.rejects(run('errors'), /reported errors/);
  await fs.writeFile(path.join(root, 'second.js'), 'export const y = 2;');
  process.env.FAKE_SCAN_MODE = 'missing-path';
  await assert.rejects(scan(root, [{path:target,status:'A'},{path:'second.js',status:'A'}]), (e) => e.incomplete && e.paths.join(',') === `${target},second.js`);
  await assert.rejects(run('invalid-json'), /valid JSON/);
  await assert.rejects(run('timeout', 20));
  process.env.SYNAPTREE_SEMGREP_CMD = path.join(root, 'missing-binary');
  await assert.rejects(scan(root, [{ path:target, status:'A' }]));
  const marker = path.join(root, 'started');
  await fs.writeFile(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes');`);
  process.env.SYNAPTREE_SEMGREP_CMD = process.execPath;
  delete process.env.FAKE_SCAN_MODE;
  assert.deepEqual(await scan(root, []), { findings:[], scanned:[] });
  await assert.rejects(fs.stat(marker));
  delete process.env.FAKE_SCAN_MODE;
});
