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

test('a symlink or submodule mode is not_regular and does not change risk', async (t) => {
  const { root, branch } = await repo(t, { 'src/calc.js': CALC });
  await branch('nr-a', 'main', { 'src/calc.js': replaceOnce(CALC, 'return items.length;', 'return 1;') });
  await branch('nr-b', 'main', { 'src/calc.js': `// sums items\n${CALC}` });
  const gitImpl = recordingGit({ calls: [], tempDirs: [] }, async (args) => (args[0] === 'ls-tree' && args.includes('src/calc.js')
    ? { code: 0, stdout: '120000 blob 0000000000000000000000000000000000000000\tsrc/calc.js\0', stderr: '' } : null));
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['nr-a', 'nr-b'] }, { gitRaw: gitImpl });
  assert.deepEqual(out.pairs[0].symbols_not_compared, [{ file: 'src/calc.js', reason: 'not_regular' }]);
  assert.equal(out.pairs[0].risk, 'low');
});

test('a binary shared file is binary and does not change risk', async (t) => {
  const bin = 'a\u0000b\nc\n';
  const { root, branch } = await repo(t, { 'src/bin.js': bin });
  await branch('bin-a', 'main', { 'src/bin.js': 'a\u0000c\n' });
  await branch('bin-b', 'main', { 'src/bin.js': 'a\u0000c\n' });
  const out = await checkOverlap(ctxFor(root), { project: 'p', refs: ['bin-a', 'bin-b'] });
  assert.deepEqual(out.pairs[0].symbols_not_compared, [{ file: 'src/bin.js', reason: 'binary' }]);
  assert.equal(out.pairs[0].risk, 'low');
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
