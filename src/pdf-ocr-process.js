import { fork as nodeFork } from 'node:child_process';
import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createPdfOcrFrameValidator, PDF_OCR_REASONS } from './pdf-ocr-worker.js';

const execFile = promisify(nodeExecFile);
const WORKER = fileURLToPath(new URL('./pdf-ocr-worker.js', import.meta.url));
const MAX_RSS = 512 * 1024 * 1024;
const SKIP_REASONS = new Set(['invalid_pdf', 'encrypted', 'oversize', 'too_many_pages', 'too_much_text']);

export async function samplePdfOcrRss(pid, platform = process.platform) {
  try {
    if (platform === 'linux') {
      const status = await readFile(`/proc/${pid}/status`, 'utf8');
      const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
      return match ? Number(match[1]) * 1024 : null;
    }
    if (platform === 'win32') {
      const { stdout } = await execFile('powershell.exe', ['-NoProfile','-NonInteractive','-Command', `(Get-Process -Id ${Number(pid)}).WorkingSet64`], { timeout: 5000, windowsHide: true, maxBuffer: 1024 });
      const value = Number(stdout.trim());
      return Number.isFinite(value) && value >= 0 ? value : null;
    }
  } catch { return null; }
  return null;
}

function defaultLauncher(mode) {
  const env = {};
  for (const key of ['SystemRoot','WINDIR','TEMP','TMP']) if (process.env[key]) env[key] = process.env[key];
  return nodeFork(WORKER, [mode], { serialization: 'advanced', execArgv: ['--max-old-space-size=256'], env, stdio: ['ignore','ignore','ignore','ipc'], windowsHide: true });
}

function fifo() {
  let tail = Promise.resolve();
  return (fn) => {
    let release;
    const turn = new Promise((resolve) => { release = resolve; });
    const previous = tail; tail = previous.then(() => turn);
    return previous.then(fn).finally(release);
  };
}
const enterOcr = fifo();

