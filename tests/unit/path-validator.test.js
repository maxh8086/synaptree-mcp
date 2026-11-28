import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runTool } from '../../src/mcp.js';
import { recordLookup, recordPathCheck } from '../../src/guardrails.js';
import { normalizeTargetPath, validateTargetPath } from '../../src/path-validator.js';

function makeCtx(root) {
  const data = {};
  const audit = [];
  const store = {
    get: (key, fallback = {}) => structuredClone(data[key] ?? fallback),
    set: (key, value) => { data[key] = structuredClone(value); },
    update: (key, fn, fallback = {}) => {
      const next = structuredClone(data[key] ?? fallback);
      const out = fn(next);
      data[key] = next;
      return out;
    },
    audit: (event) => audit.push(event),
  };
  if (root) store.set('projects', { 'u/p': { root } });
  return { ctx: { store, audit, db: {}, cfg: {}, tenant: { user_id: 'u' } }, data, audit };
}

test('create rules reject every static class and apply lookup rule after static rules', () => {
  assert.equal(validateTargetPath('notes.md', 'create').code, 'stray_markdown');
  assert.equal(validateTargetPath('script/build.js', 'create').code, 'adhoc_script');
  assert.equal(validateTargetPath('scripts/nested/VERIFY_api.js', 'create').code, 'adhoc_script');
  assert.equal(validateTargetPath('src/helpers/new.js', 'create', { utilDirExists: true }).code, 'parallel_utils');
  assert.equal(validateTargetPath('src/common', 'create', { utilDirExists: true }).allowed, true);
  for (const p of ['src/utils/a.js', 'src/lib/a.js', 'scripts/a.js', 'doc/a.md', 'docs/a.md', 'scripts/README.md']) {
    assert.equal(validateTargetPath(p, 'create').code, 'lookup_required', p);
    assert.equal(validateTargetPath(p, 'create', { hasLookup: true }).allowed, true, p);
  }
  assert.equal(validateTargetPath('script/tests/test_x.js', 'create').code, 'adhoc_script');
});

test('Markdown exceptions are case-insensitive and path normalization handles separators and dot segments', () => {
  for (const p of ['README.md', 'CLAUDE.md', 'AGENTS.md', 'CHANGELOG.md', 'scripts/README.md', '.claude/commands/check.md']) {
    assert.equal(validateTargetPath(p, 'create', { hasLookup: true }).allowed, true, p);
    assert.equal(validateTargetPath(p.toUpperCase(), 'create', { hasLookup: true }).allowed, true, p);
  }
  assert.deepEqual(normalizeTargetPath('docs\\..\\src\\utils\\..\\lib\\file.js'), { path: 'src/lib/file.js', outside: false });
  assert.equal(validateTargetPath('docs\\..\\README.MD', 'create').allowed, true);
  assert.equal(validateTargetPath('../../outside.js', 'create').code, 'outside_root');
  assert.equal(validateTargetPath('C:\\outside.js', 'create').code, 'outside_root');
  assert.equal(validateTargetPath('docs/../outside.md', 'create').code, 'stray_markdown');
  assert.equal(validateTargetPath('../../outside.js', 'modify').code, 'outside_root');
  assert.equal(validateTargetPath('src/any.js', 'modify').allowed, true);
});

test('lookup and check ledgers retain at most 200 newest records', () => {
  const { ctx } = makeCtx();
  for (let i = 0; i < 205; i++) {
    recordLookup(ctx, 'p', `s${i}`, 'search_graph', i + 1);
    recordPathCheck(ctx, 'p', { path: `src/${i}.js`, operation: 'create', session: `s${i}`, allowed: true, code: null, at: i + 1 });
  }
  const state = ctx.store.get('guardrails', {})['u/p'];
  assert.equal(Object.keys(state.lookups).length, 200);
  assert.equal(state.lookups.s0, undefined);
  assert.deepEqual(state.lookups.s204, { tool: 'search_graph', at: 205 });
  assert.equal(state.checks.length, 200);
  assert.equal(state.checks[0].path, 'src/5.js');
  assert.equal(state.checks.at(-1).path, 'src/204.js');
});

test('validate_path records blocked decisions and audits, even without a session id', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-path-'));
  try {
    const { ctx, audit } = makeCtx(root);
    const result = await runTool(ctx, 'validate_path', { project: 'p', path: 'docs/guide.md', operation: 'create' });
    assert.equal(result.code, 'lookup_required');
    const state = ctx.store.get('guardrails', {})['u/p'];
    assert.equal(state.checks.length, 1);
    assert.deepEqual(state.checks[0], { path: 'docs/guide.md', operation: 'create', session: null, allowed: false, code: 'lookup_required', at: state.checks[0].at });
    assert.equal(audit.at(-1).event, 'path_blocked');
    assert.equal(audit.at(-1).code, 'lookup_required');

    await assert.rejects(runTool(ctx, 'validate_path', { project: 'p', path: '../escape.js', operation: 'create' }), (e) => e.status === 400 && e.extra.code === 'outside_root');
    assert.equal(ctx.store.get('guardrails', {})['u/p'].checks.length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('validate_path does not treat inherited lookup names as recorded sessions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-path-'));
  try {
    const { ctx } = makeCtx(root);
    for (const session_id of ['constructor', 'toString', '__proto__']) {
      const result = await runTool(ctx, 'validate_path', { project: 'p', path: 'docs/guide.md', operation: 'create', session_id });
      assert.equal(result.code, 'lookup_required', session_id);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('validate_path and get_repo_contracts bound path and session inputs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-path-'));
  try {
    const { ctx } = makeCtx(root);
    await assert.rejects(runTool(ctx, 'validate_path', { project: 'p', path: 'x'.repeat(1001), operation: 'modify' }));
    await assert.rejects(runTool(ctx, 'validate_path', { project: 'p', path: 'src/a.js', operation: 'modify', session_id: 's'.repeat(201) }));
    await assert.rejects(runTool(ctx, 'get_repo_contracts', { project: 'p', session_id: 's'.repeat(201) }));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('validate_path honors recorded lookups, works in complete, and reports unavailable workspace', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'syn-path-'));
  fs.mkdirSync(path.join(root, 'src', 'utils'), { recursive: true });
  try {
    const { ctx, audit } = makeCtx(root);
    recordLookup(ctx, 'p', 's1', 'search_code');
    const allowed = await runTool(ctx, 'validate_path', { project: 'p', path: 'src/utils/new.js', operation: 'create', session_id: 's1' });
    assert.equal(allowed.allowed, true);
    assert.equal(audit.at(-1).event, 'path_allowed');
    ctx.store.update('guardrails', (all) => { all['u/p'].phase = 'complete'; return all; });
    assert.equal((await runTool(ctx, 'validate_path', { project: 'p', path: 'src/utils/another.js', operation: 'create', session_id: 's1' })).allowed, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  const { ctx } = makeCtx();
  await assert.rejects(runTool(ctx, 'validate_path', { project: 'p', path: 'src/a.js', operation: 'create' }), (e) => e.status === 409 && e.extra.code === 'workspace_unavailable');
});
