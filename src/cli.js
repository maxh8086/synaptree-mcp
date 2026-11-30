#!/usr/bin/env node
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { loadConfig } from './config.js';
import { Store } from './store.js';

// The project's own .env is authoritative for its NEO4J_* / SYNAPTREE_* keys, so a host process (e.g. an agent
// gateway that spawns us over stdio) cannot point us at someone else's database through inherited variables.
try {
  const own = parseEnv(readFileSync(new URL('../.env', import.meta.url), 'utf8'));
  for (const [k, v] of Object.entries(own)) if (/^(NEO4J_|SYNAPTREE_)/.test(k)) process.env[k] = v;
} catch { /* no .env: use process env */ }

async function boot() {
  const [{ Db }, { Llm }] = await Promise.all([import('./db.js'), import('./llm.js')]);
  const cfg = loadConfig();
  const db = new Db(cfg);
  await db.init();
  const store = new Store(cfg.dataDir);
  const llm = new Llm(store);
  return { db, cfg, store, llm, tenant: { user_id: cfg.userId } };
}

async function runNotesCommand(args) {
  const action=args[0];
  if (!['export','import'].includes(action)) throw new Error('usage: synaptree-mcp notes <export|import> --project <project> --<output|input> <file>');
  const flags={};
  for(let i=1;i<args.length;i+=2) {
    const name=args[i], value=args[i+1];
    if (!['--project','--output','--input'].includes(name) || !value || flags[name]) throw new Error('usage: synaptree-mcp notes <export|import> --project <project> --<output|input> <file>');
    flags[name]=value;
  }
  const fileFlag=action==='export'?'--output':'--input';
  if (!flags['--project'] || !flags[fileFlag] || flags[action==='export'?'--input':'--output']) throw new Error('usage: synaptree-mcp notes <export|import> --project <project> --<output|input> <file>');
  const [{Db}, {writeNotesBackup,readNotesBackup}]=await Promise.all([import('./db.js'),import('./note-backup.js')]);
  const cfg=loadConfig(); const db=new Db(cfg); const tenant={user_id:cfg.userId,repo_name:flags['--project']};
  try {
    await db.init();
    const result=action==='export' ? await writeNotesBackup(db,tenant,flags['--output']) : await readNotesBackup(db,tenant,flags['--input']);
    process.stdout.write(`${JSON.stringify(result,null,2)}\n`);
  } finally { await db.driver.close(); }
}

const mode = process.argv[2] === '--stdio' ? 'stdio' : process.argv[2] ?? 'serve';

async function runGuard() {
  const input = await new Promise((resolve) => {
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { text += chunk; });
    process.stdin.on('end', () => resolve(text));
  });
  let out = {};
  try {
    const request = JSON.parse(input);
    const cfg = loadConfig();
    const store = new Store(cfg.dataDir);
    const ctx = { store, tenant: { user_id: cfg.userId } };
    const { recordLookup, checkPath } = await import('./guardrails.js');
    if (request.op === 'lookup' && request.project && request.session && request.tool) {
      recordLookup(ctx, request.project, request.session, request.tool);
      out = { v: 1, ok: true };
    } else if (request.op === 'check' && request.project && typeof request.path === 'string') {
      out = { v: 1, ...checkPath(ctx, request.project, request.path, request.operation, request.session, !!request.utilDirExists) };
    }
  } catch { /* An invalid or unavailable store is reported as an invalid response to the hook. */ }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

// Injects the synaptree data-access block into the EGM plugin on every server start, so the bridge is applied
// without a manual step and is re-applied after the plugin cache gets a new version. Idempotent: files that
// already carry the block are skipped. Disable with SYNAPTREE_EGM_BRIDGE=0. Never throws.
async function applyEgmBridge() {
  if (process.env.SYNAPTREE_EGM_BRIDGE === '0') return;
  const { setupEgmBridge } = await import('../scripts/setup-egm-bridge.js');
  setupEgmBridge({ auto: true }).catch((err) => console.error(`[synaptree-egm-bridge] skipped: ${err.message}`));
}

// Background EGM artifact sync: docs/designs/*.md under the working directory are kept in the graph as they change.
// Disable with SYNAPTREE_WATCH=0. Logs go to stderr so stdio transport output stays clean.
async function startBackgroundWatch(ctx) {
  await applyEgmBridge();
  const { startAstWatcher } = await import('./ast-watcher.js');
  const { startMemoryWatcher } = await import('./memory-watcher.js');
  const { startDesignWatcher } = await import('./watcher.js');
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

if (mode === 'notes') {
  await runNotesCommand(process.argv.slice(3)).catch((err)=>{ console.error(err.message); process.exitCode=2; });
} else if (mode === 'guard') {
  await runGuard();
} else if (mode === 'stdio') {
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { createMcpServer } = await import('./mcp.js');
  const ctx = await boot();
  await startBackgroundWatch(ctx);
  await createMcpServer(ctx).connect(new StdioServerTransport());
} else if (mode === 'serve') {
  const { createApp } = await import('./server.js');
  const ctx = await boot();
  await startBackgroundWatch(ctx);
  createApp(ctx).listen(ctx.cfg.port, ctx.cfg.host, () => {
    console.error(`synaptree-mcp listening on http://${ctx.cfg.host}:${ctx.cfg.port} (UI: /ui, MCP SSE: /sse, data: ${path.resolve(ctx.cfg.dataDir)})`);
  });
} else {
  console.error('usage: synaptree-mcp [serve | --stdio | notes export|import]');
  process.exit(2);
}
