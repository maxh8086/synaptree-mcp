import fs from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_IGNORE_DIRS } from './constants.js';
import { git } from './git.js';
import { applyChanges, indexRepository } from './indexer.js';
import { makeEmbedder } from './llm.js';
import { HttpError } from './http-error.js';

export { HttpError };

export const pkey = (ctx, project) => `${ctx.tenant.user_id}/${project}`;
export const meta = (ctx, p) => ctx.store.get('projects', {})[pkey(ctx, p)] ?? {};
export const setMeta = (ctx, p, patch) => ctx.store.update('projects', (all) => { all[pkey(ctx, p)] = { ...(all[pkey(ctx, p)] ?? {}), ...patch }; return all; });
export const headSha = async (root) => (await git(root, ['rev-parse', 'HEAD']))?.trim() || null;

// `explicit` is true only for index_repository: OCR recognition runs nowhere else.
export async function refreshIndex(ctx, project, { root, force, explicit = false } = {}) {
  const registeredRoot = meta(ctx, project).root;
  root ??= registeredRoot;
  const sameRegisteredRoot = !!registeredRoot && path.resolve(registeredRoot) === path.resolve(root);
  const t = { user_id: ctx.tenant.user_id, repo_name: project };
  if (!root) {
    await applyChanges(ctx.db, t, project, [], []);
    return { refreshed: false, reason: 'push_only' };
  }
  const st = await fs.stat(root).catch(() => null);
  if (!st?.isDirectory()) throw new HttpError(400, `root_path is not a directory: ${root}`);
  const stats = await indexRepository(ctx.db, t, project, root, {
    force, sameRegisteredRoot, grammarsDir: ctx.cfg.grammarsDir, embed: makeEmbedder(ctx.cfg, ctx.db), ignore: [...DEFAULT_IGNORE_DIRS, ...(ctx.cfg.ignore ?? [])],
    imageOcr: !!ctx.cfg.imageOcr, recogniseImages: !!explicit,
    pdfOcr: !!ctx.cfg.pdfOcr, recognisePdfs: !!explicit,
  });
  if (!(stats.not_removed && !sameRegisteredRoot)) setMeta(ctx, project, { root, last_sync: Date.now(), index_sha: await headSha(root) });
  return stats;
}
