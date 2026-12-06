import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { handleHook } from '../../scripts/guard-hook.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function event(root, rel, extra = {}) {
  return {
    hook_event_name: 'PreToolUse', tool_name: 'Write', session_id: 's1',
    tool_input: { file_path: path.join(root, rel) }, ...extra,
  };
}

function fakeRunner({ response = { v: 1, allowed: true, code: null, message: 'Path is allowed.' }, fail = null, commonDir = null } = {}) {
  const calls = [];
  const runner = (command, args, options) => {
    calls.push({ command, args, options });
    if (fail) return fail(command, args, options);
    if (command === 'git' && args[1] === '--show-toplevel') return { status: 0, stdout: `${options.cwd}\n` };
    if (command === 'git' && args[1] === '--path-format=absolute') return { status: 0, stdout: `${commonDir ?? path.join(options.cwd, '.git')}\n` };
    if (command === 'docker' && args[0] === 'compose') return { status: 0, stdout: 'container-id\n' };
    if (command === 'docker' && args[0] === 'exec') return { status: 0, stdout: `${JSON.stringify(response)}\n` };
    if (command === 'node') return { status: 0, stdout: `${JSON.stringify(response)}\n` };
    return { status: 1, stdout: '', stderr: 'unexpected command' };
  };
  return { runner, calls };
}

test('guard hook uses docker and local transports without fallback', () => {
  const root = path.join(os.tmpdir(), 'synaptree-hook-transport');
  const { runner: dockerRunner, calls: dockerCalls } = fakeRunner();
  const docker = handleHook(event(root, 'src/utils/new.js'), {
    cwd: root, env: {}, runner: dockerRunner, resolveContainer: (_file, options) => {
      const ps = options.run('docker', ['compose', 'ps', '-q', 'synaptree'], {});
      assert.equal(ps.status, 0);
      assert.equal(dockerCalls.at(-1).options.timeout, 3_000);
      return 'container-id';
    },
  });
  assert.deepEqual(docker, { code: 0 });
  assert.ok(dockerCalls.some((call) => call.command === 'docker' && call.args.includes('container-id')));
  assert.ok(dockerCalls.filter((call) => call.command === 'docker').every((call) => call.options.timeout <= 5_000));

  const { runner: localRunner, calls: localCalls } = fakeRunner();
  const local = handleHook(event(root, 'src/utils/new.js'), {
    cwd: root, env: { SYNAPTREE_GUARD_TRANSPORT: 'local' }, runner: localRunner,
  });
  assert.deepEqual(local, { code: 0 });
  assert.ok(localCalls.some((call) => call.command === 'node' && call.args[0].endsWith(`${path.sep}src${path.sep}cli.js`) && call.args[1] === 'guard'));
  assert.equal(localCalls.some((call) => call.command === 'docker'), false);
});

test('unreachable transports keep static rules and block lookup locations', () => {
  const root = path.join(os.tmpdir(), 'synaptree-hook-offline');
  const failures = [
    { resolver: () => { throw new Error('no container'); } },
    { runner: () => { throw new Error('spawn failed'); } },
    { runner: () => ({ error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }) },
    { runner: () => ({ status: 2, stdout: 'usage: synaptree-mcp [serve | --stdio]' }) },
    { runner: () => ({ status: 0, stdout: 'not json' }) },
    { runner: () => ({ status: 0, stdout: '{"v":2,"allowed":true}' }) },
  ];
  for (const [index, failure] of failures.entries()) {
    const baseRunner = fakeRunner().runner;
    const runner = (command, args, options) => {
      if (command === 'git') return baseRunner(command, args, options);
      return failure.runner ? failure.runner(command, args, options) : { status: 0, stdout: '' };
    };
    const common = { cwd: root, env: index === 0 ? {} : { SYNAPTREE_GUARD_TRANSPORT: 'local' }, runner, resolveContainer: failure.resolver ?? (() => 'ctr') };
    assert.deepEqual(handleHook(event(root, 'new.js'), common), { code: 0 });
    const blocked = handleHook(event(root, 'src/utils/new.js'), common);
    assert.equal(blocked.code, 2, `unreachable case ${index}`);
  assert.match(blocked.stderr, /^store_unreachable:/);
  }
  const stray = handleHook(event(root, 'notes.md'), { cwd: root, env: { SYNAPTREE_GUARD_TRANSPORT: 'local' } });
  assert.equal(stray.code, 2);
  assert.match(stray.stderr, /Markdown/);
});

