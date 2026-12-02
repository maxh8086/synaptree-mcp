import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { checkOverlap } from '../../src/check-overlap.js';
import * as C from '../../src/compact.js';
import { gitRaw } from '../../src/git.js';
import { symbolLanguage, symbolsOf } from '../../src/symbol-diff.js';
import { TOOLS } from '../../src/mcp.js';

const exec = promisify(execFile);
const SCOPE = 'textual, file and symbol evidence; not semantic, build or test';

async function git(root, args) {
  const { stdout } = await exec('git', ['-C', root, '-c', 'commit.gpgsign=false', ...args]);
  return stdout.trim();
}

async function writeFiles(root, files) {
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  }
}

// Temp repo on branch main with one base commit. branch(name, from, edits) commits edits on a new branch.
async function repo(t, files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'overlap-symbols-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await exec('git', ['init', '-q', '-b', 'main', root]);
  await git(root, ['config', 'user.email', 'test@example.invalid']);
  await git(root, ['config', 'user.name', 'Test']);
  await git(root, ['config', 'core.autocrlf', 'false']);
  await writeFiles(root, files);
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-qm', 'base']);
  const branch = async (name, from, edits) => {
    await git(root, ['checkout', '-q', '-B', name, from]);
    await writeFiles(root, edits);
    await git(root, ['add', '-A']);
    await git(root, ['commit', '-qm', name]);
  };
  return { root, branch };
}

function ctxFor(root) {
  return {
    tenant: { user_id: 'u' }, cfg: {},
    store: {
      get: (k, d) => (k === 'projects' ? { 'u/p': { root } } : d),
      update: () => {},
    },
    db: { run: async () => [], readManifests: async () => [] },
  };
}

function recordingGit(seen, override = () => null) {
  return async (root, args, opts = {}) => {
    seen.calls.push(args);
    if (opts.env?.GIT_OBJECT_DIRECTORY) seen.tempDirs.push(opts.env.GIT_OBJECT_DIRECTORY);
    const forced = await override(args, opts);
    if (forced) return forced;
    return gitRaw(root, args, opts);
  };
}

async function snapshot(root) {
  const run = (args) => exec('git', ['-C', root, '--no-optional-locks', ...args]).then((r) => r.stdout);
  const gitDir = (await run(['rev-parse', '--absolute-git-dir'])).trim();
  return {
    status: await run(['status', '--porcelain']),
    count: await run(['count-objects', '-v']),
    refs: await run(['for-each-ref', '--format=%(refname) %(objectname)']),
    index: (await fs.readFile(path.join(gitDir, 'index'))).toString('hex'),
  };
}

const sym = (file, symbol, a, b) => ({ file, symbol, a, b });
const replaceOnce = (text, from, to) => {
  assert.ok(text.includes(from), `fixture text missing: ${from}`);
  return text.replace(from, to);
};

// ---- language allowlist and parse status (unit) -------------------------------------------------

test('the allowlist covers JavaScript, TypeScript, TSX, Python and Dart only', () => {
  assert.equal(symbolLanguage('src/a.js'), 'javascript');
  assert.equal(symbolLanguage('src/a.mjs'), 'javascript');
  assert.equal(symbolLanguage('src/a.ts'), 'typescript');
  assert.equal(symbolLanguage('src/a.tsx'), 'tsx');
  assert.equal(symbolLanguage('src/a.py'), 'python');
  assert.equal(symbolLanguage('lib/a.dart'), 'dart');
  assert.equal(symbolLanguage('src/a.go'), null);
  assert.equal(symbolLanguage('docs.txt'), null);
  assert.equal(symbolLanguage('README.md'), null);
});

test('symbolsOf names symbols by parent path, without constants, and returns own text', async () => {
  const text = 'export const K = 1;\n\nexport class Cart {\n  add(item) {\n    return item;\n  }\n}\n';
  const out = await symbolsOf('src/cart.js', text);
  assert.equal(out.status, 'ok');
  assert.deepEqual(out.symbols.map((s) => s.key).sort(), ['Cart', 'Cart.add']);
  const cart = out.symbols.find((s) => s.key === 'Cart');
  assert.equal(cart.text, 'export class Cart {\n}');
});

test('a null extraction, a tree with an error node and a thrown parse are parse_failed, never an empty map', async () => {
  assert.equal((await symbolsOf('src/x.js', 'export const K = 1;\n', { parse: async () => null })).status, 'parse_failed');
  assert.equal((await symbolsOf('src/x.js', 'export const K = 1;\n', { parse: async () => { throw new Error('boom'); } })).status, 'parse_failed');
  assert.equal((await symbolsOf('src/x.js', 'export function (\n')).status, 'parse_failed');
});

// ---- rule, identity and own text, through check_overlap ----------------------------------------

const CALC = 'export function total(items) {\n  return items.length;\n}\n';

test('the same function edited on different lines by both sides: medium, one symbol finding', async (t) => {
  const { root, branch } = await repo(t, { 'src/calc.js': CALC, 'docs.txt': 'doc\n' });
  await branch('sym-a', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'const n = items.length;\n  return n;') });
  await branch('sym-b', 'main', { 'src/calc.js': `// sums items\n${CALC}` });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['sym-a', 'sym-b'] });
  const p = out.pairs[0];
  assert.deepEqual(p.shared_symbols, [sym('src/calc.js', 'total', 'modified', 'modified')]);
  assert.equal(p.shared_symbols_truncated, false);
  assert.deepEqual(p.symbols_not_compared, []);
  assert.equal(p.level, 'symbol_both_changed');
  assert.equal(p.risk, 'medium');
  assert.equal(p.risk_reason, 'symbol_both_changed');
  const item = out.items.find((i) => i.rule === 'symbol_both_changed');
  assert.equal(item.severity, 'WARNING');
  assert.equal(item.where, 'src/calc.js');
  assert.equal(item.message, 'both branches changed total (modified / modified)');
  assert.deepEqual(item.refs, ['sym-a', 'sym-b']);
});

test('two methods of one class, each edited by one side only: no symbol finding, low risk', async (t) => {
  const cart = 'export class Cart {\n  add(item) {\n    this.items.push(item);\n  }\n\n  remove(item) {\n    this.items.pop(item);\n  }\n}\n';
  const { root, branch } = await repo(t, { 'src/cart.js': cart });
  await branch('m-a', 'main', { 'src/cart.js': replaceOnce(cart, 'this.items.push(item);', 'this.items.push(item, 1);') });
  await branch('m-b', 'main', { 'src/cart.js': replaceOnce(cart, 'this.items.pop(item);', 'this.items.pop(item, 2);') });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['m-a', 'm-b'] });
  assert.deepEqual(out.pairs[0].shared_symbols, []);
  assert.deepEqual(out.pairs[0].symbols_not_compared, []);
  assert.equal(out.pairs[0].risk, 'low');
  assert.equal(out.pairs[0].level, 'shared_file');
});

test('identical edits on both sides are not a finding', async (t) => {
  const { root, branch } = await repo(t, { 'src/calc.js': CALC });
  await branch('same-a', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'return 42;') });
  await branch('same-b', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'return 42;') });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['same-a', 'same-b'] });
  assert.deepEqual(out.pairs[0].shared_symbols, []);
});

test('a CRLF-only change on one side and an edit on the other is not a symbol change', async (t) => {
  const base = 'export function total(items) {\n  return items.length;\n}\n\nexport function other() {\n  return 1;\n}\n';
  const { root, branch } = await repo(t, { 'src/tool.js': base });
  await branch('crlf-a', 'main', { 'src/tool.js': base.replace(/\n/g, '\r\n') });
  await branch('crlf-b', 'main', { 'src/tool.js': replaceOnce(base, 'return 1;', 'return 2;') });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['crlf-a', 'crlf-b'] });
  assert.deepEqual(out.pairs[0].shared_symbols, []);
  assert.deepEqual(out.pairs[0].symbols_not_compared, []);
});

