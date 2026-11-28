import { execFile } from 'node:child_process';

const FLAGS = ['-c', 'safe.directory=*', '-c', 'core.autocrlf=input'];

export function git(root, args, timeout = 10_000) {
  return new Promise((resolve) => {
    execFile('git', [...FLAGS, ...args], { cwd: root, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, out) => resolve(err ? null : out));
  });
}
