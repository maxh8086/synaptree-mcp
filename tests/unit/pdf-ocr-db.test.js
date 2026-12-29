import test from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../../src/db.js';
import { transitionPdfOcr } from '../../src/pdf-ocr-state.js';
import { documentTokenDigests } from '../../src/document.js';
import { buildFile } from '../../src/linker.js';

const tenant = { user_id: 'tenant-a', repo_name: 'project-a' };

function fakeDb(initial = null) {
  const db = Object.create(Db.prototype);
  let state = initial && structuredClone(initial);
  let graph = { files: [], pages: [], edges: [] };
  const transactions = [];
  db.database = 'neo4j';
  db.driver = { session: () => ({
    close: async () => {},
    executeWrite: async (work) => {
      const before = structuredClone({ state, graph });
      const log = []; transactions.push(log);
      const tx = { run: async (query, p = {}) => {
        log.push({ query, p });
        if (query.includes('MERGE (s:ProjectIndexState')) {
          state ??= { revision: 0, write_seq: 0, linked_seq: 0, readiness: 'ready', writer_token: null };
        } else if (query.includes('SET s.lock = true')) {
          // The transaction write lock serializes all subsequent state checks.
        } else if (query.includes('RETURN coalesce(s.revision, 0) AS revision')) {
          const held = state?.writer_token != null && Date.now() - (state.writer_seen_at ?? 0) < 120_000;
          return result(state ? [{ revision: state.revision ?? 0, writer_token: state.writer_token, held }] : []);
        } else if (query.includes('SET s.write_seq = coalesce(s.write_seq, 0) + 1 RETURN')) {
          if (state?.writer_token !== p.token) return result([]);
          state.write_seq = (state.write_seq ?? 0) + 1;
          return result([{ seq: state.write_seq }]);
        } else if (query.includes("s.readiness = 'building'")) {
          state = { ...state, writer_token: p.token, readiness: 'building', policy_version: p.policy,
            writer_seen_at: Date.now(), revision: (state.revision ?? 0) + 1 };
        } else if (query.includes('DETACH DELETE n')) {
          graph = { ...graph, files: [], pages: [], edges: [] };
        } else if (query.includes('UNWIND $rows AS row MERGE (n:CodeNode')) {
          graph.files.push(...p.rows.filter((x) => x.label === 'File'));
          graph.pages.push(...p.rows.filter((x) => x.label === 'Resource'));
        } else if (query.includes('UNWIND $rows AS row') && query.includes('MATCH (a:CodeNode')) {
          graph.edges.push(...p.rows);
        }
        return result([]);
      } };
      try { return await work(tx); } catch (error) { state = before.state; graph = before.graph; throw error; }
    },
  }) };
  db.run = async (query, p = {}) => {
    transactions.push([{ query, p }]);
    if (query.includes('p.document_content AS document_content')) {
      const fileExists = graph.files.some((f) => f.user_id === p.u && f.repo_name === p.r && f.language === 'pdf'
        && f.file_path === p.path && f.sha256 === p.hash);
      if (!fileExists && graph.files.length) return [];
      if (!graph.files.length) return [
        { page: 1, document_content: 'recognized text', document_terms: 'digest', document_ocr: true },
        { page: 2, document_content: 'native text', document_ocr: null },
      ];
      return graph.pages.filter((page) => page.user_id === p.u && page.repo_name === p.r && page.file_path === p.path
        && page.document_format === 'pdf' && page.page != null)
        .map((page) => ({ page: page.page, document_content: page.document_content, document_terms: page.document_terms,
          document_truncated: page.document_truncated, document_scope: page.document_scope, document_format: page.document_format,
          document_only: page.document_only, document_ocr: page.document_ocr,
          document_ocr_revision: page.document_ocr_revision, pdf_ocr_native_text: page.pdf_ocr_native_text }));
    }
    if (query.includes("language:'pdf'")) {
      const files = graph.files.filter((f) => f.user_id === p.u && f.repo_name === p.r && f.language === 'pdf');
      if (!files.length) return [{ user_id: p.u, repo_name: p.r, file_path: 'a.pdf', sha256: 'h1', document_status: 'skipped', pdf_ocr_pages: '[]' }];
      return files.map(({ user_id, repo_name, file_path, sha256, document_status, document_skip_reason,
        document_extraction_version, pdf_native_pending, pdf_ocr_revision, pdf_ocr_attempted, pdf_ocr_partial, pdf_ocr_pages }) =>
        ({ user_id, repo_name, file_path, sha256, document_status, document_skip_reason, document_extraction_version,
          pdf_native_pending, pdf_ocr_revision, pdf_ocr_attempted, pdf_ocr_partial, pdf_ocr_pages }));
    }
    if (query.includes('OPTIONAL MATCH')) return [{ revision: state?.revision ?? 0 }];
    return [];
  };
  return { db, transactions, getState: () => state, getGraph: () => graph };
}

