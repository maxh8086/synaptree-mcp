import path from 'node:path';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { ingestRepository } from '../src/ast-ingest.js';

try {
  const own = parseEnv(readFileSync(new URL('../.env', import.meta.url), 'utf8'));
  for (const [k,v] of Object.entries(own)) if (/^(NEO4J_|SYNAPTREE_)/.test(k)) process.env[k]=v;
} catch { /* no project .env */ }
const root = path.resolve(process.argv[2] || process.cwd());
const project = process.argv[3] || process.env.SYNAPTREE_PROJECT || path.basename(root);
const cfg = loadConfig(); const db = new Db(cfg); const t={user_id:cfg.userId,repo_name:project};
try { await db.init(); console.log(JSON.stringify(await ingestRepository(db,t,root,{ignore:cfg.ignore}))); }
catch(err) { console.error(err.message); process.exitCode=1; }
finally { await db.close(); }
