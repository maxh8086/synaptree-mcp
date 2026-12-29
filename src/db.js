import neo4j from 'neo4j-driver';
import crypto from 'node:crypto';
import { ROOT_LABEL, INDEX_NAMES, EMBEDDING_DIMS, NODE_LABELS, REFS_VERSION, RELINK_TYPES, currentRefs, MANIFEST_LABEL, assertLabel, assertEdge, INDEX_LEASE_MS } from './constants.js';
import { provenanceOf } from './edge-evidence.js';
import { AST_LABEL, SEMANTIC_LABEL } from './constants.js';
import { initGraphRagSchema } from './graphrag-schema.js';
import { initNoteSchema } from './note-store.js';

import { SCHEMA_ROOT, SCHEMA_LABELS, SCHEMA_EDGES } from './schema-graph.js';

const BATCH = 500;
const chunks = (a, n = BATCH) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));
const num = (v) => (neo4j.isInt(v) ? v.toNumber() : v);
const plain = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, num(v)]));

const STATE = '(s:ProjectIndexState {user_id:$u, repo_name:$r})';
const params = (t) => ({ u: t.user_id, r: t.repo_name });
const indexError = (code) => Object.assign(new Error(code), { code, status: 503, extra: { code } });
async function advance(tx, t, token) {
  if (token) {
    await tx.run(`MATCH ${STATE} SET s.lock = true`, params(t));
    const result = await tx.run(`MATCH ${STATE} WHERE s.writer_token = $token AND s.readiness = 'building'
      SET s.write_seq = coalesce(s.write_seq, 0) + 1 RETURN s.write_seq AS seq`, { ...params(t), token });
    if (!result.records.length) throw indexError('index_unavailable');
    return result;
  }
  return tx.run(`MERGE ${STATE} ON CREATE SET s.linked_seq = 0
    SET s.write_seq = coalesce(s.write_seq, 0) + 1, s.readiness = 'rebuild_required',
        s.writer_token = null, s.revision = coalesce(s.revision, 0) + 1`, params(t));
}
const NAMES = `MATCH (n:${ROOT_LABEL} {user_id:$u, repo_name:$r}) WHERE NOT n:File AND NOT n:Folder AND NOT n:Project
  RETURN n.qualified_name AS qualified_name, n.name AS name, n.file_path AS file_path, labels(n) AS labels`;
const nameRows = (rows) => rows.map((x) => ({ ...x, label: x.labels.find((l) => NODE_LABELS.includes(l)) ?? 'Function',
  owner: x.qualified_name.split('.').slice(-2, -1)[0] }));

export class Db {
  constructor(cfg) {
    const { uri, username, password, database } = cfg.db;
    this.database = database || 'neo4j';
    this.driver = neo4j.driver(uri, username ? neo4j.auth.basic(username, password) : undefined);
  }

  async run(cypher, params = {}, { write = false } = {}) {
    const s = this.driver.session({ database: this.database, defaultAccessMode: write ? neo4j.session.WRITE : neo4j.session.READ });
    try { return (await s.run(cypher, params)).records.map((r) => plain(r.toObject())); } finally { await s.close(); }
  }

  async readTransaction(timeoutMs, work) {
    const s = this.driver.session({ database: this.database, defaultAccessMode: neo4j.session.READ });
    let tx;
    try {
      tx = s.beginTransaction({ timeout: timeoutMs });
      const value = await work({
        run: async (cypher, parameters = {}) => (await tx.run(cypher, parameters)).records.map((r) => plain(r.toObject())),
      });
      await tx.commit();
      return value;
    } catch (error) {
      if (tx) await tx.rollback().catch(() => {});
      throw error;
    } finally {
      await s.close();
    }
  }

