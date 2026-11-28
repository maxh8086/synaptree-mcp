import fs from 'node:fs/promises';
import path from 'node:path';
import { estimateTokens } from './llm.js';

// Rough upper-bound estimate: credit up to five result files per call, capped at 2,000 tokens each and once per day,
// then subtract all reply text sent to the agent (~4 chars/token). This is an estimate, not measured savings.
const day = () => new Date().toISOString().slice(0, 10);
const MAX_FILES = 5;
const FILE_CAP = 2000;
export const TRACKED = ['get_code_snippet', 'search_graph', 'trace_path', 'locate'];
const resultFiles = (name, out) => name === 'get_code_snippet' ? [out?.file_path]
  : name === 'locate' ? [out?.file_path, ...(out?.callers ?? []).map(r => r.file_path)]
  : name === 'search_graph' ? (out?.results ?? []).map((r) => r.file_path)
    : name === 'trace_path' ? (out?.nodes ?? []).map((r) => r.file_path) : [];

export async function measure(ctx, name, args, out) {
  if (!TRACKED.includes(name)) return null;
  const root = ctx.store.get('projects', {})[`${ctx.tenant.user_id}/${args.project}`]?.root;
  const files = [...new Set(resultFiles(name, out).filter(Boolean))].slice(0, MAX_FILES);
  const candidates = [];
  if (root) for (const rel of files) {
    const abs = path.resolve(root, rel);
    if (abs !== path.resolve(root) && !abs.startsWith(path.resolve(root) + path.sep)) continue;
    try { candidates.push({ abs, tokens: Math.min(FILE_CAP, Math.ceil((await fs.stat(abs)).size / 4)) }); } catch {}
  }
  return { candidates, response: 0 };
}

export function record(ctx, name, m, d = day()) {
  ctx.store.update('token_savings_v2', (all = {}) => {
    for (const k of Object.keys(all)) if (k !== d && all[k]) delete all[k].seen;
    const entry = (all[d] ??= { tools: {}, seen: [] });
    entry.seen ??= [];
    const seen = new Set(entry.seen);
    const baseline = m.candidates.reduce((sum, f) => { if (seen.has(f.abs)) return sum; seen.add(f.abs); return sum + f.tokens; }, 0);
    entry.seen = [...seen];
    const t = (entry.tools[name] ??= { calls: 0, response: 0, baseline: 0 });
    t.calls++; t.response += m.response; t.baseline += baseline;
    return all;
  });
}

export async function track(ctx, name, args, out, content) {
  try {
    const m = await measure(ctx, name, args, out);
    if (m) { m.response = (content ?? []).reduce((s, b) => s + estimateTokens(b.text ?? JSON.stringify(b)), 0); record(ctx, name, m); }
  } catch { /* estimate only */ }
}

const total = (by) => Object.values(by).reduce((s, t) => ({
  calls: s.calls + t.calls, response: s.response + t.response, baseline: s.baseline + t.baseline,
}), { calls: 0, response: 0, baseline: 0 });
const summarized = (by) => ({ ...total(by), saved: Math.max(0, total(by).baseline - total(by).response) });

export function savingsSummary(store, d = day(), history = 14) {
  const all = store.get('token_savings_v2', {});
  const dayEntry = all[d] ?? { tools: {} };
  const tools = dayEntry.tools ?? {};
  const by_tool = Object.fromEntries(Object.entries(tools).map(([n, t]) => [n, { ...t, saved: Math.max(0, t.baseline - t.response) }]));
  const totals = summarized(tools);
  return {
    day: d, ...totals, by_tool,
    estimate: 'rough upper-bound estimate: up to 5 files per call, at most 2,000 tokens per file, each file counted once per day, minus all replies sent (~4 chars/token)',
    history: Object.keys(all).sort().slice(-history).map((k) => ({ day: k, ...summarized(all[k]?.tools ?? {}) })),
  };
}