test('one side removes a function the other side modifies: removed / modified', async (t) => {
  const { root, branch } = await repo(t, { 'src/tool.js': CALC });
  await branch('rm-a', 'main', { 'src/tool.js': 'export const NOTHING = 1;\n' });
  await branch('rm-b', 'main', { 'src/tool.js': replaceOnce(CALC, 'return items.length;', 'return items.length + 1;') });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['rm-a', 'rm-b'] });
  assert.deepEqual(out.pairs[0].shared_symbols, [sym('src/tool.js', 'total', 'removed', 'modified')]);
});

test('both sides add the same name: added / added, and identical additions are not a finding', async (t) => {
  const base = 'export const K = 1;\n';
  const { root, branch } = await repo(t, { 'src/base.js': base });
  await branch('add-a', 'main', { 'src/base.js': base + '\nexport function fresh() {\n  return 1;\n}\n' });
  await branch('add-b', 'main', { 'src/base.js': base + '\nexport function fresh() {\n  return 2;\n}\n' });
  await branch('add-c', 'main', { 'src/base.js': base + '\nexport function fresh() {\n  return 1;\n}\n' });
  const diff = await checkOverlap(ctxFor(root), { project: 'p', refs: ['add-a', 'add-b'] });
  assert.deepEqual(diff.pairs[0].shared_symbols, [sym('src/base.js', 'fresh', 'added', 'added')]);
  const same = await checkOverlap(ctxFor(root), { project: 'p', refs: ['add-a', 'add-c'] });
  assert.deepEqual(same.pairs[0].shared_symbols, []);
});

test('duplicate names are compared in order of appearance and reported with a #n suffix', async (t) => {
  const py = 'def helper(x):\n    return x\n\n\ndef helper(x):\n    return x + 1\n';
  const { root, branch } = await repo(t, { 'src/helpers.py': py });
  await branch('dup-first', 'main', { 'src/helpers.py': replaceOnce(py, 'return x\n', 'return x * 2\n') });
  await branch('dup-second', 'main', { 'src/helpers.py': replaceOnce(py, 'return x + 1', 'return x + 5') });
  await branch('dup-first-2', 'main', { 'src/helpers.py': replaceOnce(py, 'return x\n', 'return x * 3\n') });
  const apart = await checkOverlap(ctxFor(root), { project: 'p', refs: ['dup-first', 'dup-second'] });
  assert.deepEqual(apart.pairs[0].shared_symbols, []);
  const same = await checkOverlap(ctxFor(root), { project: 'p', refs: ['dup-first', 'dup-first-2'] });
  assert.deepEqual(same.pairs[0].shared_symbols, [sym('src/helpers.py', 'helper #1', 'modified', 'modified')]);
});

test('more than 100 shared symbols are capped per pair with shared_symbols_truncated', async (t) => {
  const many = (suffix) => Array.from({ length: 101 }, (_, i) => `export function f${i}() {\n  return ${i + suffix};\n}\n`).join('');
  const { root, branch } = await repo(t, { 'src/many.js': many(0) });
  await branch('cap-a', 'main', { 'src/many.js': many(1000) });
  await branch('cap-b', 'main', { 'src/many.js': many(2000) });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['cap-a', 'cap-b'], max_findings: 100 });
  assert.equal(out.pairs[0].shared_symbols.length, 100);
  assert.equal(out.pairs[0].shared_symbols_truncated, true);
});

test('code outside symbols is not compared, and a note says so when symbols were analysed', async (t) => {
  const { root, branch } = await repo(t, { 'src/calc.js': CALC });
  await branch('note-a', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'return 1;') });
  await branch('note-b', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'return 2;') });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['note-a', 'note-b'] });
  assert.ok(out.notes.some((n) => /code outside symbols .* is not compared/.test(n)), out.notes.join('\n'));
});

// ---- two-added-methods and decorator/annotation cases, per language ------------------------------

const ADD_CASES = [
  { name: 'JavaScript', file: 'src/cart.js', base: 'export class Cart {\n  add(item) {\n    this.items.push(item);\n  }\n}\n',
    anchor: '  add(item) {', insertA: '  clear() {\n    this.items = [];\n  }\n\n', insertB: '  sort() {\n    this.items.sort();\n  }\n\n' },
  { name: 'TypeScript', file: 'src/cart.ts', base: 'export class Cart {\n  add(item: string): void {\n    this.items.push(item);\n  }\n}\n',
    anchor: '  add(item: string): void {', insertA: '  clear(): void {\n    this.items = [];\n  }\n\n', insertB: '  sort(): void {\n    this.items.sort();\n  }\n\n' },
  { name: 'Python', file: 'src/cart.py', base: 'class Cart:\n    def add(self, item):\n        self.items.append(item)\n',
    anchor: '    def add(self, item):', insertA: '    def clear(self):\n        self.items = []\n\n', insertB: '    def sort(self):\n        self.items.sort()\n\n' },
  { name: 'Dart', file: 'lib/cart.dart', base: 'class Cart {\n  void add(String item) {\n    items.add(item);\n  }\n}\n',
    anchor: '  void add(String item) {', insertA: '  void clear() {\n    items.clear();\n  }\n\n', insertB: '  void sort() {\n    items.sort();\n  }\n\n' },
];

for (const c of ADD_CASES) {
  test(`${c.name}: two methods added to one class do not collide`, async (t) => {
    const { root, branch } = await repo(t, { [c.file]: c.base });
    await branch('add-a', 'main', { [c.file]: replaceOnce(c.base, c.anchor, c.insertA + c.anchor) });
    await branch('add-b', 'main', { [c.file]: replaceOnce(c.base, c.anchor, c.insertB + c.anchor) });
    const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['add-a', 'add-b'] });
    assert.deepEqual(out.pairs[0].shared_symbols, []);
    assert.deepEqual(out.pairs[0].symbols_not_compared, []);
  });
}

const DECORATOR_CASES = [
  { name: 'TypeScript decorator', file: 'src/users.ts',
    base: 'export class Users {\n  @Get()\n  list() {\n    return [];\n  }\n}\n',
    a: ['@Get()', '@Post()'], b: ['return [];', 'return [1];'], symbol: 'Users.list' },
  { name: 'Python decorator', file: 'src/compute.py',
    base: 'import functools\n\n\n@functools.lru_cache\ndef compute(n):\n    return n * 2\n',
    a: ['@functools.lru_cache', '@functools.cache'], b: ['return n * 2', 'return n * 3'], symbol: 'compute' },
  { name: 'Dart annotation', file: 'lib/greeter.dart',
    base: "class Greeter {\n  @override\n  String greet() {\n    return 'hi';\n  }\n}\n",
    a: ['@override', '@deprecated'], b: ["'hi'", "'hello'"], symbol: 'Greeter.greet' },
  { name: 'JavaScript leading comment (JavaScript has no decorator syntax here)', file: 'src/cart.js',
    base: 'export class Cart {\n  /** Adds an item. */\n  add(item) {\n    this.items.push(item);\n  }\n}\n',
    a: ['Adds an item.', 'Appends an item.'], b: ['this.items.push(item);', 'this.items.push(item, 1);'], symbol: 'Cart.add' },
];

