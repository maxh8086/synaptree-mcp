import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { checkCommitSigning, renderCommitSigning } from '../../src/commit-signing.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer, CORE_TOOLS, TOOLS } from '../../src/mcp.js';

const exec = promisify(execFile);
const ME = '12345+dev@users.noreply.github.com';
const GH = 'noreply@github.com';

async function git(root, args, env = {}) {
  const { stdout } = await exec('git', ['-C', root, '-c', 'commit.gpgsign=false', ...args], { env: { ...process.env, ...env } });
  return stdout.trim();
}

const PGP = '-----BEGIN PGP SIGNATURE-----\n \n fakefakefake\n -----END PGP SIGNATURE-----';
const SSH = '-----BEGIN SSH SIGNATURE-----\n fakefakefake\n -----END SSH SIGNATURE-----';

// Commit with a made-up signature header (no gpg needed): rewrite HEAD's object with a gpgsig header.
async function commit(root, name, { email = ME, sig = null, remote = false } = {}) {
  await fs.writeFile(path.join(root, `${name}.txt`), name);
  await git(root, ['add', '.']);
  const env = { GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_NAME: 'Dev', GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_NAME: 'Dev' };
  await git(root, ['commit', '-q', '-m', name], env);
  if (sig) {
    const raw = await git(root, ['cat-file', 'commit', 'HEAD']);
    const [head, ...body] = raw.split('\n\n');
    const withSig = `${head}\ngpgsig ${sig.split('\n').join('\n')}\n\n${body.join('\n\n')}\n`;
    const child = exec('git', ['-C', root, 'hash-object', '-t', 'commit', '-w', '--stdin']);
    child.child.stdin.end(withSig);
    const { stdout } = await child;
    await git(root, ['update-ref', 'HEAD', stdout.trim()]);
  }
  return git(root, ['rev-parse', 'HEAD']);
}