  async init() {
    const w = (q) => this.run(q, {}, { write: true });
    await w(`CREATE CONSTRAINT project_index_key IF NOT EXISTS FOR (s:ProjectIndexState) REQUIRE (s.user_id, s.repo_name) IS UNIQUE`);
    await w(`CREATE CONSTRAINT manifest_key IF NOT EXISTS FOR (n:${MANIFEST_LABEL}) REQUIRE (n.user_id, n.repo_name, n.id) IS UNIQUE`);
    await w(`CREATE CONSTRAINT ${INDEX_NAMES.constraint ?? 'unique_code_entity'} IF NOT EXISTS FOR (n:${ROOT_LABEL}) REQUIRE (n.user_id, n.repo_name, n.qualified_name) IS UNIQUE`);
    await w(`CREATE INDEX code_file_idx IF NOT EXISTS FOR (n:${ROOT_LABEL}) ON (n.user_id, n.repo_name, n.file_path)`);
    await w(`CREATE INDEX code_name_idx IF NOT EXISTS FOR (n:${ROOT_LABEL}) ON (n.user_id, n.repo_name, n.name)`);
    await w(`CREATE FULLTEXT INDEX ${INDEX_NAMES.fulltext ?? 'code_fulltext_idx'} IF NOT EXISTS FOR (n:${ROOT_LABEL}) ON EACH [n.name, n.qualified_name, n.signature, n.docstring]`);
    await w(`CREATE FULLTEXT INDEX document_fulltext_idx IF NOT EXISTS FOR (n:${ROOT_LABEL}) ON EACH [n.document_scope, n.document_terms] OPTIONS {indexConfig: {\`fulltext.analyzer\`: 'standard-no-stop-words'}}`);
    await w(`CREATE VECTOR INDEX ${INDEX_NAMES.vector ?? 'code_embedding_idx'} IF NOT EXISTS FOR (n:${ROOT_LABEL}) ON (n.embedding) OPTIONS {indexConfig: {\`vector.dimensions\`: ${EMBEDDING_DIMS}, \`vector.similarity_function\`: 'cosine'}}`);
    await initGraphRagSchema(this);
    await initNoteSchema(this);
  }

  async ping() { await this.run('RETURN 1 AS ok'); return true; }

  async beginIndexBuild(t, options = {}) {
    const token = crypto.randomUUID();
    if (options && Object.hasOwn(options, 'expectedRevision')) {
      const session = this.driver.session({ database: this.database });
      try {
        await session.executeWrite(async (tx) => {
          await tx.run(`MERGE ${STATE} ON CREATE SET s.write_seq = 0, s.linked_seq = 0, s.revision = 0`, params(t));
          await tx.run(`MATCH ${STATE} SET s.lock = true`, params(t));
          // A token with no writer_seen_at (stuck before leases existed) counts as expired.
          const state = await tx.run(`MATCH ${STATE} RETURN coalesce(s.revision, 0) AS revision,
            s.writer_token IS NOT NULL AND timestamp() - coalesce(s.writer_seen_at, 0) < $lease AS held`, { ...params(t), lease: INDEX_LEASE_MS });
          const current = state.records[0];
          const revision = current ? num(current.get('revision')) : 0;
          if (revision !== options.expectedRevision || current?.get('held')) {
            throw Object.assign(new Error('index_conflict'), { code: 'index_conflict', status: 409, retryable: true, extra: { code: 'index_conflict' } });
          }
          await tx.run(`MATCH ${STATE} SET s.writer_token = $token, s.writer_seen_at = timestamp(), s.readiness = 'building', s.policy_version = $policy,
            s.revision = coalesce(s.revision, 0) + 1`, { ...params(t), token, policy: REFS_VERSION });
        });
      } finally { await session.close(); }
    } else {
      await this.run(`MERGE ${STATE} ON CREATE SET s.write_seq = 0, s.linked_seq = 0
        SET s.writer_token = $token, s.writer_seen_at = timestamp(), s.readiness = 'building', s.policy_version = $policy,
            s.revision = coalesce(s.revision, 0) + 1`, { ...params(t), token, policy: REFS_VERSION }, { write: true });
    }
    return token;
  }

