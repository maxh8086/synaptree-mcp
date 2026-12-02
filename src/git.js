import { execFile } from 'node:child_process';

const FLAGS = ['-c', 'safe.directory=*', '-c', 'core.autocrlf=input'];

export function git(root, args, timeout = 10_000) {
  return new Promise((resolve) => {
    execFile('git', [...FLAGS, ...args], { cwd: root, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, out) => resolve(err ? null : out));
  });
}

// Environment for a child process: the parent env, plus GIT_OPTIONAL_LOCKS=0 and `env`, minus the
// names in `unsetEnv` (matched case-insensitively, as Windows environment names are). Removal wins.
function childEnv(env, unsetEnv) {
  const merged = { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...env };
  if (unsetEnv.length) {
    const names = new Set(unsetEnv.map((name) => name.toUpperCase()));
    for (const key of Object.keys(merged)) if (names.has(key.toUpperCase())) delete merged[key];
  }
  return merged;
}

// Like git() but keeps the exit code and stderr, and accepts extra env. Never throws on a non-zero exit.
// GIT_OPTIONAL_LOCKS=0 stops read-only commands from refreshing .git/index.
// `unsetEnv` lists inherited variables to remove from the child environment. `outputLimit` is set when
// stdout or stderr exceeded maxBuffer, and `timedOut` is false in that case.
export function gitRaw(root, args, { env = {}, timeout = 30_000, maxBuffer = 16 * 1024 * 1024, encoding = 'utf8', unsetEnv = [] } = {}) {
  return new Promise((resolve) => {
    const options = { cwd: root, timeout, maxBuffer, encoding, env: childEnv(env, unsetEnv) };
    execFile('git', [...FLAGS, ...args], options, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout, stderr, timedOut: false, outputLimit: false });
      const outputLimit = err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      resolve({
        code: typeof err.code === 'number' ? err.code : null,
        stdout: stdout ?? '', stderr: stderr ?? String(err.message ?? err),
        timedOut: !!err.killed && !outputLimit,
        outputLimit,
        spawnError: err.code === 'ENOENT' ? 'ENOENT' : undefined,
      });
    });
  });
}
