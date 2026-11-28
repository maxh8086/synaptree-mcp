import path from 'node:path';
import { SEMANTIC_DIMS } from './constants.js';
import { loadConfig } from './config.js';

export const EMBED_MODEL = 'Xenova/bge-small-en-v1.5';
let singleton;

export function createEmbedder({ loader = () => import('@huggingface/transformers'), dtype, cacheDir, batch = 16 } = {}) {
  let loading;
  const load = () => {
    if (!loading) loading = Promise.resolve().then(loader).then(async mod => {
      if (cacheDir) mod.env.cacheDir = cacheDir;
      const extractor = await mod.pipeline('feature-extraction', EMBED_MODEL, { device: 'cpu', dtype: dtype || process.env.SYNAPTREE_EMBED_DTYPE || 'q8' });
      return { mod, extractor };
    }).catch(err => { loading = null; throw err; });
    return loading;
  };
  return { async embed(texts) {
    if (!texts.length) return [];
    const { extractor } = await load(); const result = [];
    for (let i = 0; i < texts.length; i += batch) {
      const vectors = (await extractor(texts.slice(i, i + batch), { pooling: 'cls', normalize: true })).tolist();
      if (vectors.length !== Math.min(batch, texts.length - i)) throw new Error('Embedding result count mismatch');
      if (vectors.some(v => v.length !== SEMANTIC_DIMS)) throw new Error(`Embedding vector must have ${SEMANTIC_DIMS} dimensions`);
      result.push(...vectors);
    }
    return result;
  } };
}

export function getEmbedder(opts = {}) {
  if (!singleton) {
    const cfg = loadConfig();
    singleton = createEmbedder({ cacheDir: process.env.SYNAPTREE_MODEL_DIR || path.join(process.env.SYNAPTREE_DATA_DIR || cfg.dataDir, 'models'), ...opts });
  }
  return singleton;
}
export function _resetEmbedder() { singleton = undefined; }
