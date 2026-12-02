#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { walk, extractSource } from '../src/indexer.js';
import { AST_FILE, extractAst, buildEdges } from '../src/ast.js';

const now = () => performance.now();
const round = (n) => Math.round(n * 100) / 100;

/** Benchmark file discovery, extraction, and in-memory JS/TS linking. */
export async function benchmark(repositoryPath) {
  if (!repositoryPath) throw new Error('Usage: node scripts/perf-budgets.mjs <repository-path>');
  const root = path.resolve(repositoryPath);
  const peak = { rss: process.memoryUsage().rss, heapUsed: process.memoryUsage().heapUsed };
  const sampleMemory = () => {
    const m = process.memoryUsage();
    peak.rss = Math.max(peak.rss, m.rss);
    peak.heapUsed = Math.max(peak.heapUsed, m.heapUsed);
  };
  const sampler = setInterval(sampleMemory, 10);
  sampler.unref();

  let files;
  const discoveryStart = now();
  try {
    files = [];
    for await (const file of walk(root)) files.push(file);
  } finally {
    sampleMemory();
  }
  const discoveryMs = now() - discoveryStart;

  let bytes = 0;
  let symbols = 0;
  let imports = 0;
  const records = [];
  const extractionStart = now();
  for (const file of files) {
    const source = await fs.readFile(file, 'utf8');
    bytes += Buffer.byteLength(source);
    const rel = path.relative(root, file).split(path.sep).join('/');
    const extracted = await extractSource(rel, source);
    symbols += extracted?.symbols?.length ?? 0;
    imports += extracted?.imports?.length ?? 0;
    if (AST_FILE.test(rel)) {
      const ast = extractAst(rel, source);
      const refs = ast.moduleRefs;
      records.push({
        file_path: rel,
        names: new Set(ast.nodes.map((node) => node.qualified_name).filter(Boolean)),
        refs,
      });
    }
    sampleMemory();
  }
  const extractionMs = now() - extractionStart;

  const linkingStart = now();
  const edges = buildEdges(records, new Set(records.map((record) => record.file_path)));
  const linkingMs = now() - linkingStart;
  sampleMemory();
  clearInterval(sampler);

  const totalMs = discoveryMs + extractionMs + linkingMs;
  const seconds = totalMs / 1000;
  return {
    repository: root,
    files: files.length,
    bytes,
    stages: {
      discovery: { wall_time_ms: round(discoveryMs), files_per_second: discoveryMs ? round(files.length / (discoveryMs / 1000)) : null },
      extraction: { wall_time_ms: round(extractionMs), files_per_second: extractionMs ? round(files.length / (extractionMs / 1000)) : null },
      linking: { wall_time_ms: round(linkingMs), files_per_second: linkingMs ? round(records.length / (linkingMs / 1000)) : null, files: records.length, edges: edges.edges.length },
      total: { wall_time_ms: round(totalMs), files_per_second: seconds ? round(files.length / seconds) : null },
    },
    extracted: { symbols, imports },
    peak_memory_bytes: peak,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const result = await benchmark(process.argv[2]);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