for (const c of DECORATOR_CASES) {
  test(`${c.name} belongs to the child: an edit to it collides with an edit to the body`, async (t) => {
    const { root, branch } = await repo(t, { [c.file]: c.base });
    await branch('dec-a', 'main', { [c.file]: replaceOnce(c.base, c.a[0], c.a[1]) });
    await branch('dec-b', 'main', { [c.file]: replaceOnce(c.base, c.b[0], c.b[1]) });
    const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['dec-a', 'dec-b'] });
    assert.deepEqual(out.pairs[0].shared_symbols, [sym(c.file, c.symbol, 'modified', 'modified')]);
  });
}

test('TSX: a function edited on both sides is a finding', async (t) => {
  const base = 'export function Label(props: { text: string }) {\n  return <span>{props.text}</span>;\n}\n';
  const { root, branch } = await repo(t, { 'src/label.tsx': base });
  await branch('tsx-a', 'main', { 'src/label.tsx': replaceOnce(base, '<span>{props.text}</span>', '<em>{props.text}</em>') });
  await branch('tsx-b', 'main', { 'src/label.tsx': `// label\n${base}` });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['tsx-a', 'tsx-b'] });
  assert.deepEqual(out.pairs[0].shared_symbols, [sym('src/label.tsx', 'Label', 'modified', 'modified')]);
});

test('Dart: a function edited on both sides is a finding', async (t) => {
  const base = 'int total(List<int> items) {\n  return items.length;\n}\n';
  const { root, branch } = await repo(t, { 'lib/total.dart': base });
  await branch('dart-a', 'main', { 'lib/total.dart': replaceOnce(base, 'return items.length;', 'return items.length + 1;') });
  await branch('dart-b', 'main', { 'lib/total.dart': replaceOnce(base, 'return items.length;', 'return items.length + 2;') });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['dart-a', 'dart-b'] });
  assert.deepEqual(out.pairs[0].shared_symbols, [sym('lib/total.dart', 'total', 'modified', 'modified')]);
});

// ---- unsupported, unreadable and unparsable files --------------------------------------------------

test('an unsupported shared file is listed as symbols_not_compared and does not change risk', async (t) => {
  const { root, branch } = await repo(t, { 'src/calc.js': CALC, 'docs.txt': 'doc\n' });
  await branch('u-a', 'main', { 'docs.txt': 'doc same\n', 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'return 1;') });
  await branch('u-b', 'main', { 'docs.txt': 'doc same\n' });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['u-a', 'u-b'] });
  const p = out.pairs[0];
  assert.deepEqual(p.symbols_not_compared, [{ file: 'docs.txt', reason: 'unsupported_language' }]);
  assert.equal(p.risk, 'low');
  assert.equal(p.risk_reason, 'shared_file');
});

test('a file that stops parsing on one side is parse_failed: unknown, never low', async (t) => {
  const base = 'export function total(items) {\n  return items.length;\n}\n';
  const { root, branch } = await repo(t, { 'src/broken.js': base });
  await branch('pf-a', 'main', { 'src/broken.js': `${base}const = ;\n` });
  await branch('pf-b', 'main', { 'src/broken.js': replaceOnce(base, 'return items.length;', 'return 2;') });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['pf-a', 'pf-b'] });
  const p = out.pairs[0];
  assert.deepEqual(p.symbols_not_compared, [{ file: 'src/broken.js', reason: 'parse_failed' }]);
  assert.deepEqual(p.shared_symbols, []);
  assert.equal(p.risk, 'unknown');
  assert.equal(p.risk_reason, 'symbols_not_compared');
});

test('a file over 1 MB on one side is too_large: unknown', async (t) => {
  const base = 'export function f() {\n  return 1;\n}\n';
  const { root, branch } = await repo(t, { 'src/big.js': base });
  await branch('big-a', 'main', { 'src/big.js': `${base}// ${'x'.repeat(1_000_001)}\n` });
  await branch('big-b', 'main', { 'src/big.js': replaceOnce(base, 'return 1;', 'return 2;') });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['big-a', 'big-b'] });
  assert.deepEqual(out.pairs[0].symbols_not_compared, [{ file: 'src/big.js', reason: 'too_large' }]);
  assert.equal(out.pairs[0].risk, 'unknown');
});

test('a failed blob read is read_failed: unknown', async (t) => {
  const { root, branch } = await repo(t, { 'src/calc.js': CALC });
  await branch('rf-a', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'return 1;') });
  await branch('rf-b', 'main', { 'src/calc.js': `// sums items\n${CALC}` });
  const seen = { calls: [], tempDirs: [] };
  const gitImpl = recordingGit(seen, async (args) => (args[0] === 'cat-file' && args[1] === 'blob' && args[2]?.endsWith(':src/calc.js')
    ? { code: 1, stdout: '', stderr: 'boom' } : null));
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['rf-a', 'rf-b'] }, { gitRaw: gitImpl });
  assert.deepEqual(out.pairs[0].symbols_not_compared, [{ file: 'src/calc.js', reason: 'read_failed' }]);
  assert.equal(out.pairs[0].risk, 'unknown');
});

test('a symlink mode on a supported path is not_regular; the import check cannot read it either, so the pair is unknown', async (t) => {
  const { root, branch } = await repo(t, { 'src/calc.js': CALC });
  await branch('nr-a', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'return 1;') });
  await branch('nr-b', 'main', { 'src/calc.js': `// sums items\n${CALC}` });
  // The commit listing (ls-tree -r -l) is the only mode source: rewrite src/calc.js to a symlink mode in every listing.
  const gitImpl = recordingGit({ calls: [], tempDirs: [] }, async (args, opts) => {
    if (args[0] !== 'ls-tree' || !args.includes('-l')) return null;
    const real = await gitRaw(root, args, opts);
    const stdout = real.stdout.split('\0').map((r) => (r.endsWith('\tsrc/calc.js') ? r.replace(/^100644 /, '120000 ') : r)).join('\0');
    return { ...real, stdout };
  });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['nr-a', 'nr-b'] }, { gitRaw: gitImpl });
  assert.deepEqual(out.pairs[0].symbols_not_compared, [{ file: 'src/calc.js', reason: 'not_regular' }]);
  // Both passes read the same listing now, so the import pass sees the symlink too and cannot read the module.
  assert.equal(out.pairs[0].order_hint_status, 'incomplete');
  assert.equal(out.pairs[0].risk, 'unknown');
  assert.equal(out.pairs[0].risk_reason, 'imports_not_checked');
});

test('a binary shared file is binary for symbols; a binary JavaScript file leaves the import check unfinished, so the pair is unknown', async (t) => {
  const bin = 'a\u0000b\nc\n';
  const { root, branch } = await repo(t, { 'src/bin.js': bin });
  await branch('bin-a', 'main', { 'src/bin.js': 'a\u0000c\n' });
  await branch('bin-b', 'main', { 'src/bin.js': 'a\u0000c\n' });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['bin-a', 'bin-b'] });
  assert.deepEqual(out.pairs[0].symbols_not_compared, [{ file: 'src/bin.js', reason: 'binary' }]);
  assert.equal(out.pairs[0].order_hint_status, 'incomplete');
  assert.equal(out.pairs[0].risk, 'unknown');
  assert.equal(out.pairs[0].risk_reason, 'imports_not_checked');
});

test('a shared binary file with an unsupported extension is binary, not unsupported_language, and does not change risk', async (t) => {
  const png = (fill) => `\u0000PNG\u0000\u0001${fill}\n`;
  const { root, branch } = await repo(t, { 'img/logo ü.png': png('a') });
  await branch('png-a', 'main', { 'img/logo ü.png': png('x') });
  await branch('png-b', 'main', { 'img/logo ü.png': png('x') });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['png-a', 'png-b'] });
  const p = out.pairs[0];
  assert.deepEqual(p.symbols_not_compared, [{ file: 'img/logo ü.png', reason: 'binary' }]);
  assert.equal(p.risk, 'low');
  assert.equal(p.risk_reason, 'shared_file');
});

