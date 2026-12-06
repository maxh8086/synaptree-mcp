#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateTargetPath } from '../src/path-validator.js';
import { resolveContainer } from '../src/launcher.js';

const HOOK_DEADLINE_MS = 12_000;
const STORE_TIMEOUT_MS = 5_000;
const DOCKER_PS_TIMEOUT_MS = 3_000;
const LOOKUP_TOOLS = /^(?:mcp__.*synaptree.*__|mcp_.*synaptree.*_)(search_graph|search_code|get_repo_contracts|locate)$/;
const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function run(command, args, options, runner) {
  const result = runner(command, args, options);
  if (result.error) throw result.error;
  return result;
}

function identity(cwd, env, runner) {
  let root = cwd;
  let commonDir;
  try {
    const top = run('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', timeout: 1_000 }, runner);
    if (top.status === 0 && top.stdout.trim()) root = path.resolve(top.stdout.trim());
  } catch { /* Non-git workspace: use cwd. */ }
  try {
    const common = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8', timeout: 1_000 }, runner);
    if (common.status === 0 && common.stdout.trim()) commonDir = path.resolve(root, common.stdout.trim());
  } catch { /* Older Git or non-git workspace. */ }
  const project = env.SYNAPTREE_PROJECT || (commonDir ? path.basename(path.dirname(commonDir)) : path.basename(root));
  return { root, project };
}

function lookupLocation(relPath) {
  return validateTargetPath(relPath, 'create', { hasLookup: false }).code === 'lookup_required';
}

function validResponse(stdout, op) {
  try {
    const value = JSON.parse(String(stdout).trim());
    if (value?.v !== 1) return null;
    if (op === 'lookup') return value.ok === true ? value : null;
    if (typeof value.allowed !== 'boolean' || !(value.code === null || typeof value.code === 'string') || typeof value.message !== 'string') return null;
    return value;
  } catch { return null; }
}

function guardRequest(request, { root, env, runner, resolver, started }) {
  const transport = env.SYNAPTREE_GUARD_TRANSPORT || 'docker';
  if (transport !== 'docker' && transport !== 'local') throw new Error('SYNAPTREE_GUARD_TRANSPORT must be docker or local');
  if (Date.now() - started >= HOOK_DEADLINE_MS) throw new Error('guard hook deadline exceeded');
  let command = 'node';
  let args = [path.join(SERVER_ROOT, 'src', 'cli.js'), 'guard'];
  let commandCwd = SERVER_ROOT;
  if (transport === 'docker') {
    const composeFile = env.SYNAPTREE_COMPOSE_FILE || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'docker-compose.yml');
    const container = resolver(composeFile, {
      env,
      run: (cmd, argv, options = {}) => {
        const result = run(cmd, argv, { ...options, timeout: DOCKER_PS_TIMEOUT_MS }, runner);
        if (result.status !== 0) throw new Error('docker compose ps failed');
        return result;
      },
    });
    command = 'docker';
    args = ['exec', '-i', container, 'node', 'src/cli.js', 'guard'];
    commandCwd = root;
  }
  if (Date.now() - started >= HOOK_DEADLINE_MS) throw new Error('guard hook deadline exceeded');
  const result = run(command, args, { cwd: commandCwd, input: JSON.stringify(request), encoding: 'utf8', timeout: STORE_TIMEOUT_MS }, runner);
  return validResponse(result.stdout, request.op);
}

function normalizeEvent(event) {
  if (!event || typeof event !== 'object') return { format: 'claude', eventName: '', toolName: '', toolInput: {}, sessionId: '', cwd: undefined };
  if (typeof event.hookEventName === 'string' || (event.toolCall && typeof event.toolCall === 'object')) {
    return {
      format: 'antigravity',
      eventName: event.hookEventName ?? '',
      toolName: event.toolCall?.name ?? '',
      toolInput: event.toolCall?.args ?? {},
      sessionId: event.conversationId ?? '',
      cwd: typeof event.cwd === 'string' && event.cwd ? event.cwd : undefined,
    };
  }
  return {
    format: 'claude',
    eventName: event.hook_event_name ?? '',
    toolName: event.tool_name ?? '',
    toolInput: event.tool_input ?? {},
    sessionId: event.session_id ?? '',
    cwd: undefined,
  };
}

