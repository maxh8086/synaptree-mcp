import { execFile } from 'node:child_process';

const FLAGS = ['-c', 'safe.directory=*', '-c', 'core.autocrlf=input'];

export function git(root, args, timeout = 10_000) {
  return new Promise((resolve) => {
    execFile('git', [...FLAGS, ...args], { cwd: root, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, out) => resolve(err ? null : out));
  });
}

// Like git() but keeps the exit code and stderr, and accepts extra env. Never throws on a non-zero exit.
// GIT_OPTIONAL_LOCKS=0 stops read-only commands from refreshing .git/index.
export function gitRaw(root, args, { env = {}, timeout = 30_000 } = {}) {
  return new Promise((resolve) => {
    const options = { cwd: root, timeout, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...env } };
    execFile('git', [...FLAGS, ...args], options, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout, stderr, timedOut: false });
      resolve({
        code: typeof err.code === 'number' ? err.code : null,
        stdout: stdout ?? '', stderr: stderr ?? String(err.message ?? err),
        timedOut: !!err.killed,
      });
    });
  });
}
