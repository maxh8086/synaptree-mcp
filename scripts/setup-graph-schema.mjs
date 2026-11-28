import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';

try {
  const own = parseEnv(readFileSync(new URL('../.env', import.meta.url), 'utf8'));
  for (const [k,v] of Object.entries(own)) if (/^(NEO4J_|SYNAPTREE_)/.test(k)) process.env[k]=v;
} catch { /* no project .env */ }
const db = new Db(loadConfig());
try {
  await db.init();
  const rows = await db.run("SHOW INDEXES YIELD name, type, state, labelsOrTypes WHERE name IN $names RETURN name, type, state, labelsOrTypes ORDER BY name", { names:['ast_node_key','semantic_node_key','ast_file_idx','ast_name_idx','semantic_memory_index'] });
  console.log(JSON.stringify(rows));
} finally { await db.close(); }