const result = (rows) => ({ records: rows.map((row) => ({ get: (key) => row[key], toObject: () => row })) });

test('PDF state and pages are scoped to tenant, project, path, and exact hash', async () => {
  const { db, transactions } = fakeDb();
  const files = await db.pdfState(tenant);
  assert.deepEqual([...files.keys()], ['a.pdf']);
  const pages = await db.pdfPages(tenant, 'a.pdf', 'h1');
  assert.equal(pages.length, 2);
  const [stateQuery, pageQuery] = transactions.map((batch) => batch[0]);
  assert.match(stateQuery.query, /user_id:\$u, repo_name:\$r, language:'pdf'/);
  assert.deepEqual([stateQuery.p.u, stateQuery.p.r], ['tenant-a', 'project-a']);
  assert.match(pageQuery.query, /sha256:\$hash/);
  assert.match(pageQuery.query, /p:Resource \{user_id:\$u, repo_name:\$r, file_path:\$path\}/);
  assert.match(pageQuery.query, /p\.document_format = 'pdf' AND p\.page IS NOT NULL/);
  assert.deepEqual([pageQuery.p.path, pageQuery.p.hash], ['a.pdf', 'h1']);
});

test('PDF page lookup excludes same-path rows from other scopes, hashes, and resource kinds', async () => {
  const { db, getGraph } = fakeDb();
  const graph = getGraph();
  graph.files.push(
    { user_id: 'tenant-a', repo_name: 'project-a', file_path: 'same.pdf', sha256: 'hash-a', language: 'pdf' },
    { user_id: 'tenant-b', repo_name: 'project-a', file_path: 'same.pdf', sha256: 'hash-a', language: 'pdf' },
    { user_id: 'tenant-a', repo_name: 'project-b', file_path: 'same.pdf', sha256: 'hash-a', language: 'pdf' },
  );
  graph.pages.push(
    { user_id: 'tenant-a', repo_name: 'project-a', file_path: 'same.pdf', page: 1, document_format: 'pdf', document_content: 'right' },
    { user_id: 'tenant-b', repo_name: 'project-a', file_path: 'same.pdf', page: 2, document_format: 'pdf', document_content: 'other tenant' },
    { user_id: 'tenant-a', repo_name: 'project-b', file_path: 'same.pdf', page: 3, document_format: 'pdf', document_content: 'other project' },
    { user_id: 'tenant-a', repo_name: 'project-a', file_path: 'same.pdf', page: 5, document_format: 'markdown', document_content: 'non-PDF resource' },
    { user_id: 'tenant-a', repo_name: 'project-a', file_path: 'same.pdf', document_format: 'pdf', document_content: 'missing physical page' },
  );
  const pages = await db.pdfPages(tenant, 'same.pdf', 'hash-a');
  assert.deepEqual(pages.map((page) => page.document_content), ['right']);
  assert.deepEqual(await db.pdfPages(tenant, 'same.pdf', 'wrong-hash'), []);
});

test('conditional admission rejects stale revisions and active writers atomically', async () => {
  for (const initial of [
    { revision: 4, readiness: 'ready', writer_token: null },
    { revision: 4, readiness: 'ready', writer_token: 'active', writer_seen_at: Date.now() },
  ]) {
    const { db, getState } = fakeDb(initial);
    await assert.rejects(db.beginIndexBuild(tenant, { expectedRevision: 5 }), { code: 'index_conflict', status: 409, retryable: true });
    assert.deepEqual(getState(), initial);
  }
  assert.equal(await fakeDb().db.indexWriteRevision(tenant), 0);
});

test('conditional admission takes over a token whose lease expired or was never stamped', async () => {
  for (const initial of [
    { revision: 4, readiness: 'building', writer_token: 'dead', writer_seen_at: Date.now() - 300_000 },
    { revision: 4, readiness: 'building', writer_token: 'legacy' },
  ]) {
    const { db, getState } = fakeDb(initial);
    const token = await db.beginIndexBuild(tenant, { expectedRevision: 4 });
    assert.ok(token && token !== initial.writer_token);
    assert.equal(getState().writer_token, token);
  }
});

