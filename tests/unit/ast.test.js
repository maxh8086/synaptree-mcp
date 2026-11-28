import test from 'node:test';
import assert from 'node:assert/strict';
import { extractAst, AST_FILE, resolveSpec, specCandidates, buildEdges } from '../../src/ast.js';

test('extracts declarations and JSX components without bodies in signatures', () => {
  const r = extractAst('src/ui.tsx', `import React from 'react'; export function Hello(){ const hidden='SECRET'; return <div/> }\nexport const Card = React.memo(() => <b/>); export class Panel extends React.Component { render(){return <i/>} }\ninterface Props {}\nexport const x = 2;`);
  assert.equal(r.nodes[0].kind, 'Module');
  assert.ok(r.nodes.some(n => n.name === 'Hello' && n.kind === 'Component' && n.exported));
  assert.ok(r.nodes.some(n => n.name === 'Card' && n.kind === 'Component'));
  assert.ok(r.nodes.some(n => n.name === 'Panel' && n.kind === 'Component'));
  assert.ok(r.nodes.some(n => n.name === 'Props' && n.kind === 'Interface'));
  assert.ok(r.nodes.some(n => n.name === 'x' && n.kind === 'Variable'));
  assert.ok(r.nodes.every(n => !n.signature?.includes('SECRET')));
  assert.equal(new Set(r.nodes.map(n => n.qualified_name)).size, r.nodes.length);
  assert.ok(AST_FILE.test('a.mts'));
});

test('captures imports, exports and re-exports in source locations', () => {
  const r = extractAst('a.ts', `import 'side'; import D, {x as y, type Z} from './b.js'; import * as ns from './c';\nexport { y as out, Z }; export { q } from './d'; export * from './e'; export default y;`);
  assert.deepEqual(r.refs.imports.map(x => x.spec), ['side', './b.js', './c', './d', './e']);
  assert.deepEqual(r.refs.imports[1].names, ['default', 'x', 'Z']);
  assert.ok(r.refs.exports.some(x => x.exported === 'out' && x.local === 'y'));
  assert.ok(r.refs.exports.some(x => x.spec === './d'));
  assert.ok(r.refs.imports.some(x => x.spec === './e' && x.reexport));
  assert.ok(r.refs.exports.some(x => x.exported === 'default'));
});

test('resolves extension variants and builds imports, exports and implements edges', () => {
  const files = new Set(['src/a.ts', 'src/b.ts', 'src/i.ts', 'src/barrel.ts']);
  assert.deepEqual(specCandidates('src/a.ts', './b.js').slice(0, 2), ['src/b.js', 'src/b.ts']);
  assert.equal(resolveSpec('src/a.ts', './missing', files), null);
  const records = [
    { file_path: 'src/a.ts', refs: { imports: [{ spec: './barrel', names: ['*'], bindings:[{local:'ns',imported:'*'}], line: 1 }], exports: [], implements: [{ cls: 'C', iface: 'ns.I', line: 4 }] }, names: ['src/a.ts#C'] },
    { file_path: 'src/barrel.ts', refs: { imports: [{ spec: './i', names: ['I'], line: 1, reexport: true }], exports: [{ exported: 'I', local: 'I', spec: './i', line: 1 }], implements: [] }, names: [] },
    { file_path: 'src/i.ts', refs: { imports: [], exports: [], implements: [] }, names: ['src/i.ts#I'] },
    { file_path: 'src/b.ts', refs: { imports: [], exports: [], implements: [] }, names: ['src/b.ts#B'] },
  ];
  const result = buildEdges(records, files);
  assert.ok(result.edges.some(e => e.type === 'IMPLEMENTS' && e.to === 'src/i.ts#I'));
  assert.ok(result.edges.some(e => e.type === 'IMPORTS'));
  assert.ok(result.edges.every(e => e.to));
});

test('Babel extraction adds class methods and scope-aware call references', async () => {
  const { extractAst } = await import('../../src/ast.js');
  const r = extractAst('src/a.ts', `import { run as execute } from './b.js';
export class A { method() { execute(); this.other(); Local.go(); } other() {} }
export function top(run: () => void) { run(); execute(); }`);
  assert.ok(r.nodes.some(n => n.qualified_name === 'src/a.ts#A.method' && n.name === 'method' && n.kind === 'Method'));
  assert.ok(r.refs.calls.some(c => c.from === 'src/a.ts#A.method' && c.target.kind === 'import' && c.target.imported === 'run'), JSON.stringify(r.refs.calls));
  assert.ok(r.refs.calls.some(c => c.from === 'src/a.ts#A.method' && c.target.kind === 'this' && c.target.method === 'other'));
  assert.ok(!r.refs.calls.some(c => c.from === 'src/a.ts#top' && c.target.name === 'run'));
});

test('Babel handles CommonJS and dynamic imports while ignoring shadowed require', async () => {
  const { extractAst } = await import('../../src/ast.js');
  const r = extractAst('a.cjs', `const { x: local } = require('./x');
const ns = require('./ns'); const value = require('./pkg').item;
const lazy = import('./lazy'); function f(require) { require('fake'); }
module.exports = { local, run: function run() {} }; exports.other = () => 1;`);
  assert.ok(r.refs.imports.some(i => i.spec === './x' && i.names.includes('x')));
  assert.ok(r.refs.imports.some(i => i.spec === './ns' && i.names.includes('*')));
  assert.ok(r.refs.imports.some(i => i.spec === './pkg' && i.names.includes('item')));
  assert.ok(r.refs.imports.some(i => i.spec === './lazy'));
  assert.ok(!r.refs.imports.some(i => i.spec === 'fake'));
  assert.ok(r.refs.exports.some(e => e.exported === 'other'));
  assert.ok(r.nodes.some(n => n.qualified_name === 'a.cjs#run'));
});

