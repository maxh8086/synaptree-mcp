import path from 'node:path';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
async function listIgnored(dir) {
  try {
    const { stdout } = await exec('git', ['-c', 'safe.directory=*', '-c', 'core.autocrlf=input', 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { cwd: dir, timeout: 10000, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' });
    return stdout.toString('utf8').split('\0').filter(Boolean).map((x) => x.replace(/\/$/, '')).filter((x) => x !== './' && x !== '.').map((x) => path.resolve(dir, x));
  } catch { return []; }
}

export async function ignoredPaths(dir) { return new Set(await listIgnored(dir)); }

export async function ignoredFiles(root, files) {
  if (!files.length) return [];
  const rootAbs = path.resolve(root);
  const repos = new Set([rootAbs]);
  // Nested repositories are discovered by walking directory ancestors of candidate files.
  for (const full of files) {
    let dir = path.dirname(path.resolve(full));
    while (dir !== rootAbs && dir.startsWith(rootAbs + path.sep)) {
      try { if (fs.statSync(path.join(dir, '.git')).isDirectory()) repos.add(dir); } catch {}
      dir = path.dirname(dir);
    }
  }
  const ignored = new Set();
  for (const repo of repos) for (const p of await listIgnored(repo)) ignored.add(p);
  return files.filter((f) => { const full = path.resolve(f); return [...ignored].some((p) => full === p || full.startsWith(p + path.sep)); });
}
