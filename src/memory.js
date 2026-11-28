import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import neo4j from 'neo4j-driver';
import {
  AST_LABEL,
  HAS_DOC,
  MEMORY_PATH_EDGES,
  SEMANTIC_DIMS,
  SEMANTIC_LABEL,
  SEMANTIC_VECTOR_INDEX,
} from './constants.js';
import { chunkMarkdown } from './chunker.js';
import { getEmbedder } from './embedder.js';

export const MEMORY_DIR = '.synaptree/memory';

const tenantParams = tenant => ({
  user_id: tenant.user_id,
  repo_name: tenant.repo_name,
});
const pathTypes = MEMORY_PATH_EDGES.join('|');
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const openSession = db => db.driver.session({ database: db.database });

function memoryError(message, status, code, extra = {}) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function readMetadata(rel, source) {
  source = source.replace(/\r\n?/g, '\n');
  const frontMatter = source.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!frontMatter) {
    return {
      title: source.match(/^#\s+(.+)$/m)?.[1] || path.basename(rel, '.md'),
      related: [],
      created: null,
      body: source,
    };
  }

  const fields = Object.fromEntries(frontMatter[1].split('\n').map(line => {
    const split = line.indexOf(':');
    if (split < 0) return ['', null];
    const key = line.slice(0, split);
    const raw = line.slice(split + 1).trim();
    try {
      return [key, JSON.parse(raw)];
    } catch {
      return [key, raw];
    }
  }));

  return {
    title: fields.title || path.basename(rel, '.md'),
    related: Array.isArray(fields.related) ? fields.related : [],
    created: fields.created || null,
    body: source.slice(frontMatter[0].length),
  };
}

function bodyFor(title, body) {
  return /^#\s/.test(body) ? body : `# ${title}\n\n${body}`;
}

async function embedVectors(embedder, texts) {
  const vectors = await embedder.embed(texts);
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new Error('Embedding result count mismatch');
  }

  return vectors.map(vector => {
    const values = Array.from(vector);
    if (values.length !== SEMANTIC_DIMS || values.some(value => !Number.isFinite(value))) {
      throw new Error(`Embedding vector must contain ${SEMANTIC_DIMS} finite numbers`);
    }
    return values;
  });
}

function prepareMemory(rel, source) {
  const metadata = readMetadata(rel, source);
  const body = bodyFor(metadata.title, metadata.body);
  return { metadata, body, chunks: [...chunkMarkdown(body)] };
}

export async function ingestMemory(db, tenant, { rel, source }, embedder = getEmbedder()) {
  rel = rel.replaceAll('\\', '/');
  const { metadata, chunks } = prepareMemory(rel, source);
  // The digest covers title and related names too, so a front-matter-only edit re-indexes and relinks.
  const digests = chunks.map(chunk => sha256(JSON.stringify([metadata.title, metadata.related, chunk])));
  const existing = await db.run(
    `MATCH (s:${SEMANTIC_LABEL} {user_id:$user_id, repo_name:$repo_name, file_path:$file_path}) RETURN collect(s.sha256) AS hashes, count(s) AS count`,
    { ...tenantParams(tenant), file_path: rel },
  );
  const prior = existing[0];
  const sameHashes = prior?.hashes && [...prior.hashes].sort().join(',') === [...digests].sort().join(',');
  if (prior && Number(prior.count) === chunks.length && sameHashes) {
    return { chunks: chunks.length, linked: [], unresolved: [] };
  }

  const embeddings = await embedVectors(embedder, chunks);
  const created = metadata.created || new Date().toISOString();
  const rows = chunks.map((text, index) => ({
    qualified_name: `${rel}#${index}`,
    file_path: rel,
    chunk_index: index,
    chunk_count: chunks.length,
    title: metadata.title,
    text,
    embedding: embeddings[index],
    related_components: metadata.related,
    created,
    sha256: digests[index],
  }));

  const session = openSession(db);
  let linked = [];
  try {
    await session.executeWrite(async transaction => {
      await transaction.run(
        `MATCH (old:${SEMANTIC_LABEL} {user_id:$user_id, repo_name:$repo_name, file_path:$file_path}) DETACH DELETE old`,
        { ...tenantParams(tenant), file_path: rel },
      );
      await transaction.run(
        `UNWIND $rows AS row CREATE (s:${SEMANTIC_LABEL} {user_id:$user_id, repo_name:$repo_name, qualified_name:row.qualified_name, file_path:row.file_path, chunk_index:row.chunk_index, chunk_count:row.chunk_count, title:row.title, text:row.text, embedding:row.embedding, related_components:row.related_components, created:row.created, sha256:row.sha256})`,
        { ...tenantParams(tenant), rows },
      );
      const result = await transaction.run(
        `MATCH (a:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name}) WHERE a.kind <> 'External' AND (a.name IN $related OR a.qualified_name IN $related) RETURN collect(DISTINCT {name:a.name,qualified_name:a.qualified_name}) AS linked`,
        { ...tenantParams(tenant), related: metadata.related },
      );
      linked = result.records?.[0]?.get('linked') || [];
      await transaction.run(
        `MATCH (a:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name}) WHERE a.kind <> 'External' AND (a.name IN $related OR a.qualified_name IN $related) MATCH (s:${SEMANTIC_LABEL} {user_id:$user_id, repo_name:$repo_name, file_path:$file_path}) MERGE (a)-[:${HAS_DOC}]->(s)`,
        { ...tenantParams(tenant), related: metadata.related, file_path: rel },
      );
    });
  } finally {
    await session.close();
  }

  const resolved = Array.isArray(linked) ? linked : [];
  return {
    chunks: chunks.length,
    linked: resolved.map(item => typeof item === 'string' ? item : item.qualified_name),
    unresolved: metadata.related.filter(name => !resolved.some(item => (
      typeof item === 'string' ? item === name : item.name === name || item.qualified_name === name
    ))),
  };
}