export function handleHook(event, options = {}) {
  const norm = normalizeEvent(event);
  const env = options.env ?? process.env;
  const cwd = path.resolve(options.cwd ?? norm.cwd ?? process.cwd());
  const runner = options.runner ?? spawnSync;
  const resolver = options.resolveContainer ?? resolveContainer;
  const exists = options.existsSync ?? fs.existsSync;
  const stat = options.statSync ?? fs.statSync;
  const started = Date.now();
  const isWriteTool = /^(Write|Edit|write_file|edit_file)$/.test(norm.toolName);
  try {
    const { root, project } = identity(cwd, env, runner);
    if (norm.eventName === 'PreToolUse' && isWriteTool) {
      const target = norm.toolInput?.file_path ?? norm.toolInput?.Path;
      if (typeof target !== 'string' || !target) return { code: 0 };
      const absoluteTarget = path.resolve(cwd, target);
      if (exists(absoluteTarget)) return { code: 0 };
      const rel = path.relative(root, absoluteTarget);
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return { code: 0 };
      const relPath = rel.split(path.sep).join('/');
      let utilDirExists = false;
      for (const name of ['utils', 'lib']) {
        try { if (stat(path.join(root, 'src', name)).isDirectory()) utilDirExists = true; } catch { /* absent */ }
      }
      const staticResult = validateTargetPath(relPath, 'create', { utilDirExists, hasLookup: true });
      let answer;
      try {
        answer = guardRequest({ op: 'check', project, session: norm.sessionId, path: relPath, operation: 'create', utilDirExists }, { root, env, runner, resolver, started });
      } catch { /* The host still applies static rules when the store is unavailable. */ }
      if (answer && typeof answer.allowed === 'boolean') {
        return answer.allowed
          ? { code: 0 }
          : { code: 2, stderr: answer.message || answer.code || 'Path blocked by guardrails.' };
      }
      if (!staticResult.allowed) return { code: 2, stderr: staticResult.message };
      if (lookupLocation(relPath)) return { code: 2, stderr: `store_unreachable: ${validateTargetPath(relPath, 'create', { utilDirExists, hasLookup: false }).message}` };
      return { code: 0 };
    }
    if (norm.eventName === 'PostToolUse' && LOOKUP_TOOLS.test(norm.toolName)) {
      const toolProject = norm.toolInput?.project;
      if (!norm.sessionId || toolProject !== project) return { code: 0 };
      guardRequest({ op: 'lookup', project, session: norm.sessionId, tool: norm.toolName }, { root, env, runner, resolver, started });
      return { code: 0 };
    }
  } catch (error) {
    if (norm.eventName === 'PreToolUse' && isWriteTool) {
      return { code: 2, stderr: error.message || 'Guard hook failed.' };
    }
  }
  return { code: 0 };
}

async function main() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  let parsed;
  try { parsed = JSON.parse(input); } catch { parsed = null; }
  const norm = normalizeEvent(parsed);
  const outcome = parsed ? handleHook(parsed) : { code: 0 };
  if (norm.format === 'antigravity') {
    if (norm.eventName === 'PreToolUse') {
      const payload = outcome.code === 2
        ? { decision: 'deny', reason: outcome.stderr || 'Blocked by Synaptree guardrails.' }
        : { decision: 'allow' };
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    } else {
      process.stdout.write('{}\n');
    }
    return;
  }
  if (outcome.code === 2) {
    process.stderr.write(`${outcome.stderr || 'Blocked by Synaptree guardrails.'}\n`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) await main();
