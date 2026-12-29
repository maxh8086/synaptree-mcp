import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const launcher = path.join(root, 'src', 'launcher.js');
const preload = pathToFileURL(path.join(root, 'tests', 'fixtures', 'fake-docker.mjs')).href;
const WAIT_MS = 20000;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-bridge-'));
  const leaseDir = path.join(dir, 'leases');
  fs.mkdirSync(leaseDir);
  return { dir, leaseDir, log: path.join(dir, 'docker.log') };
}

function dockerCalls(log) {
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function stopCount(log) {
  return dockerCalls(log).filter((a) => a[0] === 'docker' && a[4] === 'stop').length;
}

function leaseFiles(dir) {
  return fs.readdirSync(dir).filter((n) => n.endsWith('.lease'));
}

function launch(ctx, { dieAfterMs } = {}) {
  const env = {
    ...process.env,
    SYNAPTREE_LEASE_DIR: ctx.leaseDir,
    SYNAPTREE_COMPOSE_FILE: path.join(ctx.dir, 'missing-compose.yml'),
    SYNAPTREE_FAKE_LOG: ctx.log,
    SYNAPTREE_UP_ATTEMPTS: '1',
  };
  delete env.SYNAPTREE_CONTAINER;
  if (dieAfterMs) env.FAKE_BRIDGE_DIE_AFTER_MS = String(dieAfterMs);
  const child = spawn(process.execPath, ['--import', preload, launcher], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {});
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.resume();
  const result = new Promise((resolve) => {
    const timer = setTimeout(() => child.kill(), WAIT_MS);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr, timedOut: signal === 'SIGTERM' });
    });
  });
  return { child, result };
}

async function waitForBridge(log) {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (dockerCalls(log).some((a) => a[1] === 'exec')) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('bridge never started');
}

function cleanup(ctx, child) {
  if (child && child.exitCode === null && child.signalCode === null) child.kill();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
}

test('bridge dying on its own while the client is still connected does not stop the stack', async () => {
  const ctx = setup();
  const { child, result } = launch(ctx, { dieAfterMs: 300 });
  try {
    const r = await result;
    assert.equal(r.timedOut, false, 'launcher hung');
    assert.notEqual(r.code, 0, 'launcher should exit non-zero when the bridge dies');
    assert.equal(stopCount(ctx.log), 0, 'compose stop must not run');
    assert.deepEqual(leaseFiles(ctx.leaseDir), [], 'own lease must be removed');
  } finally {
    cleanup(ctx, child);
  }
});

test('writes to the launcher stdin around the bridge death do not stop the stack or crash on EPIPE', async () => {
  const ctx = setup();
  const { child, result } = launch(ctx, { dieAfterMs: 300 });
  const writer = setInterval(() => {
    if (child.stdin.writable) child.stdin.write('{"jsonrpc":"2.0"}\n');
  }, 50);
  try {
    const r = await result;
    assert.equal(r.timedOut, false, 'launcher hung');
    assert.equal(stopCount(ctx.log), 0, 'compose stop must not run');
    assert.doesNotMatch(r.stderr, /EPIPE/, 'no EPIPE crash');
    assert.doesNotMatch(r.stderr, /\n\s+at /, 'no stack trace');
  } finally {
    clearInterval(writer);
    cleanup(ctx, child);
  }
});

test('client closing stdin stops the stack exactly once and removes the lease', async () => {
  const ctx = setup();
  const { child, result } = launch(ctx);
  try {
    await waitForBridge(ctx.log);
    child.stdin.end();
    const r = await result;
    assert.equal(r.timedOut, false, 'launcher hung');
    assert.equal(r.code, 0);
    assert.equal(stopCount(ctx.log), 1, 'exactly one compose stop');
    assert.deepEqual(leaseFiles(ctx.leaseDir), []);
  } finally {
    cleanup(ctx, child);
  }
});

test('client closing stdin while another live lease exists does not stop the stack', async () => {
  const ctx = setup();
  fs.writeFileSync(path.join(ctx.leaseDir, `${process.pid}.lease`), JSON.stringify({ pid: process.pid }));
  const { child, result } = launch(ctx);
  try {
    await waitForBridge(ctx.log);
    child.stdin.end();
    const r = await result;
    assert.equal(r.timedOut, false, 'launcher hung');
    assert.equal(r.code, 0);
    assert.equal(stopCount(ctx.log), 0, 'no compose stop while another client holds a lease');
    assert.deepEqual(leaseFiles(ctx.leaseDir), [`${process.pid}.lease`]);
  } finally {
    cleanup(ctx, child);
  }
});
