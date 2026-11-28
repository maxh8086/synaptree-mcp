import { langForFile } from './langs.js';
import { parseSource } from './parser.js';

const SUPPORTED = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.py']);
const COMMENTS = /comment/;
const LAYOUT = /^(?:_?newline|indent|dedent|line_continuation)$/;
const FIELD_TYPES = new Set(['field_definition', 'public_field_definition', 'property_definition']);

export function requireParserTree(tree, relPath) {
  if (!tree) throw new Error(`parser tree unavailable for ${relPath}`);
  return tree;
}

function leafTokens(node) {
  const tokens = [];
  function visit(current) {
    if (COMMENTS.test(current.type) || LAYOUT.test(current.type)) return;
    if (current.childCount === 0) {
      tokens.push(current.text);
      return;
    }
    for (let i = 0; i < current.childCount; i += 1) visit(current.child(i));
  }
  visit(node);
  return tokens;
}

function syntaxSignature(node) {
  if (COMMENTS.test(node.type) || LAYOUT.test(node.type)) return null;
  if (node.childCount === 0) return [node.type, node.text];
  const children = [];
  for (let i = 0; i < node.childCount; i += 1) {
    const signature = syntaxSignature(node.child(i));
    if (signature) children.push(signature);
  }
  return [node.type, children];
}

function sourceName(node, source) {
  if (!node) return null;
  return node?.text ?? source.slice(node.startIndex, node.endIndex);
}

function isClassField(field) {
  if (!FIELD_TYPES.has(field.type)) return false;
  for (let parent = field.parent; parent; parent = parent.parent) {
    if (parent.type === 'class_body' || parent.type === 'class_static_block') return true;
    if (['program', 'module', 'object', 'object_pattern'].includes(parent.type)) return false;
  }
  return false;
}

function boundName(node, source) {
  const parent = node.parent;
  if (parent?.type === 'variable_declarator' && parent.childForFieldName('value')?.id === node.id) {
    return sourceName(parent.childForFieldName('name'), source);
  }
  if (parent && isClassField(parent)) {
    return sourceName(parent.childForFieldName('property') ?? parent.childForFieldName('name'), source);
  }
  return null;
}

function markerTokens(node, params) {
  const end = params?.startIndex ?? node.startIndex;
  const prefix = node.text.slice(0, end - node.startIndex);
  const tokens = [];
  if (/(?:^|\s)async(?:\s|$)/.test(prefix)) tokens.push('async');
  if (node.type.includes('generator') || /\*/.test(prefix)) tokens.push('generator');
  return tokens;
}

function paramsNode(node) {
  return node.childForFieldName('parameters') ?? node.childForFieldName('parameter');
}

function bodyNode(node) {
  return node.childForFieldName('body');
}

function isEmptyBody(body, python) {
  if (!body) return true;
  const statements = body.namedChildren.filter((child) => !COMMENTS.test(child.type));
  if (statements.length === 0) return true;
  if (!python || statements.length !== 1) return false;
  const only = statements[0];
  if (only.type === 'pass_statement') return true;
  const tokens = leafTokens(only);
  if (tokens.length === 1 && tokens[0] === '...') return true;
  return only.type === 'expression_statement' &&
    only.namedChildren.length === 1 && /^(?:string|concatenated_string)$/.test(only.namedChildren[0].type);
}

function functionInfo(node, source, python) {
  let name;
  if (node.type === 'function_definition' || node.type === 'function_declaration' ||
      node.type === 'generator_function_declaration') {
    name = sourceName(node.childForFieldName('name'), source);
  } else if (node.type === 'method_definition') {
    name = sourceName(node.childForFieldName('name'), source);
  } else {
    name = boundName(node, source);
  }
  if (!name || name === 'null') return null;

  const params = paramsNode(node);
  const body = bodyNode(node);
  if (!params || !body || isEmptyBody(body, python)) return null;
  const signature = JSON.stringify([
    leafTokens(params),
    markerTokens(node, params),
    syntaxSignature(body),
  ]);
  return { name, signature, line: node.startPosition.row + 1 };
}

function collectFunctions(root, source, python) {
  const functions = [];
  const types = python
    ? new Set(['function_definition'])
    : new Set(['function_declaration', 'generator_function_declaration', 'arrow_function',
      'function_expression', 'generator_function', 'method_definition']);

  function visit(node) {
    if (types.has(node.type)) {
      const info = functionInfo(node, source, python);
      if (info) functions.push(info);
    }
    for (const child of node.namedChildren) visit(child);
  }

  visit(root);
  return functions;
}

export async function findDuplicateBodies(relPath, source) {
  const extension = /\.[^./\\]+$/.exec(relPath)?.[0]?.toLowerCase();
  if (!SUPPORTED.has(extension)) return [];
  const lang = langForFile(relPath);
  if (!lang) return [];

  const tree = requireParserTree(await parseSource(lang, source), relPath);
  try {
    const python = extension === '.py';
    const seen = new Map();
    const findings = [];
    for (const current of collectFunctions(tree.rootNode, source, python)) {
      const previous = seen.get(current.signature) ?? [];
      const match = previous.find((candidate) => candidate.name !== current.name);
      if (match) {
        findings.push({
          rule: 'synaptree-duplicate-function-body',
          path: relPath,
          line: current.line,
          severity: 'ERROR',
          message: `Function ${current.name} duplicates ${match.name} with the same parameters and body.`,
        });
      }
      previous.push(current);
      seen.set(current.signature, previous);
    }
    return findings;
  } finally {
    tree.delete();
  }
}
