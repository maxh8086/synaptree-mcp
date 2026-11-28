import fs from 'node:fs/promises';
import { DEFAULT_IGNORE_DIRS } from './constants.js';
import { git } from './git.js';
import { applyChanges, indexRepository } from './indexer.js';
import { makeEmbedder } from './llm.js';

export class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

export const pkey = (ctx, project) => `${ctx.tenant.user_id}/${project}`;
export const meta = (ctx, p) => ctx.store.get('projects', {})[pkey(ctx, p)] ?? {};
export const setMeta = (ctx, p, patch) => ctx.store.update('projects', (all) => { all[pkey(ctx, p)] = { ...(all[pkey(ctx, p)] ?? {}), ...patch }; return all; });
export const headSha = async (root) => (await git(root, ['rev-parse', 'HEAD']))?.trim() || null;

export async function refreshIndex(ctx, project, { root, force } = {}) {
  root ??= meta(ctx, project).root;
  const t = { user_id: ctx.tenant.user_id, repo_name: project };
  if (!root) {
    await applyChanges(ctx.db, t, project, [], []);
    return { refreshed: false, reason: 'push_only' };
  }
  const st = await fs.stat(root).catch(() => null);
  if (!st?.isDirectory()) throw new HttpError(400, `root_path is not a directory: ${root}`);
  const stats = await indexRepository(ctx.db, t, project, root, {
    force, grammarsDir: ctx.cfg.grammarsDir, embed: makeEmbedder(ctx.cfg, ctx.db), ignore: [...DEFAULT_IGNORE_DIRS, ...(ctx.cfg.ignore ?? [])],
  });
  setMeta(ctx, project, { root, last_sync: Date.now(), index_sha: await headSha(root) });
  return stats;
}
