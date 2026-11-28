import { MANIFEST_IDS } from './constants.js';
import { normalizeTargetPath, PATH_RULES } from './path-validator.js';

export const DIRECTORY_MANIFEST_ID = MANIFEST_IDS[0];
export const SHARED_PRIMITIVES_ID = MANIFEST_IDS[1];
export const DOC_INDEX_ID = MANIFEST_IDS[2];

export function directoryContract() {
  return {
    allowed_locations: {
      markdown: [...PATH_RULES.markdown_locations, `${PATH_RULES.claude_markdown_location}**`, ...PATH_RULES.markdown_exceptions],
      formal_tests: ['tests/'],
      shared_utilities: ['src/utils/', 'src/lib/'],
    },
    banned_patterns: [
      { code: 'stray_markdown', pattern: `*.md outside ${PATH_RULES.markdown_locations.join(' and ')} except named exceptions` },
      { code: 'adhoc_script', pattern: `files under ${PATH_RULES.script_blocked_locations.join(', ')} or ${PATH_RULES.script_checks.join(', ')} basenames under ${PATH_RULES.script_check_location}` },
      { code: 'parallel_utils', pattern: `${PATH_RULES.parallel_directories.join(', ')} directory segments when a shared utility directory exists` },
    ],
    exceptions: PATH_RULES.markdown_exceptions,
    lookup_locations: PATH_RULES.lookup_locations,
  };
}

export function initialManifestRows(now = Date.now()) {
  return [
    { id: SHARED_PRIMITIVES_ID, content: JSON.stringify({ rule_of_three: 'Extract a shared primitive at the third use.', entries: [] }), version: 1, updated: now },
    { id: DOC_INDEX_ID, content: JSON.stringify({ entries: [] }), version: 1, updated: now },
  ];
}

const invalid = (message) => Object.assign(new Error(message), { code: 'invalid_manifest' });
const boundedString = (value, max, name) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw invalid(`${name} must be a non-empty string of at most ${max} characters`);
  return value;
};

export function validateManifest(id, content) {
  if (id === DIRECTORY_MANIFEST_ID) {
    const e = Object.assign(new Error(`${id} is read-only`), { code: 'manifest_readonly' });
    throw e;
  }
  if (id !== SHARED_PRIMITIVES_ID && id !== DOC_INDEX_ID) throw invalid(`Unknown manifest id: ${id}`);
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw invalid('content must be an object');
  if (!Array.isArray(content.entries) || content.entries.length > 200) throw invalid('entries must be an array with at most 200 items');

  if (id === SHARED_PRIMITIVES_ID) {
    const rule = content.rule_of_three;
    if (typeof rule !== 'string' || rule.length > 500) throw invalid('rule_of_three must be a string of at most 500 characters');
    const entries = content.entries.map((entry, i) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid(`entries[${i}] must be an object`);
      const name = boundedString(entry.name, 120, `entries[${i}].name`);
      const kind = entry.kind;
      if (!['config', 'http_client', 'logger', 'validator', 'formatter'].includes(kind)) throw invalid(`entries[${i}].kind is invalid`);
      const path = boundedString(entry.path, 300, `entries[${i}].path`);
      return { name, kind, path };
    });
    return { rule_of_three: rule, entries };
  }

  const seenPaths = new Set();
  const seenTopics = new Set();
  const entries = content.entries.map((entry, i) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid(`entries[${i}] must be an object`);
    const topic = boundedString(entry.topic, 200, `entries[${i}].topic`);
    const path = boundedString(entry.path, 300, `entries[${i}].path`);
    const normalized = normalizeTargetPath(path);
    if (normalized.outside || !normalized.path) throw invalid(`entries[${i}].path must be a normalized relative path`);
    const foldedTopic = topic.toLocaleLowerCase('en-US');
    const foldedPath = normalized.path.toLocaleLowerCase('en-US');
    if (seenTopics.has(foldedTopic)) throw invalid(`entries[${i}].topic must be case-insensitively unique`);
    if (seenPaths.has(foldedPath)) throw invalid(`entries[${i}].path must be unique after normalization`);
    seenTopics.add(foldedTopic);
    seenPaths.add(foldedPath);
    return { topic, path: normalized.path };
  });
  return { entries };
}

export function parseManifestRecord(record) {
  const content = typeof record.content === 'string' ? JSON.parse(record.content) : record.content;
  return { pinned: true, version: record.version, updated: record.updated, content };
}