  // Renews the writer lease; only the token that owns the build can renew it.
  async touchIndexBuild(t, token) {
    await this.run(`MATCH ${STATE} WHERE s.writer_token = $token SET s.writer_seen_at = timestamp()`,
      { ...params(t), token }, { write: true });
  }

  async indexWriteRevision(t) {
    const [row] = await this.run(`OPTIONAL MATCH ${STATE} RETURN coalesce(s.revision, 0) AS revision`, params(t));
    return num(row?.revision ?? 0);
  }

  async pdfState(t) {
    const rows = await this.run(`MATCH (f:File {user_id:$u, repo_name:$r, language:'pdf'})
      RETURN f.user_id AS user_id, f.repo_name AS repo_name, f.file_path AS file_path, f.sha256 AS sha256,
        f.document_status AS document_status, f.document_skip_reason AS document_skip_reason,
        f.document_extraction_version AS document_extraction_version, f.pdf_native_pending AS pdf_native_pending,
        f.pdf_ocr_revision AS pdf_ocr_revision, f.pdf_ocr_attempted AS pdf_ocr_attempted,
        f.pdf_ocr_partial AS pdf_ocr_partial, f.pdf_ocr_pages AS pdf_ocr_pages`, params(t));
    return new Map(rows.map((row) => [row.file_path, row]));
  }

  async pdfPages(t, path, hash) {
    return this.run(`MATCH (f:File {user_id:$u, repo_name:$r, language:'pdf', file_path:$path, sha256:$hash})
      MATCH (p:Resource {user_id:$u, repo_name:$r, file_path:$path})
      WHERE p.document_format = 'pdf' AND p.page IS NOT NULL
      RETURN p.page AS page, p.document_content AS document_content, p.document_terms AS document_terms,
        p.document_truncated AS document_truncated, p.document_scope AS document_scope,
        p.document_format AS document_format, p.document_only AS document_only, p.document_ocr AS document_ocr,
        p.document_ocr_revision AS document_ocr_revision, p.pdf_ocr_native_text AS pdf_ocr_native_text
      ORDER BY p.page`, { ...params(t), path, hash });
  }

  async finishIndexBuild(t, token) {
    const session = this.driver.session({ database: this.database });
    try {
      return await session.executeWrite(async (tx) => {
        await tx.run(`MATCH ${STATE} SET s.lock = true`, params(t));
        const state = await tx.run(`MATCH ${STATE} WHERE s.writer_token = $token AND s.readiness = 'building'
          RETURN s.write_seq AS seq`, { ...params(t), token });
        if (!state.records.length) throw indexError('index_unavailable');
        const refs = await tx.run(`MATCH (f:File {user_id:$u, repo_name:$r})
          WHERE f.refs IS NULL OR NOT (f.refs STARTS WITH $prefix)
          RETURN count(f) AS stale`, { ...params(t), prefix: '{"v":' + REFS_VERSION + ',' });
        if (num(refs.records[0]?.get('stale') ?? 0) > 0) {
          await tx.run(`MATCH ${STATE} WHERE s.writer_token = $token SET s.readiness = 'rebuild_required', s.writer_token = null,
            s.revision = coalesce(s.revision, 0) + 1`, { ...params(t), token });
          throw indexError('index_rebuild_required');
        }
        await tx.run(`MATCH ${STATE} WHERE s.writer_token = $token
          SET s.readiness = 'ready', s.policy_version = $policy, s.linked_seq = s.write_seq,
              s.writer_token = null, s.revision = coalesce(s.revision, 0) + 1`, { ...params(t), token, policy: REFS_VERSION });
        return true;
      });
    } finally { await session.close(); }
  }

  async failIndexBuild(t, token) {
    const session = this.driver.session({ database: this.database });
    try { return await session.executeWrite(async (tx) => {
      await tx.run(`MATCH ${STATE} SET s.lock = true`, params(t));
      return tx.run(`MATCH ${STATE} WHERE s.writer_token = $token
        SET s.readiness = 'failed', s.writer_token = null, s.revision = coalesce(s.revision, 0) + 1 RETURN true AS failed`,
      { ...params(t), token });
    }); } finally { await session.close(); }
  }

