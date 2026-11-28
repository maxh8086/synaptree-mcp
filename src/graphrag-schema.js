import { AST_LABEL, SEMANTIC_LABEL, SEMANTIC_DIMS, SEMANTIC_VECTOR_INDEX } from './constants.js';

export async function initGraphRagSchema(db) {
  const w = q => db.run(q, {}, { write: true });
  await w(`CREATE CONSTRAINT ast_node_key IF NOT EXISTS FOR (n:${AST_LABEL}) REQUIRE (n.user_id, n.repo_name, n.qualified_name) IS UNIQUE`);
  await w(`CREATE CONSTRAINT semantic_node_key IF NOT EXISTS FOR (n:${SEMANTIC_LABEL}) REQUIRE (n.user_id, n.repo_name, n.qualified_name) IS UNIQUE`);
  await w(`CREATE INDEX ast_file_idx IF NOT EXISTS FOR (n:${AST_LABEL}) ON (n.user_id, n.repo_name, n.file_path)`);
  await w(`CREATE INDEX ast_name_idx IF NOT EXISTS FOR (n:${AST_LABEL}) ON (n.user_id, n.repo_name, n.name)`);
  // Neo4j 5.26 Community stores embeddings as LIST<FLOAT>, not native VECTOR values.
  await w(`CREATE VECTOR INDEX ${SEMANTIC_VECTOR_INDEX} IF NOT EXISTS FOR (n:${SEMANTIC_LABEL}) ON (n.embedding) OPTIONS {indexConfig: {\`vector.dimensions\`: ${SEMANTIC_DIMS}, \`vector.similarity_function\`: 'cosine'}}`);
  const indexes = await db.run('SHOW INDEXES YIELD name WHERE name = $name RETURN name', { name: SEMANTIC_VECTOR_INDEX });
  if (indexes && indexes.length === 0) {
    console.error(`Expected vector index ${SEMANTIC_VECTOR_INDEX} was not created; another index on SemanticNode.embedding probably blocks it and must be dropped by the operator.`);
  }
}
