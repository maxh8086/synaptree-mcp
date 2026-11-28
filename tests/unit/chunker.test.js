import test from 'node:test';
import assert from 'node:assert/strict';
import { chunkMarkdown } from '../../src/chunker.js';

test('chunks markdown within the limit and repeats heading hierarchy', () => {
  const chunks = [...chunkMarkdown('# Root\n\n## Child\n\nalpha\n\nbeta\n\ngamma', 32)];
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(x => x.length <= 32));
  assert.ok(chunks.every(x => x.startsWith('# Root\n## Child')));
});

test('does not treat fenced headings as sections and splits oversized paragraphs', () => {
  const chunks = [...chunkMarkdown('# A\n\n```md\n## literal\n```\n\n' + 'word '.repeat(100), 40)];
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(x => x.length <= 40));
  assert.ok(chunks.every(x => x.startsWith('# A')));
  assert.ok(chunks.some(x => x.includes('## literal')));
});

test('yields each empty leaf heading hierarchy once in document order', () => {
  const chunks = [...chunkMarkdown('# Root\n\n## Parent\n\n### Empty A\n\n### Empty B\n\n## Empty C\n\n## Filled\n\ntext', 40)];
  assert.deepEqual(chunks, [
    '# Root\n## Parent\n### Empty A',
    '# Root\n## Parent\n### Empty B',
    '# Root\n## Empty C',
    '# Root\n## Filled\ntext',
  ]);
  assert.ok(chunks.every(chunk => chunk.length <= 40));
});
