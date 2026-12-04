# Performance baseline

**Status: accepted B3 baseline.** Owner approved the ceilings below. This is a bounded baseline for one Windows host and three pinned repositories; it does not establish a broad production guarantee.

## Environment and method

- Host: Windows 10.0.26200; AMD Ryzen 7 7840HS with Radeon 780M Graphics; 16 logical CPUs; 33,595,191,296 bytes RAM; Node v24.19.0 x64.
- Database: Neo4j Community 5.26.34, image `neo4j:5-community`, digest `sha256:0bf0ec1c55ca60ea3841fe33615921909b3dd355cd77c1f37ef121fb7192cc88`. Each corpus had a fresh CLI process and empty tenant/project. Fastify and Click used the same disposable Neo4j JVM after prior indexing activity: graph state was fresh, JVM/page caches were not. Clean Synaptree used a separate fresh container. No persistent volume was mounted.
- Index time is client-observed wall time around `index_repository`. Write time is the union of successful Db write-method intervals, captured by wrappers delegating to original methods while preserving `this`, arguments, returns and errors. The union avoids double-counting nested `replaceFile`, `_writeNodes` and `_writeEdges` calls and includes Neo4j transaction commit latency. It excludes discovery, source reads, extraction, gaps between write methods and uninstrumented DB work; no elapsed timings were subtracted.
- Instrumented methods: `beginIndexBuild`, `finishIndexBuild`, `failIndexBuild`, `invalidateTrustedReceivers`, `replaceFile`, `_writeNodes`, `_writeEdges`, `deleteFile`, `relink`, `pruneFolders`. No separate PDF/document writer method was selected; normal document writes go through `replaceFile`. PDF OCR was off. Clean Synaptree skipped 2 encrypted documents; other document skips were zero.
- Node `process.resourceUsage().maxRSS` was requested by IPC after all timed queries/searches and before CLI shutdown. Windows Node v24.19.0 reports KiB (verified against its libuv source); MiB = KiB / 1024. This process peak covers startup through the read samples, not indexing alone.
- The one-off orchestration command was `node C:/Users/vaibh/Downloads/synaptree-b3-three-corpus.cjs <mapped-port>`; its preload was `C:/Users/vaibh/Downloads/synaptree-b3-write-timing.mjs`. Both temporary helpers stayed outside the repository and add no public tool or interface.
- Each search received one warm-up and then 20 sequential samples. Graph query and search requests returned nonempty bounded results. Percentiles use nearest-rank. Latencies are client-observed milliseconds.
- The primary Synaptree result uses an ordinary clean clone at the pinned SHA with no `.env` or `node_modules`. An earlier shared-checkout sample included untracked local files and is excluded; no such filenames or contents are reproduced here. `.env` was not read.

## Corpus and cold project results

Git-visible counts/bytes use `git ls-files --cached --others --exclude-standard`. DB-free counts/bytes are from `scripts/perf-budgets.mjs`. Indexed files and graph counts come from MCP index status and scoped count queries; these columns intentionally differ.

| Corpus | Pinned SHA | Git-visible files / bytes | DB-free files / bytes | Indexed files | Nodes / edges | Index failures / document skips |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Synaptree clean clone | `414d64ac1efb18a3f6bf130872b606510ee7bacf` | 284 / 6,151,066 | 242 / 2,286,678 | 246 | 2,140 / 9,241 | 0 / 2 |
| Fastify | `eafe0aa25ced21033310ae708b33e645ffb0d532` | 384 / 2,632,067 | 367 / 2,597,235 | 367 | 2,355 / 7,342 | 0 / 0 |
| Click | `934813e4d421071a1b3db3973c02fe2721359a6e` | 147 / 973,412 | 83 / 595,385 | 83 | 1,559 / 5,593 | 0 / 0 |

| Corpus | `index_repository` elapsed (ms) | Write-method union (ms) | CLI peak RSS |
| --- | ---: | ---: | ---: |
| Synaptree clean clone | 20,688.669 | 17,419.629 | 739,188 KiB (721.863 MiB) |
| Fastify | 15,882.501 | 13,842.280 | 1,963,964 KiB (1,917.934 MiB) |
| Click | 4,079.243 | 3,580.899 | 1,848,584 KiB (1,805.258 MiB) |

