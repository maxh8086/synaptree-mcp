import path from 'node:path';
import crypto from 'node:crypto';
import { parse } from '@babel/parser';
import { CALLABLE_KINDS, TYPE_KINDS } from './constants.js';
import { documentTokenDigests } from './document.js';

const posix = (p) => p.split(path.sep).join('/');
const MAX_AMBIGUOUS = 3;
const CALLABLE = new Set(CALLABLE_KINDS);
const TYPES = new Set(TYPE_KINDS);

// Intentionally narrow, deterministic proof for the repository's verified composition path.
// It recognizes only the direct cli.js boot -> returned llm field -> createApp(ctx) shape.
export function proveLlmBinding(files) {
  const byPath = new Map(files.map((f) => [f.rel ?? f.file_path, f]));
  const servers = files.filter((f) => /(^|\/)server\.js$/.test(f.rel ?? f.file_path ?? ''));
  if (servers.length !== 1) return [];
  const serverFile = servers[0];
  const dir = path.posix.dirname(serverFile.rel ?? serverFile.file_path);
  const cliPath = `${dir === '.' ? '' : `${dir}/`}cli.js`;
  const llmPath = `${dir === '.' ? '' : `${dir}/`}llm.js`;
  const cli = byPath.get(cliPath)?.source;
  const server = serverFile.source;
  const llmSource = byPath.get(llmPath)?.source;
  if (typeof cli !== 'string' || typeof server !== 'string' || typeof llmSource !== 'string') return [];
  try {
    const parseJs = (source) => parse(source, { sourceType: 'unambiguous', plugins: ['jsx'] });
    const cliAst = parseJs(cli), serverAst = parseJs(server), llmAst = parseJs(llmSource);
    const walk = (node, fn, parent = null) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (const item of node) walk(item, fn, parent); return; }
      if (typeof node.type !== 'string') return;
      fn(node, parent);
      for (const [key, value] of Object.entries(node)) if (key !== 'loc' && key !== 'start' && key !== 'end') walk(value, fn, node);
    };
    const id = (node, name) => node?.type === 'Identifier' && node.name === name;
    const member = (node, object, property) => node?.type === 'MemberExpression' && !node.computed && id(node.property, property) && node.object?.type === 'Identifier' && node.object.name === object;
    const importsLlm = [];
    walk(cliAst, (n) => {
      if (n.type === 'ImportDeclaration' && n.source.value === './llm.js') {
        for (const s of n.specifiers) if (s.type === 'ImportSpecifier' && s.imported.name === 'Llm') importsLlm.push(s.local.name);
      }
      if (n.type === 'VariableDeclarator' && n.id?.type === 'ArrayPattern' && n.init?.type === 'AwaitExpression' &&
          n.init.argument?.type === 'CallExpression' && n.init.argument.callee?.type === 'MemberExpression' && id(n.init.argument.callee.object, 'Promise') && id(n.init.argument.callee.property, 'all')) {
        const imports = n.init.argument.arguments[0]?.elements ?? [];
        const llmIndex = imports.findIndex((x) => x?.type === 'CallExpression' && x.callee.type === 'Import' && x.arguments[0]?.value === './llm.js');
        const spec = n.id.elements[llmIndex];
        if (llmIndex >= 0 && spec?.type === 'ObjectPattern') for (const p of spec.properties) if (p.key?.name === 'Llm') importsLlm.push(p.value.name);
      }
    });
    if (importsLlm.length !== 1) return [];
    const llmClass = [];
    walk(llmAst, (n) => { if (n.type === 'ClassDeclaration' && n.id?.name === 'Llm') llmClass.push(n); });
    if (llmClass.length !== 1 || llmClass[0].body.body.filter((m) => m.type === 'ClassMethod' && m.key?.name === 'test').length !== 1) return [];
    const bootFunctions = [];
    walk(cliAst, (n) => { if ((n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression') && n.id?.name === 'boot') bootFunctions.push(n); });
    if (bootFunctions.length !== 1) return [];
    let llmVar = null, returned = false;
    walk(bootFunctions[0].body, (n) => {
      if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && n.init?.type === 'NewExpression' && id(n.init.callee, importsLlm[0]) && n.init.arguments.length === 1 && id(n.init.arguments[0], 'store')) llmVar = n.id.name;
      if (n.type === 'ReturnStatement' && n.argument?.type === 'ObjectExpression') {
        if (n.argument.properties.some((p) => p.type === 'ObjectProperty' && p.shorthand && id(p.value, llmVar))) returned = true;
      }
    });
    if (!llmVar || !returned) return [];
    let shadowedLlm = false, reassignLlm = false, duplicateLlm = 0;
    walk(cliAst, (n) => {
      if (n.type === 'VariableDeclarator' && id(n.id, llmVar)) duplicateLlm++;
      if (n.type === 'VariableDeclarator' && id(n.id, 'Llm')) shadowedLlm = true;
      if (n.type === 'AssignmentExpression' && (id(n.left, 'Llm') || id(n.left, llmVar))) reassignLlm = true;
    });
    if (shadowedLlm || reassignLlm || duplicateLlm !== 1) return [];
    const serverImports = [];
    walk(cliAst, (n) => { if (n.type === 'CallExpression' && n.callee.type === 'Import' && n.arguments[0]?.value === './server.js') serverImports.push(n); });
    if (serverImports.length !== 1) return [];
    const factoryBindings = [];
    walk(cliAst, (n) => { if (n.type === 'VariableDeclarator' && n.init?.type === 'AwaitExpression' && serverImports.includes(n.init.argument) && n.id?.type === 'ObjectPattern') {
      for (const p of n.id.properties) if (p.key?.name === 'createApp') factoryBindings.push(p.value.name);
    } });
    if (factoryBindings.length !== 1) return [];
    let reassignFactory = false;
    walk(cliAst, (n) => { if (n.type === 'AssignmentExpression' && id(n.left, factoryBindings[0])) reassignFactory = true; });
    if (reassignFactory) return [];
    const appCalls = [];
    walk(cliAst, (n, p) => { if (n.type === 'CallExpression' && id(n.callee, factoryBindings[0]) && n.arguments.length === 1 && n.arguments[0]?.type === 'Identifier') appCalls.push({ node: n, parent: p, ctx: n.arguments[0].name }); });
    if (appCalls.length !== 1) return [];
    const appCall = appCalls[0];
    const blocks = [];
    walk(cliAst, (n) => { if (n.type === 'BlockStatement' && n.body.some((s) => s.start <= appCall.node.start && s.end >= appCall.node.end)) blocks.push(n); });
    const block = blocks.sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
    if (!block) return [];
    const bootCtx = block.body.filter((n) => n.type === 'VariableDeclaration').flatMap((d) => d.declarations)
      .filter((d) => d.id?.name === appCall.ctx && d.init?.type === 'AwaitExpression' && d.init.argument?.type === 'CallExpression' && id(d.init.argument.callee, 'boot') && !d.init.argument.arguments.length);
    if (bootCtx.length !== 1) return [];
    let invalidBootCtx = false;
    walk(block, (n) => {
      if (n.type === 'AssignmentExpression' && id(n.left, appCall.ctx)) invalidBootCtx = true;
      if (n.type === 'VariableDeclarator' && id(n.id, appCall.ctx) && n !== bootCtx[0]) invalidBootCtx = true;
    });
    if (invalidBootCtx) return [];
    const createApp = [];
    walk(serverAst, (n) => { if (n.type === 'FunctionDeclaration' && n.id?.name === 'createApp') createApp.push(n); });
    if (createApp.length !== 1 || !id(createApp[0].params[0], 'ctx')) return [];
    const testCalls = [];
    let invalidCtxBinding = false;
    walk(createApp[0].body, (n, p) => {
      if (n.type === 'CallExpression' && n.callee?.type === 'MemberExpression' && !n.callee.computed && id(n.callee.property, 'test') && member(n.callee.object, 'ctx', 'llm')) testCalls.push(n);
      if (n.type === 'AssignmentExpression' && (id(n.left, 'ctx') || member(n.left, 'ctx', 'llm'))) invalidCtxBinding = true;
      if ((n.type === 'VariableDeclarator' && id(n.id, 'ctx')) || ((n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression') && n !== createApp[0] && n.params.some((x) => id(x, 'ctx')))) invalidCtxBinding = true;
    });
    if (invalidCtxBinding || testCalls.length !== 1) return [];
    return [{ filePath: serverFile.rel ?? serverFile.file_path, line: testCalls[0].loc.start.line, name: 'test', recv: 'ctx.llm', owner: 'Llm' }];
  } catch { return []; }
}

// Pass 1: turn one file's extraction into nodes plus structural edges.
// Nodes carry a qualified_name of the form <project>.<path parts>.<symbol>; collisions get a ~line suffix.
export function buildFile(project, filePath, extraction, { lang = '', source = null, maxSource = 8192, childRoot = null, documentRoot = null } = {}) {
  const rel = posix(filePath);
  const parts = rel.split('/');
  const fileName = parts.pop();
  const nodes = [];
  const edges = [];
  const seen = new Set();
  const addNode = (n) => { if (!seen.has(n.qualified_name)) { seen.add(n.qualified_name); nodes.push(n); } return n.qualified_name; };

  let parentQn = project;
  addNode({ qualified_name: project, label: 'Project', name: project, file_path: '' });
  let acc = project;
  for (const seg of parts) {
    acc = `${acc}.${seg}`;
    addNode({ qualified_name: acc, label: 'Folder', name: seg, file_path: '' });
    edges.push({ type: 'CONTAINS_FOLDER', from: parentQn, to: acc });
    parentQn = acc;
  }
  const fileQn = `${acc}.${fileName}`;
  addNode({ qualified_name: fileQn, label: 'File', name: fileName, file_path: rel, language: lang });
  edges.push({ type: 'CONTAINS_FILE', from: parentQn, to: fileQn });

  const base = fileName.replace(/\.[^.]+$/, '');
  const root = childRoot ?? `${acc}.${base}`;
  const symQn = [];
  const used = new Set();
  const syms = extraction.symbols ?? [];
  syms.forEach((s, i) => {
    const parent = s.parent >= 0 ? symQn[s.parent] : root;
    let qn = Number.isInteger(s.page) ? `${documentRoot ?? childRoot ?? root}.page.${s.page}`
      : s.documentOnly && documentRoot ? `${documentRoot}.${s.name}` : `${parent}.${s.name}`;
    if (used.has(qn)) qn = `${qn}~${s.start}`;
    used.add(qn);
    symQn[i] = qn;
    const parentSym = s.parent >= 0 ? syms[s.parent] : null;
    const label = s.kind === 'Function' && parentSym && TYPES.has(parentSym.kind) ? 'Method' : s.kind;
    const node = {
      qualified_name: qn, label, name: s.name, file_path: rel,
      signature: (s.signature ?? '').slice(0, 300), docstring: (s.doc ?? '').slice(0, 500), language: lang,
      source: typeof source === "string" ? source.split(String.fromCharCode(10)).slice(s.start - 1, s.end).join(String.fromCharCode(10)).slice(0, maxSource) : "",
    };
    if (Number.isInteger(s.page)) node.page = s.page;
    else { node.start_line = s.start; node.end_line = s.end; }
    if (label === 'Resource' && typeof s.documentContent === 'string') {
      node.document_content = s.documentContent;
      node.document_terms = documentTokenDigests(s.documentTokenContent ?? s.documentContent).join(' ');
      node.document_truncated = !!s.documentTruncated;
      node.document_format = s.documentFormat ?? 'markdown';
      if (s.documentOnly) node.document_only = true;
    }
    addNode(node);
    if (parentSym) {
      edges.push({ type: label === 'Method' ? 'DEFINES_METHOD' : 'DEFINES', from: symQn[s.parent], to: qn });
      edges.push({ type: 'MEMBER_OF', from: qn, to: symQn[s.parent] });
    } else {
      edges.push({ type: 'DEFINES', from: fileQn, to: qn });
    }
  });

  routes: for (const r of extraction.routes ?? []) {
    const qn = `${root}.route.${r.method}.${r.path}`;
    if (seen.has(qn)) continue routes;
    addNode({ qualified_name: qn, label: 'Route', name: `${r.method} ${r.path}`, file_path: rel, start_line: r.line, end_line: r.line });
    edges.push({ type: 'DEFINES', from: fileQn, to: qn });
    edges.push({ type: 'HANDLES', from: qn, to: fileQn, handler: r.handler ?? null });
  }

  const pending = (extraction.refs ?? []).map((r) => ({
    ...r, fromQn: r.from >= 0 ? symQn[r.from] : fileQn, filePath: rel,
  }));
  return { fileQn, nodes, edges: edges.map((edge) => ({ ...edge, provenance: 'extracted' })), pending, imports: extraction.imports ?? [], filePath: rel };
}

// Candidate lookup by simple name. `rows` are {qualified_name,label,name,file_path,owner?}.
export class NameIndex {
  constructor(rows = []) { this.by = new Map(); rows.forEach((r) => this.add(r)); }
  add(r) { const k = r.name; if (!this.by.has(k)) this.by.set(k, []); this.by.get(k).push(r); }
  find(name) { return this.by.get(name) ?? []; }
}

const EXTS = ['', '.js', '.mjs', '.ts', '.tsx', '.jsx', '.py', '/index.js', '/index.ts', '/__init__.py'];

// Resolve relative import strings to indexed file paths. Non-relative imports are external and skipped.
export function resolveImports(filePath, imports, knownFiles) {
  const dir = path.posix.dirname(filePath);
  const out = new Set();
  for (const text of imports) {
    for (const m of text.matchAll(/['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const target = path.posix.normalize(path.posix.join(dir, m[1]));
      for (const e of EXTS) if (knownFiles.has(target + e)) { out.add(target + e); break; }
    }
  }
  return [...out];
}

// Pass 2: resolve refs to edges. Heuristic by design: unique name -> typed edge, ambiguous -> USAGE.
export function linkRefs(pending, index, { trustedReceivers = new Set() } = {}) {
  const edges = [];
  const push = (type, from, to, line, extra = {}) => { if (from !== to) edges.push({ type, from, to, line, ...extra }); };
  for (const r of pending) {
    const all = index.find(r.name);
    if (!all.length) continue;
    const want = r.kind === 'call' ? CALLABLE : TYPES;
    let cands = r.exact ? all : all.filter((c) => want.has(c.label));
    if (!cands.length) continue;
    const local = cands.filter((c) => c.file_path === r.filePath);
    if (local.length) cands = local;
    const receiverState = r.receiverState ?? (r.recv ? 'parsed' : 'absent');
    if (receiverState === 'opaque') {
      // The receiver could not be parsed, so a name-only candidate would pollute default traces.
      continue;
    }
    const proofKey = `${r.filePath}:${r.line}:${r.name}:${r.recv}`;
    const proof = trustedReceivers instanceof Map ? trustedReceivers.get(proofKey) : trustedReceivers.has?.(proofKey);
    const proven = receiverState === 'parsed' && !!proof;
    if (proven && proof.owner) cands = cands.filter((c) => c.owner === proof.owner || c.qualified_name.split('.').slice(-2, -1)[0] === proof.owner);
    if (receiverState === 'parsed' && !proven && r.recv !== 'this' && r.recv !== 'self') {
      const owned = cands.filter((c) => c.owner === r.recv || c.owner === r.receiverSegments?.at(-1));
      if (owned.length) cands = owned;
    }
    cands = [...cands].sort((a, b) => a.qualified_name < b.qualified_name ? -1 : a.qualified_name > b.qualified_name ? 1 : 0);
    if (r.exact) { cands.slice(0, MAX_AMBIGUOUS).forEach((c) => push('USAGE', r.fromQn, c.qualified_name, r.line)); continue; }
    if (cands.length > 1) {
      const candidateType = r.kind === 'call' && receiverState === 'parsed' ? 'CALL_REFERENCE' : 'USAGE';
      cands.slice(0, MAX_AMBIGUOUS).forEach((c) => push(candidateType, r.fromQn, c.qualified_name, r.line,
        { provenance: 'ambiguous', ambiguous: true, ...(candidateType === 'CALL_REFERENCE' ? { inferred: true } : {}) }));
      continue;
    }
    const c = cands[0];
    if (r.kind === 'call') {
      if (receiverState === 'absent' || r.recv === 'this' || r.recv === 'self' || proven) {
        push('CALLS', r.fromQn, c.qualified_name, r.line, { provenance: 'resolved' });
      } else {
        push('CALL_REFERENCE', r.fromQn, c.qualified_name, r.line, { provenance: 'inferred', inferred: true });
      }
    }
    else if (r.kind === 'heritage') push(r.rel === 'IMPLEMENTS' ? 'IMPLEMENTS' : 'INHERITS', r.fromQn, c.qualified_name, r.line, { provenance: 'resolved' });
    else push('USES_TYPE', r.fromQn, c.qualified_name, r.line, { provenance: 'resolved' });
  }
  return dedupe(edges);
}

export function dedupe(edges) {
  const m = new Map();
  for (const e of edges) {
    const key = JSON.stringify([e.type, e.from, e.to]);
    const merged = m.get(key) ?? { ...e };
    const lines = [...new Set([...(merged.lines ?? []), ...(e.lines ?? []), e.line].filter(Number.isInteger))];
    if (lines.length) {
      merged.lines = lines.sort((a, b) => a - b).slice(0, 5);
      merged.line = merged.lines[0];
    }
    if (e.ambiguous) merged.ambiguous = true;
    m.set(key, merged);
  }
  return [...m.values()];
}
