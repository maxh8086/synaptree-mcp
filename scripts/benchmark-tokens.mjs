import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const local = process.env.SYNAPTREE_BENCH_LOCAL === '1';
const container = process.env.SYNAPTREE_CONTAINER || 'synaptree-synaptree-1';
const project = process.env.SYNAPTREE_PROJECT || 'synaptree-mcp';
const client = new Client({ name: 'benchmark-tokens', version: '1' });
const tokens = (text) => Math.ceil(text.length / 4);

function git(...args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    if (args[0] === 'grep' && error.status === 1) return '';
    throw new Error('git ' + args.join(' ') + ' failed: ' + (error.stderr?.trim() || error.message));
  }
}

function functionBody(symbol) {
  const pattern = '^(export )?(async )?(function|const) ' + symbol + '\\b';
  const match = /^([^:\n]+):(\d+):/m.exec(git('grep', '-nE', pattern, '--', 'src'));
  if (!match) throw new Error('No exact function definition in src for ' + symbol);

  const lines = readFileSync(join(root, match[1]), 'utf8').split('\n');
  const start = Number(match[2]) - 1;
  const end = lines.findIndex((line, index) => index >= start && /^}/.test(line));
  if (end < 0) throw new Error('Missing closing brace for ' + symbol + ' in ' + match[1]);
  return lines.slice(start, end + 1).join('\n');
}

async function call(name, args = {}) {
  try {
    const reply = await client.callTool({ name, arguments: { project, ...args } });
    const text = reply.content.map((item) => item.text).join('\n');
    if (reply.isError) throw new Error(text || 'server returned an empty error');
    return text;
  } catch (error) {
    throw new Error(name + ' failed: ' + error.message);
  }
}

async function benchmark() {
  const sha = git('rev-parse', '--short=7', 'HEAD').trim();
  await client.connect(new StdioClientTransport({
    ...(local
      ? { command: process.execPath, args: ['src/cli.js', '--stdio'], cwd: root, env: process.env }
      : { command: 'docker', args: ['exec', '-i', container, 'node', 'src/cli.js', '--stdio'] }),
    stderr: 'inherit',
  }));

  await call('index_repository', local ? { root_path: root } : {});
  const start = performance.now();
  await call('index_repository');
  const duration = Math.round(performance.now() - start);

  const rows = new Map();
  function add(label, reply, plain) {
    const row = rows.get(label) ?? { synaptree: 0, plain: 0 };
    row.synaptree += tokens(reply);
    row.plain += tokens(plain);
    rows.set(label, row);
  }

  let locateTokens = 0;
  for (const symbol of ['claimTask', 'withHud', 'scopedNode', 'ingestAst', 'validateTargetPath']) {
    const found = await call('search_graph', { query: symbol, limit: 5 });
    const qualified = found.split('\n').map((line) => line.split('\t')[0])
      .find((name) => name.endsWith('.' + symbol));
    if (!qualified) throw new Error('search_graph returned no exact match for ' + symbol);

    locateTokens += tokens(await call('locate', { symbol: qualified }));
    const grep = git('grep', '-n', '-w', symbol, '--', 'src');
    const snippet = await call('get_code_snippet', { qualified_name: qualified });
    add('Find and read a function (5)', found + snippet, grep + functionBody(symbol));
    const callers = await call('trace_path', { qualified_name: qualified, direction: 'in', depth: 1 });
    add('Find callers (5)', found + callers, grep);
  }
  for (const pattern of ['finish_blocked', 'SYNAPTREE_PROJECT']) {
    add('Text search (2)', await call('search_code', { pattern }), git('grep', '-n', pattern));
  }
  add('Project overview (1)', await call('get_architecture'), git('ls-files'));

  const tools = [];
  let cursor;
  do {
    const page = await client.listTools({ cursor });
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);

  console.log('| Task | Synaptree | Plain search |');
  console.log('| --- | ---: | ---: |');
  let totalSynaptree = 0;
  let totalPlain = 0;
  for (const [label, row] of rows) {
    console.log('| %s | %d | %d |', label, row.synaptree, row.plain);
    totalSynaptree += row.synaptree;
    totalPlain += row.plain;
  }
  console.log('| Total | %d | %d |', totalSynaptree, totalPlain);
  console.log('\nSaving on replies: %d%%', Math.round(100 * (1 - totalSynaptree / totalPlain)));
  const read = rows.get('Find and read a function (5)'), callers = rows.get('Find callers (5)');
  const plain = read.plain + callers.plain;
  console.log('Five symbols: locate %d tokens, find/read + find/callers %d, plain search for both %d (locate %d%% of plain)',
    locateTokens, read.synaptree + callers.synaptree, plain, Math.round(100 * locateTokens / plain));
  console.log('Tools: %d (%d tool-definition tokens)', tools.length, tokens(JSON.stringify(tools)));
  console.log('Second index_repository call: %d ms', duration);
  console.log('Git HEAD: %s%s', sha, sha.startsWith('dd8dacb') ? '' : ' (differs from dd8dacb)');
}

try {
  await benchmark();
} catch (error) {
  console.error('Token benchmark failed: ' + error.message);
  process.exitCode = 1;
} finally {
  await client.close();
}
