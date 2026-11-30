import test from 'node:test';
import assert from 'node:assert/strict';
import { LANGS } from '../../src/langs.js';
import { parseSource } from '../../src/parser.js';
import { extractTree, extractLite } from '../../src/extract.js';
import { buildFile, NameIndex, linkRefs, resolveImports, proveLlmBinding } from '../../src/linker.js';

const ts = async (file, src) => {
  const t = await parseSource(LANGS.typescript, src);
  return buildFile('proj', file, extractTree(t, src, LANGS.typescript), { lang: 'typescript' });
};
const indexOf = (...files) => {
  const idx = new NameIndex();
  for (const f of files) for (const n of f.nodes) idx.add({ ...n, owner: n.qualified_name.split('.').slice(-2, -1)[0] });
  return idx;
};

test('structure: folder/file/symbol nodes and DEFINES edges', async () => {
  const f = await ts('src/a.ts', 'class Foo { run() {} }\nfunction helper() {}\n');
  const qn = f.nodes.map((n) => n.qualified_name);
  assert.ok(qn.includes('proj.src.a.ts'));
  assert.ok(qn.includes('proj.src.a.Foo'));
  assert.ok(qn.includes('proj.src.a.Foo.run'));
  assert.ok(f.edges.some((e) => e.type === 'DEFINES_METHOD' && e.to === 'proj.src.a.Foo.run'));
  assert.ok(f.edges.some((e) => e.type === 'CONTAINS_FILE'));
  assert.ok(f.edges.every((e) => e.provenance === 'extracted'));
});

test('unique call resolves to CALLS; duplicate names become USAGE', async () => {
  const a = await ts('src/a.ts', 'function helper() {}\nfunction caller() { helper(); other(); }\n');
  const b = await ts('src/b.ts', 'function other() {}\n');
  const c = await ts('src/c.ts', 'function other() {}\n');
  const edges = linkRefs([...a.pending], indexOf(a, b, c));
  assert.ok(edges.some((e) => e.type === 'CALLS' && e.to === 'proj.src.a.helper' && e.provenance === 'resolved'));
  assert.ok(edges.filter((e) => e.type === 'USAGE' && e.ambiguous).length === 2);
  assert.ok(edges.filter((e) => e.ambiguous).every((e) => e.provenance === 'ambiguous'));
});

test('heritage and type references', async () => {
  const a = await ts('src/a.ts', 'class Bar {}\nclass Foo extends Bar { m(p: Baz) {} }\ninterface Baz {}\n');
  const edges = linkRefs(a.pending, indexOf(a));
  assert.ok(edges.some((e) => e.type === 'INHERITS' && e.to === 'proj.src.a.Bar'));
  assert.ok(edges.some((e) => e.type === 'USES_TYPE' && e.to === 'proj.src.a.Baz'));
  assert.ok(edges.filter((e) => ['INHERITS', 'USES_TYPE'].includes(e.type)).every((e) => e.provenance === 'resolved'));
});

test('relative imports resolve to indexed files only', () => {
  const known = new Set(['src/a.ts', 'src/util/index.ts']);
  const r = resolveImports('src/main.ts', ["import x from './a'", "import y from './util'", "import z from 'lodash'"], known);
  assert.deepEqual(r.sort(), ['src/a.ts', 'src/util/index.ts']);
});

test('receiver evidence separates bare, recognized candidates and opaque receiver syntax', async () => {
  const src = 'class Regex { test() {} }\nfunction helper() {}\nfunction caller(re) { helper(); re.test(); /x/.test("x"); make().test(); }\n';
  const tree = await parseSource(LANGS.javascript, src);
  const f = buildFile('proj', 'src/a.js', extractTree(tree, src, LANGS.javascript), { lang: 'javascript' });
  const testRefs = f.pending.filter((r) => r.name === 'test');
  assert.deepEqual(testRefs.map((r) => r.receiverState), ['parsed', 'opaque', 'opaque']);
  const edges = linkRefs(f.pending, indexOf(f));
  assert.ok(edges.some((e) => e.type === 'CALLS' && e.to === 'proj.src.a.helper'));
  assert.ok(edges.some((e) => e.type === 'CALL_REFERENCE' && e.to === 'proj.src.a.Regex.test' && e.inferred && e.provenance === 'inferred'));
  assert.ok(!edges.some((e) => e.type === 'CALLS' && e.to === 'proj.src.a.Regex.test'));
  assert.equal(edges.filter((e) => e.to === 'proj.src.a.Regex.test' && e.type === 'CALL_REFERENCE').length, 1);
  const other = await ts('src/other.ts', 'class Other { test() {} }');
  const ambiguous = linkRefs([{ kind:'call', name:'test', recv:'subject', receiverState:'parsed', receiverSegments:['subject'], fromQn:'proj.src.c.caller', filePath:'src/c.ts', line:1 }], indexOf(f, other));
  assert.equal(ambiguous.length, 2);
  assert.ok(ambiguous.every((e) => e.type === 'CALL_REFERENCE' && e.inferred && e.ambiguous));
});

test('Llm receiver proof requires unique sibling imports and direct boot-to-factory binding', () => {
  const files = [
    { rel: 'src/cli.js', source: "import { Llm } from './llm.js'; async function boot(){ const store = new Store(); const llm = new Llm(store); return { llm }; } if (mode === 'serve') { const { createApp } = await import('./server.js'); const ctx = await boot(); createApp(ctx); }" },
    { rel: 'src/server.js', source: 'export function createApp(ctx) { return ctx.llm.test(); }' },
    { rel: 'src/llm.js', source: 'export class Llm { test() {} }' },
  ];
  assert.deepEqual(proveLlmBinding(files), [{ filePath: 'src/server.js', line: 1, name: 'test', recv: 'ctx.llm', owner: 'Llm' }]);
  assert.deepEqual(proveLlmBinding([...files, { rel: 'other/llm.js', source: 'export class Llm { test() {} }' }]), proveLlmBinding(files));
  const reassigned = [...files];
  reassigned[1] = { ...files[1], source: 'export function createApp(ctx) { ctx = {}; return ctx.llm.test(); }' };
  assert.deepEqual(proveLlmBinding(reassigned), []);
});

test('terraform: variable reference links to the variable', () => {
  const src = 'variable "region" { default = "x" }\nresource "aws_s3_bucket" "logs" {\n  bucket = var.region\n}\n';
  const x = extractLite(src, LANGS.terraform);
  const f = buildFile('infra', 'main.tf', x, { lang: 'terraform' });
  assert.ok(f.nodes.some((n) => n.label === 'Resource'), 'Variable maps to Resource');
  assert.ok(f.nodes.some((n) => n.name.includes('aws_s3_bucket')));
});