Clean Synaptree skipped 2 documents, both `encrypted`; all corpora had zero indexed-file failures. Index replies reported respectively 246, 367 and 83 indexed files.

## Existing DB-free harness

Command: `node <worktree>/scripts/perf-budgets.mjs <corpus-root>`. It measures discovery, extraction and JavaScript/TypeScript linking without a database. Its `peak_memory_bytes.rss` is in bytes.

| Corpus | Files / bytes | Discovery (ms) | Extraction (ms) | Linking (ms) | Total (ms) | Peak RSS (bytes) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Synaptree clean clone | 242 / 2,286,678 | 45.130 | 2,484.340 | 6.970 | 2,536.440 | 707,919,872 |
| Fastify | 367 / 2,597,235 | 44.850 | 2,969.940 | 6.210 | 3,021.000 | 1,257,992,192 |
| Click | 83 / 595,385 | 43.790 | 375.350 | 0.430 | 419.560 | 132,521,984 |

## Exact bounded MCP tool arguments

Each request is issued as MCP `tools/call` with the following exact name and arguments. Each read measurement is warmed once, then sampled 20 times. Count queries were separate bounded calls.

#### Synaptree clean clone

- `index_repository` args: `{"project":"b3-synaptree-clean-rssfix2","root_path":"C:\\Users\\vaibh\\Downloads\\synaptree-b3-corpora\\synaptree-414d64a"}`
- `query_graph` args: `{"project":"b3-synaptree-clean-rssfix2","cypher":"MATCH (n:Function {user_id:$user_id, repo_name:$repo_name}) RETURN n.qualified_name AS qualified_name ORDER BY qualified_name LIMIT 5"}`
- `search_graph` args: `{"project":"b3-synaptree-clean-rssfix2","query":"index_repository","limit":5}`
- `search_code` args: `{"project":"b3-synaptree-clean-rssfix2","pattern":"index_repository","limit":5}`

#### Fastify

- `index_repository` args: `{"project":"b3-fastify-rssfix2","root_path":"C:\\Users\\vaibh\\Downloads\\synaptree-b3-corpora\\fastify"}`
- `query_graph` args: `{"project":"b3-fastify-rssfix2","cypher":"MATCH (n:Function {user_id:$user_id, repo_name:$repo_name}) RETURN n.qualified_name AS qualified_name ORDER BY qualified_name LIMIT 5"}`
- `search_graph` args: `{"project":"b3-fastify-rssfix2","query":"Fastify","limit":5}`
- `search_code` args: `{"project":"b3-fastify-rssfix2","pattern":"Fastify","limit":5}`

#### Click

- `index_repository` args: `{"project":"b3-click-rssfix2","root_path":"C:\\Users\\vaibh\\Downloads\\synaptree-b3-corpora\\click"}`
- `query_graph` args: `{"project":"b3-click-rssfix2","cypher":"MATCH (n:Function {user_id:$user_id, repo_name:$repo_name}) RETURN n.qualified_name AS qualified_name ORDER BY qualified_name LIMIT 5"}`
- `search_graph` args: `{"project":"b3-click-rssfix2","query":"Command","limit":5}`
- `search_code` args: `{"project":"b3-click-rssfix2","pattern":"class Command","limit":5}`


Node count query args: `{"project":"<project>","cypher":"MATCH (n:CodeNode {user_id:$user_id, repo_name:$repo_name}) RETURN count(n) AS nodes"}`.

Edge count query args: `{"project":"<project>","cypher":"MATCH (:CodeNode {user_id:$user_id, repo_name:$repo_name})-[r]->(:CodeNode {user_id:$user_id, repo_name:$repo_name}) RETURN count(r) AS edges"}`.

## Read latency summary

### Synaptree clean clone

| Tool | p50 / p95 / max (ms) |
| --- | ---: |
| `query_graph` | 9.853 / 12.494 / 17.559 |
| `search_graph` | 289.886 / 395.373 / 409.024 |
| `search_code` | 46.637 / 61.732 / 68.514 |
### Fastify