// A gitlink (mode 160000) needs no real submodule: update-index records the commit id and nothing is checked out.
async function gitlinks(root, from, name, entries) {
  await git(root, ['checkout', '-q', '-B', name, from]);
  for (const [file, sha] of entries) await git(root, ['update-index', '--add', '--cacheinfo', `160000,${sha},${file}`]);
  await git(root, ['commit', '-qm', name]);
}

test('a shared submodule is submodule for a supported and an unsupported path, and does not make the pair unknown', async (t) => {
  const { root } = await repo(t, { 'src/calc.js': CALC });
  const pin = (c) => c.repeat(40);
  await gitlinks(root, 'main', 'sub-base', [['deps/core.js', pin('1')], ['deps/tool', pin('1')]]);
  await gitlinks(root, 'sub-base', 'sub-a', [['deps/core.js', pin('2')], ['deps/tool', pin('2')]]);
  await gitlinks(root, 'sub-base', 'sub-b', [['deps/core.js', pin('3')], ['deps/tool', pin('3')]]);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['sub-a', 'sub-b'] });
  const p = out.pairs[0];
  assert.deepEqual(p.symbols_not_compared, [{ file: 'deps/core.js', reason: 'submodule' }, { file: 'deps/tool', reason: 'submodule' }]);
  assert.notEqual(p.risk, 'unknown');
  assert.notEqual(p.risk_reason, 'symbols_not_compared');
});

test('a failed binary classification is read_failed for a supported path and unsupported_language for others', async (t) => {
  const { root, branch } = await repo(t, { 'src/calc.js': CALC, 'docs.txt': 'doc\n' });
  await branch('cf-a', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'return 1;'), 'docs.txt': 'doc same\n' });
  await branch('cf-b', 'main', { 'src/calc.js': `// sums items\n${CALC}`, 'docs.txt': 'doc same\n' });
  const gitImpl = recordingGit({ calls: [], tempDirs: [] }, async (args) => (args[0] === 'diff' && args.includes('--numstat')
    ? { code: 1, stdout: '', stderr: 'boom' } : null));
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['cf-a', 'cf-b'] }, { gitRaw: gitImpl });
  const p = out.pairs[0];
  assert.deepEqual(p.symbols_not_compared, [{ file: 'docs.txt', reason: 'unsupported_language' }, { file: 'src/calc.js', reason: 'read_failed' }]);
  assert.equal(p.risk, 'unknown');
  assert.equal(p.risk_reason, 'symbols_not_compared');
});

test('a legacy merge-tree keeps the symbol finding and the pair stays unknown', async (t) => {
  const { root, branch } = await repo(t, { 'src/calc.js': CALC });
  await branch('leg-a', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'const n = items.length;\n  return n;') });
  await branch('leg-b', 'main', { 'src/calc.js': `// sums items\n${CALC}` });
  const gitImpl = recordingGit({ calls: [], tempDirs: [] }, async (args) => (args.includes('--write-tree') ? { code: 129, stdout: '', stderr: 'usage' } : null));
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['leg-a', 'leg-b'] }, { gitRaw: gitImpl });
  assert.deepEqual(out.pairs[0].shared_symbols, [sym('src/calc.js', 'total', 'modified', 'modified')]);
  assert.equal(out.pairs[0].risk, 'unknown');
  assert.equal(out.pairs[0].risk_reason, 'legacy_unverified');
});

test('an elapsed deadline before the symbol reads leaves the file deadline and the pair unknown', async (t) => {
  const { root, branch } = await repo(t, { 'src/calc.js': CALC });
  await branch('dl-a', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'return 1;') });
  await branch('dl-b', 'main', { 'src/calc.js': `// sums items\n${CALC}` });
  const gitImpl = recordingGit({ calls: [], tempDirs: [] }, async (args) => {
    if (args.includes('--write-tree')) await new Promise((resolve) => setTimeout(resolve, 1100));
    return null;
  });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['dl-a', 'dl-b'] }, { gitRaw: gitImpl, deadlineMs: 1000 });
  assert.deepEqual(out.pairs[0].symbols_not_compared, [{ file: 'src/calc.js', reason: 'deadline' }]);
  assert.equal(out.pairs[0].risk, 'unknown');
});

// ---- order hint, output, never-write, tool description ------------------------------------------

test('a stacked pair gets an order hint from ancestry; analysed pairs get no_evidence; unrelated pairs not_computed', async (t) => {
  const { root, branch } = await repo(t, { 'src/calc.js': CALC, 'docs.txt': 'doc\n' });
  await branch('sym-a', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'return 1;') });
  await branch('sym-b', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'return 2;') });
  await branch('stack-child', 'sym-a', { 'stacked.txt': 'child\n' });
  await git(root, ['update-ref', 'refs/heads/orphan', await git(root, ['commit-tree', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', '-m', 'orphan'])]);
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['sym-a', 'sym-b', 'stack-child'] });
  const [ab, astack, bstack] = [out.pairs[0], out.pairs[1], out.pairs[2]];
  assert.equal(ab.order_hint, null);
  assert.equal(ab.order_hint_status, 'no_evidence');
  assert.deepEqual(astack.order_hint, { first: 'sym-a', then: 'stack-child', reason: 'stacked' });
  assert.equal(astack.order_hint_status, 'from_stacking');
  assert.equal(astack.shared_symbols, null);
  assert.equal(bstack.order_hint_status, 'no_evidence');
  const unrelated = await checkOverlap(ctxFor(root), { project: 'p', refs: ['sym-a', 'orphan'] });
  assert.equal(unrelated.pairs[0].order_hint_status, 'not_computed');
  assert.equal(unrelated.pairs[0].shared_symbols, null);
  assert.equal(unrelated.pairs[0].symbols_not_compared, null);
});

test('the compact render lists symbols both changed, symbols not compared and the order line under the pair', async (t) => {
  const { root, branch } = await repo(t, { 'src/calc.js': CALC, 'docs.txt': 'doc\n' });
  await branch('r-a', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'return 1;'), 'docs.txt': 'doc a\n' });
  await branch('r-b', 'main', { 'src/calc.js': `// sums items\n${CALC}`, 'docs.txt': 'doc a\n' });
  await branch('r-child', 'r-a', { 'stacked.txt': 'child\n' });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['r-a', 'r-b', 'r-child'] });
  const text = C.renderOverlapCheck(out);
  assert.equal(text.split('\n')[0], `# ${SCOPE} | 3 refs, 3 pairs | medium 2 low 1`);
  assert.match(text, /^symbols both changed: src\/calc\.js total \(modified\/modified\)$/m);
  assert.match(text, /^symbols not compared: docs\.txt \(unsupported_language\)$/m);
  assert.match(text, /^order: r-a before r-child \(stacked\)$/m);
});

test('the call never writes: status, count-objects, refs and index are unchanged with symbol work', async (t) => {
  const { root, branch } = await repo(t, { 'src/calc.js': CALC });
  await branch('w-a', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'return 1;') });
  await branch('w-b', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'return 2;') });
  const before = await snapshot(root);
  const seen = { calls: [], tempDirs: [] };
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['w-a', 'w-b'] }, { gitRaw: recordingGit(seen) });
  assert.equal(out.pairs[0].shared_symbols.length, 1);
  assert.deepEqual(await snapshot(root), before);
  assert.ok(seen.calls.some((args) => args[0] === 'cat-file'));
});

