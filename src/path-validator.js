const MARKDOWN_EXCEPTION_PATHS = Object.freeze([
  'README.md', 'CLAUDE.md', 'AGENTS.md', 'CHANGELOG.md', 'scripts/README.md',
]);
const MARKDOWN_EXCEPTIONS = new Set(MARKDOWN_EXCEPTION_PATHS.map((p) => p.toLowerCase()));
const LOOKUP_DIRS = Object.freeze(['src/utils/', 'src/lib/', 'scripts/', 'doc/', 'docs/']);

export const PATH_RULES = Object.freeze({
  markdown_exceptions: MARKDOWN_EXCEPTION_PATHS,
  markdown_locations: Object.freeze(['doc/', 'docs/']),
  claude_markdown_location: '.claude/',
  lookup_locations: LOOKUP_DIRS,
  parallel_directories: Object.freeze(['helpers', 'common', 'misc']),
  script_blocked_locations: Object.freeze(['script/']),
  script_check_location: 'scripts/',
  script_checks: Object.freeze(['test_', 'check_', 'verify_', 'debug_']),
});

export function normalizeTargetPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return { path: '', outside: true };
  const input = relPath.replaceAll('\\', '/');
  if (input.startsWith('/') || /^[a-z]:/i.test(input)) return { path: '', outside: true };
  const parts = [];
  for (const part of input.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return { path: '', outside: true };
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return { path: parts.join('/'), outside: false };
}

const blocked = (code, message) => ({ allowed: false, code, message });
const allowed = () => ({ allowed: true, code: null, message: 'Path is allowed.' });
const under = (p, dir) => p.startsWith(dir);

export function validateTargetPath(relPath, operation, facts = {}) {
  const normalized = normalizeTargetPath(relPath);
  if (normalized.outside) return blocked('outside_root', 'Path is outside the project root.');
  const p = normalized.path.toLowerCase();
  if (operation !== 'create' && operation !== 'modify') return blocked('invalid_operation', 'Operation must be create or modify.');
  if (operation === 'modify') return allowed();

  if (p.endsWith('.md')) {
    const inDocs = PATH_RULES.markdown_locations.some((dir) => under(p, dir));
    const inClaude = under(p, PATH_RULES.claude_markdown_location);
    if (!inDocs && !inClaude && !MARKDOWN_EXCEPTIONS.has(p)) {
      return blocked('stray_markdown', 'Put Markdown documentation under doc/ or docs/, or use an approved root Markdown file.');
    }
  }

  if (PATH_RULES.script_blocked_locations.some((dir) => under(p, dir))) {
    return blocked('adhoc_script', 'Put formal tests in tests/; script/ is reserved for approved project scripts.');
  }
  if (under(p, PATH_RULES.script_check_location)) {
    const basename = p.slice(p.lastIndexOf('/') + 1);
    if (PATH_RULES.script_checks.some((prefix) => basename.startsWith(prefix))) {
      return blocked('adhoc_script', 'Put formal tests in tests/ instead of adding an ad hoc check under scripts/.');
    }
  }

  if (facts.utilDirExists && p.split('/').slice(0, -1).some((part) => PATH_RULES.parallel_directories.includes(part))) {
    return blocked('parallel_utils', 'Use the existing src/utils/ or src/lib/ location instead of creating a parallel helpers, common, or misc directory.');
  }

  if (LOOKUP_DIRS.some((dir) => under(p, dir)) && !facts.hasLookup) {
    return blocked('lookup_required', 'Call get_repo_contracts and read manifest/shared-primitives and manifest/doc-index before creating files here.');
  }
  return allowed();
}
