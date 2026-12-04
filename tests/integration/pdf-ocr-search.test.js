import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../src/db.js';
import { ROOT_LABEL } from '../../src/constants.js';
import { indexRepository } from '../../src/indexer.js';
import { runTool } from '../../src/mcp.js';
import { documentScope, documentTokenDigests } from '../../src/document.js';
import { PDF_OCR_REVISION } from '../../src/pdf-ocr-state.js';
import { Store } from '../../src/store.js';
import { textPdf } from '../helpers/pdf-fixture.js';

const uri = process.env.SYNAPTREE_TEST_NEO4J_URI;
assert.ok(uri, 'SYNAPTREE_TEST_NEO4J_URI is required for PDF OCR search integration tests');
assert.equal(uri, 'bolt://127.0.0.1:17687', 'PDF OCR integration tests only accept bolt://127.0.0.1:17687');
assert.doesNotThrow(() => new URL(uri), 'SYNAPTREE_TEST_NEO4J_URI must be valid');

test('Neo4j search gates PDF OCR before limits, counts coverage once, and strips transfer state', async (t) => {
  const db = new Db({ db: { uri, username: process.env.SYNAPTREE_TEST_NEO4J_USERNAME || '',
    password: process.env.SYNAPTREE_TEST_NEO4J_PASSWORD || '', database: process.env.SYNAPTREE_TEST_NEO4J_DATABASE || 'neo4j' } });
  const user = `pdf-ocr-search-${crypto.randomUUID()}`;
  const project = `pdf-ocr-${crypto.randomUUID()}`;
  const tenant = { user_id: user, repo_name: project };
  const siblingTenant = { user_id: `${user}-other`, repo_name: project };
  const targetProject = `pdf-ocr-import-${crypto.randomUUID()}`;
  const targetTenant = { user_id: user, repo_name: targetProject };
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-ocr-search-'));
  const siblingRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-ocr-search-sibling-'));
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-ocr-search-store-'));
  t.after(async () => {
    await db.purgeProject(tenant).catch(() => {});
    await db.purgeProject(siblingTenant).catch(() => {});
    await db.purgeProject(targetTenant).catch(() => {});
    await Promise.all([root, siblingRoot, storeDir].map((dir) => fs.rm(dir, { recursive: true, force: true })));
    await db.close();
  });
  await db.init();
  await fs.writeFile(path.join(root, 'manual.pdf'), textPdf(['invoice total alpha']));
  await fs.writeFile(path.join(siblingRoot, 'other.pdf'), textPdf(['invoice total alpha']));
  await indexRepository(db, tenant, project, root, { pdfOcr:true });
  await indexRepository(db, siblingTenant, project, siblingRoot);
  for (let attempt = 0; attempt < 30 && !(await db.documentIndexReady()); attempt++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await db.documentIndexReady(), true);

  const scope = documentScope(user, project);
  const digests = (text) => documentTokenDigests(text).join(' ');
  const nativeName = `${project}.manual.native`;
  const ocrName = `${project}.manual.ocr`;
  // Keep the real indexed File state, but use two stable page rows with separate native and OCR terms.
  await db.run(`MATCH (n:${ROOT_LABEL} {user_id:$u,repo_name:$r,file_path:'manual.pdf'}) WHERE n:Resource DETACH DELETE n`,
    { u:user, r:project }, { write:true });
  await db.run(`CREATE (n:${ROOT_LABEL}:Resource {user_id:$u,repo_name:$r,qualified_name:$native,file_path:'manual.pdf',
      document_format:'pdf',document_scope:$scope,document_terms:$nativeTerms,document_content:'invoice total alpha',
      document_truncated:false,page:2,document_only:true})
    CREATE (o:${ROOT_LABEL}:Resource {user_id:$u,repo_name:$r,qualified_name:$ocr,file_path:'manual.pdf',document_format:'pdf',
      document_scope:$scope,document_terms:$ocrTerms,document_content:'invoice total beta',document_truncated:true,page:1,
      document_only:true,document_ocr:true,document_ocr_revision:$revision})`,
  { u:user,r:project,native:nativeName,ocr:ocrName,scope,nativeTerms:digests('invoice total alpha'),ocrTerms:digests('invoice total beta'),revision:PDF_OCR_REVISION },
  { write:true });
  const ctx = { db, tenant:{ user_id:user }, cfg:{ pdfOcr:true }, store:new Store(storeDir) };
  const enabled = await runTool(ctx, 'search_documents', { project, query:'invoice total', limit:1 });
  assert.deepEqual(enabled.results, [{ file:'manual.pdf', page:1, excerpt:'invoice total beta', source_truncated:true, ocr:true }]);
  assert.equal(enabled.truncated_sources, 1);
  assert.equal(enabled.skipped_documents, 0);
  const off = await runTool({ ...ctx, cfg:{} }, 'search_documents', { project, query:'invoice total', limit:1 });
  assert.deepEqual(off.results, [{ file:'manual.pdf', page:2, excerpt:'invoice total alpha', source_truncated:false }]);
  assert.equal(off.truncated_sources, 0);
  assert.equal(off.skipped_documents, 0);
  assert.equal((await runTool(ctx, 'search_documents', { project, query:'invoice bet' })).results.length, 0,
    'all exact query tokens are required');
  assert.equal((await runTool(ctx, 'search_documents', { project, query:'invoice alpha' })).results.length, 1);
  const tenantScoped = await runTool(ctx, 'search_documents', { project, query:'invoice total alpha', limit:5 });
  assert.deepEqual(tenantScoped.results.map((hit) => hit.file), ['manual.pdf']);

  await db.run(`MATCH (f:${ROOT_LABEL}:File {user_id:$u,repo_name:$r,file_path:'manual.pdf'}) SET f.pdf_ocr_revision='old'
    WITH f
    MATCH (o:${ROOT_LABEL}:Resource {user_id:$u,repo_name:$r,qualified_name:$ocr}) SET o.document_ocr_revision='old'`,
  { u:user,r:project,ocr:ocrName }, { write:true });
  const stale = await runTool(ctx, 'search_documents', { project, query:'invoice total', limit:1 });
  assert.deepEqual(stale.results, [{ file:'manual.pdf', page:2, excerpt:'invoice total alpha', source_truncated:false }]);
  assert.equal(stale.truncated_sources, 0);
  assert.equal(stale.skipped_documents, 1);
  await db.run(`MATCH (f:${ROOT_LABEL}:File {user_id:$u,repo_name:$r,file_path:'manual.pdf'}) SET f.pdf_ocr_revision=$revision
    WITH f
    MATCH (o:${ROOT_LABEL}:Resource {user_id:$u,repo_name:$r,qualified_name:$ocr}) SET o.document_ocr_revision=$revision`,
  {u:user,r:project,ocr:ocrName,revision:PDF_OCR_REVISION}, {write:true});

  // Model a PDF OCR scan awaiting native/text indexing: on the current OCR revision it is covered;
  // with OCR off it remains a single legacy skip before any purge occurs.
  await fs.writeFile(path.join(root, 'scan.pdf'), textPdf(['scan placeholder']));
  await indexRepository(db, tenant, project, root, { pdfOcr:true });
  await db.run(`MATCH (f:${ROOT_LABEL}:File {user_id:$u,repo_name:$r,file_path:'scan.pdf'})
      SET f.document_status='skipped', f.document_skip_reason='implicit_refresh', f.pdf_ocr_revision=$revision, f.pdf_ocr_partial=false,
          f.pdf_ocr_attempted=true, f.pdf_ocr_pages='{}'
    WITH f
    MATCH (n:${ROOT_LABEL}:Resource {user_id:$u,repo_name:$r,file_path:'scan.pdf'}) DETACH DELETE n`,
  { u:user,r:project,revision:PDF_OCR_REVISION }, { write:true });
  await db.run(`CREATE (o:${ROOT_LABEL}:Resource {user_id:$u,repo_name:$r,qualified_name:$name,file_path:'scan.pdf',document_format:'pdf',
      document_scope:$scope,document_terms:$terms,document_content:'invoice total gamma',document_truncated:false,page:1,
      document_only:true,document_ocr:true,document_ocr_revision:$revision})`,
  { u:user,r:project,name:`${project}.scan.ocr`,scope,terms:digests('invoice total gamma'),revision:PDF_OCR_REVISION }, { write:true });
  const offWithScan = await runTool({ ...ctx, cfg:{} }, 'search_documents', { project, query:'invoice gamma' });
  assert.deepEqual(offWithScan.results, []);
  assert.equal(offWithScan.skipped_documents, 1);
  assert.equal((await runTool(ctx, 'search_documents', { project, query:'invoice gamma' })).skipped_documents, 0,
    'visible current OCR on the scan-only PDF is fully covered');
  assert.ok((await db.documentIndexReady()));

  // Exercise export filtering on real graph nodes and relationships.
  const allowed = `${project}.allowed`;
  const documentOnly = `${project}.doc-only`;
  await db.run(`CREATE (a:${ROOT_LABEL}:Function {user_id:$u,repo_name:$r,qualified_name:$allowed,name:'allowed',
      pdf_ocr_revision:'secret',document_ocr:true,pdf_native_pending:true})
    CREATE (d:${ROOT_LABEL}:Resource {user_id:$u,repo_name:$r,qualified_name:$doc,file_path:'hidden.pdf',document_only:true,
      document_ocr:true,document_ocr_revision:'secret'})
    CREATE (a)-[:CALLS]->(a) CREATE (a)-[:CALLS]->(d)`,
  { u:user,r:project,allowed,doc:documentOnly }, { write:true });
  const exported = await runTool(ctx, 'export_graph', { project });
  assert.ok(exported.nodes.some((node) => node.qualified_name === allowed));
  assert.equal(exported.nodes.some((node) => node.qualified_name === documentOnly), false);
  assert.ok(exported.edges.some((edge) => edge.from === allowed && edge.to === allowed));
  assert.ok(exported.edges.every((edge) => edge.from !== documentOnly && edge.to !== documentOnly));
  assert.ok(exported.nodes.every((node) => !['pdf_native_pending','pdf_ocr_revision','pdf_ocr_attempted','pdf_ocr_partial',
    'pdf_ocr_pages','document_ocr','document_ocr_revision','pdf_ocr_native_text'].some((key) => Object.hasOwn(node,key))));
  await runTool(ctx, 'import_graph', { project:targetProject, data:exported });

  // Independently prove import rejects all added fields on an unmarked node and excludes document-only nodes/edges.
  const polluted = `${targetProject}.polluted`;
  const hidden = `${targetProject}.hidden`;
  await runTool(ctx, 'import_graph', { project:targetProject, data:{ format:'synaptree-export/1', annotations:{}, nodes:[
    { label:'Function', qualified_name:polluted, name:'polluted', pdf_native_pending:true, pdf_ocr_revision:'secret',
      pdf_ocr_attempted:true, pdf_ocr_partial:true, pdf_ocr_pages:'{}', document_ocr:true,
      document_ocr_revision:'secret', pdf_ocr_native_text:'secret' },
    { label:'Resource', qualified_name:hidden, document_only:true, pdf_ocr_revision:'secret', document_ocr:true },
  ], edges:[ { from:polluted,to:hidden,type:'CALLS' } ] } });
  const imported = await db.run(`MATCH (n:${ROOT_LABEL} {user_id:$u,repo_name:$r}) RETURN properties(n) AS p`, {u:user,r:targetProject});
  assert.ok(imported.some(({p}) => p.qualified_name === allowed));
  assert.ok(imported.some(({p}) => p.qualified_name === polluted));
  assert.equal(imported.some(({p}) => p.qualified_name === hidden), false);
  assert.ok(imported.every(({p}) => !['pdf_native_pending','pdf_ocr_revision','pdf_ocr_attempted','pdf_ocr_partial',
    'pdf_ocr_pages','document_ocr','document_ocr_revision','pdf_ocr_native_text'].some((key) => Object.hasOwn(p,key))));
  const importedEdges = await db.run(`MATCH (a:${ROOT_LABEL} {user_id:$u,repo_name:$r})-[e]->(b:${ROOT_LABEL} {user_id:$u,repo_name:$r})
    WHERE a.qualified_name=$polluted OR b.qualified_name=$hidden RETURN count(e) AS count`, {u:user,r:targetProject,polluted,hidden});
  assert.equal(Number(importedEdges[0].count), 0);
});