test('the tool description and the scope name symbol evidence', () => {
  const tool = TOOLS.find((x) => x.name === 'check_overlap');
  assert.ok(tool, 'check_overlap is registered');
  assert.match(tool.description, /symbol/);
  assert.match(tool.description, /never/i);
});

// ---- TSX: added methods, decorators and leading comments ----------------------------------------

const TSX_CART = 'export class Cart {\n  add(item: string) {\n    return item;\n  }\n}\n';

test('TSX: two methods added by different sides are not a symbol finding; the same name added twice is', async (t) => {
  const { root, branch } = await repo(t, { 'src/cart.tsx': TSX_CART });
  await branch('tsx-a', 'main', { 'src/cart.tsx': replaceOnce(TSX_CART, '  }\n}\n', '  }\n\n  clear() {\n    return 0;\n  }\n}\n') });
  await branch('tsx-b', 'main', { 'src/cart.tsx': replaceOnce(TSX_CART, '  }\n}\n', '  }\n\n  count(): number {\n    return 1;\n  }\n}\n') });
  await branch('tsx-c', 'main', { 'src/cart.tsx': replaceOnce(TSX_CART, '  }\n}\n', '  }\n\n  clear() {\n    return 2;\n  }\n}\n') });
  const apart = await checkOverlap(ctxFor(root), { project: 'p', refs: ['tsx-a', 'tsx-b'] });
  assert.deepEqual(apart.pairs[0].shared_symbols, []);
  assert.deepEqual(apart.pairs[0].symbols_not_compared, []);
  const same = await checkOverlap(ctxFor(root), { project: 'p', refs: ['tsx-a', 'tsx-c'] });
  assert.deepEqual(same.pairs[0].shared_symbols, [sym('src/cart.tsx', 'Cart.clear', 'added', 'added')]);
  assert.deepEqual(same.pairs[0].symbols_not_compared, []);
});

test('TSX: a decorator and a leading comment belong to the method below them', async (t) => {
  const store = '@sealed\nexport class Store {\n  // loads the store\n  @log\n  load(id: string) {\n    return id;\n  }\n}\n';
  const { root, branch } = await repo(t, { 'src/store.tsx': store });
  await branch('dec-a', 'main', { 'src/store.tsx': replaceOnce(store, 'return id;', 'return id.trim();') });
  await branch('dec-b', 'main', { 'src/store.tsx': replaceOnce(store, '// loads the store', '// loads one store by id') });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['dec-a', 'dec-b'] });
  assert.deepEqual(out.pairs[0].shared_symbols, [sym('src/store.tsx', 'Store.load', 'modified', 'modified')]);
  assert.deepEqual(out.pairs[0].symbols_not_compared, []);
});

// ---- import-based order hints (addendum 2026-12-02) ---------------------------------------------

const IMP_API = 'export function fetchUser(id) {\n  return id;\n}\n';
const IMP_API_LOAD = `${IMP_API}\nexport function loadUser(id) {\n  return fetchUser(id);\n}\n`;
const IMP_PAGE = "import { loadUser } from '../lib/api.js';\n\nexport const page = loadUser;\n";
const evidence = (file, symbol, imported_by) => ({ file, symbol, imported_by });

test('an added export and a new import: the exporting ref goes first, in both ref orders', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API, 'docs.txt': 'doc\n' });
  await branch('imp-a', 'main', { 'lib/api.js': IMP_API_LOAD });
  await branch('imp-b', 'main', { 'src/page.js': IMP_PAGE });
  const hint = { first: 'imp-a', then: 'imp-b', reason: 'imports_added_export', evidence: [evidence('lib/api.js', 'loadUser', 'src/page.js')], evidence_truncated: false };
  const forward = await checkOverlap(ctxFor(root), { project: 'p', refs: ['imp-a', 'imp-b'] });
  assert.deepEqual(forward.pairs[0].order_hint, hint);
  assert.equal(forward.pairs[0].order_hint_status, 'from_import');
  assert.deepEqual(forward.pairs[0].imports_removed_symbols, []);
  assert.equal(forward.pairs[0].level, 'none');
  assert.equal(forward.pairs[0].risk, 'low');
  const reverse = await checkOverlap(ctxFor(root), { project: 'p', refs: ['imp-b', 'imp-a'] });
  assert.deepEqual(reverse.pairs[0].order_hint, hint);
  assert.equal(reverse.pairs[0].order_hint_status, 'from_import');
});

test('a named re-export and a renamed re-export of the added export are imports', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API });
  await branch('re-a', 'main', { 'lib/api.js': IMP_API_LOAD });
  await branch('re-b', 'main', {
    'src/index.js': "export { loadUser } from '../lib/api.js';\n",
    'src/alias.js': "export { loadUser as load } from '../lib/api.js';\n",
  });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['re-a', 're-b'] });
  assert.equal(out.pairs[0].order_hint_status, 'from_import');
  assert.deepEqual(out.pairs[0].order_hint.evidence, [
    evidence('lib/api.js', 'loadUser', 'src/alias.js'),
    evidence('lib/api.js', 'loadUser', 'src/index.js'),
  ]);
});

test('an import the base version of the importing file already had gives no hint', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API, 'src/page.js': IMP_PAGE });
  await branch('base-a', 'main', { 'lib/api.js': IMP_API_LOAD });
  await branch('base-b', 'main', { 'src/page.js': `${IMP_PAGE}// edited\n` });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['base-a', 'base-b'] });
  assert.equal(out.pairs[0].order_hint, null);
  assert.equal(out.pairs[0].order_hint_status, 'no_evidence');
});

test('when the other ref defines the export in its own copy of the file, there is no hint', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API });
  await branch('own-a', 'main', { 'lib/api.js': IMP_API_LOAD });
  await branch('own-b', 'main', { 'lib/api.js': IMP_API_LOAD, 'src/page.js': IMP_PAGE });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['own-a', 'own-b'] });
  assert.equal(out.pairs[0].order_hint, null);
  assert.equal(out.pairs[0].order_hint_status, 'no_evidence');
});

test('a removed export that the other ref newly imports: warning and medium risk, no order hint', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API_LOAD });
  await branch('gone-a', 'main', { 'lib/api.js': IMP_API });
  await branch('gone-b', 'main', { 'src/page.js': IMP_PAGE });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['gone-a', 'gone-b'] });
  const p = out.pairs[0];
  assert.deepEqual(p.imports_removed_symbols, [{ file: 'lib/api.js', symbol: 'loadUser', imported_by: 'src/page.js', removed_by: 'gone-a' }]);
  assert.equal(p.level, 'imports_removed_symbol');
  assert.equal(p.risk, 'medium');
  assert.equal(p.risk_reason, 'imports_removed_symbol');
  assert.equal(p.order_hint, null);
  assert.equal(p.order_hint_status, 'removed_import');
  const item = out.items.find((i) => i.rule === 'imports_removed_symbol');
  assert.equal(item.severity, 'WARNING');
  assert.equal(item.where, 'src/page.js');
  assert.deepEqual(item.refs, ['gone-a', 'gone-b']);
});

test('each ref adds an export the other imports: cycle, no order hint', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API, 'src/page.js': 'export const page = 1;\n' });
  await branch('cyc-a', 'main', {
    'lib/api.js': IMP_API_LOAD,
    'src/a-user.js': "import { ping } from '../lib/ping.js';\n\nexport const aUser = ping;\n",
  });
  await branch('cyc-b', 'main', {
    'lib/ping.js': 'export function ping() {\n  return 1;\n}\n',
    'src/b-page.js': IMP_PAGE,
  });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['cyc-a', 'cyc-b'] });
  assert.equal(out.pairs[0].order_hint, null);
  assert.equal(out.pairs[0].order_hint_status, 'cycle');
  assert.equal(out.pairs[0].risk, 'low');
});

