import path from 'node:path';
import fsp from 'node:fs/promises';
import { DEFAULT_IGNORE_DIRS, ROOT_LABEL } from './constants.js';
import { langForFile } from './langs.js';
import { TEST_PATH } from './locate.js';
import { meta } from './refresh.js';

const EXCLUDED_LANGUAGES = new Set(['markdown', 'json', 'yaml', 'toml']);
const GENERATED_DIRS = new Set(['generated', '__generated__', 'vendor', 'third_party']);
const GENERATED_COMPONENT = /\.(?:generated|gen|g|pb|min)\./i;
const GENERATED_HEADER = /^(?:@generated|code generated|auto-generated|automatically generated)\b/i;
function testPattern() { return new RegExp(TEST_PATH.replace(/^\(\?i\)/, ''), 'i'); }

export function deriveSourceFacts(source) {
  if (typeof source !== 'string') throw new TypeError('source must be a string');
  const physical_lines = source.length === 0 ? 0 : (source.match(/\r\n|\r|\n/g) ?? []).length + (/[\r\n]$/.test(source) ? 0 : 1);
  const lines = source.split(/\r\n|\r|\n/);
  const generated_header = lines.slice(0, 5).some((line) => {
    const content = line.trimStart().replace(/^(?:(?:\/\/|#|\/\*|\*|<!--|--|;)\s*)+/, '');
    return GENERATED_HEADER.test(content);
  });
  return { physical_lines, generated_header };
}

function validRepoPath(value) {
  if (typeof value !== 'string' || !value || /[\\\p{Cc}]/u.test(value)) return false;
  if (Buffer.byteLength(value, 'utf8') > 512 || value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false;
  const parts = value.split('/');
  return parts.every((part) => part && part !== '.' && part !== '..');
}

function ignoredByRule(filePath, rules) {
  const dirs = filePath.split('/').slice(0, -1);
  return rules.some((rule) => {
    if (typeof rule !== 'string' || !rule) return false;
    const parts = rule.split('/').filter(Boolean);
    if (!parts.length) return false;
    if (parts.length === 1) return dirs.includes(parts[0]);
    return parts.length <= dirs.length && parts.every((part, i) => dirs[i] === part);
  });
}

export function isEligibleSourcePath(file, { ignoreDirs = [] } = {}) {
  const filePath = file?.file_path;
  if (!validRepoPath(filePath) || file.document_only === true || file.label && file.label !== 'File') return false;
  const language = langForFile(filePath)?.id;
  if (!language || EXCLUDED_LANGUAGES.has(language) || file.language && file.language !== language) return false;
  if (testPattern().test(filePath)) return false;
  const base = path.posix.basename(filePath);
  if (/^test_.*\.py$/i.test(base) || /.*_test\.(?:py|go)$/i.test(base)) return false;
  const dirs = filePath.split('/');
  if (dirs.slice(0, -1).some((segment) => GENERATED_DIRS.has(segment.toLowerCase()))) return false;
  if (ignoredByRule(filePath, [...DEFAULT_IGNORE_DIRS, ...ignoreDirs])) return false;
  const stem = base.replace(/\.[^.]*$/, '');
  if (/^(?:changelog|changes)$/i.test(stem) || /\.lock$/i.test(stem)) return false;
  if (GENERATED_COMPONENT.test(base) || /_pb2(?:_grpc)?\.py$/i.test(base)) return false;
  if (file.generated_header === true) return false;
  return true;
}

export function eligibleSourceFiles(rows, options) {
  const candidates = rows.filter((row) => isEligibleSourcePath(row, options));
  const aliases = new Map();
  const ambiguous = new Set();
  let invalid = false;
  for (const row of rows) {
    if (typeof row.file_path !== 'string') continue;
    const normalized = row.file_path.replaceAll('\\', '/');
    if (!validRepoPath(row.file_path) && !isEligibleSourcePath({ ...row, file_path: normalized }, options)) continue;
    const previous = aliases.get(normalized);
    if (aliases.has(normalized)) { invalid = true; ambiguous.add(normalized); }
    else aliases.set(normalized, row.file_path);
    if (!validRepoPath(row.file_path)) invalid = true;
  }
  const usable = candidates.filter((row) => !ambiguous.has(row.file_path.replaceAll('\\', '/')));
  const files = [];
  let omitted_files_without_source_facts = 0;
  for (const row of usable) {
    if (row.physical_lines === undefined || row.generated_header === undefined) {
      omitted_files_without_source_facts++;
      continue;
    }
    if (!Number.isSafeInteger(row.physical_lines) || row.physical_lines < 0 || typeof row.generated_header !== 'boolean') {
      invalid = true;
      continue;
    }
    files.push(row);
  }
  return { files, omitted_files_without_source_facts, invalid };
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function orderByHistory(rows, order = 'history') {
  const med = median(rows.map(row => row.physical_lines));
  const sorted = [...rows].sort((a, b) => {
    if (order === 'history') {
      const ag = a.recent_commits > 0 ? (a.physical_lines >= med ? 0 : 1) : 2;
      const bg = b.recent_commits > 0 ? (b.physical_lines >= med ? 0 : 1) : 2;
      if (ag !== bg) return ag - bg;
      if (a.recent_commits !== b.recent_commits) return b.recent_commits - a.recent_commits;
    }
    return b.physical_lines - a.physical_lines || ordinal(a.path, b.path);
  });
  return { rows: sorted, median: med };
}

// Candidate graph reads are deliberately isolated from the legacy architecture read.
// graphRevision: numeric graph revision from the legacy read (snapshot match). indexSha: git SHA stored as index_sha (history).
export async function assembleRefactorCandidates(ctx, project, { graphRevision, indexSha } = {}, now = Date.now()) {
  const end = Math.floor(now / 1000), start = end - WINDOW_SECONDS;
  const window = { window_start: isoSeconds(start), window_end: isoSeconds(end) };
  const base = { status: 'unavailable', reason: 'graph_error', order: null, revision: SHA_PATTERN.test(indexSha ?? '') ? indexSha : null,
    ...window, omitted_files_without_source_facts: null, file_median_lines: null, folder_median_lines: null,
    file_total: null, folder_total: null, files: [], folders: [] };
  try {
    if (!ctx.db.readTransaction) throw new Error('transaction unavailable');
    const readGraph = async () => ctx.db.readTransaction(2000, async tx => {
      const rows = await tx.run(`MATCH (f:File {user_id:$u, repo_name:$r}) WHERE f.file_path IS NOT NULL AND size(f.file_path) <= 512 RETURN f.file_path AS file_path, f.language AS language, f.physical_lines AS physical_lines, f.generated_header AS generated_header, labels(f) AS labels LIMIT 5001`, { u: ctx.tenant.user_id, r: project });
      if (rows.length > 5000) throw Object.assign(new Error(), { reason: 'graph_file_limit' });
      const boundedRows = rows.filter(x => typeof x.file_path !== 'string' || Buffer.byteLength(x.file_path, 'utf8') <= 512);
      const eligible = eligibleSourceFiles(boundedRows.map(x => ({ ...x, label: x.labels?.includes('File') ? 'File' : x.labels?.[0] })), { ignoreDirs: ctx.cfg.ignore ?? [] });
      if (eligible.invalid) throw Object.assign(new Error(), { reason: 'graph_invalid' });
      const paths = new Set(eligible.files.map(x => x.file_path));
      let pairs = [];
      if (paths.size > 1) {
        pairs = await tx.run(`MATCH (a:${ROOT_LABEL} {user_id:$u, repo_name:$r})-[:CALLS]->(b:${ROOT_LABEL} {user_id:$u, repo_name:$r}) WHERE a.file_path IN $paths AND b.file_path IN $paths AND a.file_path <> b.file_path RETURN DISTINCT a.file_path AS source, b.file_path AS target LIMIT 100001`, { u: ctx.tenant.user_id, r: project, paths: [...paths] });
        if (pairs.length > 100000) throw Object.assign(new Error(), { reason: 'graph_pair_limit' });
      }
      return { eligible, pairs };
    });
    const guardedRead = async () => {
      const key = { user_id: ctx.tenant.user_id, repo_name: project };
      if (!Number.isSafeInteger(graphRevision)) throw Object.assign(new Error(), { reason: 'graph_error' });
      const before = await ctx.db.indexReadState(key);
      if (before.revision !== graphRevision) throw Object.assign(new Error(), { reason: 'graph_error' });
      const result = await readGraph();
      const after = await ctx.db.indexReadState(key);
      if (after.revision !== graphRevision) throw Object.assign(new Error(), { reason: 'graph_error' });
      return result;
    };
    const graph = ctx.db.withReadyIndex
      ? await ctx.db.withReadyIndex({ user_id: ctx.tenant.user_id, repo_name: project }, guardedRead)
      : await guardedRead();
    const { files: sourceFiles, omitted_files_without_source_facts: omitted } = graph.eligible;
    const inbound = new Map(), outbound = new Map();
    for (const path of graph.eligible.files.map(f => f.file_path)) { inbound.set(path, new Set()); outbound.set(path, new Set()); }
    const folderMembers = new Map();
    for (const f of graph.eligible.files) { const d=folderOf(f.file_path); if(d!==null){ if(!folderMembers.has(d))folderMembers.set(d,new Set()); folderMembers.get(d).add(f.file_path); } }
    const folderIn = new Map(), folderOut = new Map();
    for (const d of folderMembers.keys()) { folderIn.set(d,new Set()); folderOut.set(d,new Set()); }
    for (const { source, target } of graph.pairs) {
      if (!inbound.has(source) || !inbound.has(target)) throw Object.assign(new Error(), { reason:'graph_invalid' });
      if (source === target) continue;
      outbound.get(source).add(target); inbound.get(target).add(source);
      const sd=folderOf(source), td=folderOf(target);
      if(td!==null && sd!==td) folderIn.get(td)?.add(source);
      if(sd!==null && sd!==td) folderOut.get(sd)?.add(target);
    }
    if (!sourceFiles.length && !omitted) return { ...base, status:'complete', reason:null, order:null, omitted_files_without_source_facts:0, file_median_lines:null, folder_median_lines:null, file_total:0, folder_total:0 };
    const history = omitted ? {status:'history_unavailable',reason:'source_facts_missing'} : await readCommitHistory({ root: meta(ctx, project).root ?? null, revision: indexSha, paths:sourceFiles.map(f=>f.file_path), now });
    const fileRows = sourceFiles.map(f=>({ path:f.file_path, physical_lines:f.physical_lines, recent_commits:history.status==='complete'?history.recent?.get(f.file_path)??0:null, calling_files:inbound.get(f.file_path).size, called_files:outbound.get(f.file_path).size }));
    const linesByPath = new Map(sourceFiles.map(f => [f.file_path, f.physical_lines]));
    const folders = [...folderMembers].map(([d,members])=>({path:d, physical_lines:[...members].reduce((n,p)=>n+linesByPath.get(p),0), recent_commits:history.status==='complete'?history.folderRecent?.get(d)??0:null, calling_files:folderIn.get(d).size, called_files:folderOut.get(d).size}));
    const fileOrder=history.status==='complete'?'history':'size';
    const orderedFiles=orderByHistory(fileRows,fileOrder), orderedFolders=orderByHistory(folders,fileOrder);
    return { status: history.status, reason:history.reason, order:fileOrder, revision:base.revision, ...window, omitted_files_without_source_facts:omitted, file_median_lines:orderedFiles.median, folder_median_lines:orderedFolders.median, file_total:fileRows.length, folder_total:folders.length, files:orderedFiles.rows.slice(0,10), folders:orderedFolders.rows.slice(0,10) };
  } catch (e) { return { ...base, reason: e.reason ?? (isGraphTimeout(e) ? 'graph_timeout' : 'graph_error') }; }
}
// Neo4j reports an expired transaction deadline as a ClientError code; ETIMEDOUT covers socket deadlines.
function isGraphTimeout(e) {
  return e?.code === 'ETIMEDOUT' || /TransactionTimedOut/.test(String(e?.code ?? '')) || /transaction timed out/i.test(String(e?.message ?? ''));
}
function ordinal(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

const WINDOW_SECONDS = 90 * 86_400;
const LOG_LOOKAHEAD = 5001;
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TREE_ENTRY = /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]{40,64})\t(.+)$/s;
const STATUS_PATTERN = /^[ACDMRTUXB]$/;
// Git writes these phrases when the recorded revision is absent or does not resolve to a commit (C locale).
const UNKNOWN_REVISION_STDERR = /Not a valid object name|bad object|bad revision|unknown revision|ambiguous argument|not a valid commit|expected commit type/i;
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
// Repository redirection that is inherited from the parent process and removed for history reads.
const INHERITED_GIT_OVERRIDES = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE', 'GIT_INDEX_FILE', 'GIT_NAMESPACE', 'GIT_REPLACE_REF_BASE',
  'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
];
const HISTORY_ENV = {
  GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1',
  GIT_LITERAL_PATHSPECS: '1', LC_ALL: 'C', LANG: 'C',
};

async function isPresent(p) {
  try { await fsp.lstat(p); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

function isoSeconds(seconds) { return new Date(seconds * 1000).toISOString().replace('.000Z', 'Z'); }

// Output is '' or ends with a NUL, so the last split token is always ''.
function parseTree(text) {
  if (text !== '' && !text.endsWith('\0')) return null;
  const tracked = new Set();
  const entries = text.split('\0');
  for (let i = 0; i < entries.length - 1; i++) {
    const m = TREE_ENTRY.exec(entries[i]);
    if (!m) return null;
    // `ls-tree -r` never lists trees; a submodule is a commit entry with mode 160000.
    if (m[2] === 'tree' || (m[2] === 'commit' && m[1] !== '160000')) return null;
    if (m[2] === 'blob' && (m[1] === '100644' || m[1] === '100755')) tracked.add(m[4]);
  }
  return tracked;
}

// Framing per record: '' then SHA, '' then unix time, then either '' (no changes) or
// '\n<STATUS>', path, then STATUS, path ... (the '\n' appears once, before the first status).
// Returns null for any framing violation, including output that is cut before its final NUL.
function parseLog(text, wanted, start, end) {
  if (text !== '' && !text.endsWith('\0')) return null;
  const tokens = text.split('\0');
  const last = tokens.length - 1;
  let count = 0;
  const recent = new Map([...wanted].map((p) => [p, 0]));
  const folderRecent = new Map();
  for (const p of wanted) { const d = folderOf(p); if (d !== null) folderRecent.set(d, 0); }
  let i = 0;
  while (i < last) {
    if (tokens[i++] !== '') return null;
    const sha = tokens[i++];
    const when = tokens[i++];
    if (!SHA_PATTERN.test(sha) || !/^\d+$/.test(when ?? '')) return null;
    const ts = Number(when);
    if (!Number.isSafeInteger(ts)) return null;
    const changed = new Set();
    let first = true;
    while (i < last && tokens[i] !== '') {
      let status = tokens[i++];
      if (first) {
        if (!status.startsWith('\n')) return null;
        status = status.slice(1);
        first = false;
      } else if (status.startsWith('\n')) return null;
      const name = tokens[i++];
      if (!STATUS_PATTERN.test(status) || !name) return null;
      if (wanted.has(name)) changed.add(name);
    }
    count++;
    if (ts < start || ts > end || changed.size === 0) continue;
    const dirs = new Set();
    for (const p of changed) {
      recent.set(p, recent.get(p) + 1);
      const d = folderOf(p);
      if (d !== null) dirs.add(d);
    }
    for (const d of dirs) folderRecent.set(d, folderRecent.get(d) + 1);
  }
  return { count, recent, folderRecent };
}

function folderOf(filePath) {
  const k = filePath.lastIndexOf('/');
  return k < 0 ? null : filePath.slice(0, k);
}

// Counts commits in the 90-day window that touched each eligible path (exact current path, any status)
// and each immediate folder with a touched member. Reports reasons instead of throwing.
export async function readCommitHistory({ root, revision, paths = [], now = Date.now(), timeout = 2000, maxBuffer = 8 * 1024 * 1024, gitRaw: suppliedGitRaw } = {}) {
  const end = Math.floor(now / 1000), start = end - WINDOW_SECONDS;
  const result = (status, reason, recent = null, folderRecent = null) => ({
    status, reason, recent, folderRecent, window_start: isoSeconds(start), window_end: isoSeconds(end),
  });
  const fail = (reason) => result('history_unavailable', reason);
  const wanted = new Set(paths);
  if (wanted.size === 0) return result('complete', null, new Map(), new Map());
  if (!root) return fail('no_workspace');

  try {
    const rootStat = await fsp.stat(root);
    if (!rootStat.isDirectory()) return fail('no_workspace');
  } catch (e) {
    return fail(e.code === 'ENOENT' ? 'no_workspace' : 'git_error');
  }
  if (!SHA_PATTERN.test(revision ?? '')) return fail('unknown_revision');

  const gitDir = path.join(root, '.git');
  const shallowPath = path.join(gitDir, 'shallow');
  try {
    const gitStat = await fsp.stat(gitDir).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
    if (!gitStat || !gitStat.isDirectory()) return fail('unsupported_git_layout');
    if (await isPresent(path.join(gitDir, 'commondir')) || await isPresent(path.join(gitDir, 'info', 'grafts'))) {
      return fail('unsupported_git_layout');
    }
    if (await isPresent(shallowPath)) return fail('shallow_history');
  } catch {
    return fail('git_error');
  }

  const runner = suppliedGitRaw ?? (await import('./git.js')).gitRaw;
  const runGit = async (args) => {
    let res;
    try {
      res = await runner(root, [`--git-dir=${gitDir}`, `--work-tree=${root}`, ...args], {
        env: HISTORY_ENV, unsetEnv: INHERITED_GIT_OVERRIDES, timeout, maxBuffer, encoding: null,
      });
    } catch (e) {
      res = { thrown: true, spawnError: e?.code === 'ENOENT' ? 'ENOENT' : undefined };
    }
    try {
      if (await isPresent(shallowPath)) return { reason: 'shallow_history' };
    } catch {
      return { reason: 'git_error' };
    }
    if (res.spawnError === 'ENOENT') return { reason: 'git_missing' };
    if (res.timedOut) return { reason: 'git_timeout' };
    if (res.outputLimit) return { reason: 'git_output_limit' };
    if (res.thrown || res.code !== 0) {
      return { reason: UNKNOWN_REVISION_STDERR.test(String(res.stderr ?? '')) ? 'unknown_revision' : 'git_error' };
    }
    return { data: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? '') };
  };
  const decode = (buffer) => {
    try { return STRICT_UTF8.decode(buffer); } catch { return null; }
  };

  const tree = await runGit(['ls-tree', '-r', '-z', '--full-tree', `${revision}^{commit}`]);
  if (tree.reason) return fail(tree.reason);
  const treeText = decode(tree.data);
  const tracked = treeText === null ? null : parseTree(treeText);
  if (!tracked) return fail('git_error');
  for (const p of wanted) if (!tracked.has(p)) return fail('path_not_tracked');

  const log = await runGit([
    'log', `${revision}^{commit}`, '--no-merges', '--root',
    `--since-as-filter=${isoSeconds(start)}`, `--until=${isoSeconds(end)}`,
    '--name-status', '-z', '--no-renames', '-n', String(LOG_LOOKAHEAD),
    '--format=%x00%H%x00%ct', '--no-notes', '--no-show-signature', '--no-ext-diff', '--no-textconv',
  ]);
  if (log.reason) return fail(log.reason);
  const logText = decode(log.data);
  const parsed = logText === null ? null : parseLog(logText, wanted, start, end);
  if (!parsed) return fail('git_error');
  if (parsed.count >= LOG_LOOKAHEAD) return fail('git_commit_limit');
  return result('complete', null, parsed.recent, parsed.folderRecent);
}
