import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const semgrep = process.env.SYNAPTREE_SEMGREP_CMD;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(__dirname, '../..');
const rules = path.join(repo, 'rules/synaptree-dry-hygiene.yaml');
const fixtures = path.join(repo, 'tests/fixtures/semgrep');

function withTempDir(callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synaptree-semgrep-'));
  try {
    callback(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function copyFixture(name, targetRoot, targetName = name) {
  const target = path.join(targetRoot, targetName);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(path.join(fixtures, name), target);
  return target;
}

function scanReport(files, cwd) {
  const result = spawnSync(semgrep, [
    'scan', '--config', rules, '--json', '--metrics=off',
    '--disable-version-check', '--disable-nosem', '--', ...files,
  ], { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.ok(result.status === 0 || result.status === 1,
    `Semgrep exited ${result.status}: ${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.errors, [], JSON.stringify(report.errors));
  return report;
}

function scan(files, cwd) {
  return scanReport(files, cwd).results;
}

test('Semgrep rule fixtures', { skip: !semgrep && 'SYNAPTREE_SEMGREP_CMD is unset' }, async (t) => {
  await t.test('direct environment access and standalone HTTP clients', () => {
    withTempDir((root) => {
      const env = copyFixture('env-positive.js', root);
      const envPy = copyFixture('env-positive.py', root);
      const envNegative = copyFixture('env-negative.js', root);
      const client = copyFixture('client-positive.py', root);
      const clientJs = copyFixture('client-positive.js', root);
      const clientNegative = copyFixture('client-negative.py', root);
      const results = scan([env, envPy, envNegative, client, clientJs, clientNegative], root);
      const envFindings = results.filter((r) => r.check_id.endsWith('synaptree-direct-env-access'));
      const clientFindings = results.filter((r) => r.check_id.endsWith('synaptree-standalone-http-client'));
      assert.ok(envFindings.length >= 3);
      assert.ok(clientFindings.length >= 3);
      assert.ok(envFindings.every((r) => r.extra.severity === 'ERROR'));
      assert.ok(clientFindings.every((r) => r.extra.severity === 'ERROR'));
      assert.equal(results.filter((r) => r.path.endsWith('env-negative.js') ||
        r.path.endsWith('client-negative.py')).length, 0);
      assert.ok(results.some((r) => r.path.endsWith('env-positive.js')),
        'nosemgrep must not suppress findings when --disable-nosem is used');
    });
  });

  await t.test('URL literals and path excludes', () => {
    withTempDir((root) => {
      const url = copyFixture('url-positive.js', root);
      const urlNegative = copyFixture('url-negative.js', root);
      const config = copyFixture('env-positive.js', root, 'src/config.js');
      const configTree = copyFixture('env-positive.js', root, 'src/config/private.js');
      const clientExcluded = copyFixture('client-positive.js', root, 'src/lib/http-client.js');
      const testUrl = copyFixture('url-positive.js', root, 'tests/url.js');
      const results = scan([url, urlNegative, config, configTree, clientExcluded, testUrl], root);
      const urlFindings = results.filter((r) => r.check_id.endsWith('synaptree-url-literal'));
      assert.ok(urlFindings.some((r) => r.path.endsWith('url-positive.js')));
      assert.ok(urlFindings.every((r) => r.extra.severity === 'WARNING'));
      assert.equal(results.filter((r) => r.check_id.endsWith('synaptree-url-literal') &&
        (r.path.includes('src/config') || r.path.startsWith('tests/'))).length, 0);
      assert.equal(results.filter((r) => r.check_id.endsWith('synaptree-direct-env-access') &&
        r.path.includes('src/config')).length, 0);
      assert.equal(results.filter((r) => r.check_id.endsWith('synaptree-standalone-http-client') &&
        r.path.includes('src/lib/http-client')).length, 0);
    });
  });

  await t.test('reports ignore behavior for explicitly listed targets', (t) => {
    withTempDir((root) => {
      fs.writeFileSync(path.join(root, '.gitignore'), 'git-ignored.js\n');
      fs.writeFileSync(path.join(root, '.semgrepignore'), 'semgrep-ignored.js\n');
      const gitIgnored = copyFixture('url-positive.js', root, 'git-ignored.js');
      const semgrepIgnored = copyFixture('url-positive.js', root, 'semgrep-ignored.js');
      const report = scanReport([gitIgnored, semgrepIgnored], root);
      const results = report.results;
      const observed = new Set(results.filter((r) => r.check_id.endsWith('synaptree-url-literal'))
        .map((r) => path.basename(r.path)));
      const scanned = new Set(report.paths.scanned.map((file) => path.basename(file)));
      assert.ok([...observed].every((file) => scanned.has(file)));
      t.diagnostic(`observed URL findings: ${[...observed].sort().join(', ') || '(none)'}`);
      t.diagnostic(`observed scanned paths: ${[...scanned].sort().join(', ') || '(none)'}`);
    });
  });
});