| Tool | p50 / p95 / max (ms) |
| --- | ---: |
| `query_graph` | 9.935 / 12.456 / 14.003 |
| `search_graph` | 375.015 / 464.190 / 568.925 |
| `search_code` | 50.415 / 56.018 / 70.844 |
### Click

| Tool | p50 / p95 / max (ms) |
| --- | ---: |
| `query_graph` | 10.680 / 17.232 / 20.495 |
| `search_graph` | 159.015 / 174.977 / 184.625 |
| `search_code` | 38.706 / 55.269 / 56.918 |

## Raw 20-sample arrays (ms)

### Synaptree clean clone

**query_graph**, p50/p95/max 9.853/12.494/17.559 ms (20 sequential samples):

```text
12.333, 9.938, 17.559, 9.539, 9.853, 9.674, 9.151, 8.632, 8.366, 11.195, 10.969, 10.016, 10.65, 9.258, 9.147, 9.949, 7.927, 12.494, 12.314, 9.455
```

**search_graph**, p50/p95/max 289.886/395.373/409.024 ms (20 sequential samples):

```text
280.397, 289.886, 293.376, 330.868, 257.44, 363.545, 375.383, 409.024, 370.291, 395.373, 282.5, 266.433, 267.752, 311.801, 314.857, 282.718, 257.36, 271.083, 290.118, 279.491
```

**search_code**, p50/p95/max 46.637/61.732/68.514 ms (20 sequential samples):

```text
44.425, 53.822, 46.515, 46.274, 45.69, 42.537, 51.731, 46.424, 47.692, 68.514, 61.732, 50.729, 57.671, 49.651, 46.246, 46.637, 44.891, 46.911, 45.734, 53.119
```
### Fastify

**query_graph**, p50/p95/max 9.935/12.456/14.003 ms (20 sequential samples):

```text
14.003, 12.456, 11.448, 9.804, 10.83, 9.28, 9.935, 10.085, 10.111, 10.787, 10.706, 9.706, 9.77, 8.758, 10.041, 9.23, 9.78, 9.801, 9.196, 10.377
```

**search_graph**, p50/p95/max 375.015/464.190/568.925 ms (20 sequential samples):

```text
425.952, 379.711, 372.437, 369.06, 399.396, 375.015, 378.512, 357.861, 356.195, 357.328, 350.546, 356.75, 343.361, 352.323, 391.422, 464.19, 568.925, 435.031, 439.07, 391.511
```

**search_code**, p50/p95/max 50.415/56.018/70.844 ms (20 sequential samples):

```text
70.844, 54.296, 50.478, 49.28, 51.474, 51.059, 49.088, 56.018, 51.797, 52.414, 50.478, 52, 49.728, 50.222, 49.897, 50.112, 50.415, 49.42, 50.218, 49.903
```
### Click

**query_graph**, p50/p95/max 10.680/17.232/20.495 ms (20 sequential samples):

```text
10.725, 10.955, 17.232, 11.515, 20.495, 9.725, 9.849, 9.911, 11.46, 9.903, 10.264, 9.842, 8.965, 11.148, 11.438, 10.448, 10.68, 13.06, 11.8, 10.404
```

**search_graph**, p50/p95/max 159.015/174.977/184.625 ms (20 sequential samples):

```text
161.38, 160.463, 172.171, 165.25, 167.167, 156.159, 159.015, 161.773, 165.663, 150.842, 149.998, 168.76, 156.576, 147.167, 158.333, 154.13, 174.977, 184.625, 146.501, 151.095
```

**search_code**, p50/p95/max 38.706/55.269/56.918 ms (20 sequential samples):

```text
38.355, 38.016, 37.885, 55.269, 56.918, 46.709, 42.389, 41.18, 40.4, 37.494, 37.07, 34.895, 37.988, 43.243, 40.825, 38.706, 38.263, 39.541, 40.889, 37.227
```

### Click repeat variability

Two Click repeat runs showed variability: one returned search-graph p95 **1,965.728 ms (1.966 s)** (p50 886.928 ms; max 2,367.305 ms); another returned p95 190.166 ms. The selected RSS-captured run returned p95 **174.977 ms**. The 1.966 s run lacked a valid CLI peak-RSS sample; its latency observations remain useful variability evidence.