  async invalidateTrustedReceivers(t, token) {
    const session = this.driver.session({ database: this.database });
    try { return await session.executeWrite(async (tx) => {
      await tx.run(`MATCH ${STATE} SET s.lock = true`, params(t));
      const fence = await tx.run(`MATCH ${STATE} WHERE s.writer_token = $token AND s.readiness = 'building' RETURN true AS ok`, { ...params(t), token });
      if (!fence.records.length) throw indexError('index_unavailable');
      const rows = await tx.run(`MATCH (f:File {user_id:$u, repo_name:$r}) WHERE f.refs CONTAINS 'trustedReceivers'
        RETURN f.file_path AS path, f.refs AS refs`, params(t));
      for (const row of rows.records) {
        let refs; try { refs = JSON.parse(row.get('refs')); } catch { continue; }
        if (!Array.isArray(refs.trustedReceivers) || !refs.trustedReceivers.length) continue;
        delete refs.trustedReceivers;
        await tx.run(`MATCH (f:File {user_id:$u, repo_name:$r, file_path:$path}) SET f.refs = $refs`,
          { ...params(t), path: row.get('path'), refs: JSON.stringify(refs) });
      }
      await advance(tx, t, token);
      return true;
    }); } finally { await session.close(); }
  }

  async indexReadState(t) {
    const [row] = await this.run(`MATCH ${STATE} RETURN s.readiness AS readiness, s.policy_version AS policy,
      s.revision AS revision, s.write_seq AS written, s.linked_seq AS linked`, params(t));
    if (!row || row.policy !== REFS_VERSION || !['ready', 'imported'].includes(row.readiness) || num(row.written) !== num(row.linked)) {
      const code = row?.readiness === 'failed' ? 'index_unavailable' : 'index_rebuild_required';
      throw indexError(code);
    }
    return { revision: num(row.revision), policy: row.policy, readiness: row.readiness };
  }

  async withReadyIndex(t, work) {
    const before = await this.indexReadState(t);
    const value = await work();
    const after = await this.indexReadState(t);
    if (before.revision !== after.revision || before.policy !== after.policy) {
      throw indexError('index_rebuild_required');
    }
    return value;
  }

  // Atomic per-file purge + re-index: one write transaction removes the old nodes, writes the new ones.
  async replaceFile(t, file, nodes, edges, writerToken) {
    const s = this.driver.session({ database: this.database });
    try {
      await s.executeWrite(async (tx) => {
        await advance(tx, t, writerToken);
        await tx.run(`MATCH (n:${ROOT_LABEL} {user_id:$u, repo_name:$r, file_path:$f}) DETACH DELETE n`, { u: t.user_id, r: t.repo_name, f: file });
        await this._writeNodes(tx, t, nodes);
        await this._writeEdges(tx, t, edges);
      });
    } finally { await s.close(); }
  }

  async _writeNodes(tx, t, nodes) {
    const by = new Map();
    for (const n of nodes) { assertLabel(n.label); (by.get(n.label) ?? by.set(n.label, []).get(n.label)).push(n); }
    for (const [label, list] of by) {
      for (const part of chunks(list)) {
        await tx.run(
          `UNWIND $rows AS row MERGE (n:${ROOT_LABEL} {user_id:$u, repo_name:$r, qualified_name:row.qualified_name})
           SET n:${label}, n += row`,
          { u: t.user_id, r: t.repo_name, rows: part.map((x) => ({ ...x, user_id: t.user_id, repo_name: t.repo_name })) });
      }
    }
  }