test('a changed JavaScript or TypeScript file that does not parse makes the order incomplete and the pair unknown', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API });
  await branch('bad-a', 'main', { 'lib/api.js': IMP_API_LOAD });
  await branch('bad-b', 'main', { 'src/page.js': IMP_PAGE, 'src/broken.js': 'export const = ;\n' });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['bad-a', 'bad-b'] });
  assert.equal(out.pairs[0].order_hint, null);
  assert.equal(out.pairs[0].order_hint_status, 'incomplete');
  assert.equal(out.pairs[0].risk, 'unknown');
  assert.equal(out.pairs[0].risk_reason, 'imports_not_checked');
});

test('the deadline during the import pass makes the order incomplete', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API });
  await branch('dl-a', 'main', { 'lib/api.js': IMP_API_LOAD });
  await branch('dl-b', 'main', { 'src/page.js': IMP_PAGE });
  const seen = { calls: [], tempDirs: [] };
  const slowRead = async (args) => {
    if (args[0] === 'cat-file' && args[1] === 'blob' && args[2].endsWith(':src/page.js')) await new Promise((r) => setTimeout(r, 2100));
    return null;
  };
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['dl-a', 'dl-b'] },
    { gitRaw: recordingGit(seen, slowRead), deadlineMs: 2000 });
  assert.equal(out.pairs[0].order_hint, null);
  assert.equal(out.pairs[0].order_hint_status, 'incomplete');
});

test('export *, default, namespace, bare specifier, require and dynamic import give no evidence', async (t) => {
  const STAR = "export * from './core.js';\n\nexport function fetchUser(id) {\n  return id;\n}\n";
  const { root, branch } = await repo(t, { 'lib/api.js': STAR, 'lib/core.js': 'export const CORE = 1;\n', 'lib/def.js': 'export const D = 1;\n' });
  await branch('star-a', 'main', {
    'lib/api.js': `${STAR}\nexport function loadUser(id) {\n  return fetchUser(id);\n}\n`,
    'lib/def.js': 'export const D = 1;\n\nexport default function () {\n  return D;\n}\n',
  });
  await branch('star-b', 'main', {
    'src/named.js': IMP_PAGE,
    'src/default.js': "import api from '../lib/def.js';\n\nexport const d = api;\n",
    'src/ns.js': "import * as api from '../lib/api.js';\n\nexport const n = api;\n",
    'src/bare.js': "import { loadUser } from 'lib-api';\n\nexport const b = loadUser;\n",
    'src/req.js': "const { loadUser } = require('../lib/api.js');\n\nmodule.exports = loadUser;\n",
    'src/dyn.js': "export async function load() {\n  return import('../lib/api.js');\n}\n",
  });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['star-a', 'star-b'] });
  assert.equal(out.pairs[0].order_hint, null);
  assert.equal(out.pairs[0].order_hint_status, 'no_evidence');
  assert.deepEqual(out.pairs[0].imports_removed_symbols, []);
});

test('a .js specifier resolves to a .ts file when resolveSpec does so', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.ts': IMP_API });
  await branch('ts-a', 'main', { 'lib/api.ts': IMP_API_LOAD });
  await branch('ts-b', 'main', { 'src/page.ts': IMP_PAGE });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['ts-a', 'ts-b'] });
  assert.equal(out.pairs[0].order_hint_status, 'from_import');
  assert.deepEqual(out.pairs[0].order_hint.evidence, [evidence('lib/api.ts', 'loadUser', 'src/page.ts')]);
});

test('a stacked pair keeps its stacking hint and gets no import analysis', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API });
  await branch('imp-stack-a', 'main', { 'lib/api.js': IMP_API_LOAD });
  await branch('imp-stack-b', 'imp-stack-a', { 'src/page.js': IMP_PAGE });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['imp-stack-a', 'imp-stack-b'] });
  assert.deepEqual(out.pairs[0].order_hint, { first: 'imp-stack-a', then: 'imp-stack-b', reason: 'stacked' });
  assert.equal(out.pairs[0].order_hint_status, 'from_stacking');
  assert.equal(out.pairs[0].imports_removed_symbols, null);
  assert.equal(out.pairs[0].imports_removed_symbols_truncated, false);
});

test('the compact render shows the import hint and the removed-import warning', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API });
  await branch('ren-a', 'main', { 'lib/api.js': IMP_API_LOAD });
  await branch('ren-b', 'main', { 'src/page.js': IMP_PAGE });
  const hinted = C.renderOverlapCheck(await checkOverlap(ctxFor(root), { project: 'p', refs: ['ren-a', 'ren-b'] }));
  assert.match(hinted, /^order: ren-a before ren-b \(imports_added_export\)$/m);
  const removed = await repo(t, { 'lib/api.js': IMP_API_LOAD });
  await removed.branch('ren-c', 'main', { 'lib/api.js': IMP_API });
  await removed.branch('ren-d', 'main', { 'src/page.js': IMP_PAGE });
  const text = C.renderOverlapCheck(await checkOverlap(ctxFor(removed.root), { project: 'p', refs: ['ren-c', 'ren-d'] }));
  assert.match(text, /^WARNING imports_removed_symbol src\/page\.js /m);
  assert.match(text, /PAIR ren-c ren-d risk medium level imports_removed_symbol/);
  assert.match(text, /^order: no hint \(an import uses an export that a ref removed\)$/m);
});

test('a cycle renders as a cycle line with no order', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API, 'src/page.js': 'export const page = 1;\n' });
  await branch('rc-a', 'main', { 'lib/api.js': IMP_API_LOAD, 'src/a-user.js': "import { ping } from '../lib/ping.js';\n\nexport const aUser = ping;\n" });
  await branch('rc-b', 'main', { 'lib/ping.js': 'export function ping() {\n  return 1;\n}\n', 'src/b-page.js': IMP_PAGE });
  const text = C.renderOverlapCheck(await checkOverlap(ctxFor(root), { project: 'p', refs: ['rc-a', 'rc-b'] }));
  assert.match(text, /^order: cycle, no hint \(imports go both ways\)$/m);
});

test('the import pass never writes: status, count-objects, refs and index are unchanged', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API });
  await branch('iw-a', 'main', { 'lib/api.js': IMP_API_LOAD });
  await branch('iw-b', 'main', { 'src/page.js': IMP_PAGE });
  const before = await snapshot(root);
  const seen = { calls: [], tempDirs: [] };
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['iw-a', 'iw-b'] }, { gitRaw: recordingGit(seen) });
  assert.equal(out.pairs[0].order_hint_status, 'from_import');
  assert.deepEqual(await snapshot(root), before);
  assert.ok(seen.calls.some((args) => args[0] === 'ls-tree'));
});

test('the tool description names import evidence and still says it never reports safe', () => {
  const tool = TOOLS.find((x) => x.name === 'check_overlap');
  assert.match(tool.description, /import/);
  assert.match(tool.description, /never/i);
});

// ---- removed module: the specifier resolves against the merge base (follow-up) ------------------

const commitWithout = async (root, name, from, file, adds = {}) => {
  await git(root, ['checkout', '-q', '-B', name, from]);
  await fs.rm(path.join(root, file));
  await writeFiles(root, adds);
  await git(root, ['add', '-A']);
  await git(root, ['commit', '-qm', name]);
};