```text
Earlier Click search_graph samples (ms):
2367.305, 1365.735, 1696.052, 1010.426, 978.087, 1448.338, 1137.568, 1629.077, 1965.728, 1800.508, 886.928, 245.046, 243.414, 227.382, 213.006, 218.614, 204.613, 189.2, 196.067, 171.895
```

## Accepted B3 budgets

| Measure | Accepted threshold | Observed evidence |
| --- | ---: | --- |
| Full index request | <= 35 s per run | One cold project per corpus; 4.079–20.689 s. |
| Write-method union | <= 30 s per run | One cold project per corpus; 3.581–17.420 s. |
| CLI peak RSS | <= 2.5 GiB per run | 0.703–1.873 GiB; lifetime includes read samples. |
| Warm scoped graph query | p95 <= 100 ms | 12.456–17.232 ms. |
| Warm search_graph | p95 <= 2.5 s | Selected runs 174.977–464.190 ms; repeated Click reached 1.966 s. |
| Warm search_code | p95 <= 125 ms | 55.269–61.732 ms. |

All recorded corpus samples meet these accepted ceilings: the largest full-index run was 20.689 s, write-method union 17.420 s, and CLI peak 1.873 GiB. The largest warm p95 was 17.232 ms for query_graph, 1.966 s for search_graph including the Click repeat, and 61.732 ms for search_code.

## Repeat procedure

No target-repository dependencies are installed. Prepare clean pinned trees:

```powershell
git clone --no-checkout https://github.com/maxh8086/synaptree-mcp.git C:/Users/vaibh/Downloads/synaptree-b3-corpora/synaptree-414d64a
git -C C:/Users/vaibh/Downloads/synaptree-b3-corpora/synaptree-414d64a checkout --detach 414d64ac1efb18a3f6bf130872b606510ee7bacf
git clone --depth 1 --branch v5.2.1 https://github.com/fastify/fastify.git C:/Users/vaibh/Downloads/synaptree-b3-corpora/fastify
git clone --depth 1 --branch 8.1.8 https://github.com/pallets/click.git C:/Users/vaibh/Downloads/synaptree-b3-corpora/click
```

Run the existing CLI from the dedicated no-`.env` worktree; its `node_modules` is a junction to existing workspace dependencies. Remove inherited `NEO4J_*`, `SYNAPTREE_*`, `EGM_*` and `EMBEDDINGS_*` variables, then set only the disposable URI, unique tenant, and the watcher/summary switches below. Use a new tenant, project and CLI process per corpus.

```powershell
$container = 'synaptree-b3-<unique-id>'
docker run -d --pull never --name $container --label codex.task=b3-measurement `
  --publish 127.0.0.1::7687 --env NEO4J_AUTH=none neo4j:5-community
$mapped = docker port $container 7687/tcp
$boltUri = 'bolt://' + $mapped
# Verify: docker exec $container cypher-shell --format plain 'RETURN 1'

# Existing DB-free harness:
node C:/Users/vaibh/Downloads/Projects/synaptree-mcp-b3-performance/scripts/perf-budgets.mjs <corpus-root>

# Start stdio MCP from that worktree with NEO4J_URI=$boltUri,
# NEO4J_AUTH=none, SYNAPTREE_USER_ID=<unique>, SYNAPTREE_WATCH=0,
# SYNAPTREE_EGM_BRIDGE=0, SYNAPTREE_AST_WATCH=0,
# SYNAPTREE_SUMMARIZE_ON_INDEX=off; use the exact tool arguments above.
# From the worktree root, launch the server with: node src/cli.js stdio
# Capture Node maxRSS over child IPC after all timed calls and before shutdown.

docker rm -f $container
```

The disposable containers had no persistent volume. Cleanup ran `docker rm -f`; a name-filtered `docker ps -a` check returned no matching container.

## Test evidence

Dedicated worktree `npm test`: 829 tests, 826 pass, 0 fail, 3 skipped; exit 0; 186,676.2 ms. Skips are unrelated to these measured paths:

- Real Tesseract offline recognition: `# SKIP` (no reason printed; OCR module-path variable was cleared).
- Symlink case: skipped because symlink creation is not permitted.
- Semgrep rule fixtures: skipped because `SYNAPTREE_SEMGREP_CMD` was unset.