  async _writeEdges(tx, t, edges) {
    const by = new Map();
    for (const e of edges) { assertEdge(e.type); (by.get(e.type) ?? by.set(e.type, []).get(e.type)).push(e); }
    for (const [type, list] of by) {
      for (const part of chunks(list)) {
        await tx.run(
          `UNWIND $rows AS row
           MATCH (a:${ROOT_LABEL} {user_id:$u, repo_name:$r, qualified_name:row.from})
           MATCH (b:${ROOT_LABEL} {user_id:$u, repo_name:$r, qualified_name:row.to})
            MERGE (a)-[e:${type}]->(b) SET e.line = row.line, e.lines = row.lines, e.ambiguous = row.ambiguous, e.inferred = row.inferred, e.provenance = row.provenance
           FOREACH (_ IN CASE WHEN row.observed THEN [1] ELSE [] END | SET e.observed = true)`,
          { u: t.user_id, r: t.repo_name, rows: part.map((e) => ({ from: e.from, to: e.to, line: e.line ?? null, lines: e.lines ?? null, observed: e.observed === true, ambiguous: e.ambiguous ?? false, inferred: e.inferred === true, provenance: provenanceOf(e) })) });
      }
    }
  }

  // DB-schema snapshot (tables/collections, columns, REFERENCES) under repo_name "db:<connection>".
  // One transaction: the previous snapshot is replaced, never merged. Writes go to the synaptree index only.
  async replaceSchema(t, nodes, edges) {
    const s = this.driver.session({ database: this.database });
    try {
      await s.executeWrite(async (tx) => {
        await tx.run(`MATCH (n:${ROOT_LABEL} {user_id:$u, repo_name:$r}) DETACH DELETE n`, { u: t.user_id, r: t.repo_name });
        const by = new Map();
        for (const n of nodes) {
          if (!SCHEMA_LABELS.includes(n.label)) throw new Error(`Unknown schema label: ${n.label}`);
          (by.get(n.label) ?? by.set(n.label, []).get(n.label)).push(n);
        }
        for (const [label, list] of by) {
          for (const part of chunks(list)) {
            await tx.run(
              `UNWIND $rows AS row MERGE (n:${ROOT_LABEL} {user_id:$u, repo_name:$r, qualified_name:row.qualified_name})
               SET n:${label}:${SCHEMA_ROOT}, n += row`,
              { u: t.user_id, r: t.repo_name, rows: part.map(({ label: _l, ...x }) => ({ ...x, user_id: t.user_id, repo_name: t.repo_name })) });
          }
        }
        const eby = new Map();
        for (const e of edges) {
          if (!SCHEMA_EDGES.includes(e.type)) throw new Error(`Unknown schema edge: ${e.type}`);
          (eby.get(e.type) ?? eby.set(e.type, []).get(e.type)).push(e);
        }
        for (const [type, list] of eby) {
          for (const part of chunks(list)) {
            await tx.run(
              `UNWIND $rows AS row
               MATCH (a:${ROOT_LABEL} {user_id:$u, repo_name:$r, qualified_name:row.from})
               MATCH (b:${ROOT_LABEL} {user_id:$u, repo_name:$r, qualified_name:row.to})
               MERGE (a)-[e:${type}]->(b)
               SET e.name = row.name, e.from_columns = row.from_columns, e.to_columns = row.to_columns, e.cardinality = row.cardinality, e.origin = row.origin`,
              { u: t.user_id, r: t.repo_name, rows: part.map((e) => ({ from: e.from, to: e.to, name: e.name ?? null, from_columns: e.from_columns ?? null, to_columns: e.to_columns ?? null, cardinality: e.cardinality ?? null, origin: e.origin ?? null })) });
          }
        }
      });
    } finally { await s.close(); }
  }

  // Removes one saved schema snapshot from the synaptree index only; the source database is never touched.
  async deleteSchema(t) {
    const s = this.driver.session({ database: this.database });
    try {
      await s.executeWrite((tx) => tx.run(`MATCH (n:${ROOT_LABEL} {user_id:$u, repo_name:$r}) DETACH DELETE n`, { u: t.user_id, r: t.repo_name }));
    } finally { await s.close(); }
  }