test('a removed module that a new import uses: warning in both ref orders, medium risk', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API_LOAD, 'docs.txt': 'doc\n' });
  await commitWithout(root, 'mod-del', 'main', 'lib/api.js');
  await branch('mod-use', 'main', { 'src/page.js': IMP_PAGE });
  for (const refs of [['mod-del', 'mod-use'], ['mod-use', 'mod-del']]) {
    const out = await checkOverlap(ctxFor(root), { project: 'p', refs });
    const p = out.pairs[0];
    assert.deepEqual(p.imports_removed_symbols, [{ file: 'lib/api.js', symbol: 'loadUser', imported_by: 'src/page.js', removed_by: 'mod-del' }]);
    assert.equal(p.level, 'imports_removed_symbol');
    assert.equal(p.risk, 'medium');
    assert.equal(p.risk_reason, 'imports_removed_symbol');
    assert.equal(p.order_hint, null);
    assert.equal(p.order_hint_status, 'removed_import');
  }
});

test('a removed module whose specifier resolves to another file in the removing ref: no removal warning, both orders', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API_LOAD });
  await commitWithout(root, 'swap-del', 'main', 'lib/api.js', { 'lib/api.ts': IMP_API_LOAD });
  await branch('swap-use', 'main', { 'src/page.js': IMP_PAGE });
  for (const refs of [['swap-del', 'swap-use'], ['swap-use', 'swap-del']]) {
    const out = await checkOverlap(ctxFor(root), { project: 'p', refs });
    assert.deepEqual(out.pairs[0].imports_removed_symbols, []);
    assert.equal(out.items.some((i) => i.rule === 'imports_removed_symbol'), false);
    // Base lib/api.js exports loadUser, so the import is not new in A's sense: no addition either.
    assert.equal(out.pairs[0].order_hint, null);
  }
});

test('a removed module that the importing ref supplies itself: no removal warning', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API_LOAD });
  await commitWithout(root, 'own-del', 'main', 'lib/api.js');
  await branch('own-use', 'main', { 'lib/api.js': `${IMP_API_LOAD}// replaced\n`, 'src/page.js': IMP_PAGE });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['own-del', 'own-use'] });
  assert.deepEqual(out.pairs[0].imports_removed_symbols, []);
  assert.equal(out.items.some((i) => i.rule === 'imports_removed_symbol'), false);
});

// ---- import order: resolution against the base tree, opaque export forms, namespaces, precedence ----

test('a module that moves from x.js to x/index.js with the same export gives no hint and no removal', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API_LOAD });
  await commitWithout(root, 'idx-a', 'main', 'lib/api.js', { 'lib/api/index.js': IMP_API_LOAD });
  await branch('idx-b', 'main', { 'src/page.js': "import { loadUser } from '../lib/api';\n\nexport const page = loadUser;\n" });
  for (const refs of [['idx-a', 'idx-b'], ['idx-b', 'idx-a']]) {
    const out = await checkOverlap(ctxFor(root), { project: 'p', refs });
    assert.equal(out.pairs[0].order_hint, null, refs.join(' '));
    assert.deepEqual(out.pairs[0].imports_removed_symbols, [], refs.join(' '));
  }
});

test('a specifier that also resolves to another existing file in the importing ref gives no evidence', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API });
  await commitWithout(root, 'amb-a', 'main', 'lib/api.js', { 'lib/api.ts': IMP_API_LOAD });
  await branch('amb-b', 'main', { 'src/page.js': IMP_PAGE });
  for (const refs of [['amb-a', 'amb-b'], ['amb-b', 'amb-a']]) {
    const out = await checkOverlap(ctxFor(root), { project: 'p', refs });
    assert.equal(out.pairs[0].order_hint, null, refs.join(' '));
    assert.equal(out.pairs[0].order_hint_status, 'no_evidence', refs.join(' '));
    assert.deepEqual(out.pairs[0].imports_removed_symbols, [], refs.join(' '));
  }
});

// Each form still exports loadUser in A, but extractAst did not record it. Such a module is opaque: no claim.
const OPAQUE_FORMS = [
  ['object destructuring export', 'lib/api.js', "const api = { loadUser: (id) => id };\nexport const { loadUser } = api;\n"],
  ['array pattern export', 'lib/api.js', "const fns = [(id) => id];\nexport const [loadUser] = fns;\n"],
  ['method shorthand in module.exports', 'lib/api.js', 'module.exports = { loadUser(id) { return id; } };\n'],
  ['spread in module.exports', 'lib/api.js', 'const extra = { loadUser: (id) => id };\nmodule.exports = { ...extra };\n'],
  ['module.exports from a factory call', 'lib/api.js', 'function make() {\n  return { loadUser: (id) => id };\n}\nmodule.exports = make();\n'],
  ['module.exports from require', 'lib/api.js', "module.exports = require('./impl.js');\n"],
  ['module.exports from a computed key', 'lib/api.js', "const key = 'loadUser';\nmodule.exports = { [key]: (id) => id };\n"],
  ['TypeScript export =', 'lib/api.ts', 'function loadUser(id: string) {\n  return id;\n}\nexport = { loadUser };\n'],
];

for (const [name, file, text] of OPAQUE_FORMS) {
  test(`${name} is opaque: loadUser is not reported removed`, async (t) => {
    const { root, branch } = await repo(t, { [file]: file.endsWith('.ts') ? IMP_API_LOAD : IMP_API_LOAD, 'lib/impl.js': 'export const impl = 1;\n' });
    await branch(`op-a`, 'main', { [file]: text, ...(file.endsWith('.js') && file !== 'lib/api.js' ? {} : {}) });
    await branch('op-b', 'main', { 'src/page.js': IMP_PAGE });
    for (const refs of [['op-a', 'op-b'], ['op-b', 'op-a']]) {
      const out = await checkOverlap(ctxFor(root), { project: 'p', refs });
      assert.deepEqual(out.pairs[0].imports_removed_symbols, [], refs.join(' '));
      assert.equal(out.pairs[0].order_hint, null, refs.join(' '));
      assert.equal(out.items.some((i) => i.rule === 'imports_removed_symbol'), false, refs.join(' '));
    }
  });
}

test('an export inside a namespace or a declare module is not a module export: moving a top-level export there is a removal', async (t) => {
  const TS_API = 'export function fetchUser(id: string) {\n  return id;\n}\n\nexport function loadUser(id: string) {\n  return fetchUser(id);\n}\n';
  const forms = {
    namespace: 'export namespace Api {\n  export function loadUser(id: string) {\n    return id;\n  }\n}\n',
    'declare module': "declare module 'api' {\n  export function loadUser(id: string): string;\n}\n",
  };
  for (const [name, text] of Object.entries(forms)) {
    const { root, branch } = await repo(t, { 'lib/api.ts': TS_API });
    await branch(`ns-a-${name.length}`, 'main', { 'lib/api.ts': text });
    await branch(`ns-b-${name.length}`, 'main', { 'src/page.js': IMP_PAGE });
    const a = `ns-a-${name.length}`; const b = `ns-b-${name.length}`;
    for (const refs of [[a, b], [b, a]]) {
      const out = await checkOverlap(ctxFor(root), { project: 'p', refs });
      assert.deepEqual(out.pairs[0].imports_removed_symbols, [{ file: 'lib/api.ts', symbol: 'loadUser', imported_by: 'src/page.js', removed_by: a }], `${name} ${refs.join(' ')}`);
      assert.equal(out.pairs[0].risk, 'medium', name);
    }
  }
});

