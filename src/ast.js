import path from 'node:path';
import parser from '@babel/parser';
import traverseModule from '@babel/traverse';
const traverse = traverseModule.default || traverseModule;
export const AST_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/i;
const norm = p => p.replaceAll('\\', '/').replace(/^\.\//, '');
const line = n => n?.loc?.start?.line || 1;
const endLine = n => n?.loc?.end?.line || line(n);
const compact = s => s.replace(/\s+/g, ' ').trim().slice(0, 300);
const nameOf = n => n?.name || (n?.type === 'StringLiteral' ? n.value : null);
const pascal = s => /^[A-Z]/.test(s || '');
const hasJsx = n => {
  let found = false;
  if (!n) return false;
  (function walk(x) {
    if (!x || typeof x !== 'object' || found) return;
    if (x.type === 'JSXElement' || x.type === 'JSXFragment') {
      found = true;
      return;
    }
    for (const v of Object.values(x)) Array.isArray(v) ? v.forEach(walk) : walk(v);
  })(n);
  return found;
};
const unwrap = n => {
  while (n && ['TSAsExpression', 'TSTypeAssertion', 'ParenthesizedExpression', 'TSNonNullExpression'].includes(n.type)) n = n.expression;
  return n;
};
const declarationName = d => d.id?.name || 'default';
const relSpec = s => s === '.' || s === '..' || s.startsWith('./') || s.startsWith('../');
const isRequireCall = p => p.isCallExpression() && p.get('callee').isIdentifier({
  name: 'require'
}) && !p.scope.getBinding('require') && p.node.arguments[0]?.type === 'StringLiteral';
function parse(relPath, source) {
  const ext = path.posix.extname(relPath).toLowerCase();
  const plugins = ['decorators-legacy'];
  if (['.ts', '.mts', '.cts'].includes(ext)) plugins.push('typescript');
  if (ext === '.tsx') plugins.push('typescript', 'jsx');
  if (['.js', '.jsx', '.mjs', '.cjs'].includes(ext)) plugins.push('jsx');
  return parser.parse(source, {
    sourceType: 'unambiguous',
    plugins
  });
}
// Module-level export surface for check_overlap, computed on first access through the non-enumerable moduleRefs getter
// of extractAst, so the code graph path does no extra work and its output is unchanged. Only top-level statements count:
// an export inside a namespace or declare module is not a module export. opaque is set for any export whose names are
// not all recorded: a destructuring export, a spread, method or computed key in module.exports, a non-literal
// module.exports, export =, or an unbound exports or module used in a form not modelled here. A bound exports or
// module is a local variable and is ignored.
function moduleSurface(ast, source) {
  const imports = [];
  const exports = [];
  let opaque = false;
  for (const stmt of ast.program.body) {
    if (stmt.type === 'ImportDeclaration') {
      imports.push({
        spec: stmt.source.value,
        bindings: stmt.specifiers.map(s => ({
          local: s.local.name,
          imported: s.type === 'ImportDefaultSpecifier' ? 'default' : s.type === 'ImportNamespaceSpecifier' ? '*' : nameOf(s.imported)
        }))
      });
    } else if (stmt.type === 'ExportNamedDeclaration') {
      const spec = stmt.source?.value || null;
      for (const s of stmt.specifiers) exports.push({
        exported: nameOf(s.exported),
        local: s.type === 'ExportNamespaceSpecifier' ? null : nameOf(s.local),
        spec
      });
      const d = stmt.declaration;
      if (d?.type === 'VariableDeclaration') {
        for (const x of d.declarations) {
          if (x.id.type === 'Identifier') exports.push({ exported: x.id.name, local: x.id.name, spec: null });
          else opaque = true;
        }
      } else if (d?.id?.name) exports.push({ exported: d.id.name, local: d.id.name, spec: null });
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      exports.push({ exported: 'default', local: stmt.declaration.id?.name ?? null, spec: null });
    } else if (stmt.type === 'ExportAllDeclaration') {
      exports.push({ exported: '*', local: null, spec: stmt.source.value });
    } else if (stmt.type === 'TSExportAssignment' || (stmt.type === 'TSImportEqualsDeclaration' && stmt.isExport)) {
      opaque = true;
    }
  }
  const propName = m => (!m.computed ? m.property.name : m.property.type === 'StringLiteral' ? m.property.value : null);
  const unbound = (p, node, name) => node?.type === 'Identifier' && node.name === name && !p.scope.getBinding(name);
  const exportsObject = (p, node) => unbound(p, node, 'exports')
    || (node?.type === 'MemberExpression' && unbound(p, node.object, 'module') && propName(node) === 'exports');
  traverse(ast, {
    AssignmentExpression(p) {
      const l = p.node.left;
      const right = unwrap(p.node.right);
      if (l.type === 'MemberExpression' && exportsObject(p, l.object)) {
        const name = propName(l);
        if (name === null) opaque = true;
        else exports.push({ exported: name, local: right?.type === 'Identifier' ? right.name : name, spec: null });
      } else if (l.type === 'MemberExpression' && unbound(p, l.object, 'module') && propName(l) === 'exports') {
        if (right?.type !== 'ObjectExpression') opaque = true;
        else for (const prop of right.properties) {
          const key = prop.key;
          if (prop.type === 'ObjectProperty' && !prop.computed && (key?.type === 'Identifier' || key?.type === 'StringLiteral')) {
            const value = unwrap(prop.value);
            exports.push({ exported: nameOf(key), local: value?.type === 'Identifier' ? value.name : nameOf(key), spec: null });
          } else opaque = true;
        }
      }
    },
    ReferencedIdentifier(p) {
      const name = p.node.name;
      if ((name !== 'exports' && name !== 'module') || p.scope.getBinding(name)) return;
      if (name === 'exports' && p.parentPath.isAssignmentExpression({ left: p.node })) return;
      if (p.parentPath.isMemberExpression({ object: p.node })) return;
      opaque = true;
    },
    MemberExpression(p) {
      if (!unbound(p, p.node.object, 'module') || propName(p.node) !== 'exports') return;
      if (p.parentPath.isMemberExpression({ object: p.node }) || p.parentPath.isAssignmentExpression({ left: p.node })) return;
      opaque = true;
    }
  });
  return { imports, exports, opaque };
}
export function extractAst(relPath, source) {
  relPath = norm(relPath);
  const ast = parse(relPath, source);
  const nodes = [{
    qualified_name: relPath,
    kind: 'Module',
    name: path.posix.basename(relPath),
    file_path: relPath,
    line: 1,
    end_line: ast.loc?.end.line || 1
  }];
  const refs = {
    imports: [],
    exports: [],
    implements: [],
    calls: []
  };
  const decls = new Map();
  const add = (name, kind, n, exported = false, headerEnd = n.end, qname = name) => {
    if (!name) name = 'default';
    const q = `${relPath}#${qname}`;
    if (decls.has(q)) return q;
    const signature = compact(source.slice(n.start, headerEnd));
    decls.set(q, {
      qualified_name: q,
      kind,
      name,
      file_path: relPath,
      line: line(n),
      end_line: endLine(n),
      signature,
      exported: !!exported
    });
    return q;
  };
  const topDecls = new WeakMap();
  const moduleName = relPath;
  for (const stmt of ast.program.body) {
    const d = stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration' ? stmt.declaration : stmt;
    if (!d) continue;
    if (d.type === 'FunctionDeclaration') {
      const nm = declarationName(d);
      topDecls.set(d, add(nm, pascal(nm) && hasJsx(d.body) ? 'Component' : 'Function', d, stmt.type.startsWith('Export'), d.body.start));
    }
    if (d.type === 'ClassDeclaration') {
      const nm = declarationName(d);
      const ext = d.superClass && source.slice(d.superClass.start, d.superClass.end);
      const comp = /(?:^|\.)(?:Component|PureComponent)$/.test(ext || '');
      const q = topDecls.set(d, add(nm, comp ? 'Component' : 'Class', d, stmt.type.startsWith('Export'), d.body.start));
      for (const im of d.implements || []) refs.implements.push({
        cls: nm,
        iface: source.slice(im.start, im.end),
        line: line(im)
      });
      for (const m of d.body.body) if ((m.type === 'ClassMethod' || m.type === 'ClassPrivateMethod' || ['ArrowFunctionExpression', 'FunctionExpression'].includes(m.value?.type)) && m.key) {
        const method = nameOf(m.key) || source.slice(m.key.start, m.key.end);
        const value = ['ArrowFunctionExpression', 'FunctionExpression'].includes(m.value?.type) ? m.value : null;
        const qname = `${nm}.${method}`;
        add(method, 'Method', m, false, (value?.body || m.body || m.key).start, qname);
      }
    }
    if (d.type === 'TSInterfaceDeclaration' || d.type === 'InterfaceDeclaration') topDecls.set(d, add(declarationName(d), 'Interface', d, stmt.type.startsWith('Export'), d.body.start));
    if (d.type === 'VariableDeclaration') for (const dec of d.declarations) {
      if (dec.id.type !== 'Identifier') continue;
      const init = unwrap(dec.init);
      if (!init) {
        if (stmt.type.startsWith('Export')) topDecls.set(dec, add(dec.id.name, 'Variable', dec, true, dec.end));
        continue;
      }
      const fn = ['ArrowFunctionExpression', 'FunctionExpression'].includes(init.type);
      const wrappedFn = init.type === 'CallExpression' && init.arguments.some(x => ['ArrowFunctionExpression', 'FunctionExpression'].includes(x.type));
      const jsx = hasJsx(fn ? init.body : wrappedFn ? init : null);
      const classExpr = init.type === 'ClassExpression';
      const comp = pascal(dec.id.name) && (jsx || classExpr && /(?:^|\.)(?:Component|PureComponent)$/.test(source.slice(init.superClass?.start, init.superClass?.end) || ''));
      if (fn || wrappedFn || classExpr) {
        const qname = add(dec.id.name, classExpr ? comp ? 'Component' : 'Class' : comp ? 'Component' : 'Function', dec, stmt.type.startsWith('Export'), dec.init.start);
        topDecls.set(dec, qname);
        if (classExpr) topDecls.set(init, qname);
      } else if (stmt.type.startsWith('Export')) topDecls.set(dec, add(dec.id.name, 'Variable', dec, true, dec.init.start));
      if (classExpr) for (const m of init.body.body) if ((m.type === 'ClassMethod' || m.type === 'ClassPrivateMethod' || ['ArrowFunctionExpression', 'FunctionExpression'].includes(m.value?.type)) && m.key) {
        const method = nameOf(m.key) || source.slice(m.key.start, m.key.end);
        add(method, 'Method', m, false, (m.value?.body || m.body || m.key).start, `${dec.id.name}.${method}`);
      }
      if (classExpr) for (const im of init.implements || []) refs.implements.push({
        cls: dec.id.name,
        iface: source.slice(im.start, im.end),
        line: line(im)
      });
    }
  }
  traverse(ast, {
    ImportDeclaration(p) {
      const spec = p.node.source.value;
      const names = [];
      const bindings = [];
      for (const s of p.node.specifiers) {
        const importedName = s.type === 'ImportDefaultSpecifier' ? 'default' : s.type === 'ImportNamespaceSpecifier' ? '*' : nameOf(s.imported);
        names.push(importedName);
        bindings.push({
          local: s.local.name,
          imported: importedName
        });
      }
      refs.imports.push({
        spec,
        names,
        line: line(p.node),
        reexport: false,
        bindings
      });
    },
    ExportNamedDeclaration(p) {
      const n = p.node;
      const spec = n.source?.value || null;
      if (spec) refs.imports.push({
        spec,
        names: n.specifiers.map(s => s.type === 'ExportNamespaceSpecifier' ? '*' : nameOf(s.local)),
        line: line(n),
        reexport: true
      });
      for (const s of n.specifiers) refs.exports.push({
        exported: nameOf(s.exported),
        local: nameOf(s.local),
        spec,
        line: line(s)
      });
      if (n.declaration) {
        const d = n.declaration;
        if (d.type === 'VariableDeclaration') {
          for (const x of d.declarations) if (x.id.type === 'Identifier') refs.exports.push({
            exported: x.id.name,
            local: x.id.name,
            spec: null,
            line: line(x)
          });
        } else if (d.id?.name) refs.exports.push({
          exported: d.id.name,
          local: d.id.name,
          spec: null,
          line: line(d)
        });
      }
    },
    ExportDefaultDeclaration(p) {
      const d = p.node.declaration;
      const expr = unwrap(d);
      if (['ArrowFunctionExpression', 'FunctionExpression'].includes(expr.type)) topDecls.set(d, add('default', 'Function', expr, true, expr.body.start, 'default'));
      else if (expr.type === 'CallExpression' && expr.arguments.some(x => ['ArrowFunctionExpression', 'FunctionExpression'].includes(x.type))) topDecls.set(d, add('default', 'Function', expr, true, expr.start, 'default'));
      refs.exports.push({
        exported: 'default',
        local: d.id?.name || (d.type === 'Identifier' ? d.name : 'default'),
        spec: null,
        line: line(p.node)
      });
    },
    ExportAllDeclaration(p) {
      const n = p.node;
      refs.imports.push({
        spec: n.source.value,
        names: ['*'],
        line: line(n),
        reexport: true
      });
      refs.exports.push({
        exported: '*',
        local: null,
        spec: n.source.value,
        line: line(n)
      });
    },
    Import(p) {
      const call = p.parentPath;
      const spec = call.node.arguments?.[0];
      if (spec?.type === 'StringLiteral') refs.imports.push({
        spec: spec.value,
        names: ['default'],
        line: line(call.node),
        reexport: false
      });
    },
    AssignmentExpression(p) {
      const l = p.node.left;
      const right = unwrap(p.node.right);
      let exported = null;
      if (l.type === 'MemberExpression' && !l.computed && (l.object.type === 'Identifier' && l.object.name === 'exports' || l.object.type === 'MemberExpression' && source.slice(l.object.start, l.object.end) === 'module.exports')) exported = nameOf(l.property);
      if (source.slice(l.start, l.end) === 'module.exports') {
        if (right.type === 'ObjectExpression') for (const prop of right.properties) if (prop.type === 'ObjectProperty') {
          const exportName = nameOf(prop.key);
          const value = unwrap(prop.value);
          if (['FunctionExpression', 'ArrowFunctionExpression'].includes(value.type)) add(value.id?.name || exportName, 'Function', value, true, value.body.start);
          refs.exports.push({
            exported: exportName,
            local: prop.value.name || value.id?.name || exportName,
            spec: null,
            line: line(prop)
          });
        } else if (right.type === 'Identifier') refs.exports.push({
          exported: 'default',
          local: right.name,
          spec: null,
          line: line(p.node)
        });else if (['FunctionExpression', 'ArrowFunctionExpression'].includes(right.type)) {
          const nm = right.id?.name || 'default';
          add(nm, 'Function', right, true, right.body.start);
          refs.exports.push({
            exported: 'default',
            local: nm,
            spec: null,
            line: line(p.node)
          });
        }
      } else if (exported) {
        if (['FunctionExpression', 'ArrowFunctionExpression'].includes(right.type)) add(exported, 'Function', right, true, right.body.start);
        refs.exports.push({
          exported,
          local: right.type === 'Identifier' ? right.name : exported,
          spec: null,
          line: line(p.node)
        });
      }
    },
    CallExpression(p) {
      const n = p.node;
      const callee = n.callee;
      if (isRequireCall(p)) {
        const spec = n.arguments[0].value;
        let names = ['*'];
        if (p.parentPath.isVariableDeclarator() && p.parentPath.node.id.type === 'ObjectPattern') names = p.parentPath.node.id.properties.map(x => nameOf(x.key));else if (p.parentPath.isMemberExpression() && !p.parentPath.node.computed) names = [nameOf(p.parentPath.node.property)];
        refs.imports.push({
          spec,
          names,
          line: line(n),
          reexport: false
        });
        return;
      }
      let from = moduleName;
      let owner = p;
      while (owner) {
        if (topDecls.has(owner.node)) {
          from = topDecls.get(owner.node);
          break;
        }
        if (['ClassMethod', 'ClassPrivateMethod', 'ClassProperty', 'ClassPrivateProperty'].includes(owner.node.type)) {
          const cls = owner.findParent(x => x.isClassDeclaration() || x.isClassExpression());
          const className = cls?.node.id?.name || topDecls.get(cls?.node)?.split('#').at(-1);
          if (className) from = `${relPath}#${className}${['ArrowFunctionExpression', 'FunctionExpression'].includes(owner.node.value?.type) || owner.node.type === 'ClassMethod' || owner.node.type === 'ClassPrivateMethod' ? `.${nameOf(owner.node.key)}` : ''}`;
          break;
        }
        owner = owner.parentPath;
      }
      let target = null;
      if (callee.type === 'Identifier') {
        const binding = p.scope.getBinding(callee.name);
        if (binding) {
          if (binding.path.isImportSpecifier() || binding.path.isImportDefaultSpecifier() || binding.path.isImportNamespaceSpecifier()) {
            const spec = binding.path.parent.source.value;
            target = {
              kind: 'import',
              spec,
              imported: binding.path.isImportDefaultSpecifier() ? 'default' : binding.path.isImportNamespaceSpecifier() ? '*' : nameOf(binding.path.node.imported)
            };
          } else if (binding.path.isVariableDeclarator() && isRequireNode(binding.path.node.init)) {
            const id = binding.path.node.id;
            const prop = id.type === 'ObjectPattern' && id.properties.find(x => (x.value?.name || x.argument?.name) === callee.name);
            target = {
              kind: 'import',
              spec: binding.path.node.init.arguments[0].value,
              imported: prop ? nameOf(prop.key) : 'default'
            };
          } else if ((binding.path.isFunctionDeclaration() || binding.path.isClassDeclaration() || binding.path.isVariableDeclarator()) && binding.scope.path.isProgram()) target = {
            kind: 'local',
            name: callee.name
          };
        }
      } else if (callee.type === 'MemberExpression' && !callee.computed) {
        const member = nameOf(callee.property);
        if (callee.object.type === 'ThisExpression') {
          const classPath = p.findParent(x => x.isClassDeclaration() || x.isClassExpression());
          const cls = classPath?.node.id?.name || topDecls.get(classPath?.node)?.split('#').at(-1);
          if (cls) target = {
            kind: 'this',
            cls,
            method: member
          };
        } else if (callee.object.type === 'CallExpression' && callee.object.callee.type === 'Identifier' && callee.object.callee.name === 'require' && !p.scope.getBinding('require') && callee.object.arguments[0]?.type === 'StringLiteral') target = {
          kind: 'import',
          spec: callee.object.arguments[0].value,
          imported: member
        };else if (callee.object.type === 'Identifier') {
          const b = p.scope.getBinding(callee.object.name);
          if (b?.path.isImportNamespaceSpecifier()) target = {
            kind: 'import',
            spec: b.path.parent.source.value,
            imported: '*',
            member
          };else if (b?.path.isImportSpecifier() || b?.path.isImportDefaultSpecifier()) target = {
            kind: 'import',
            spec: b.path.parent.source.value,
            imported: b.path.isImportDefaultSpecifier() ? 'default' : nameOf(b.path.node.imported),
            member
          };else if (b?.path.isVariableDeclarator() && isRequireNode(b.path.node.init)) target = {
            kind: 'import',
            spec: b.path.node.init.arguments[0].value,
            imported: '*',
            member
          };else if (b?.path.isClassDeclaration() && b.scope.path.isProgram()) target = {
            kind: 'local',
            name: `${callee.object.name}.${member}`
          };
        }
      }
      if (target) refs.calls.push({
        from,
        line: line(n),
        target
      });
    }
  });
  nodes.push(...decls.values());
  const out = {
    file_path: relPath,
    nodes,
    refs
  };
  let surface = null;
  Object.defineProperty(out, 'moduleRefs', { enumerable: false, get: () => (surface ??= moduleSurface(ast, source)) });
  return out;
}
const isRequireNode = n => n?.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'require' && n.arguments[0]?.type === 'StringLiteral';
export function specCandidates(fromFile, spec) {
  if (!relSpec(spec)) return [];
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(norm(fromFile)), spec));
  if (base === '..' || base.startsWith('../')) return [];
  const out = [base];
  if (/\.(js|jsx|mjs|cjs)$/i.test(base)) out.push(base.replace(/\.(js|jsx|mjs|cjs)$/i, ext => ({
    '.js': '.ts',
    '.jsx': '.tsx',
    '.mjs': '.mts',
    '.cjs': '.cts'
  })[ext.toLowerCase()]));
  const exts = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.d.ts'];
  for (const ext of exts) out.push(base + ext);
  for (const ext of exts) out.push(base.replace(/\/$/, '') + '/index' + ext);
  return [...new Set(out.map(norm))].filter(p => p !== '..' && !p.startsWith('../'));
}
export function resolveSpec(fromFile, spec, fileSet) {
  return specCandidates(fromFile, spec).find(p => fileSet.has(p)) || null;
}
export function buildEdges(records, fileSet, only) {
  const byFile = new Map(records.map(r => [norm(r.file_path), r]));
  const selected = only || new Set(byFile.keys());
  const externals = new Map();
  const edges = [];
  const edgeMap = new Map();
  const add = e => {
    const k = `${e.type}\0${e.from}\0${e.to}`;
    const old = edgeMap.get(k);
    if (old) {
      old.names = [...new Set([...(old.names || []), ...(e.names || [])])];
      if (e.reexport) old.reexport = true;
      return;
    }
    edgeMap.set(k, e);
    edges.push(e);
  };
  const decl = (f, n) => {
    const r = byFile.get(f);
    const names = r?.names instanceof Set ? [...r.names] : r?.names || [];
    return names.find(q => q === `${f}#${n}`) || null;
  };
  const resolveExport = (f, n, visited = new Set()) => {
    const k = `${f}:${n}`;
    if (visited.has(k)) return null;
    visited.add(k);
    const r = byFile.get(f);
    if (!r) return null;
    for (const e of r.refs.exports || []) if (e.exported === n || e.exported === '*') {
      if (e.spec) {
        const to = resolveSpec(f, e.spec, fileSet);
        if (to) {
          const resolved = resolveExport(to, e.local || n, new Set(visited));
          if (resolved) return resolved;
          const direct = decl(to, e.local || n);
          if (direct) return direct;
        }
      } else if (e.local) {
        const imp = (r.refs.imports || []).find(i => (i.bindings || []).some(b => b.local === e.local));
        if (imp) {
          const to = resolveSpec(f, imp.spec, fileSet);
          if (to) return resolveExport(to, (imp.bindings || []).find(b => b.local === e.local)?.imported || e.local, visited) || decl(to, e.local || n);
        }
        return decl(f, e.local);
      }
    }
    return null;
  };
  for (const f of selected) {
    const r = byFile.get(f);
    if (!r) continue;
    for (const im of r.refs.imports || []) {
      const toFile = resolveSpec(f, im.spec, fileSet);
      let to = toFile;
      if (!toFile && !relSpec(im.spec)) {
        to = `ext:${im.spec}`;
        externals.set(to, {
          qualified_name: to,
          kind: 'External',
          name: im.spec
        });
      }
      if (to) add({
        type: 'IMPORTS',
        from: f,
        to,
        line: im.line,
        names: [...(im.names || [])],
        reexport: !!im.reexport
      });
    }
    for (const ex of r.refs.exports || []) {
      if (ex.spec) {
        const tf = resolveSpec(f, ex.spec, fileSet);
        if (tf && ex.exported !== '*') {
          const to = resolveExport(tf, ex.local || ex.exported) || decl(tf, ex.local || ex.exported);
          if (to) add({
            type: 'EXPORTS',
            from: f,
            to,
            line: ex.line,
            names: [ex.exported]
          });
        }
      } else if (ex.local) {
        const to = decl(f, ex.local) || resolveExport(f, ex.local);
        if (to) add({
          type: 'EXPORTS',
          from: f,
          to,
          line: ex.line,
          names: [ex.exported]
        });
      }
    }
    for (const im of r.refs.implements || []) {
      const cls = decl(f, im.cls);
      let target = decl(f, im.iface);
      if (!target) {
        const [binding, member] = im.iface.split('.');
        const imp = (r.refs.imports || []).find(x => (x.bindings || []).some(b => b.local === binding));
        const tf = imp && resolveSpec(f, imp.spec, fileSet);
        if (tf) target = resolveExport(tf, member || (imp.bindings || []).find(b => b.local === binding)?.imported || binding) || decl(tf, member || binding);
      }
      if (cls && target) add({
        type: 'IMPLEMENTS',
        from: cls,
        to: target,
        line: im.line,
        names: []
      });
    }
    for (const c of r.refs.calls || []) {
      let to = null;
      const t = c.target;
      if (t.kind === 'local') to = decl(f, t.name);
      if (t.kind === 'this') to = decl(f, `${t.cls}.${t.method}`);
      if (t.kind === 'import') {
        const tf = resolveSpec(f, t.spec, fileSet);
        if (tf) {
          if (t.member && t.imported !== '*') {
            const cls = resolveExport(tf, t.imported) || decl(tf, t.imported);
            if (cls) to = decl(tf, `${cls.slice(cls.indexOf('#') + 1)}.${t.member}`);
          } else {
            const name = t.member || t.imported;
            if (name && name !== '*') to = resolveExport(tf, name) || decl(tf, name);
          }
        }
      }
      if (to) add({
        type: 'CALLS',
        from: c.from,
        to,
        line: c.line
      });
    }
  }
  return {
    externals: [...externals.values()],
    edges
  };
}
