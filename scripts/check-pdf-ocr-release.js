#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile, cp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const nodeMajor = Number(process.versions.node.split('.')[0]);
const tagBase = `synaptree-pdf-ocr-qual-${randomUUID().slice(0, 8)}`;
const temp = await mkdtemp(path.join(os.tmpdir(), 'synaptree-pdf-ocr-release-'));
const emptyEnv = path.join(temp, 'empty.env');
const composeOverride = path.join(temp, 'compose.override.yml');
await writeFile(emptyEnv, '');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${result.status})\n${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  return (result.stdout ?? '').trim();
}
function docker(args, options) { return run('docker', args, options); }
function npm(args, options = {}) { return run(isWin ? 'npm.cmd' : 'npm', args, { shell: isWin, ...options }); }
function checkTarget(label) {
  if (!isWin || process.arch !== 'x64' || nodeMajor !== 22) throw new Error(`${label}: run from Windows x64 Node 22; found ${process.platform}-${process.arch} ${process.version}`);
}
function json(text, label) { try { return JSON.parse(text); } catch { throw new Error(`${label} did not return JSON: ${text}`); } }

async function localGate() {
  checkTarget('local gate');
  const networkGuard = path.join(temp, 'deny-network.cjs');
  await writeFile(networkGuard, `
const deny = () => { throw new Error('Network access disabled during PDF OCR qualification'); };
const net = require('node:net'); net.connect = deny; net.createConnection = deny; net.Socket.prototype.connect = deny;
for (const name of ['node:http', 'node:https']) { const api = require(name); api.request = deny; api.get = deny; }
require('node:tls').connect = deny;
globalThis.fetch = deny;
`);
  const env = { ...process.env, SYNAPTREE_PDF_OCR_QUALIFICATION: '1' };
  run(process.execPath, ['--require', networkGuard, '--test', 'tests/smoke/pdf-ocr.test.js'], { env, stdio: 'inherit' });
  console.log('Windows network enforcement: release preload denies sockets, HTTP(S), TLS, and fetch in the smoke test process, including direct recognizePdfPage. The real supervisor retains its production worker launcher; its child does not inherit this preload.');
}

async function buildImages() {
  const variants = {};
  for (const enabled of [0, 1]) {
    const tag = `${tagBase}:with-ocr-${enabled}`;
    docker(['build', '--platform', 'linux/amd64', '--build-arg', `WITH_OCR=${enabled}`, '-t', tag, '.']);
    variants[enabled] = tag;
  }
  const base = Number(json(docker(['image', 'inspect', variants[0], '--format', '{{json .Size}}']), 'base image inspect'));
  const ocr = Number(json(docker(['image', 'inspect', variants[1], '--format', '{{json .Size}}']), 'OCR image inspect'));
  const delta = ocr - base;
  console.log(`Debian image sizes: base=${base} OCR=${ocr} delta=${delta} bytes`);
  if (delta > 100 * 1024 * 1024) throw new Error(`OCR image adds more than 100 MiB (${delta} bytes)`);

  const defaultCheck = `import {loadConfig} from './src/config.js'; if (loadConfig({}).pdfOcr) process.exit(4); try { await import('tesseract.js'); process.exit(5); } catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e; }`;
  docker(['run', '--rm', '--network', 'none', variants[0], 'node', '--input-type=module', '-e', defaultCheck]);
  const testsPath = path.join(root, 'tests').replaceAll('\\', '/');
  docker(['run', '--rm', '--network', 'none', '--memory', '768m', '--read-only', '--tmpfs', '/tmp', '-e', 'SYNAPTREE_PDF_OCR_QUALIFICATION=1', '-v', `${testsPath}:/app/tests:ro`, variants[1], 'node', '--test', 'tests/smoke/pdf-ocr.test.js'], { stdio: 'inherit' });
  console.log('Debian OCR gate network enforcement: Docker --network none; filesystem: --read-only with /tmp tmpfs and tests mounted read-only.');
  return { variants, baseSize: base, ocrSize: ocr };
}

async function isolatedNativeTests() {
  const isolated = path.join(temp, 'native-install');
  await mkdir(isolated, { recursive: true });
  await cp(path.join(root, 'package.json'), path.join(isolated, 'package.json'));
  await cp(path.join(root, 'package-lock.json'), path.join(isolated, 'package-lock.json'));
  const env = { ...process.env, npm_config_cache: path.join(temp, 'npm-cache'), npm_config_update_notifier: 'false' };
  npm(['ci', '--omit=dev', '--omit=optional', '--ignore-scripts'], { cwd: isolated, env, stdio: 'inherit' });
  for (const relative of ['src/pdf-extract.js', 'src/pdf-ocr.js', 'src/pdf-ocr-worker.js', 'src/pdf-ocr-process.js', 'src/pdf-ocr-state.js', 'tests/unit/pdf-extract.test.js', 'tests/helpers/pdf-fixture.js', 'tests/fixtures/documents/empty-password-aes128.pdf', 'tests/fixtures/documents/password-required-aes128.pdf']) {
    const destination = path.join(isolated, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(path.join(root, relative), destination);
  }
  // This target covers native parsing without loading the optional canvas/Tesseract stack.
  run(process.execPath, ['--test', 'tests/unit/pdf-extract.test.js'], { cwd: isolated, stdio: 'inherit' });
}

async function composeMemoryProof(ocrTag) {
  const project = `synaptree-ocr-qual-${randomUUID().slice(0, 8)}`;
  await writeFile(composeOverride, `services:\n  synaptree:\n    image: ${ocrTag}\n    build: !reset null\n    depends_on: !reset {}\n    ports: !reset []\n`);
  const compose = ['compose', '-p', project, '-f', path.join(root, 'docker-compose.yml'), '-f', composeOverride, '--env-file', emptyEnv];
  const env = { ...process.env, COMPOSE_DISABLE_ENV_FILE: 'true', NEO4J_AUTH: 'neo4j/qualification-only', NEO4J_URI: 'bolt://127.0.0.1:1', WORKSPACE_DIR: temp, SYNAPTREE_USER_ID: 'qualification', SYNAPTREE_TOKEN: '' };
  let created = false;
  try {
    // Create without starting: HostConfig is inspectable, and the app cannot connect to Neo4j.
    created = true;
    docker([...compose, 'create', '--no-build', 'synaptree'], { env });
    const ids = docker([...compose, 'ps', '--all', '-q', 'synaptree'], { env }).split(/\r?\n/).filter(Boolean);
    if (ids.length !== 1) throw new Error(`expected one disposable Compose Synaptree container, got ${ids.length}`);
    const config = json(docker(['inspect', ids[0], '--format', '{{json .HostConfig}}']), 'container inspect HostConfig');
    console.log(`Disposable Compose container HostConfig.Memory=${config.Memory}`);
    if (config.Memory !== 1024 ** 3) throw new Error(`expected 1 GiB Compose cap, found ${config.Memory}`);
  } finally {
    if (created) docker([...compose, 'down', '--volumes', '--remove-orphans'], { env });
  }
}

try {
  checkTarget('release qualification');
  await localGate();
  const images = await buildImages();
  await isolatedNativeTests();
  await composeMemoryProof(images.variants[1]);
  console.log(`Qualification images: ${images.variants[0]} ${images.variants[1]}`);
} finally {
  await rm(temp, { recursive: true, force: true });
}