test('static violations are checked by the store before host fallback', () => {
  const root = path.join(os.tmpdir(), 'synaptree-hook-static-check');
  const response = { v: 1, allowed: false, code: 'store_rule', message: 'Blocked by the store.' };
  const reachable = fakeRunner({ response });
  const storedBlock = handleHook(event(root, 'notes.md'), {
    cwd: root, env: { SYNAPTREE_GUARD_TRANSPORT: 'local' }, runner: reachable.runner,
  });
  assert.deepEqual(storedBlock, { code: 2, stderr: 'Blocked by the store.' });
  const child = reachable.calls.find((call) => call.command === 'node');
  assert.ok(child, 'static violation should still call the guard child');
  assert.equal(JSON.parse(child.options.input).op, 'check');

  const unreachable = fakeRunner();
  const hostBlock = handleHook(event(root, 'notes.md'), {
    cwd: root, env: { SYNAPTREE_GUARD_TRANSPORT: 'local' },
    runner: (command, args, options) => command === 'node'
      ? { status: 1, stdout: '', stderr: 'store unavailable' }
      : unreachable.runner(command, args, options),
  });
  assert.equal(hostBlock.code, 2);
  assert.match(hostBlock.stderr, /Markdown/);
  assert.ok(unreachable.calls.length >= 2, 'identity git calls should still be made');
});

test('hook keeps lookup session and project identity boundaries', () => {
  const root = path.join(os.tmpdir(), 'synaptree-main-project');
  const { runner, calls } = fakeRunner({ response: { v: 1, ok: true }, commonDir: path.join(root, '.git') });
  const result = handleHook({ hook_event_name: 'PostToolUse', tool_name: 'mcp__plugin_synaptree_synaptree__locate', session_id: 'session-a', tool_input: { project: 'synaptree-main-project' } }, {
    cwd: path.join(root, 'worktree'), env: { SYNAPTREE_GUARD_TRANSPORT: 'local' }, runner,
  });
  assert.deepEqual(result, { code: 0 });
  const child = calls.find((call) => call.command === 'node');
  assert.equal(JSON.parse(child.options.input).project, 'synaptree-main-project');
  assert.equal(JSON.parse(child.options.input).session, 'session-a');

  const mismatch = fakeRunner({ response: { v: 1, ok: true }, commonDir: path.join(root, '.git') });
  handleHook({ hook_event_name: 'PostToolUse', tool_name: 'mcp__plugin_synaptree_synaptree__search_code', session_id: 's2', tool_input: { project: 'other' } }, {
    cwd: root, env: { SYNAPTREE_GUARD_TRANSPORT: 'local' }, runner: mismatch.runner,
  });
  assert.equal(mismatch.calls.some((call) => call.command === 'node'), false);
});

test('existing targets and paths outside the project do not contact the guard', () => {
  const root = path.join(os.tmpdir(), 'synaptree-hook-boundary');
  const { runner, calls } = fakeRunner();
  const common = { cwd: root, env: { SYNAPTREE_GUARD_TRANSPORT: 'local' }, runner, existsSync: (p) => p === path.join(root, 'already.js') };
  assert.deepEqual(handleHook(event(root, 'already.js'), common), { code: 0 });
  assert.deepEqual(handleHook(event(root, '..' + path.sep + 'elsewhere.js'), { ...common, existsSync: () => false }), { code: 0 });
  assert.equal(calls.some((call) => call.command === 'node'), false);
});

