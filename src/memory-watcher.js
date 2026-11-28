import path from 'node:path';
import fs from 'node:fs/promises';
import { watch } from 'chokidar';
import { ingestMemory, removeMemory } from './memory.js';

export function startMemoryWatcher(ctx, { root, project, log = console.error } = {}) {
  root = path.resolve(root);
  const memoryDir = path.join(root, '.synaptree', 'memory');
  const tenant = { user_id: ctx.tenant.user_id, repo_name: project };
  let queue = Promise.resolve();
  let timer;
  let closed = false;
  const events = new Map();

  const processBatch = () => {
    const batch = [...events];
    events.clear();
    queue = queue.then(async () => {
      for (const [file, type] of batch) {
        try {
          const rel = path.relative(root, file).split(path.sep).join('/');
          if (type === 'unlink') {
            await removeMemory(ctx.db, tenant, rel);
            continue;
          }

          for (const parent of [path.join(root, '.synaptree'), memoryDir]) {
            try {
              if ((await fs.lstat(parent)).isSymbolicLink()) {
                throw Object.assign(new Error('symlink path'), { code: 'ELOOP' });
              }
            } catch (error) {
              if (error.code !== 'ENOENT') throw error;
            }
          }

          const stat = await fs.lstat(file);
          if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 1_000_000) continue;
          const source = await fs.readFile(file, 'utf8');
          await ingestMemory(ctx.db, tenant, { rel, source }, ctx.embedder);
        } catch (error) {
          if (error.code !== 'ENOENT') log(`[synaptree-memory-watch] ${path.basename(file)}: ${error.message}`);
        }
      }
    }).catch(error => log(`[synaptree-memory-watch] queue: ${error.message}`));

    return queue;
  };

  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    return processBatch();
  };

  const record = (type, file) => {
    const rel = path.relative(root, path.resolve(file)).split(path.sep).join('/');
    if (closed || !rel.startsWith('.synaptree/memory/') || path.extname(file).toLowerCase() !== '.md') return;
    events.set(path.resolve(file), type);
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, 250);
  };

  const ignored = file => {
    const rel = path.relative(root, path.resolve(file)).split(path.sep).join('/');
    return rel !== '' && rel !== '.synaptree' && rel !== '.synaptree/memory' && !rel.startsWith('.synaptree/memory/');
  };

  const watcher = watch(root, {
    persistent: true,
    ignoreInitial: true,
    ignorePermissionErrors: true,
    ignored,
    awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
  });
  watcher.on('add', file => record('add', file));
  watcher.on('change', file => record('change', file));
  watcher.on('unlink', file => record('unlink', file));
  watcher.on('error', error => log(`[synaptree-memory-watch] error: ${error.message}`));

  return {
    idle: () => flush(),
    close: async () => {
      closed = true;
      await watcher.close();
      await flush();
    },
  };
}
