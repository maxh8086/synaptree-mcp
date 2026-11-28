#!/usr/bin/env node
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { Db } from './db.js';
import { Store } from './store.js';
import { Llm } from './llm.js';
import { createMcpServer } from './mcp.js';
import { createApp } from './server.js';
import { startDesignWatcher } from './watcher.js';
import { startAstWatcher } from './ast-watcher.js';
import { startMemoryWatcher } from './memory-watcher.js';
import { setupEgmBridge } from '../scripts/setup-egm-bridge.js';

// The project's own .env is authoritative for its NEO4J_* / SYNAPTREE_* keys, so a host process (e.g. an agent
// gateway that spawns us over stdio) cannot point us at someone else's database through inherited variables.
try {
  const own = parseEnv(readFileSync(new URL('../.env', import.meta.url), 'utf8'));
  for (const [k, v] of Object.entries(own)) if (/^(NEO4J_|SYNAPTREE_)/.test(k)) process.env[k] = v;
} catch { /* no .env: use process env */ }

async function boot() {
  const cfg = loadConfig();
  const db = new Db(cfg);
  await db.init();
  const store = new Store(cfg.dataDir);
  const llm = new Llm(store);
  return { db, cfg, store, llm, tenant: { user_id: cfg.userId } };
}

const mode = process.argv[2] === '--stdio' ? 'stdio' : process.argv[2] ?? 'serve';

// Injects the synaptree data-access block into the EGM plugin on every server start, so the bridge is applied
// without a manual step and is re-applied after the plugin cache gets a new version. Idempotent: files that
// already carry the block are skipped. Disable with SYNAPTREE_EGM_BRIDGE=0. Never throws.
function applyEgmBridge() {
  if (process.env.SYNAPTREE_EGM_BRIDGE === '0') return;
  setupEgmBridge({ auto: true }).catch((err) => console.error(`[synaptree-egm-bridge] skipped: ${err.message}`));
}

// Background EGM artifact sync: docs/designs/*.md under the working directory are kept in the graph as they change.
// Disable with SYNAPTREE_WATCH=0. Logs go to stderr so stdio transport output stays clean.
function startBackgroundWatch(ctx) {
  applyEgmBridge();
  if (process.env.SYNAPTREE_WATCH !== '0' || process.env.SYNAPTREE_AST_WATCH === '1') ctx.astWatchers ||= new Map();
  if (process.env.SYNAPTREE_AST_WATCH === '1' && ctx.astWatchers) {
    try {
      const root = process.cwd();
      const project = process.env.SYNAPTREE_PROJECT || path.basename(root);
      const key = `${ctx.tenant.user_id}/${project}`;
      if (!ctx.astWatchers.has(key)) {
        const watcher = startAstWatcher(ctx, { root, project });
        const memoryWatcher = startMemoryWatcher(ctx, { root, project });
        ctx.astWatchers.set(key, { root, watcher, memoryWatcher });
      }
    } catch (err) { console.error(`[synaptree-ast-watch] not started: ${err.message}`); }
  }
  if (process.env.SYNAPTREE_WATCH === '0') return null;
  try {
    return startDesignWatcher(ctx, { root: process.cwd() });
  } catch (err) {
    console.error(`[synaptree-watch] not started: ${err.message}`);
    return null;
  }
}

if (mode === 'stdio') {
  const ctx = await boot();
  startBackgroundWatch(ctx);
  await createMcpServer(ctx).connect(new StdioServerTransport());
} else if (mode === 'serve') {
  const ctx = await boot();
  startBackgroundWatch(ctx);
  createApp(ctx).listen(ctx.cfg.port, ctx.cfg.host, () => {
    console.error(`synaptree-mcp listening on http://${ctx.cfg.host}:${ctx.cfg.port} (UI: /ui, MCP SSE: /sse, data: ${path.resolve(ctx.cfg.dataDir)})`);
  });
} else {
  console.error('usage: synaptree-mcp [serve | --stdio]');
  process.exit(2);
}