async function repo(t, { origin = 'https://github.com/octo/demo.git' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sig-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await git(root, ['init', '-q', '-b', 'main']);
  if (origin) await git(root, ['remote', 'add', 'origin', origin]);
  return root;
}

function ctxFor(root) {
  return {
    tenant: { user_id: 'u' }, cfg: {},
    store: { get: (k, d) => (k === 'projects' ? { 'u/p': { root } } : d), update: () => {} },
    db: { run: async () => [], readManifests: async () => [] },
  };
}

test('counts signed, unsigned and GitHub-made commits, per committer email', async (t) => {
  const root = await repo(t);
  const a = await commit(root, 'a');
  const b = await commit(root, 'b', { sig: PGP });
  const c = await commit(root, 'c', { email: GH, sig: PGP });
  const out = await checkCommitSigning(ctxFor(root), { project: 'p', limit: 10 });
  const by = Object.fromEntries(out.commits.map((x) => [x.sha, x]));
  assert.equal(by[a].signed, false);
  assert.equal(by[b].signed, true);
  assert.equal(by[b].format, 'openpgp');
  assert.equal(by[c].github_made, true);
  assert.equal(out.summary.total, 3);
  assert.equal(out.summary.signed, 2);
  assert.equal(out.summary.unsigned, 1);
  assert.equal(out.summary.github_made, 1);
  // GitHub's own commits do not count towards the user's emails
  assert.deepEqual(out.summary.emails, [{ email: ME, signed: 1, unsigned: 1 }]);
  assert.equal(out.repo.owner_repo, 'octo/demo');
});

test('an SSH signature is reported as ssh and flagged as not covered', async (t) => {
  const root = await repo(t);
  await commit(root, 'a', { sig: SSH });
  const out = await checkCommitSigning(ctxFor(root), { project: 'p' });
  assert.equal(out.commits[0].format, 'ssh');
  assert.equal(out.summary.ssh_signed, 1);
  assert.match(out.not_covered.join(' '), /SSH/);
});

test('all signed: only the verify check is offered, with the first commit sha and owner/repo', async (t) => {
  const root = await repo(t);
  const sha = await commit(root, 'a', { sig: PGP });
  const out = await checkCommitSigning(ctxFor(root), { project: 'p' });
  assert.equal(out.summary.unsigned, 0);
  const ids = out.checks.map((c) => c.id);
  assert.ok(ids.includes('github_verification'));
  assert.ok(!ids.includes('create_key'));
  const v = out.checks.find((c) => c.id === 'github_verification');
  assert.match(v.command, new RegExp(`gh api repos/octo/demo/commits/${sha} --jq \\.commit\\.verification`));
});

test('unsigned commits yield the full ordered check list, all run by the user', async (t) => {
  const root = await repo(t);
  await commit(root, 'a');
  const out = await checkCommitSigning(ctxFor(root), { project: 'p' });
  const ids = out.checks.map((c) => c.id);
  assert.deepEqual(ids, ['signing_config', 'secret_key', 'create_key', 'key_has_email', 'add_email_uid', 'export_public_key', 'upload_public_key', 'enable_signing', 'github_verification']);
  for (const c of out.checks) assert.equal(c.run_on, 'user machine');
  const text = JSON.stringify(out.checks);
  assert.match(text, /gpg\.program/);
  assert.match(text, /--quick-add-uid/);
  assert.match(text, /keep-uid=mbox =~ users\.noreply/);
  assert.match(text, /https:\/\/github\.com\/settings\/gpg\/new/);
  assert.match(text, /account settings, not repository settings/);
  assert.match(text, /unknown_key/);
  assert.ok(out.checks.find((c) => c.id === 'create_key').user_only);
  assert.ok(out.checks.find((c) => c.id === 'upload_public_key').user_only);
  assert.match(text, new RegExp(ME.replace(/[+.]/g, '\\$&')));
});

test('guidance states the limits: no history rewrite, no re-check claim, vigilant mode, SSH', async (t) => {
  const root = await repo(t);
  await commit(root, 'a');
  const out = await checkCommitSigning(ctxFor(root), { project: 'p' });
  const g = out.guidance.join(' ');
  assert.match(g, /not suggest rewriting history/i);
  assert.match(g, /does not say/i);
  assert.match(g, /vigilant mode/i);
  assert.match(g, /guide only|only guide/i);
  assert.match(out.not_covered.join(' '), /gpg\.format=ssh/);
});

test('non-noreply email exports with an exact-address filter', async (t) => {
  const root = await repo(t);
  await commit(root, 'a', { email: 'dev@example.test' });
  const out = await checkCommitSigning(ctxFor(root), { project: 'p' });
  const exp = out.checks.find((c) => c.id === 'export_public_key');
  assert.match(exp.command, /keep-uid=mbox = dev@example\.test/);
});

test('no origin remote: owner/repo is a placeholder', async (t) => {
  const root = await repo(t, { origin: null });
  await commit(root, 'a');
  const out = await checkCommitSigning(ctxFor(root), { project: 'p' });
  assert.equal(out.repo.owner_repo, null);
  assert.match(out.checks.find((c) => c.id === 'github_verification').command, /OWNER\/REPO/);
});

test('ssh remote url gives owner/repo too; limit bounds the commits read', async (t) => {
  const root = await repo(t, { origin: 'git@github.com:octo/demo.git' });
  await commit(root, 'a'); await commit(root, 'b'); await commit(root, 'c');
  const out = await checkCommitSigning(ctxFor(root), { project: 'p', limit: 2 });
  assert.equal(out.repo.owner_repo, 'octo/demo');
  assert.equal(out.commits.length, 2);
});

test('rejects a ref starting with a dash and a non-repository root', async (t) => {
  const root = await repo(t);
  await commit(root, 'a');
  await assert.rejects(checkCommitSigning(ctxFor(root), { project: 'p', ref: '--all' }), /dash/);
  const plain = await fs.mkdtemp(path.join(os.tmpdir(), 'nogit-'));
  t.after(() => fs.rm(plain, { recursive: true, force: true }));
  await assert.rejects(checkCommitSigning(ctxFor(plain), { project: 'p' }), /not a git repository/);
});

test('renderCommitSigning is compact and lists the checks', async (t) => {
  const root = await repo(t);
  await commit(root, 'a');
  const text = renderCommitSigning(await checkCommitSigning(ctxFor(root), { project: 'p' }));
  assert.match(text, /^# commit signing \| 1 commits, 0 signed, 1 unsigned/);
  assert.match(text, /CHECK secret_key/);
});

test('check_commit_signing is a registered tool outside CORE_TOOLS with strict args', async (t) => {
  const root = await repo(t);
  await commit(root, 'a');
  assert.ok(TOOLS.some((x) => x.name === 'check_commit_signing'));
  assert.equal(CORE_TOOLS.has('check_commit_signing'), false);
  const server = createMcpServer({ ...ctxFor(root), cfg: { tools: 'all' } });
  const client = new Client({ name: 'sig-test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  t.after(async () => { await client.close(); await server.close(); });
  const bad = await client.callTool({ name: 'check_commit_signing', arguments: { project: 'p', bogus: 1 } });
  assert.equal(bad.isError, true);
  const tooMany = await client.callTool({ name: 'check_commit_signing', arguments: { project: 'p', limit: 500 } });
  assert.equal(tooMany.isError, true);
  const ok = await client.callTool({ name: 'check_commit_signing', arguments: { project: 'p', format: 'json' } });
  assert.notEqual(ok.isError, true);
  assert.equal(JSON.parse(ok.content[0].text).summary.unsigned, 1);
});
