import fs from 'node:fs/promises';
import path from 'node:path';
import { AST_LABEL, AST_EDGES, HAS_DOC } from './constants.js';
import { chunks } from './db.js';
import { walk, sha256 } from './indexer.js';
import { DEFAULT_IGNORE_DIRS } from './constants.js';
import { AST_FILE, extractAst, specCandidates, resolveSpec, buildEdges } from './ast.js';
const queues = new WeakMap();
function serial(db, task) {
  const previous = queues.get(db) || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  const tail = next.then(() => {}, () => {});
  queues.set(db, tail);
  tail.then(() => {
    if (queues.get(db) === tail) queues.delete(db);
  });
  return next;
}
const relOf = f => f.replaceAll('\\', '/');
const tenantParams = t => ({
  user_id: t.user_id,
  repo_name: t.repo_name
});
async function runIngest(db, t, files, {
  removed = [],
  full = false
} = {}) {
  const errors = [];
  const parsed = [];
  for (const file of files) {
    try {
      const rel = relOf(file.rel);
      parsed.push({
        rel,
        source: file.source,
        hash: sha256(file.source),
        ast: extractAst(rel, file.source)
      });
    } catch (err) {
      errors.push({
        file: file.rel,
        error: err.message
      });
    }
  }
  const storedRows = await db.run(`MATCH (n:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name, kind:'Module'}) RETURN n.file_path AS file_path, n.refs AS refs, n.sha256 AS sha256, n.declared AS declared`, tenantParams(t));
  const stored = new Map(storedRows.map(row => [row.file_path, {
    ...row,
    refs: JSON.parse(row.refs || '{}'),
    names: new Set(row.declared || [])
  }]));
  const supplied = new Set(files.map(file => relOf(file.rel)));
  if (full) removed = [...new Set([...removed, ...[...stored.keys()].filter(file => !supplied.has(file))])];
  const removedSet = new Set(removed.map(relOf));
  const changed = parsed.filter(file => stored.get(file.rel)?.sha256 !== file.hash);
  const changedSet = new Set(changed.map(file => file.rel));
  const allFiles = new Set([...stored.keys()].filter(file => !removedSet.has(file)).concat(parsed.map(file => file.rel)));
  const records = new Map([...stored].filter(([file]) => !removedSet.has(file)).map(([file, row]) => [file, {
    file_path: file,
    refs: row.refs,
    names: row.names
  }]));
  for (const file of parsed) records.set(file.rel, {
    file_path: file.rel,
    refs: file.ast.refs,
    names: new Set(file.ast.nodes.slice(1).map(node => node.qualified_name))
  });
  const affected = new Set(changedSet);
  const importsFile = (from, refs, targets) => (refs?.imports || []).some(im => specCandidates(from, im.spec).some(candidate => targets.has(candidate)));
  for (const file of allFiles) if (importsFile(file, records.get(file)?.refs, new Set([...changedSet, ...removedSet]))) affected.add(file);
  let grew = true;
  while (grew) {
    grew = false;
    for (const file of allFiles) {
      if (affected.has(file)) continue;
      const record = records.get(file);
      const importsAffected = (record?.refs.imports || []).some(im => {
        const target = specCandidates(file, im.spec).find(candidate => allFiles.has(candidate));
        if (!target || !affected.has(target)) return false;
        return true;
      });
      if (importsAffected) {
        affected.add(file);
        grew = true;
      }
    }
  }
  const built = buildEdges([...records.values()], allFiles, affected);
  const changedNodes = changed.flatMap(file => file.ast.nodes.map(node => ({
    ...node,
    ...(node.kind === 'Module' ? {
      refs: JSON.stringify(file.ast.refs),
      sha256: file.hash,
      declared: file.ast.nodes.slice(1).map(declaration => declaration.qualified_name)
    } : {})
  })));
  let edgeCount = 0;
  const session = db.driver.session({
    database: db.database
  });
  try {
    await session.executeWrite(async tx => {
      for (const rel of removedSet) await tx.run(`MATCH (n:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name, file_path:$file}) DETACH DELETE n`, {
        ...tenantParams(t),
        file: rel
      });
      for (const file of changed) {
        const names = new Set(file.ast.nodes.slice(1).map(node => node.qualified_name));
        const gone = [...(stored.get(file.rel)?.names || [])].filter(name => !names.has(name));
        for (const part of chunks(gone)) await tx.run(`UNWIND $names AS name MATCH (n:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name, qualified_name:name}) DETACH DELETE n`, {
          ...tenantParams(t),
          names: part
        });
      }
      const nodeRows = changedNodes.map(node => ({
        ...node,
        ...tenantParams(t)
      }));
      for (const part of chunks(nodeRows)) await tx.run(`UNWIND $rows AS row MERGE (n:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name, qualified_name:row.qualified_name}) SET n = row`, {
        ...tenantParams(t),
        rows: part
      });
      const affectedNames = [...affected].flatMap(file => [file, ...(records.get(file)?.names || [])]);
      for (const part of chunks(affectedNames)) await tx.run(`UNWIND $names AS name MATCH (n:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name, qualified_name:name})-[e]->() WHERE type(e) IN $types DELETE e`, {
        ...tenantParams(t),
        names: part,
        types: AST_EDGES
      });
      const externalRows = built.externals.map(node => ({
        ...node,
        file_path: null,
        ...tenantParams(t)
      }));
      for (const part of chunks(externalRows)) await tx.run(`UNWIND $rows AS row MERGE (n:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name, qualified_name:row.qualified_name}) SET n.kind=row.kind,n.name=row.name,n.user_id=row.user_id,n.repo_name=row.repo_name,n.file_path=row.file_path`, {
        ...tenantParams(t),
        rows: part
      });
      const edgeRows = built.edges.map(edge => ({
        from: edge.from,
        to: edge.to,
        type: edge.type,
        line: edge.line ?? null,
        names: edge.names || [],
        reexport: !!edge.reexport
      }));
      for (const type of AST_EDGES) {
        const rows = edgeRows.filter(edge => edge.type === type);
        for (const part of chunks(rows)) {
          await tx.run(`UNWIND $rows AS row MATCH (a:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name, qualified_name:row.from}) MATCH (b:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name, qualified_name:row.to}) MERGE (a)-[e:${type}]->(b) SET e.line=row.line,e.names=row.names,e.reexport=row.reexport`, {
            ...tenantParams(t),
            rows: part
          });
          edgeCount += part.length;
        }
      }
      await tx.run(`MATCH (a:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name}) WHERE a.qualified_name IN $names AND a.kind <> 'External' MATCH (s:SemanticNode {user_id:$user_id, repo_name:$repo_name}) WHERE a.name IN s.related_components OR a.qualified_name IN s.related_components MERGE (a)-[:${HAS_DOC}]->(s)`, {
        ...tenantParams(t),
        names: affectedNames,
      });
      await tx.run(`MATCH (n:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name, kind:'External'}) WHERE NOT (n)--() DETACH DELETE n`, tenantParams(t));
    });
  } finally {
    await session.close();
  }
  return {
    files: files.length,
    changed: changed.length,
    skipped: parsed.length - changed.length,
    removed: removedSet.size,
    nodes: changedNodes.length,
    edges: edgeCount,
    errors
  };
}
export function ingestAst(db, t, files, opts = {}) {
  return serial(db, () => runIngest(db, t, files, opts));
}
export async function ingestRepository(db, t, root, {
  ignore = []
} = {}) {
  const files = [];
  for await (const full of walk(root, [...DEFAULT_IGNORE_DIRS, ...ignore])) {
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (!AST_FILE.test(rel)) continue;
    const stat = await fs.stat(full);
    if (stat.size > 1_000_000) continue;
    files.push({
      rel,
      source: await fs.readFile(full, 'utf8')
    });
  }
  return ingestAst(db, t, files, {
    full: true
  });
}
export async function removeAstPath(db, t, rel) {
  const paths = Array.isArray(rel) ? rel : [rel];
  const rows = [];
  for (const item of paths) {
    const clean = relOf(item).replace(/\/$/, '');
    rows.push(...(await db.run(`MATCH (n:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name, kind:'Module'}) WHERE n.file_path=$file OR n.file_path STARTS WITH $prefix RETURN n.file_path AS file_path`, {
      ...tenantParams(t),
      file: clean,
      prefix: `${clean}/`
    })));
  }
  return ingestAst(db, t, [], {
    removed: rows.map(row => row.file_path)
  });
}
