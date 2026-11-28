import assert from 'node:assert/strict';
import test from 'node:test';
import { findDuplicateBodies, requireParserTree } from '../../src/duplicates.js';

test('finds named JavaScript declarations, generators, expressions, arrows, methods, and fields', async () => {
  const source = `
export function first(value) { const result = value + 2; return result; }
function second(value) { const result = value + 2; return result; }
function* third(value) { const result = value + 2; yield result; }
function* fourth(value) { const result = value + 2; yield result; }
const fifth = function (value) { const result = value + 2; return result; };
const sixth = function (value) { const result = value + 2; return result; };
const seventh = (value) => { const result = value + 2; return result; };
const eighth = (value) => { const result = value + 2; return result; };
class One { method(value) { const result = value + 2; return result; } field = (value) => { const result = value + 2; return result; }; }
class Two { other(value) { const result = value + 2; return result; } fieldTwo = (value) => { const result = value + 2; return result; }; }
const object = { objectMethod(value) { const result = value + 2; return result; }, otherMethod(value) { const result = value + 2; return result; } };
const callback = (value) => value + 2;
`;
  const findings = await findDuplicateBodies('src/example.js', source);
  assert.equal(findings.length, 12);
  assert.deepEqual(findings.map((finding) => finding.rule),
    Array(12).fill('synaptree-duplicate-function-body'));
  assert.deepEqual(findings.map((finding) => finding.path), Array(12).fill('src/example.js'));
  assert.ok(findings.every((finding) => finding.severity === 'ERROR'));
  assert.ok(findings[0].message.includes('second') && findings[0].message.includes('first'));
  assert.ok(findings.some((finding) => finding.message.includes('sixth')));
  assert.ok(findings.some((finding) => finding.message.includes('eighth')));
  assert.ok(findings.some((finding) => finding.message.includes('other')));
  assert.ok(findings.some((finding) => finding.message.includes('fieldTwo')));
  assert.ok(findings.some((finding) => finding.message.includes('otherMethod')));
  assert.ok(findings.every((finding) => finding.line > 1));
});

test('finds TypeScript and TSX functions', async () => {
  const ts = `function first(value: number) { const local = value * 3; return local; }
function second(value: number) { const local = value * 3; return local; }
const third = (value: number): number => { const local = value * 3; return local; };
const fourth = (value: number): number => { const local = value * 3; return local; };`;
  assert.equal((await findDuplicateBodies('src/example.ts', ts)).length, 3);

  const tsx = `const First = (value: string) => { const local = value.trim(); return <span>{local}</span>; };
const Second = (value: string) => { const local = value.trim(); return <span>{local}</span>; };`;
  const findings = await findDuplicateBodies('src/example.tsx', tsx);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 2);
});

test('finds function expressions bound to class fields', async () => {
  const source = `class One { first = function (value) { const local = value + 1; return local; }; }
class Two { second = function (value) { const local = value + 1; return local; }; }`;
  const findings = await findDuplicateBodies('src/example.js', source);
  assert.equal(findings.length, 1);
  assert.ok(findings[0].message.includes('second') && findings[0].message.includes('first'));

  const generators = `const first = function* (value) { yield value; };
const second = function* (value) { yield value; };`;
  assert.equal((await findDuplicateBodies('src/example.js', generators)).length, 1);
});

test('finds named expression-bodied arrow functions', async () => {
  const source = `const first = (value) => value.trim();
const second = (value) => value.trim();`;
  const findings = await findDuplicateBodies('src/example.jsx', source);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 2);
});

test('finds Python functions, methods, and async functions', async () => {
  const source = `def first(value):
    local = value * 3
    return local

def second(value):
    local = value * 3
    return local

async def third(value):
    local = value * 3
    return local

async def fourth(value):
    local = value * 3
    return local

class One:
    def method(self, value):
        local = value * 3
        return local

class Two:
    def other(self, value):
        local = value * 3
        return local
`;
  const findings = await findDuplicateBodies('src/example.py', source);
  assert.equal(findings.length, 3);
  assert.deepEqual(findings.map((finding) => finding.line), [5, 13, 23]);
});

test('compares comments-insensitively and keeps string contents and async/generator markers', async () => {
  const js = `function first(value) { return value + "one"; }
function second(value) { /* ignored */ return value + "two"; }
async function asyncFirst(value) { return value; }
function syncSecond(value) { return value; }
function* generatorFirst(value) { return value; }
function generatorSecond(value) { return value + 3; }
function sameComments(value) { return value + 1; }
function commentsIgnored(value) { /* ignored */ return value + 1; }
`;
  const findings = await findDuplicateBodies('src/example.js', js);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 8);

  const py = `async def first(value):
    return value
def second(value):
    return value
`;
  assert.deepEqual(await findDuplicateBodies('src/example.py', py), []);
});

test('distinguishes different syntax nesting and return structure', async () => {
  const py = `def a(x):
    if x:
        f()
        g()

def b(x):
    if x:
        f()
    g()
`;
  assert.deepEqual(await findDuplicateBodies('src/example.py', py), []);

  const js = `function a(f){ return
f(); }
function b(f){ return f(); }
`;
  assert.deepEqual(await findDuplicateBodies('src/example.js', js), []);
});

test('ignores Python indentation width when syntax structure is unchanged', async () => {
  const py = `def first(value):
  if value:
    return value + 1

def second(value):
    if value:
        return value + 1
`;
  const findings = await findDuplicateBodies('src/example.py', py);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 5);
});

test('ignores different bodies, parameter order, same names, and empty bodies', async () => {
  const js = `function first(a, b) { return a - b; }
function different(a, b) { return a + b; }
function extra(a, b) { const value = a - b; return value; }
function swapped(b, a) { return a - b; }
class One { same(value) { return value + 1; } }
class Two { same(value) { return value + 1; } }
function empty() {}
function alsoEmpty() { /* comment only */ }
function onlyOne(value) { return value; }
`;
  assert.deepEqual(await findDuplicateBodies('src/example.js', js), []);

  const py = `def empty():
    pass
def also_empty():
    ...
def documented():
    """Only a docstring."""
def alone(value):
    return value
`;
  assert.deepEqual(await findDuplicateBodies('src/example.py', py), []);
});

test('ignores anonymous callbacks and unsupported extensions', async () => {
  assert.deepEqual(await findDuplicateBodies('src/callback.js',
    'items.map(function (value) { return value; });'), []);
  assert.deepEqual(await findDuplicateBodies('src/file.rb', 'def foo; end'), []);
});

test('a supported source without a parser tree fails closed', () => {
  assert.throws(() => requireParserTree(null, 'src/file.js'), /parser tree unavailable/);
});