  async readSchema(t) {
    const tables = await this.run(
      `MATCH (n:${SCHEMA_ROOT}:Table {user_id:$u, repo_name:$r}) RETURN properties(n) AS p ORDER BY n.name`, { u: t.user_id, r: t.repo_name });
    const cols = await this.run(
      `MATCH (c:${SCHEMA_ROOT}:Column {user_id:$u, repo_name:$r}) RETURN properties(c) AS p ORDER BY c.qualified_name`, { u: t.user_id, r: t.repo_name });
    const rels = await this.run(
      `MATCH (a:${SCHEMA_ROOT}:Table {user_id:$u, repo_name:$r})-[e:REFERENCES]->(b:${SCHEMA_ROOT}:Table)
       RETURN a.qualified_name AS from, b.qualified_name AS to, properties(e) AS p`, { u: t.user_id, r: t.repo_name });
    return { tables: tables.map((x) => x.p), columns: cols.map((x) => x.p), relationships: rels };
  }

  async listSchemas(t) {
    return this.run(
      `MATCH (n:${SCHEMA_ROOT}:Table {user_id:$u}) RETURN n.repo_name AS repo_name, count(n) AS tables, max(n.saved_at) AS saved_at, max(n.source_kind) AS source_kind, max(n.nosql) AS nosql`,
      { u: t.user_id });
  }

  async importGraph(t, nodes, edges) {
    const s = this.driver.session({ database: this.database });
    try {
      await s.executeWrite(async (tx) => {
        await tx.run(`MERGE ${STATE} ON CREATE SET s.write_seq = 0, s.linked_seq = 0
          SET s.readiness = 'imported', s.policy_version = $policy, s.writer_token = null,
              s.write_seq = coalesce(s.write_seq,0) + 1, s.linked_seq = coalesce(s.write_seq,0) + 1,
              s.revision = coalesce(s.revision,0) + 1`, { ...params(t), policy: REFS_VERSION });
        await this._writeNodes(tx, t, nodes);
        await this._writeEdges(tx, t, edges.map((e) => e.type === 'CALLS' ? { ...e, type: 'CALL_REFERENCE', inferred: true } : e));
      });
    } finally { await s.close(); }
  }

  async observeCalls(t, edges) {
    const session = this.driver.session({ database: this.database });
    try { return await session.executeWrite(async (tx) => {
      await tx.run(`MATCH ${STATE} SET s.lock = true`, params(t));
      const ready = await tx.run(`MATCH ${STATE} WHERE s.readiness IN ['ready','imported'] AND s.policy_version = $policy AND s.write_seq = s.linked_seq RETURN true AS ok`, { ...params(t), policy: REFS_VERSION });
      if (!ready.records.length) throw indexError('index_rebuild_required');
      await tx.run(`UNWIND $edges AS row
        MATCH (a:${ROOT_LABEL} {user_id:$u, repo_name:$r, qualified_name:row.from})
        MATCH (b:${ROOT_LABEL} {user_id:$u, repo_name:$r, qualified_name:row.to})
        MERGE (a)-[e:CALLS]->(b) ON CREATE SET e.observed = true
        SET e.provenance = coalesce(e.provenance, 'resolved')`, { ...params(t), edges });
      await tx.run(`MATCH ${STATE} SET s.revision = coalesce(s.revision,0) + 1`, params(t));
      return true;
    }); } finally { await session.close(); }
  }

  async writeEdges(t, edges) {
    const s = this.driver.session({ database: this.database });
    try { await s.executeWrite(async (tx) => { await advance(tx, t); await this._writeEdges(tx, t, edges); }); } finally { await s.close(); }
  }

  async seedManifests(t, rows) {
    return this.run(
      `UNWIND $rows AS row
       MERGE (m:${MANIFEST_LABEL} {user_id:$u, repo_name:$r, id:row.id})
       ON CREATE SET m.content=row.content, m.version=1, m.updated=row.updated
       RETURN m.id AS id, m.content AS content, m.version AS version, m.updated AS updated`,
      { u: t.user_id, r: t.repo_name, rows }, { write: true });
  }