test('a local variable named exports is not a module export: removing the top-level export is a removal', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API_LOAD });
  await branch('loc-a', 'main', {
    'lib/api.js': `${IMP_API}\nexport function make() {\n  const exports = {};\n  exports.loadUser = (id) => id;\n  return exports;\n}\n`,
  });
  await branch('loc-b', 'main', { 'src/page.js': IMP_PAGE });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['loc-a', 'loc-b'] });
  assert.deepEqual(out.pairs[0].imports_removed_symbols, [{ file: 'lib/api.js', symbol: 'loadUser', imported_by: 'src/page.js', removed_by: 'loc-a' }]);
  assert.equal(out.pairs[0].order_hint, null);
  assert.equal(out.pairs[0].order_hint_status, 'removed_import');
});

test('a pair with an added and a removed import: removed_import and no hint, in both ref orders', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API_LOAD });
  await branch('pr-a', 'main', { 'lib/api.js': `${IMP_API}\nexport function saveUser(id) {\n  return id;\n}\n` });
  await branch('pr-b', 'main', { 'src/page.js': "import { loadUser, saveUser } from '../lib/api.js';\n\nexport const page = [loadUser, saveUser];\n" });
  for (const refs of [['pr-a', 'pr-b'], ['pr-b', 'pr-a']]) {
    const out = await checkOverlap(ctxFor(root), { project: 'p', refs });
    assert.equal(out.pairs[0].order_hint, null, refs.join(' '));
    assert.equal(out.pairs[0].order_hint_status, 'removed_import', refs.join(' '));
    assert.equal(out.pairs[0].risk, 'medium', refs.join(' '));
  }
});

test('a textual conflict stays high when the import order is not checked', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API, 'docs.txt': 'doc\n' });
  await branch('hc-a', 'main', { 'docs.txt': 'doc from a\n' });
  await branch('hc-b', 'main', { 'docs.txt': 'doc from b\n', 'src/broken.js': 'export const = ;\n' });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['hc-a', 'hc-b'] });
  assert.equal(out.pairs[0].risk, 'high');
  assert.equal(out.pairs[0].risk_reason, 'textual_conflict');
  assert.equal(out.pairs[0].order_hint_status, 'incomplete');
});

test('git calls for the import pass are bounded: one listing per commit and at most one blob read per changed file', async (t) => {
  const N = 40;
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API });
  const aFiles = { 'lib/api.js': IMP_API_LOAD };
  for (let i = 0; i < N; i++) aFiles[`src/a${i}.js`] = `export const a${i} = ${i};\n`;
  await branch('gc-a', 'main', aFiles);
  const bFiles = {};
  for (let i = 0; i < N; i++) bFiles[`src/b${i}.js`] = `import { loadUser } from '../lib/api.js';\n\nexport const b${i} = loadUser;\n`;
  await branch('gc-b', 'main', bFiles);
  const calls = [];
  const counting = async (dir, args, opts) => { calls.push(args); return gitRaw(dir, args, opts); };
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['gc-a', 'gc-b'] }, { gitRaw: counting });
  assert.equal(out.pairs[0].order_hint_status, 'from_import');
  const changedJs = 2 * N + 1;
  const count = (pred) => calls.filter(pred).length;
  assert.ok(count((a) => a[0] === 'ls-tree') <= 3, `ls-tree calls: ${count((a) => a[0] === 'ls-tree')}`);
  assert.equal(count((a) => a[0] === 'cat-file' && a[1] === '-s'), 0);
  assert.ok(count((a) => a[0] === 'cat-file' && a[1] === 'blob') <= 2 * changedJs, `blob reads: ${count((a) => a[0] === 'cat-file' && a[1] === 'blob')}`);
});

// ---- caps on removed-import and order-evidence lists ------------------------------------------------

const names101 = Array.from({ length: 101 }, (_, i) => `f${i}`);
const exportAll = () => names101.map((n, i) => `export function ${n}() {\n  return ${i};\n}\n`).join('');
const importAll = () => `import { ${names101.join(', ')} } from '../lib/api.js';\n\nexport const page = f0;\n`;

test('removed imports are capped at 100 per pair; level, risk and status still count every removal', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': exportAll() });
  await branch('rm-a', 'main', { 'lib/api.js': 'export const keep = 1;\n' });
  await branch('rm-b', 'main', { 'src/page.js': importAll() });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['rm-a', 'rm-b'], max_findings: 100 });
  const p = out.pairs[0];
  assert.equal(p.imports_removed_symbols.length, 100);
  assert.equal(p.imports_removed_symbols_truncated, true);
  assert.equal(p.level, 'imports_removed_symbol');
  assert.equal(p.risk, 'medium');
  assert.equal(p.risk_reason, 'imports_removed_symbol');
  assert.equal(p.order_hint_status, 'removed_import');
  assert.equal(out.items.filter((i) => i.rule === 'imports_removed_symbol').length, 100);
  assert.match(C.renderOverlapCheck(out), /^imports of removed symbols: more not listed \(cap 100 per pair\)$/m);
});

test('order evidence is capped at 100 per hint; the order, level and risk are unchanged', async (t) => {
  const { root, branch } = await repo(t, { 'lib/api.js': 'export const keep = 1;\n' });
  await branch('ev-a', 'main', { 'lib/api.js': exportAll() });
  await branch('ev-b', 'main', { 'src/page.js': importAll() });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['ev-a', 'ev-b'] });
  const p = out.pairs[0];
  assert.equal(p.order_hint_status, 'from_import');
  assert.equal(p.order_hint.first, 'ev-a');
  assert.equal(p.order_hint.then, 'ev-b');
  assert.equal(p.order_hint.evidence.length, 100);
  assert.equal(p.order_hint.evidence_truncated, true);
  assert.equal(p.level, 'none');
  assert.equal(p.risk, 'low');
  assert.match(C.renderOverlapCheck(out), /^order evidence: more not listed \(cap 100 per pair\)$/m);
});

// ---- one listing per commit, one blob read per file across both passes ----------------------------

test('the symbol and import passes share one listing per commit and read each blob at most once', async (t) => {
  const S1 = 'export function s() {\n  return 1;\n}\n';
  const { root, branch } = await repo(t, { 'lib/api.js': IMP_API, 'src/shared.js': S1 });
  await branch('sh-a', 'main', { 'lib/api.js': IMP_API_LOAD, 'src/shared.js': S1.replace('return 1;', 'return 2;') });
  await branch('sh-b', 'main', { 'src/shared.js': S1.replace('return 1;', 'return 3;'), 'src/page.js': IMP_PAGE });
  const calls = [];
  const counting = async (dir, args, opts) => { calls.push(args); return gitRaw(dir, args, opts); };
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['sh-a', 'sh-b'] }, { gitRaw: counting });
  assert.deepEqual(out.pairs[0].shared_symbols, [sym('src/shared.js', 's', 'modified', 'modified')]);
  assert.equal(out.pairs[0].order_hint_status, 'from_import');
  const listings = calls.filter((a) => a[0] === 'ls-tree');
  assert.equal(listings.length, 3, listings.map((a) => a.join(' ')).join('\n'));
  assert.ok(listings.every((a) => a[1] === '-r' && a[2] === '-l'), 'every listing is ls-tree -r -l');
  assert.equal(new Set(listings.map((a) => a[4])).size, 3, 'each commit is listed once');
  assert.equal(calls.filter((a) => a[0] === 'cat-file' && a[1] === '-s').length, 0);
  const blobs = calls.filter((a) => a[0] === 'cat-file' && a[1] === 'blob').map((a) => a[2]);
  assert.equal(new Set(blobs).size, blobs.length, `blob reads repeat: ${blobs.join(' ')}`);
});
