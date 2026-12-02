import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { git, gitRaw } from '../../src/git.js';

const exec = promisify(execFile);

async function repo(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'git-raw-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await exec('git', ['init', '-q', '-b', 'main', root]);
  await exec('git', ['-C', root, '-c', 'commit.gpgsign=false', '-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'base']);
  return root;
}

test('gitRaw returns the exit code and stdout of a successful command', async (t) => {
  const root = await repo(t);
  const res = await gitRaw(root, ['rev-parse', '--verify', 'main^{commit}']);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /^[0-9a-f]{40}\n$/);
  assert.equal(res.timedOut, false);
});

test('gitRaw reports a non-zero exit as a code without throwing', async (t) => {
  const root = await repo(t);
  const res = await gitRaw(root, ['rev-parse', '--verify', 'no-such-ref^{commit}']);
  assert.notEqual(res.code, 0);
  assert.equal(res.stdout, '');
  assert.ok(res.stderr.length > 0);
});

test('gitRaw passes extra environment variables to git', async (t) => {
  const root = await repo(t);
  const res = await gitRaw(root, ['config', '--get', 'x.probe'], {
    env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'x.probe', GIT_CONFIG_VALUE_0: 'from-env' },
  });
  assert.equal(res.code, 0);
  assert.equal(res.stdout.trim(), 'from-env');
});

test('gitRaw keeps stdout bytes exact, including NUL separators', async (t) => {
  const root = await repo(t);
  await fs.writeFile(path.join(root, 'a b.txt'), 'x');
  await exec('git', ['-C', root, 'add', '-A']);
  const res = await gitRaw(root, ['ls-files', '-z']);
  assert.equal(res.stdout, 'a b.txt\0');
});

test('gitRaw reports a missing repository as a non-zero code', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'git-raw-norepo-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const res = await gitRaw(dir, ['rev-parse', 'HEAD']);
  assert.notEqual(res.code, 0);
});

test('git() keeps its contract: trimmed-free stdout on success and null on failure', async (t) => {
  const root = await repo(t);
  assert.match(await git(root, ['rev-parse', 'HEAD']), /^[0-9a-f]{40}\n$/);
  assert.equal(await git(root, ['rev-parse', '--verify', 'no-such-ref^{commit}']), null);
});

test('gitRaw removes variables listed in unsetEnv from the child environment', async (t) => {
  const root = await repo(t);
  const saved = process.env.GIT_DIR;
  t.after(() => { if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved; });
  process.env.GIT_DIR = path.join(root, 'no-such-dir');
  const inherited = await gitRaw(root, ['rev-parse', '--is-inside-work-tree']);
  assert.notEqual(inherited.code, 0);
  const cleared = await gitRaw(root, ['rev-parse', '--is-inside-work-tree'], { unsetEnv: ['GIT_DIR'] });
  assert.equal(cleared.code, 0);
  assert.equal(cleared.stdout.trim(), 'true');
});

test('gitRaw reports an overrun as outputLimit and not as a timeout', async (t) => {
  const root = await repo(t);
  for (const name of ['first-file.txt', 'second-file.txt', 'third-file.txt']) await fs.writeFile(path.join(root, name), 'x');
  await exec('git', ['-C', root, 'add', '-A']);
  const res = await gitRaw(root, ['ls-files', '-z'], { maxBuffer: 8 });
  assert.equal(res.outputLimit, true);
  assert.equal(res.timedOut, false);
  assert.notEqual(res.code, 0);
});