  async readManifests(t) {
    return this.run(
      `MATCH (m:${MANIFEST_LABEL} {user_id:$u, repo_name:$r})
       RETURN m.id AS id, m.content AS content, m.version AS version, m.updated AS updated`,
      { u: t.user_id, r: t.repo_name });
  }

  async updateManifest(t, { id, expectedVersion, content, updated }) {
    return this.run(
      `MATCH (m:${MANIFEST_LABEL} {user_id:$u, repo_name:$r, id:$id})
       SET m.lock = true
       WITH m, m.version = $expectedVersion AS matches
       FOREACH (_ IN CASE WHEN matches THEN [1] ELSE [] END |
         SET m.content=$content, m.version=m.version + 1, m.updated=$updated)
       RETURN matches AS matched, m.version AS version, m.updated AS updated`,
      { u: t.user_id, r: t.repo_name, id, expectedVersion, content, updated }, { write: true });
  }

  async deleteManifests(t) {
    return this.run(
      `MATCH (m:${MANIFEST_LABEL} {user_id:$u, repo_name:$r}) DETACH DELETE m`,
      { u: t.user_id, r: t.repo_name }, { write: true });
  }

  async deleteFile(t, file, writerToken) {
    const s = this.driver.session({ database: this.database });
    try {
      await s.executeWrite(async (tx) => {
        await advance(tx, t, writerToken);
        await tx.run(`MATCH (n:${ROOT_LABEL} {user_id:$u, repo_name:$r, file_path:$f}) DETACH DELETE n`, { ...params(t), f: file });
      });
    } finally { await s.close(); }
  }

  // Structural nodes (Project/Folder) have no file_path, so remove them only when nothing else references the repo.
  async purgeProject(t) {
    const [{ c }] = await this.run(`MATCH (n:${ROOT_LABEL} {user_id:$u, repo_name:$r}) RETURN count(n) AS c`, { u: t.user_id, r: t.repo_name });
    await this.run(`MATCH ${STATE} SET s.lock = true, s.readiness = 'rebuild_required', s.writer_token = null,
      s.revision = coalesce(s.revision,0) + 1`, params(t), { write: true });
    for (const label of [AST_LABEL, SEMANTIC_LABEL]) {
      for (;;) {
        const [{ d }] = await this.run(`MATCH (n:${label} {user_id:$u, repo_name:$r}) WITH n LIMIT 5000 DETACH DELETE n RETURN count(*) AS d`, { u: t.user_id, r: t.repo_name }, { write: true });
        if (!d) break;
      }
    }
    for (;;) {
      const [{ d }] = await this.run(
        `MATCH (n:${ROOT_LABEL} {user_id:$u, repo_name:$r}) WITH n LIMIT 5000 DETACH DELETE n RETURN count(*) AS d`,
        { u: t.user_id, r: t.repo_name }, { write: true });
      if (!d) break;
    }
    await this.run(`MATCH ${STATE} DELETE s`, params(t), { write: true });
    return c;
  }

  // Remove Folder nodes whose qualified_name is not in `keep` (their files were deleted or renamed away).
  async pruneFolders(t, keep, writerToken) {
    const session = this.driver.session({ database: this.database });
    try { return await session.executeWrite(async (tx) => {
      if (writerToken) await advance(tx, t, writerToken);
      await tx.run(`MATCH (n:Folder {user_id:$u, repo_name:$r}) WHERE NOT n.qualified_name IN $keep DETACH DELETE n`,
        { u: t.user_id, r: t.repo_name, keep: [...keep] });
      return true;
    }); } finally { await session.close(); }
  }

  async fileHashes(t) {
    const rows = await this.run(`MATCH (f:File {user_id:$u, repo_name:$r}) RETURN f.file_path AS p, f.sha256 AS h`, { u: t.user_id, r: t.repo_name });
    return new Map(rows.map((x) => [x.p, x.h]));
  }

  async documentVersions(t) {
    const rows = await this.run(`MATCH (f:File {user_id:$u, repo_name:$r}) WHERE f.document_extraction_version IS NOT NULL
      RETURN f.file_path AS p, f.document_extraction_version AS version`, { u: t.user_id, r: t.repo_name });
    return new Map(rows.map((row) => [row.p, Number(row.version?.toNumber?.() ?? row.version)]));
  }