test('guard CLI persists checks/lookups in the configured temporary store', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synaptree-guard-cli-'));
  try {
    const isolated = path.join(dir, 'project');
    fs.mkdirSync(path.join(isolated, 'src'), { recursive: true });
    for (const name of ['cli.js', 'config.js', 'store.js', 'guardrails.js', 'path-validator.js']) {
      fs.copyFileSync(path.join(repo, 'src', name), path.join(isolated, 'src', name));
    }
    fs.writeFileSync(path.join(isolated, 'package.json'), '{"type":"module"}');
    const env = { ...process.env, SYNAPTREE_DATA_DIR: path.join(dir, 'data'), SYNAPTREE_USER_ID: 'test-user' };
    const invoke = (input) => spawnSync(process.execPath, ['src/cli.js', 'guard'], { cwd: isolated, env, input: JSON.stringify(input), encoding: 'utf8', timeout: 5_000 });
    const lookup = invoke({ op: 'lookup', project: 'p', session: 'lookup-session', tool: 'search_graph' });
    assert.equal(lookup.status, 0);
    assert.deepEqual(JSON.parse(lookup.stdout), { v: 1, ok: true });
    const denied = invoke({ op: 'check', project: 'p', session: 'different-session', path: 'src/utils/new.js', operation: 'create', utilDirExists: true });
    assert.equal(denied.status, 0);
    assert.equal(JSON.parse(denied.stdout).code, 'lookup_required');
    const allowed = invoke({ op: 'check', project: 'p', session: 'lookup-session', path: 'src/utils/new.js', operation: 'create', utilDirExists: true });
    assert.equal(JSON.parse(allowed.stdout).allowed, true);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'store.json'), 'utf8')).guardrails['test-user/p'];
    assert.equal(state.lookups['lookup-session'].tool, 'search_graph');
    assert.equal(state.checks.length, 2);
    assert.equal(fs.readFileSync(path.join(dir, 'data', 'audit.log'), 'utf8').trim().split(/\r?\n/).length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hooks configuration has the approved matchers and exec form', () => {
  const config = JSON.parse(fs.readFileSync(path.join(repo, 'hooks/hooks.json'), 'utf8'));
  const pre = config.hooks.PreToolUse[0];
  const post = config.hooks.PostToolUse[0];
  for (const hook of [pre, post]) {
    assert.equal(hook.hooks[0].type, 'command');
    assert.equal(hook.hooks[0].command, 'node');
    assert.deepEqual(hook.hooks[0].args, ['${CLAUDE_PLUGIN_ROOT}/scripts/guard-hook.mjs']);
    assert.equal(hook.hooks[0].timeout, 15);
  }
  assert.equal(pre.matcher, 'Write|Edit');
  assert.equal(post.matcher, 'mcp__.*synaptree.*__(search_graph|search_code|get_repo_contracts|locate)$');
  assert.equal(new RegExp(post.matcher).test('mcp__synaptree__locate_more'), false);
});

test('antigravity PreToolUse and PostToolUse payloads are normalized and formatted as JSON', () => {
  const root = path.join(os.tmpdir(), 'synaptree-hook-agy');
  const { runner, calls } = fakeRunner();
  const allowed = handleHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-1',
    cwd: root,
    toolCall: { id: 't1', name: 'write_file', args: { Path: path.join(root, 'src/utils/new.js') } },
  }, { env: { SYNAPTREE_GUARD_TRANSPORT: 'local' }, runner });
  assert.deepEqual(allowed, { code: 0 });

  const lookup = handleHook({
    hookEventName: 'PostToolUse',
    conversationId: 'conv-1',
    cwd: root,
    toolCall: { id: 't2', name: 'mcp_synaptree_locate', args: { project: path.basename(root) } },
  }, { env: { SYNAPTREE_GUARD_TRANSPORT: 'local' }, runner });
  assert.deepEqual(lookup, { code: 0 });
  const lookupCall = calls.filter((c) => c.command === 'node').at(-1);
  assert.equal(JSON.parse(lookupCall.options.input).op, 'lookup');
  assert.equal(JSON.parse(lookupCall.options.input).session, 'conv-1');

  const deniedProc = spawnSync(process.execPath, [path.join(repo, 'scripts/guard-hook.mjs')], {
    cwd: repo,
    env: { ...process.env, SYNAPTREE_GUARD_TRANSPORT: 'local' },
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-1',
      cwd: root,
      toolCall: { id: 't3', name: 'write_file', args: { Path: path.join(root, 'notes.md') } },
    }),
    encoding: 'utf8',
    timeout: 5_000,
  });
  assert.equal(deniedProc.status, 0);
  const parsedOut = JSON.parse(deniedProc.stdout);
  assert.equal(parsedOut.decision, 'deny');
  assert.match(parsedOut.reason, /Markdown/);
});
