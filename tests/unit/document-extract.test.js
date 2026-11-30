import test from 'node:test';
import assert from 'node:assert/strict';
import { extractMarkdown } from '../../src/extract.js';
import { buildFile } from '../../src/linker.js';
import { documentTokenDigests } from '../../src/document.js';
import { formatDocumentHit } from '../../src/document-search.js';

test('Markdown document sections preserve preamble, body, headings, fences, and CRLF', () => {
  const source = 'preface\r\n\r\n# Alpha\r\nbody one\r\n```md\r\n# ignored\r\n```\r\n# Alpha\r\nbody two\r\n';
  const extracted = extractMarkdown(source);
  assert.deepEqual(extracted.symbols.map((s) => s.name), ['__synaptree_preamble__', 'Alpha', 'Alpha']);
  assert.equal(extracted.symbols[0].documentContent, 'preface\r\n\r\n');
  assert.ok(extracted.symbols[1].documentContent.startsWith('# Alpha\r\nbody one'));
  assert.ok(extracted.symbols[1].documentContent.includes('# ignored'));
  assert.equal(extracted.symbols[2].start, 8);
  const built = buildFile('p', 'guide.md', extracted, { lang: 'markdown', source });
  const resources = built.nodes.filter((node) => node.document_format === 'markdown');
  assert.equal(resources.length, 3);
  assert.equal(resources.find((node) => node.name === '__synaptree_preamble__').document_only, true);
  assert.notEqual(resources[1].qualified_name, resources[2].qualified_name);
  assert.ok(resources[2].qualified_name.endsWith('~8'));
  assert.equal(resources[1].document_terms, documentTokenDigests(resources[1].document_content).join(' '));
});

test('Markdown reserves real heading IDs before allocating a preamble and adds a headingless body', () => {
  const collision = extractMarkdown('intro\n\n# __synaptree_preamble__\ncontent');
  assert.equal(collision.symbols[0].name, '__synaptree_preamble__~1');
  const body = extractMarkdown('plain body\nsecond line');
  assert.equal(body.symbols.length, 1);
  assert.equal(body.symbols[0].name, '__synaptree_body__');
  assert.equal(body.symbols[0].start, 1);
  assert.equal(body.symbols[0].end, 2);
});

test('Markdown document storage caps at 8192 code points and removes a split final token', () => {
  const source = `# Topic\n${'before '.repeat(1165)}aftercutoff${'z'.repeat(100)} later`;
  const [section] = extractMarkdown(source).symbols;
  assert.equal([...section.documentContent].length, 8192);
  assert.equal(section.documentTruncated, true);
  const terms = documentTokenDigests(section.documentContent);
  assert.ok(terms.includes(documentTokenDigests('before')[0]));
  assert.ok(!terms.includes(documentTokenDigests('later')[0]));
  assert.equal(formatDocumentHit({ file_path: 'long.md', document_format: 'markdown', start_line: 1,
    document_content: section.documentContent, document_truncated: true }, ['before']).source_truncated, true);
  assert.equal(formatDocumentHit({ file_path: 'long.md', document_format: 'markdown', start_line: 1,
    document_content: section.documentContent, document_truncated: true }, ['later']), null);
});