  // Image records: version per path, or null while pending (no version yet).
  async imageVersions(t) {
    const rows = await this.run(`MATCH (f:File {user_id:$u, repo_name:$r}) WHERE f.language = 'image'
      RETURN f.file_path AS p, f.image_extraction_version AS version`, { u: t.user_id, r: t.repo_name });
    return new Map(rows.map((row) => [row.p, row.version == null ? null : Number(row.version?.toNumber?.() ?? row.version)]));
  }

  async documentIndexReady() {
    const rows = await this.run(`SHOW FULLTEXT INDEXES YIELD name, state WHERE name = 'document_fulltext_idx' RETURN state`);
    return rows[0]?.state === 'ONLINE';
  }

  async staleRefs(t) {
    // The indexer writes the version first. Parse only legacy or noncanonical rows.
    const rows = await this.run(`MATCH (f:File {user_id:$u, repo_name:$r})
      WHERE f.refs IS NULL OR NOT (f.refs STARTS WITH $prefix)
      RETURN f.file_path AS path, f.refs AS refs`, { ...params(t), prefix: '{"v":' + REFS_VERSION + ',' });
    return new Set(rows.filter((f) => !currentRefs(f.refs)).map((f) => f.path));
  }

  async nameIndex(t) { return nameRows(await this.run(NAMES, params(t))); }

  async relink(t, build, writerToken) {
    const p = params(t);
    const dirty = await this.run(`MATCH ${STATE} WHERE s.write_seq <> s.linked_seq RETURN true AS dirty`, p);
    if (!dirty.length) return null;
    const session = this.driver.session({ database: this.database });
    try {
      return await session.executeWrite(async (tx) => {
        if (writerToken) {
          await tx.run(`MATCH ${STATE} SET s.lock = true`, p);
          const fence = await tx.run(`MATCH ${STATE} WHERE s.writer_token = $token AND s.readiness = 'building' RETURN true AS ok`, { ...p, token: writerToken });
          if (!fence.records.length) throw indexError('index_unavailable');
        }
        await tx.run(`MATCH ${STATE} SET s.lock = true`, p);
        const state = await tx.run(`MATCH ${STATE} RETURN s.write_seq AS seq, s.linked_seq AS linked`, p);
        const row = state.records[0];
        if (!row || num(row.get('seq')) === num(row.get('linked'))) return null;
        const read = async (q) => (await tx.run(q, p)).records.map((r) => r.toObject());
        const files = await read(`MATCH (f:CodeNode:File {user_id:$u, repo_name:$r})
          RETURN f.qualified_name AS qualified_name, f.file_path AS file_path, f.refs AS refs`);
        const edges = build(files, nameRows(await read(NAMES)));
        const paths = files.filter((f) => currentRefs(f.refs)).map((f) => f.file_path);
        await tx.run(`UNWIND $paths AS path MATCH (n:${ROOT_LABEL} {user_id:$u, repo_name:$r, file_path:path})
          MATCH (n)-[e:${RELINK_TYPES.join('|')}]->()
          FOREACH (_ IN CASE WHEN coalesce(e.observed,false) THEN [1] ELSE [] END | REMOVE e.line, e.lines, e.ambiguous, e.inferred SET e.provenance = 'resolved')
          FOREACH (_ IN CASE WHEN coalesce(e.observed,false) THEN [] ELSE [1] END | DELETE e)`, { ...p, paths });
        await this._writeEdges(tx, t, edges);
        // Relink holds the state lock and can block the heartbeat, so it also renews the lease.
        await tx.run(`MATCH ${STATE} SET s.linked_seq = $seq, s.writer_seen_at = timestamp()`, { ...p, seq: row.get('seq') });
        return edges.length;
      });
    } finally { await session.close(); }
  }

  async close() { await this.driver.close(); }
}

export { chunks, BATCH };