export async function removeMemory(db, tenant, rel) {
  const session = openSession(db);
  try {
    await session.executeWrite(transaction => transaction.run(
      `MATCH (s:${SEMANTIC_LABEL} {user_id:$user_id, repo_name:$repo_name, file_path:$file_path}) DETACH DELETE s`,
      { ...tenantParams(tenant), file_path: rel.replaceAll('\\', '/') },
    ));
  } finally {
    await session.close();
  }
}

function safeMemoryDirectory(root) {
  const base = path.resolve(root);
  const synaptreeDir = path.join(base, '.synaptree');
  const memoryDir = path.join(synaptreeDir, 'memory');
  for (const directory of [synaptreeDir, memoryDir]) {
    try {
      if (fs.lstatSync(directory).isSymbolicLink()) {
        throw memoryError(`Refusing symlink: ${directory}`, 400, 'memory_path_invalid');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  const resolved = path.resolve(memoryDir);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw memoryError('Memory path resolves outside workspace', 400, 'memory_path_invalid');
  }
  return memoryDir;
}

function slugify(title) {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '') || 'decision';
}

export async function recordDecision(ctx, tenant, root, { title, content, relatedComponents = [] }) {
  const embedder = ctx.embedder || getEmbedder();
  const markdown = bodyFor(title, content);
  const chunks = [...chunkMarkdown(markdown)];
  const embeddings = await embedVectors(embedder, chunks);
  const timestamp = new Date();
  const fileStamp = timestamp.toISOString().replace(/[-:]/g, '').replace(/\.(\d{3})Z$/, '$1Z');
  const rel = `${MEMORY_DIR}/${fileStamp}-${slugify(title)}.md`;
  const fullRoot = path.resolve(root);
  const memoryDir = safeMemoryDirectory(fullRoot);
  const file = path.join(fullRoot, rel);
  const source = `---\ntitle: ${JSON.stringify(title)}\nrelated: ${JSON.stringify(relatedComponents)}\ncreated: ${JSON.stringify(timestamp.toISOString())}\n---\n${content}`;

  try {
    await ctx.store.withLock(() => {
      fs.mkdirSync(memoryDir, { recursive: true });
      fs.writeFileSync(file, source, { flag: 'wx' });
    });
  } catch (error) {
    if (['EROFS', 'EACCES', 'EPERM'].includes(error.code)) {
      throw memoryError('Memory directory is not writable', 503, 'memory_unwritable');
    }
    throw error;
  }

  ctx.store.audit({ event: 'record_decision', user: tenant.user_id, project: tenant.repo_name, file: rel, title });
  const vectorsByText = new Map(chunks.map((chunk, index) => [chunk, embeddings[index]]));
  const cachedEmbedder = { embed: async texts => texts.map(text => vectorsByText.get(text)) };
  try {
    return { file: rel, ...await ingestMemory(ctx.db, tenant, { rel, source }, cachedEmbedder) };
  } catch (error) {
    throw memoryError(`Decision was written but could not be indexed: ${error.message}`, 503, 'memory_unindexed', { file: rel });
  }
}

export async function searchMemory(db, tenant, { query, targetComponentName, limit = 5 }, embedder = getEmbedder()) {
  const [embedding] = await embedVectors(embedder, [
    `Represent this sentence for searching relevant passages: ${query}`,
  ]);
  const params = {
    ...tenantParams(tenant),
    target: targetComponentName,
    embedding,
    limit: neo4j.int(limit * 4),
    index: SEMANTIC_VECTOR_INDEX,
    k: neo4j.int(Math.min(limit * 20, 500)),
  };
  const structural = await db.run(
    `MATCH (target:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name}) WHERE target.kind <> 'External' AND (target.name=$target OR target.qualified_name=$target) WITH target OPTIONAL MATCH p=(origin:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name})-[:${pathTypes}*0..2]-(near:${AST_LABEL} {user_id:$user_id, repo_name:$repo_name}) WHERE (origin=target OR (origin.kind='Module' AND origin.file_path=target.file_path)) AND all(n IN nodes(p) WHERE n:${AST_LABEL} AND n.user_id=$user_id AND n.repo_name=$repo_name AND n.kind <> 'External') OPTIONAL MATCH (near)-[:${HAS_DOC}]->(s:${SEMANTIC_LABEL} {user_id:$user_id, repo_name:$repo_name}) WITH target,s, min(CASE WHEN origin=target THEN length(p) ELSE 1+length(p) END) AS distance, collect(DISTINCT near.name)[0..5] AS via, vector.similarity.cosine(s.embedding,$embedding) AS similarity RETURN target.name AS target_name,target.qualified_name AS target_qualified,s.qualified_name AS qualified_name,s.title AS title,s.file_path AS file_path,s.chunk_index AS chunk_index,s.text AS text,similarity,distance,via ORDER BY similarity DESC LIMIT $limit`,
    params,
  );
  const vectorResults = await db.run(
    `CALL db.index.vector.queryNodes($index,$k,$embedding) YIELD node, score WITH node,score WHERE node:${SEMANTIC_LABEL} AND node.user_id=$user_id AND node.repo_name=$repo_name RETURN node.qualified_name AS qualified_name,node.title AS title,node.file_path AS file_path,node.chunk_index AS chunk_index,node.text AS text,score LIMIT $limit`,
    params,
  );

  const targetRows = structural.filter(row => row.target_qualified).slice(0, 10);
  const merged = new Map();
  for (const row of vectorResults) {
    merged.set(row.qualified_name, {
      ...row,
      similarity: row.score,
      distance: null,
      via: [],
      score: row.score,
    });
  }
  for (const row of structural) {
    if (!row.qualified_name) continue;
    const distance = row.distance === null || row.distance === undefined ? null : Number(row.distance);
    const bonus = distance === null ? 0 : ({ 0: 0.15, 1: 0.10, 2: 0.05 })[distance] || 0;
    const score = Number(row.similarity) + bonus;
    const prior = merged.get(row.qualified_name);
    // Several targets can reach one chunk: keep its closest path, whatever order the rows arrive in.
    if (prior && prior.distance !== null && prior.score >= score) continue;
    merged.set(row.qualified_name, { ...prior, ...row, score });
  }

  const results = [...merged.values()]
    .sort((left, right) => right.score - left.score)
    .slice(0, limit)
    .map(({ title, file_path, chunk_index, text, score, similarity, distance, via }) => ({
      title,
      file: file_path,
      chunk_index,
      text,
      score,
      similarity,
      distance,
      via,
    }));

  return {
    project: tenant.repo_name,
    query,
    target: {
      name: targetComponentName,
      found: targetRows.length > 0,
      matches: [...new Set(targetRows.map(row => row.target_qualified))].slice(0, 10),
    },
    results,
  };
}
