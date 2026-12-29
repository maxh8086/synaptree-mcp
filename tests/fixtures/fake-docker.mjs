// Test-only preload for src/launcher.js. Replaces spawn/spawnSync on node:child_process
// so no real docker command ever runs. Any docker call not faked here throws.
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const cp = require('node:child_process');
const realSpawn = cp.spawn;
const bridgePath = fileURLToPath(new URL('./fake-bridge.mjs', import.meta.url));

function record(cmd, args) {
  fs.appendFileSync(process.env.SYNAPTREE_FAKE_LOG, JSON.stringify([cmd, ...args]) + '\n');
}

function fakeSpawn(cmd, args, opts) {
  if (cmd !== 'docker') throw new Error(`fake-docker: unexpected command ${cmd}`);
  record(cmd, args);
  if (args[0] === 'exec') {
    // The bridge: a real node child that the test controls through env vars.
    return realSpawn(process.execPath, [bridgePath], { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
  }
  if (args[0] === 'compose' && args[3] === 'up') {
    return realSpawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  }
  throw new Error(`fake-docker: unexpected spawn: docker ${args.join(' ')}`);
}

function fakeSpawnSync(cmd, args) {
  if (cmd !== 'docker') throw new Error(`fake-docker: unexpected command ${cmd}`);
  record(cmd, args);
  if (args[0] === 'compose' && args[3] === 'ps') {
    return { status: 0, signal: null, stdout: 'fake-id\n', stderr: '', output: [] };
  }
  if (args[0] === 'compose' && args[3] === 'stop') {
    return { status: 0, signal: null, stdout: '', stderr: '', output: [] };
  }
  throw new Error(`fake-docker: unexpected spawnSync: docker ${args.join(' ')}`);
}

cp.spawn = fakeSpawn;
cp.spawnSync = fakeSpawnSync;
syncBuiltinESMExports();