test('Phase 2: variables, class members, default expressions and calls keep their semantic kinds', () => {
  const r = extractAst('src/phase2.jsx', `
    export const db = new Db();
    export const x = foo();
    export const Widget = class extends React.Component {};
    function makeValue() {}
    class Plain { value = 1; callValue = makeValue(); callback = () => Local.staticMethod(); }
    export default () => {};
    function outer() { function Local() {} Local(); }
    class Local {}
    Local.staticMethod();
    function shadow() { const Local = {}; Local.staticMethod(); }
  `);
  assert.equal(r.nodes.find(n => n.name === 'db').kind, 'Variable');
  assert.equal(r.nodes.find(n => n.name === 'x').kind, 'Variable');
  assert.equal(r.nodes.find(n => n.name === 'Widget').kind, 'Component');
  assert.ok(!r.nodes.some(n => n.name === 'value'));
  assert.ok(r.nodes.some(n => n.qualified_name === 'src/phase2.jsx#Plain.callback' && n.kind === 'Method'));
  assert.ok(r.refs.calls.some(c => c.from === 'src/phase2.jsx#Plain' && c.target.kind === 'local' && c.target.name === 'makeValue'));
  assert.ok(r.nodes.some(n => n.qualified_name === 'src/phase2.jsx#default'));
  assert.ok(!r.refs.calls.some(c => c.target.kind === 'local' && c.target.name === 'Local'));
  assert.ok(r.refs.calls.some(c => c.target.kind === 'local' && c.target.name === 'Local.staticMethod' && c.from === 'src/phase2.jsx'));
  assert.ok(!r.refs.calls.some(c => c.target.kind === 'local' && c.from === 'src/phase2.jsx#shadow'));
});

test('Phase 2: local calls resolve only program-scope bindings and exports try every star', () => {
  const files = new Set(['a.js', 'bad.js', 'good.js', 'consumer.js']);
  const records = [
    { file_path:'a.js', refs:{ exports:[{exported:'*',spec:'./bad'},{exported:'*',spec:'./good'}], imports:[], implements:[] }, names:[] },
    { file_path:'bad.js', refs:{ exports:[], imports:[], implements:[] }, names:[] },
    { file_path:'good.js', refs:{ exports:[{exported:'wanted',local:'wanted'}], imports:[], implements:[] }, names:['good.js#wanted'] },
    { file_path:'consumer.js', refs:{ imports:[{spec:'./a',names:['wanted'],bindings:[{local:'wanted',imported:'wanted'}]}],exports:[],implements:[],calls:[{from:'consumer.js#run',line:1,target:{kind:'import',spec:'./a',imported:'wanted'}}] }, names:[] },
  ];
  const source = extractAst('scope.js', `function top(){ function hidden() {} hidden(); obj.method(); } const obj = {};`);
  assert.ok(!source.refs.calls.some(c => c.target.kind === 'local'));
  const edges = buildEdges(records, files).edges;
  assert.ok(edges.some(e => e.type === 'CALLS' && e.from === 'consumer.js#run' && e.to === 'good.js#wanted'));
});

test('buildEdges resolves local and imported calls only to existing nodes', async () => {
  const { extractAst, buildEdges } = await import('../../src/ast.js');
  const a = extractAst('a.js', `import { b } from './b.js'; export function a(){ b(); local(); } function local(){}`);
  const b = extractAst('b.js', `export function b(){}`);
  const records = [a, b].map(r => ({ file_path: r.file_path, refs: r.refs, names: r.nodes.map(n => n.qualified_name) }));
  const result = buildEdges(records, new Set(['a.js', 'b.js']));
  assert.ok(result.edges.some(e => e.type === 'CALLS' && e.from === 'a.js#a' && e.to === 'b.js#b'));
  assert.ok(result.edges.some(e => e.type === 'CALLS' && e.to === 'a.js#local'));
  assert.ok(result.edges.every(e => [...new Set(records.flatMap(r => r.names))].includes(e.to)));
});

test('CALLS resolves imported classes, namespace and CommonJS bindings through re-exports', async () => {
  const { extractAst, buildEdges } = await import('../../src/ast.js');
  const records = [
    extractAst('a.js', `import Thing, { run as go } from './defs.js'; import * as ns from './barrel.js';
      const req = require('./defs.js'); const { fn: localFn } = require('./defs.js');
      export class C { method() { C.own(); Thing.staticFn(); go(); ns.tool(); req.tool(); localFn(); require('./defs.js').a(); } static own() {} }`),
    extractAst('barrel.js', `export { tool } from './defs.js';`),
    extractAst('defs.js', `export default class Thing { static staticFn() {} }
      export function run() {} export function tool() {} export function fn() {} export function a() {}`),
  ].map(r => ({ file_path:r.file_path, refs:r.refs, names:r.nodes.map(n => n.qualified_name) }));
  const edges = buildEdges(records, new Set(records.map(r => r.file_path))).edges.filter(e => e.type === 'CALLS');
  const targets = new Set(edges.map(e => e.to));
  for (const name of ['Thing.staticFn','run','tool','fn','a']) assert.ok(targets.has(`defs.js#${name}`), name);
  assert.ok(edges.some(e => e.to === 'a.js#C.own'));
  assert.ok(edges.some(e => e.to === 'defs.js#tool'));
});