async function supervise(mode, bytes, pages, deps = {}, budgetEnd = Infinity) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 1_000_000) throw new TypeError('invalid PDF input');
  if (pages !== undefined && (!Array.isArray(pages) || pages.length > 100
    || pages.some((page) => !Number.isSafeInteger(page) || page < 1) || new Set(pages).size !== pages.length)) throw new TypeError('invalid page list');
  const now = deps.now ?? (() => performance.now());
  const timers = deps.timers ?? { setTimeout, clearTimeout, setInterval, clearInterval };
  const launch = deps.launchChild ?? defaultLauncher;
  const sample = deps.sampleRss ?? samplePdfOcrRss;
  let child;
  try { child = launch(mode); } catch { return { status: mode === 'native' ? 'retry' : 'pending', reason: 'worker_exit', pages: [], results: [], reaped: true }; }
  const validate = createPdfOcrFrameValidator(mode);
  const nativePages = [], results = [];
  let reason, done = false, ready = false, native = false, live = true, spawned = false, exited = false;
  let wake;
  const signal = () => { const fn = wake; wake = undefined; fn?.(); };
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signalName) => { exited = true; live = false; signal(); resolve({ code, signal: signalName }); });
  });
  const receive = (frame) => {
    if (!validate('toParent', frame)) { reason ??= 'protocol_error'; signal(); return; }
    if (frame.type === 'hello') {
      const start = { type: 'start', bytes, ...(pages ? { pages: [...pages].sort((a, b) => a - b) } : {}) };
      if (!validate('toChild', start)) reason ??= 'protocol_error'; else child.send(start);
    } else if (frame.type === 'native') { nativePages.push(...frame.pages); native = true; }
    else if (frame.type === 'ready') ready = true;
    else if (frame.type === 'result') { results.push(frame); deps.supervisionCallbacks?.onResult?.(frame); }
    else if (frame.type === 'done') { done = true; if (frame.reason) reason ??= frame.reason; }
    signal();
  };
  child.on('message', receive);
  child.once('spawn', () => { spawned = true; deps.supervisionCallbacks?.onSpawn?.(mode); signal(); });
  child.on('error', () => { if (!exited) { reason ??= 'worker_exit'; live = false; signal(); } });

  let samplesFailed = 0, sampleInFlight = false;
  let rssTimer;
  const checkRss = async () => {
    if (!live || sampleInFlight) return;
    sampleInFlight = true;
    try {
      const rss = await sample(child.pid);
      samplesFailed = rss == null ? samplesFailed + 1 : 0;
      if (rss != null && rss > MAX_RSS) reason ??= 'rss_limit';
      else if (samplesFailed >= 2) reason ??= 'rss_unavailable';
    } catch { if (++samplesFailed >= 2) reason ??= 'rss_unavailable'; }
    finally { sampleInFlight = false; signal(); }
  };
  const pollMs = (deps.platform ?? process.platform) === 'win32' ? 1000 : 250;
  const scheduleSample = () => { if (live && !reason) rssTimer = timers.setTimeout(async () => { await checkRss(); scheduleSample(); }, pollMs); };
  scheduleSample();

  const waitUntil = async (predicate, deadline, timeoutReason) => {
    while (!predicate() && live && !reason) {
      if (now() >= deadline) { reason ??= now() >= budgetEnd ? 'run_budget' : timeoutReason; break; }
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => { if (settled) return; settled = true; timers.clearTimeout(timer); if (wake === finish) wake = undefined; resolve(); };
        const timer = timers.setTimeout(finish, Math.max(1, deadline - now()));
        wake = finish;
        if (predicate() || !live || reason) finish();
      });
    }
    if (!live) await new Promise((resolve) => (deps.setImmediate ?? setImmediate)(resolve));
    return predicate();
  };
  const spawnDeadline = Math.min(now() + (mode === 'native' ? 30_000 : 60_000), budgetEnd);
  try {
    if (!await waitUntil(() => spawned, spawnDeadline, mode === 'native' ? 'native_timeout' : 'startup_timeout')) throw new Error('stop');
    if (!await waitUntil(() => mode === 'native' ? native || done : ready || done, spawnDeadline, mode === 'native' ? 'native_timeout' : 'startup_timeout')) throw new Error('stop');
    if (mode === 'native' && !native) { reason ??= 'native_timeout'; throw new Error('stop'); }
    if (mode === 'ocr' && !ready) throw new Error('stop');
    if (mode === 'native') {
      if (!done && live) await waitUntil(() => !live, Math.min(now() + 2000, budgetEnd), 'native_error');
      if (!done) reason ??= live ? 'native_error' : 'worker_exit';
    } else {
      for (const number of pages ?? []) {
        if (reason || !live || now() >= budgetEnd) { reason ??= 'run_budget'; break; }
        let admitted = true;
        try { admitted = deps.supervisionCallbacks?.onDispatch?.(number) !== false; }
        catch { admitted = false; }
        if (!admitted) { reason ??= 'page_budget'; break; }
        if (!validate('toChild', { type: 'page', number })) { reason = 'protocol_error'; break; }
        let dispatchFailed = false;
        const failedDispatch = () => {
          if (dispatchFailed) return;
          dispatchFailed = true;
          deps.supervisionCallbacks?.onDispatchFailure?.(number);
          reason ??= 'worker_exit';
          signal();
        };
        try { child.send({ type: 'page', number }, (error) => { if (error) failedDispatch(); }); }
        catch { failedDispatch(); reason ??= 'worker_exit'; break; }
        const pageDeadline = Math.min(now() + 30_000, budgetEnd);
        const got = await waitUntil(() => results.some((result) => result.number === number), pageDeadline, 'page_timeout');
        if (!got) { if (live) child.kill('SIGKILL'); break; }
      }
      if (!reason && live) {
        if (validate('toChild', { type: 'finish' })) child.send({ type: 'finish' });
        await waitUntil(() => !live, Math.min(now() + 2000, budgetEnd), 'worker_exit');
        if (!done) reason ??= 'worker_exit';
      }
    }
  } catch { reason ??= !live ? 'worker_exit' : mode === 'native' ? 'native_timeout' : 'worker_exit'; }
  finally {
    if (rssTimer !== undefined) timers.clearTimeout(rssTimer);
    if (live) { try { child.kill('SIGKILL'); } catch {} }
    if (live && child.once) await exitPromise;
  }
  // Once native pages have passed protocol validation, later teardown failure cannot revoke them.
  const handedOffNative = mode === 'native' && native;
  const status = handedOffNative ? 'ok' : reason ? (SKIP_REASONS.has(reason) ? 'skip' : mode === 'native' ? 'retry' : 'pending') : 'ok';
  return { status, reason: status === 'ok' ? undefined : reason ?? (mode === 'native' ? 'native_error' : 'worker_exit'), pages: nativePages, results, reaped: !live };
}

export function supervisePdfNative(bytes, deps = {}) { return supervise('native', bytes, undefined, deps); }

export async function withPdfOcrRun(deps, callback) {
  return enterOcr(async () => {
    const now = deps.now ?? (() => performance.now());
    const budgetEnd = now() + 300_000;
    const run = { remaining: () => Math.max(0, budgetEnd - now()),
      ocr: (bytes, pages, overrides = {}) => supervise('ocr', bytes, pages, { ...deps, ...overrides }, budgetEnd) };
    return callback(run);
  });
}

export function supervisePdfOcr(bytes, pages, deps = {}) {
  return withPdfOcrRun(deps, (run) => run.ocr(bytes, pages));
}