test('conditional writer advances the fence and replacement writes File, pages, and edges in one transaction', async () => {
  const { db, transactions, getState, getGraph } = fakeDb({ revision: 6, readiness: 'ready', writer_token: null, write_seq: 0, linked_seq: 0 });
  const token = await db.beginIndexBuild(tenant, { expectedRevision: 6 });
  const rev = getState().revision;
  await db.replaceFile(tenant, 'a.pdf', [
    { label: 'File', qualified_name: 'a.pdf', file_path: 'a.pdf', language: 'pdf' },
    { label: 'Resource', qualified_name: 'a.pdf#1', file_path: 'a.pdf', page: 1, document_content: 'OCR' },
  ], [{ type: 'CONTAINS_FILE', from: 'a.pdf', to: 'a.pdf#1' }], token);
  assert.equal(getState().revision, rev);
  assert.equal(getState().write_seq, 1);
  assert.equal(getGraph().files.length, 1);
  assert.equal(getGraph().pages.length, 1);
  assert.equal(getGraph().edges.length, 1);
  assert.equal(transactions.filter((x) => x.some((y) => y.query.includes('s.write_seq = coalesce'))).length, 1);
});

test('failed replacement rolls back the fence and graph mutations', async () => {
  const { db, getState, getGraph } = fakeDb({ revision: 2, readiness: 'building', writer_token: 'writer', write_seq: 0, linked_seq: 0 });
  const before = structuredClone(getState());
  db._writeEdges = async () => { throw new Error('simulated failure'); };
  await assert.rejects(db.replaceFile(tenant, 'a.pdf', [{ label: 'File', qualified_name: 'a.pdf' }], [], 'writer'), /simulated failure/);
  assert.deepEqual(getState(), before);
  assert.deepEqual(getGraph(), { files: [], pages: [], edges: [] });
});

test('PDF OCR transition survives buildFile mapping and atomic replacement with exact searchable terms', async () => {
  const transition = transitionPdfOcr({ document_status: 'skipped', document_skip_reason: 'native_error', pdf_native_pending: true },
    [{ page: 1, documentContent: '!', documentTokenContent: '' }], 'page_result', {
      page: 1, outcome: 'indexed', text: 'Recognized page text', tokenText: 'recognized page text', revision: 'ocr-v1', dispatched: true,
    });
  assert.equal(transition.file.document_status, 'skipped');
  assert.equal(transition.file.pdf_native_pending, true);
  const page = transition.resources[0];
  assert.equal(page.documentContent, 'Recognized page text');
  assert.equal(page.documentTokenContent, 'recognized page text');
  assert.equal(page.document_terms, documentTokenDigests('recognized page text').join(' '));
  assert.equal(page.document_ocr, true);
  assert.equal(page.document_ocr_revision, 'ocr-v1');
  assert.equal(page.pdf_ocr_native_text, '!');
  assert.equal('documentTokenContent' in page, true);
  assert.equal('document_token_content' in page, false);

  const built = buildFile('project-a', 'a.pdf', { symbols: [{ ...page, kind: 'Resource', name: 'page 1', start: 1, end: 1 }] }, { lang: 'pdf' });
  const fileNode = built.nodes.find((node) => node.label === 'File');
  Object.assign(fileNode, { sha256: 'h1', ...transition.file });
  const pageNode = built.nodes.find((node) => node.label === 'Resource');
  Object.assign(pageNode, { document_format: 'pdf', document_ocr: page.document_ocr,
    document_ocr_revision: page.document_ocr_revision, pdf_ocr_native_text: page.pdf_ocr_native_text });
  assert.equal(pageNode.document_terms, documentTokenDigests('recognized page text').join(' '));
  const { db } = fakeDb({ revision: 0, readiness: 'ready', writer_token: null, write_seq: 0, linked_seq: 0 });
  await db.replaceFile(tenant, 'a.pdf', built.nodes, built.edges);
  const storedFile = (await db.pdfState(tenant)).get('a.pdf');
  const [storedPage] = await db.pdfPages(tenant, 'a.pdf', 'h1');
  assert.equal(storedFile.document_status, 'skipped');
  assert.equal(storedFile.document_skip_reason, 'native_error');
  assert.equal(storedFile.pdf_native_pending, true);
  assert.equal(storedPage.document_content, 'Recognized page text');
  assert.equal(storedPage.document_terms, documentTokenDigests('recognized page text').join(' '));
  assert.equal(storedPage.document_truncated, false);
  assert.equal(storedPage.document_format, 'pdf');
  assert.equal(storedPage.document_ocr, true);
  assert.equal(storedPage.document_ocr_revision, 'ocr-v1');
  assert.equal(storedPage.pdf_ocr_native_text, '!');
});
