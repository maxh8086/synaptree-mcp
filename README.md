# synaptree-mcp

A multi-tenant **code knowledge graph** for AI agents. It parses a repository with Tree-sitter,
links symbols across files, stores the result in Neo4j, and exposes it through an
[MCP](https://modelcontextprotocol.io) server (stdio and SSE). It also ships an admin web UI with a
animated call-flow trace, architecture view, and database ERDs that are saved into the same graph so
agents can see your schema next to your code.

> **Syntax is no longer the bottleneck. Creativity is.**
> I just shipped this project using solely AI coding agents, proof that impact is now defined by the depth of your thought and the clarity of your vision, not just writing lines of code.
> I'd love your feedback on what I built: [linkedin.com/in/vpavtekar](https://linkedin.com/in/vpavtekar)

**Read-only by default.** The MCP never changes your source code or your source databases. It writes its
own index (graph, annotations, ADRs, saved database schemas). The one exception inside your repository is
`synaptree_record_decision`, which adds Markdown files under `.synaptree/memory/`.

## What's new

Changes under Unreleased in [CHANGELOG.md](CHANGELOG.md).

| Feature | What it does | Benefit |
| --- | --- | --- |
| [Code graph and semantic memory](#code-graph-and-semantic-memory) | Maps JavaScript and TypeScript calls and imports, and searches recorded decisions by meaning and code relationships, with embeddings computed on the CPU. | An agent finds the decisions that apply to the code it is about to change, without an external embedding service. |
| Orphan gate, decision scope and doc-to-decision links | Blocks entering `implementation` while a decision is PENDING, a doc is unlinked or `needs_review`, a doc-scoped decision has no linked doc, or a leaf doc has no ledger tasks. | Loose ends are caught before implementation starts. |
| `get_scoped_node` | Returns one doc, task or decision with its direct constraints and the project-wide decisions, capped at about 12 KB. | A subagent gets only the context it needs, not the whole plan. |
| `claim_task` and ledger claims | Gives a task to one agent for a lease (default 15 minutes). `manage_ledger` `force: true` with a `reason` overrides ownership and writes an audited `ledger_forced` event. | Cooperating agents do not work the same task, and overrides leave a record. |
| `finish_project` completion lock | Runs the same check as `set_phase` to `complete` and returns every failing reason at once (`finish_blocked`). | All blockers show in one response instead of one per attempt. |
| Store locking | Writes take `store.lock`, reload the store under it and save through a temp file and rename. A corrupt `store.json` returns 503 `store_unreadable`. | Concurrent processes on one machine do not overwrite each other, and a corrupt store is never replaced by an empty one. |
| Fixed-order HUD status line | The status line always lists its fields in the same order, starting with `phase=`, `pending=` and `needs_review=`. | Each field is in the same place every time, so it is quick to scan. |

Details, limits and error codes are in [Guardrails](#guardrails-decisions-doc-links-phase-gate-ledger).

These guardrails are advisory: synaptree sees tool calls only, so it cannot stop file edits or read the agent's prose.

## Benchmark

Retrieving code through the graph used 4,953 tokens against 52,140 for `git grep` plus line-window reads across 16 tasks (90% fewer). Per-task charts, table and method: [Benchmark/README.md](Benchmark/README.md).

![Total tokens: baseline vs synaptree](Benchmark/charts/hero.png)

## Performance

Latency over SSE against the Docker server, single warm run. Method and the script are in [docs/BENCHMARK.md](docs/BENCHMARK.md).

```
Operation                      synaptree-mcp   mid-size repo   small repo
Full index (force)             3.7 s           10.2 s          4.8 s
Fast index (nothing changed)   529 ms          489 ms          632 ms
Cypher: count Functions        10 ms           7 ms            9 ms
Name search (regex)            151 ms          410 ms          157 ms
Dead-code detection            21 ms           9 ms            13 ms
trace_path depth 5             34 ms           36 ms           28 ms
Graph size (nodes / edges)     587 / 1,961     2,054 / 6,268   666 / 1,288
```

## Querying

```
Tool               Answers                                  How an LLM uses it
locate             Where is X defined and who calls it?     Simple or qualified name in; code and direct callers out
check_changes      What did my edits break?                 Project, optional base and head in; findings, SHAs, summary and caller trust out
check_overlap      Do these branches collide?               2 to 4 refs in; per-pair textual conflicts, shared files, symbols changed on both sides (JavaScript, TypeScript, TSX, Python, Dart), risk, stacking with an order hint, imports of added or removed exports (order hint, or a warning that blocks the hint, or unknown when the import check is unfinished) and rename notes out. Read-only
check_commit_signing  Why are my commits Unverified on GitHub?  Project, optional ref and limit in; signed/unsigned counts per committer email, plus checks for the agent to run on your machine (GitHub-made commits kept apart; SSH signing not covered)
search_graph       Where is symbol X defined?               Name or pattern in, TSV of qualified names out
search_code        Which files mention this text?           Regex in, file:line:text lines out
search_documents   Find words in Markdown, PDF or image text    Exact Unicode tokens in; bounded section/page excerpts out, image hits marked ocr (full profile)
get_code_snippet   What does this function look like?       Qualified name in, only that symbol's lines out
trace_path         Who calls this? What breaks if it moves? Qualified name, direction, depth in; flat edge list out
query_graph        Dead code, hierarchy, counts             Read-only Cypher with $user_id and $repo_name; 500 rows max
get_architecture   What is in this repo?                    One call: counts, layers, entrypoints, hotspots
detect_changes     Is the index stale?                      Compares the stored commit sha; A/M/D path lines out
```

Opt in to `get_architecture` candidates with `include_refactor_candidates: true` for up to 10 files and 10 folders, ranked by recent commits and physical lines with distinct caller/callee file counts. A one-time force re-index backfills source-size facts. If history is unavailable, candidates sort by size; history counts commits matching current paths, so earlier file names are not counted. History is supported only for ordinary full local clones.

### Commit signing check

`check_commit_signing` reads recent commit objects (read-only) and reports which are signed and under which committer email; commits made by GitHub itself (committer `noreply@github.com`) are counted apart. The server runs in Docker with the repository read-only and has no `gpg`, `gh` or access to your git config, so it cannot verify anything: it returns checks for the agent to run on your machine, and the agent shows you only the missing steps. Creating or changing a key, typing a passphrase and uploading to GitHub stay your own actions. The checks cover: which `gpg.program` git uses (on Windows, Git Bash's own `gpg` can have no keys), whether a secret key exists, whether the key lists the committer email as a user ID (`gpg --quick-add-uid`; GitHub shows `unknown_key` otherwise), exporting the public key without other addresses (`--export-filter "keep-uid=mbox =~ users.noreply"`), uploading it at https://github.com/settings/gpg/new (account settings, not repository settings), and `gh api repos/OWNER/REPO/commits/SHA --jq .commit.verification`. GitHub's documentation does not say whether old Unverified commits are re-checked after an upload, so the tool does not promise it and does not suggest rewriting history; vigilant mode does not fix it. SSH signing (`gpg.format=ssh`) is not covered.

## Graph data model

Every node carries the label `CodeNode` plus a kind label, and the tenant keys `user_id` and `repo_name`.
Symbol names are stored as `qualified_name` (for example `src/tools.js::buildTools`).

```
Kinds   File, Folder, Function, Method, Class, Interface, Route, Type, Module, ...
Edges   CONTAINS_FOLDER, CONTAINS_FILE, DEFINES, DEFINES_METHOD, MEMBER_OF, IMPORTS,
        CALLS, CALL_REFERENCE, USAGE, IMPLEMENTS, INHERITS, USES_TYPE, HANDLES
```

`get_graph_schema` returns the exact labels and edges your graph contains. Example, functions nothing calls:

```cypher
MATCH (f:Function {user_id:$user_id, repo_name:$repo_name})
WHERE NOT ()-[:CALLS]->(f) RETURN f.qualified_name LIMIT 100
```

## Configuration

```
Variable                       Default                  Purpose
NEO4J_URI                      bolt://127.0.0.1:17687   Bolt endpoint
NEO4J_USERNAME / PASSWORD      neo4j / (empty)          Database credentials (or NEO4J_AUTH=user/password)
NEO4J_DATABASE                 server default           Database name
PORT / HOST                    8787 / 127.0.0.1         HTTP bind (the Docker image binds 0.0.0.0)
SYNAPTREE_TOKEN                (none)                   Require a bearer token on /sse, /api/v1
SYNAPTREE_USER_ID              default                  Tenant id
SYNAPTREE_TOOLS                all                      MCP tool list. core keeps only locate, check_changes, search, trace, architecture, index, validate_path and get_repo_contracts (drops the guardrail and task tools). Any other value stops startup. The HTTP API keeps every tool
SYNAPTREE_DATA_DIR             ./data                   Settings, usage and saved connections
SYNAPTREE_GRAMMARS_DIR         (none)                   Extra tree-sitter-<name>.wasm grammars
SYNAPTREE_SUMMARIZE_ON_INDEX   off                      Local LLM writes summaries after indexing
SYNAPTREE_SUMMARIZE_LIMIT      25                       Max symbols summarised per run
SYNAPTREE_IMAGE_OCR            off                      Set to 1 to recognise text in PNG/JPEG files on explicit index_repository (see Image OCR)
SYNAPTREE_PDF_OCR              off                      Set to 1 to recognise English scans in PDFs on explicit index_repository (see PDF OCR)
SYNAPTREE_AST_WATCH            off                      Set to 1 to watch the start folder for code and memory changes
SYNAPTREE_MODEL_DIR            <data dir>/models        Embedding model cache
SYNAPTREE_EMBED_DTYPE          q8                       Embedding model precision
SYNAPTREE_IGNORE              (none)                   Extra ignore entries, comma separated (see below)
SYNAPTREE_PROJECT             folder basename          Project name the EGM watcher writes under (see EGM linkup)
SYNAPTREE_WATCH               on                       Set to 0 to disable the docs/designs watcher
EGM_PLUGIN_PATH               (auto: newest cache)     EGM plugin root for setup-egm-bridge (see EGM linkup)
SYNAPTREE_EGM_BRIDGE          on                       Set to 0 to skip writing the data-access block into EGM
EMBEDDINGS_URL / _API_KEY      (none)                   Optional embeddings endpoint
EMBEDDINGS_MODEL               text-embedding-3-small   Embedding model name
WORKSPACE_DIR (compose)        (set in .env)            Host folder mounted read-only at /workspace
```

### Ignore list and staleness

Indexing skips `node_modules`, `.git`, `.claude`, `.claude/worktrees`, `.worktrees`, build output and virtualenvs by default. `SYNAPTREE_IGNORE` appends more entries: a bare name (`vendor`) matches a directory anywhere, a root-relative path (`apps/legacy/generated`) matches that one directory. During PDF-inclusive indexing and change detection, those entries can also match PDF files by basename or exact root-relative path. Any directory holding a `.git` *file* (a linked worktree or submodule) is a separate checkout and is skipped too.

When git is available and the folder is a checkout, files ignored by git are not indexed; re-index to purge ones indexed previously.

Re-running `index_repository` is incremental and prunes: files that were deleted, renamed or newly ignored lose their nodes, and Folder nodes with no remaining files are removed. `index_status` returns `head_sha`, `index_sha` and `head_changed`; `stale` is true when HEAD moved since the last index (or the project has not synced for the stale period). Re-run `index_repository` (or the git hooks in `scripts/git-hooks`) to refresh. Index from the main checkout path, not a worktree.

`search_documents` searches Markdown sections and PDF text pages by exact Unicode letter/number tokens; every query token must occur in a result. It returns bounded excerpts and source coordinates. Markdown indexing stores up to 8,192 Unicode code points per section. PDF indexing reads only local files, with limits of 1 MB per file, 100 pages and 250,000 extracted code points. It indexes native text layers by default; optional scan OCR is described in [PDF OCR](#pdf-ocr-opt-in). Encrypted, malformed or oversized PDFs are recorded as skipped documents. No remote PDF assets are used. Text in PNG and JPEG files is covered separately by [Image OCR](#image-ocr-opt-in). PDF edits are picked up by `index_repository`; the docs/designs watcher remains Markdown-only. Configuration values and source-search behavior are unchanged.

Local model for `SYNAPTREE_SUMMARIZE_ON_INDEX`: in a 36-answer screen of nine Ollama models, `llama3.2:3b-16k` scored 28/36 at 0.8 s/task, one answer behind `llama3.1:8b` (29/36, 6.1 s/task); models under 3B failed every summary task. See [docs/BENCHMARK.md](docs/BENCHMARK.md#local-model-for-summaries-and-review-thinker-role).

### Image OCR (opt-in)

Off by default. With `SYNAPTREE_IMAGE_OCR=1`, an explicit `index_repository` reads PNG and JPEG files, recognises English text on the local CPU and stores it so `search_documents` can find it. Image hits have no `line` or `page` and carry `"ocr": true`.

**Secrets warning.** Screenshots and diagram exports can contain secrets: tokens, passwords, connection strings and customer data. Recognised text is stored in the graph database. `search_documents` returns it to any client that can call the tool, and `query_graph` can read stored text too. Turn the switch on only for repositories whose images you would allow into the index.

**Install (optional).** The OCR packages are not listed in `package.json`, so a normal install adds nothing:

```bash
npm install --no-save tesseract.js@7.0.0 tesseract.js-core@7.0.0 @tesseract.js-data/eng@1.0.0
```

`--no-save` leaves `package.json` unchanged, and a later `npm install` may remove the packages again. Docker takes the same packages at build time: `WITH_OCR=1 docker compose build`, then set `SYNAPTREE_IMAGE_OCR=1`. `tesseract.js` runs no install scripts (`allowScripts` is `false`). Recognition makes no network calls and writes no language data to disk.

**When recognition runs.** Only on an explicit `index_repository`. Read tools refresh the index implicitly and never recognise: they keep unchanged image records, delete removed ones, and mark new or changed images pending, which removes their old text. An explicit run recognises pending and changed images in path order, up to 200 attempts and 5 minutes per run, with 30 seconds per image and 60 seconds to start the worker. An image that hits a limit stays pending, counts as partial, and is retried by the next explicit run.

**Limits.** Files over 5 MiB are skipped as `oversize`. Images over 20,000,000 pixels are skipped as `too_many_pixels`, checked from the file header before decoding. Images whose header cannot be read are skipped as `invalid_image`. Mean confidence below 50 (of 100) is stored as no text. Recognised text is capped at 8,192 code points, the same rule as Markdown sections. Image OCR does not cover scanned PDFs, other languages and formats, handwriting, image descriptions or vision models.

**Switch off.** Image text disappears from `search_documents` at once. The next successful refresh deletes the image records, including in a root that holds only images. Processes that share one database with different switch values delete and rebuild each other's image records, so keep the switch the same for a shared database.

**Missing packages.** With the switch on and the packages not installed, `index_repository` reports `ocr_unavailable` with the missing package names. Stored text for unchanged images is kept.

### PDF OCR (opt-in)

Off by default and independent of Image OCR. With `SYNAPTREE_PDF_OCR=1`, an explicit `index_repository` can render scanned PDF pages and recognise English text on the local CPU. PDF.js, canvas and Tesseract use pinned local packages and bundled English assets. Recognition makes no network calls and writes no language cache to disk. Native text-layer indexing continues independently. A hit keeps the physical 1-based `page`. OCR hits also carry `"ocr": true`, for example `{"file":"invoice.pdf","page":2,"excerpt":"Invoice total","source_truncated":false,"ocr":true}`.

**Install (optional).** Packages are pinned and are not added to `package.json`:

```bash
npm install --no-save --ignore-scripts tesseract.js@7.0.0 tesseract.js-core@7.0.0 @tesseract.js-data/eng@1.0.0
```

In Windows PowerShell use `npm.cmd` in place of `npm`. Set `$env:SYNAPTREE_PDF_OCR='1'` before starting the server (or `export SYNAPTREE_PDF_OCR=1` on Linux). In Docker, build with `docker compose build --build-arg WITH_OCR=1`, set `SYNAPTREE_PDF_OCR=1` in the service environment, then recreate it with `docker compose up -d --force-recreate synaptree`. The Compose service has a 1 GiB memory cap.

**When recognition runs.** Read tools may refresh the index implicitly but never run OCR. They can expose previously indexed OCR text while the switch is on. Newly changed or discovered pages wait for an explicit `index_repository`. Use `force:true` to revisit completed pages. Failed or budget-deferred work remains retryable on a later explicit run. Turn the switch off and restart/recreate the serving process to hide OCR hits on the next search. Then run an explicit index to purge OCR data before downgrading or removing the OCR packages.

**Limits and trust.** OCR is limited to trusted PDFs and English text. Each file is capped at 1 MB and 100 pages. Runs allow at most 200 OCR page attempts and five minutes, with 60 seconds to start and 30 seconds per page. The bounded child process is killable but is not a security sandbox. The serving container retains its mounts and database access. On Windows, qualify RSS sampling and both release targets with `node scripts/check-pdf-ocr-release.js` (Node 22 x64). Child RSS is capped at 512 MiB. The serving container's 1 GiB cap covers allocations outside child accounting. The release qualification script prints the bundled license and notice paths.

## What problem does it solve?

AI coding agents work blind on large codebases. To answer "what breaks if I change `verifyJwt`?"
they usually grep, open file after file, and stuff raw source into the context window. That is
slow, burns tokens, misses relationships that span files, and gets worse as the repo grows.

synaptree-mcp indexes the repository once into a graph of symbols (functions, classes, routes,
types, files) and the relationships between them (calls, imports, inheritance, type usage). The
agent then asks precise structural questions instead of reading code. The same graph can hold your
database schema (SQL and NoSQL), so the agent also knows which tables a piece of code touches.

## How it helps

- **Fewer tokens, faster answers:** a query returns a small, relevant slice (a call path, a list
  of callers, one snippet) instead of whole files.
- **Impact analysis:** `trace_path` and `detect_changes` show what calls a symbol and what a
  change may affect before you make it.
- **Navigation and onboarding:** `get_architecture`, `search_graph` and `search_code` give a map
  of an unfamiliar repo in a few calls.
- **Schema-aware agents:** `erd_save_to_index`, `get_db_schema` and `get_table_relationships` let an
  LLM understand tables, collections and how they relate.
- **Stays current:** `synaptree-client` (chokidar, 500 ms debounce) re-indexes only the files you change.
- **Scales and isolates:** the graph lives in Neo4j and is partitioned per user and repository.
- **Token guardrails for paid sources:** asks sent to a paid remote API (Claude, Codex or similar) are estimated first, and large asks need approval. Local LLMs and annotation-generating calls are never gated. Limits are editable in Settings.
- **Works with any MCP client:** stdio for local agents, SSE for remote or shared setups.
- **Scoped context for subagents:** `get_scoped_node` returns one doc, task or decision with its direct constraints (its own decisions and its parent's) and the project-wide decisions, capped at about 12 KB, so a subagent does not need the whole plan in its context.
- **No double work between agents:** `claim_task` gives a task to one agent for a lease (default 15 minutes). A second agent gets 409 `claimed` until the lease expires. This coordinates cooperating agents; it is not authentication.
- **A gate that catches loose ends:** moving to `implementation` is blocked while a decision is PENDING, a doc is unlinked or `needs_review`, a doc-scoped decision no doc references, or a leaf doc that is not done has no ledger tasks (reference, note and research docs are exempt).
- **A completion check that cannot be skipped by accident:** `finish_project` and `set_phase` with `complete` run the same check and return every failing reason at once (`finish_blocked`), not just the first.
- **A store that survives concurrent writers:** writes take a `store.lock`, reload under the lock and save through a temp file and rename. A corrupt `store.json` returns 503 `store_unreadable` and is never replaced by an empty store.
- **An audit trail:** overrides, reopenings and refused completions are recorded (`ledger_forced`, `doc_reopened`, `finish_blocked`).

## Architecture

**High-level design**

<img src="docs/hld.svg" alt="High-level design" width="100%">

**Low-level design**

<img src="docs/lld.svg" alt="Low-level design" width="100%">

### Screenshots

Live data from this repository's own index.

[![Trace tab: call flow for runTool](docs/ui-trace.png)](docs/ui-trace.png)

| Architecture | Sync |
| --- | --- |
| [![Architecture tab](docs/ui-architecture.png)](docs/ui-architecture.png) | [![Sync tab](docs/ui-sync.png)](docs/ui-sync.png) |

## The UI

Start the server and open <http://localhost:8787/ui/>. Light and dark themes are supported.

- **Trace:** a call graph (React + xyflow). Edges animate only for the selected
  node, so the rest stays still. Depth 1-5, SVG (grouped layers) and CSV export, reset button.
- **Architecture:** counts, languages, layers, entrypoints, hotspots and ADRs, plus a **Tokens saved**
  card (today's estimated saving, calls, files-avoided/replies-sent bars and a by-tool table; demo data until an agent has made MCP calls). Fan-in and fan-out rankings count distinct trusted callers or callees, exclude test files, and show each symbol's file and line.
- **ERD:** pick a saved connection and its stored schema loads from the index. **Sync up** reads the
  database (read-only), **Generate** uses a *local* LLM to infer relationships and group tables
  (grayed out with a tooltip until a local LLM is configured). Every result is saved to the index
  automatically. **Delete** removes only the saved schema in the synaptree index and needs the
  authorization checkbox; your database and repos are never touched.
- **Sync:** a collapsible **Add new (Claude | Codex)** banner stays on top of the project table
  with two copy-paste sets: add the MCP once, then say `index this repo` in Claude Code or Codex
  inside any repo. Force re-sync, delete a project's index (two guardrails: type the repo name,
  then type `yes, delete the index`; this clears the index only). Stale projects can be kept for
  3 or 6 more months.
- **Settings:** read-only database connections (PostgreSQL, MySQL, Oracle, ODBC, SQLite, MongoDB),
  LLM provider (Local or API) with editable token guardrails (paid sources only, conservative defaults).
- **Query / Chat:** read-only Cypher. Chat directs users to Trace to select an indexed node and ask from its inspector.

## Quick start

```bash
git clone https://github.com/maxh8086/synaptree-mcp && cd synaptree-mcp
npm install
node scripts/init-env.mjs     # writes .env with a random Neo4j password and ports (never printed)
docker compose up -d          # bundled Neo4j 5 Community, compose project "synaptree"
npm start                     # API + UI + SSE on http://127.0.0.1:8787
```

Or run everything in Docker: the image binds `0.0.0.0`; outside Docker the default bind is
`127.0.0.1`. `.env` is authoritative for `NEO4J_*` and `SYNAPTREE_*` (it overrides the parent
environment), and the default Bolt URI is `bolt://127.0.0.1:17687`, not the usual 7687, so it never
collides with another Neo4j on your machine. Use `NEO4J_URI` to point at Neo4j Enterprise, Aura or Memgraph.

### Use it from an MCP client

Claude Code plugin (talks to the Docker container, so run `docker compose up -d` first):

```bash
claude plugin marketplace add maxh8086/synaptree-mcp
claude plugin install synaptree@synaptree-mcp
```

Codex (same Docker-backed stdio bridge):

```bash
codex mcp add synaptree -- docker exec -i synaptree-synaptree-1 node src/cli.js --stdio
```

Or run the server directly on the host:

```bash
claude mcp add synaptree -- node /path/to/synaptree-mcp/src/cli.js --stdio
codex mcp add synaptree -- node /path/to/synaptree-mcp/src/cli.js --stdio
```

SSE clients connect to `http://127.0.0.1:8787/sse`. Set `SYNAPTREE_TOKEN` to require a bearer token.
Every tool takes a `project` argument. If a gateway injects the project name for you, index your
checkout under that same name (the checkout folder slug).

### EGM linkup (new in 1.1.1)

The [Elephant-Goldfish Model](https://github.com/google/elephant-goldfish-model) (EGM) writes planning artifacts as Markdown under `docs/designs/`. This integration is new in 1.1.1. When the server starts (`serve` or `--stdio`), it watches that folder in the background, so new and changed designs appear in the graph without running `index_repository`. It has two parts: the docs watcher, and a bridge that lets EGM's agents query `synaptree`.

**How it works**

1. **Design docs are written.** EGM (or you) saves a `.md` file under `docs/designs/` in the repo.
2. **The watcher picks it up.** After the file is stable for 1 s, it is indexed as a `File` node with one `Resource` node per heading, under the project name below.
3. **The plugin bridge lets EGM read the graph.** `scripts/setup-egm-bridge.js` appends a short "data access" block to the EGM skill prompts (`skills/egm_review`, `skills/egm_brainstorm`) and every `agents/*.md`. The block tells those agents they may call the `synaptree` MCP server to locate files before reporting a path as missing. It runs automatically each time the server starts, so there is no manual step. If the EGM plugin is installed, the block is applied, and it is applied again after EGM updates to a new cached version. Files that already contain the block are skipped, so it is safe to repeat. Set `SYNAPTREE_EGM_BRIDGE=0` to turn it off.
4. **Queries see the docs.** Because the docs and the code share one project name, `search_graph`, `trace_path` and `ask_flow` can answer questions across both.

**Where the bridge finds EGM**, in order:

1. `EGM_PLUGIN_PATH`, if set. Always used, even with `--no-auto`.
2. Otherwise, the newest version under `%USERPROFILE%\.claude\plugins\cache\egm\egm\` (or `$HOME/.claude/plugins/cache/egm/egm/` elsewhere). The npm install and build hooks pass `--no-auto`, so they only write when `EGM_PLUGIN_PATH` is set. To patch the cache, run `node scripts/setup-egm-bridge.js` by hand.

If no EGM plugin is found, the script logs where it looked and changes nothing.

**Variables to declare**

You need no new variables for the default setup: the repo folder is the project name, and you start the server from the repo root. Declare a variable only in these cases:

| Variable | Declare it when | Example |
| --- | --- | --- |
| `SYNAPTREE_PROJECT` | The name you indexed under differs from the folder name, for example you indexed `market-scanner` but the folder is `Market-Scanner`. | `SYNAPTREE_PROJECT=market-scanner` |
| `EGM_PLUGIN_PATH` | EGM is not in the default cache location, or you want the bridge applied at install time. | `EGM_PLUGIN_PATH=C:\Users\me\Downloads\Projects\elephant-goldfish-model` |
| `SYNAPTREE_WATCH` | You do not want the docs watcher to run. Set it to `0`. | `SYNAPTREE_WATCH=0` |
| `SYNAPTREE_EGM_BRIDGE` | You do not want the server to write the data-access block into EGM. Set it to `0`. | `SYNAPTREE_EGM_BRIDGE=0` |

Set each variable in one place only (see the precedence note below).

**Example: a repo that lives in its own folder**

For a repo at `C:\Users\me\Downloads\Projects\Market-Scanner` that keeps its EGM docs in `docs/designs/`:

1. Index it once with `index_repository` (project `Market-Scanner`).
2. Start the server from that folder, so the watcher reads its `docs/designs/`.
3. Check `index_status`. If the project name is not `Market-Scanner`, set `SYNAPTREE_PROJECT` as shown above.

Nothing to run for the bridge: starting the server applies it. If EGM is installed somewhere other than the default cache, set `EGM_PLUGIN_PATH`.

- **What is indexed**: each `.md` file becomes a `File` node, and each ATX heading (`#` to `######`) becomes a `Resource` node. A heading's span runs to the next heading. Headings inside fenced code blocks are ignored.
- **Timing**: a file is read only after the writer releases it (1000 ms stability window, polled every 100 ms), so partial writes are never indexed.
- **Deletes**: removing a file deletes its `File` node and its heading nodes, and prunes Folder nodes that no longer hold files.
- **Startup**: the watcher does not index existing files. Run `index_repository` once for the initial state.
- **Opt out**: `SYNAPTREE_WATCH=0`.

**Where it watches**: the watcher uses the server's working directory, so start the server from the root of the repo whose `docs/designs/` you want. A server started from another folder watches that folder's `docs/designs/`, or nothing if it has none.

**Project name**: the watcher writes under the same project name `index_repository` uses. If the two names differ, the docs end up in a separate project and queries on your code project will not see them. The name is chosen in this order:

1. `SYNAPTREE_PROJECT`, if set.
2. The basename of the working directory (`C:\dev\my-app` becomes `my-app`).

**When to set `SYNAPTREE_PROJECT`**:

- The folder name differs from the name you indexed under (you indexed the repo as `synaptree`, but the folder is `synaptree-mcp`).
- The server runs in a different working directory from the repo, for example a stdio host that starts it from its own folder.

**How to set it**:

- **Host install (`claude mcp add` or `codex mcp add`)**: pass it as an environment variable when adding the server. The working directory is then the folder the client starts in, so start the client from the repo root.

  ```bash
  claude mcp add -e SYNAPTREE_PROJECT=my-app synaptree -- node /path/to/synaptree-mcp/src/cli.js --stdio
  ```

- **`npm start` from the server checkout**: export it in the shell before starting, or put it in the server's own `.env`.

  ```bash
  SYNAPTREE_PROJECT=my-app npm start
  ```

  ```bash
  # PowerShell
  $env:SYNAPTREE_PROJECT = "my-app"; npm start
  ```

- **Docker**: add it to the `environment:` block of the `synaptree` service in `docker-compose.yml`, or to the `.env` next to it. Inside the container the working directory is the server's own folder, not your repo, so the watcher cannot see your `docs/designs/` through a container unless the server is started there. Run the host install if you want EGM linkup for a repo on your machine.

**Precedence**: `.env` is authoritative for `SYNAPTREE_*` keys. If `SYNAPTREE_PROJECT` is set in the server's `.env`, it overrides a value set in your shell or in `claude mcp add -e`. Set it in one place only.

### Keep it in sync

Run `synaptree-client` next to your code. It watches the folder and posts changed files to
`/api/v1/sync`; each file is purged and rebuilt atomically. Service files for systemd, NSSM
(Windows) and launchd are in `client/`.

#### Standalone client binaries

No Node install needed. Each binary is a Node single-executable build and must be built on its own
OS, so CI builds one per platform (`.github/workflows/client-binaries.yml`; pushing a `v*` tag
attaches them to a GitHub Release, otherwise they are workflow artifacts):

| Platform | Binary |
| --- | --- |
| Windows x64 | `synaptree-client-win-x64.exe` |
| macOS Apple Silicon | `synaptree-client-macos-arm64` |
| macOS Intel | `synaptree-client-macos-x64` |
| Linux x64 (generic, glibc) | `synaptree-client-linux-x64` |
| Linux arm64 (glibc) | `synaptree-client-linux-arm64` |

```bash
synaptree-client path/to/synaptree-client.json
```

Or build for your own OS with `npm run build:client` (output in `dist-client/`). musl distros such
as Alpine are not covered; use the Node client there. Only the Windows binary has been verified by
hand; the macOS and Linux ones are built and smoke-tested by CI.

### Re-index on every commit

`scripts/git-hooks/post-commit` and `post-merge` call `/api/v1/sync/auto` in the background, so the graph always matches HEAD. Enable once per clone:

```bash
git config core.hooksPath scripts/git-hooks
```

Set `SYNAPTREE_ROOT=/workspace/<repo>` when the server runs in Docker, and `SYNAPTREE_PROJECT`, `SYNAPTREE_URL`, `SYNAPTREE_TOKEN` as needed.

**Agent swarms and worktrees.** The hook skips worktrees on purpose: each throwaway worktree would create an orphan project. Policy for LLM agents: the graph describes the main checkout (base branch, refreshed on every commit/merge there). Inside a worktree, use the graph for structure (`search_graph`, `trace_path`, `get_code_snippet`) and treat it as base-branch state; use `git diff` / `git grep` for your own uncommitted or branch-local changes. After a worktree branch merges, the post-merge hook in the main checkout re-indexes it.

## Tools

Indexing and graph: `index_repository`, `list_projects`, `index_status`, `snooze_project`,
`delete_project`, `locate`, `search_graph`, `search_code`, `get_code_snippet`, `trace_path`, `query_graph`
(read-only, writes return 403), `get_architecture`, `get_graph_schema`, `detect_changes`,
`manage_adr`, `ingest_traces`, `annotate_element`, `get_annotations`, `export_graph`, `export_html`, `import_graph`.

`export_graph` returns a project's nodes, edges and annotations as portable JSON
(`synaptree-export/1`; embeddings and tenant ids are stripped). `import_graph` loads that JSON into
any project name, validating labels and edge types first. Use it to back up, move or share an index.

Code graph and memory: `synaptree_map_codebase`, `synaptree_record_decision`, `synaptree_search_memory`
(see [Code graph and semantic memory](#code-graph-and-semantic-memory)).

`ask_flow` returns a bounded `synaptree-flow-evidence/1` package of indexed nodes, stored edges,
continuous paths, coverage and host-neutral grounding guidance. The connected MCP host drafts the
answer. Synaptree does not call a model or read generation settings for this tool. Its guidance permits
optional operator-controlled delegation and gives direct or delegated drafting the same first package.
The selected-node Ask panel in Trace displays stored edge direction and source references.

LLM: `estimate_cost` (legacy context estimate), `summarize_symbol`, `get_llm_settings`,
`set_llm_settings`, `get_usage`. Guardrails apply only to model-backed operations using a paid remote
API source. A local LLM and annotation summaries are exempt. Limits are editable in Settings or via
`set_llm_settings`.

Tokens saved (an estimate, not a measurement): successful MCP calls to `get_code_snippet`,
`search_graph`, `trace_path` and `locate` record reply text actually sent (compact or JSON plus HUD, estimated
at ~4 chars/token) and a baseline credit for up to the first five distinct result files per call,
at most 2,000 tokens per file. Each resolved file path is credited once per day across tools and
calls; `get_architecture` is not counted. Net saved is `max(0, total baseline - total response)`;
per-tool and history totals use the same rule. `get_usage` returns
`savings: {day, saved, baseline, response, calls, by_tool, estimate, history}`. Failed calls and
the admin UI's REST calls are not counted. Older figures from the previous method are no longer shown.

Databases (read-only): `erd_list_connections`, `erd_save_connection`, `erd_delete_connection`,
`erd_test_connection`, `erd_get_model`, `erd_export`, `erd_ai_generate`, `erd_save_to_index`,
`list_db_schemas`, `delete_db_schema`, `get_db_schema`, `get_table_relationships`. NoSQL schemas
are sampled and depth/field-limited, and are reported as truncated when limits apply. Only names,
types and flags are stored, never row values.

## Code graph and semantic memory

This is a second graph beside the Tree-sitter index, held in `ASTNode` and `SemanticNode` nodes.

| Tool | Arguments | Result |
| --- | --- | --- |
| `synaptree_map_codebase` | `targetPath`, optional `project` (default: folder name) | Parses `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts` and `.cts` files, links them with `IMPORTS`, `EXPORTS`, `IMPLEMENTS` and `CALLS`, and watches the folder for changes. |
| `synaptree_record_decision` | `title`, `content`, `relatedComponents`, optional `project` | Writes `.synaptree/memory/<time>-<title>.md`, embeds it and links it to the named symbols. Names that match nothing are returned as `unresolved`. |
| `synaptree_search_memory` | `query`, `targetComponentName`, optional `project`, `limit` (1-20, default 5) | Returns note chunks ranked by similarity, with a bonus for notes linked within two relationships of the target. |

### Authored notes and portable backup

Authored notes live in separate Neo4j labels and are scoped by tenant and project. Code graph rebuild, import, and purge operations do not touch them. The MCP tools are available in the full profile; the core tool profile remains unchanged.

| Tool | Main arguments | Behavior |
| --- | --- | --- |
| `search_notes` | `project`, optional `query`, `origin` (`all`, `repo`, `authored`, `legacy`), `include_archived`, `limit` (1–50), `cursor` | Bounded text matching in stable ID order across tracked root `README.md`, Markdown under `docs/`, authored notes, and eligible legacy notes. Cursor is opaque and expires if its project/filter/source snapshot changes. Archived notes are excluded by default. |
| `get_note` | `project`, stable `id`, optional `include_body`, `relationship_limit` (1–50), `outgoing_cursor`, `backlinks_cursor` | Reads a `repo:<path>`, authored, or eligible legacy note. Returns bounded outgoing links and backlinks with resolution status; symbol-bearing outgoing cursors also bind to the ready code-index revision. Authored archived notes remain readable by ID. |
| `save_note` | Create: `project`, `request_key`, `title`, `body`, optional typed `links`. Update: `project`, `id`, `expected_revision`, `title`, `body`, optional `links` | Create is idempotent for the same request key and payload. Updates use compare-and-set revisions. Link intent may point to a note ID or a qualified code symbol plus repository-relative file path. Authored notes are writable; repository and legacy notes return `409` with the source workflow. |
| `set_note_state` | `project`, `id`, `expected_revision`, `state` (`archive` or `restore`) | Changes archive state without deleting the note or its request-key mapping. |

The version 1 portable backup is capped at 10 MiB and restores atomically without overwriting conflicts. Identical records and request keys are no-ops; conflicting records reject the full import. Use the canonical CLI:

```bash
synaptree-mcp notes export --project <project> --output <file.json>
synaptree-mcp notes import --project <project> --input <file.json>
```

Legacy ADR JSON records, memory Markdown files, and effective `DECIDED` project guardrail decisions appear only when a project owner lists them in `.synaptree/eligible-notes.json`. These sources remain authoritative and are not migrated or modified. The manifest format, fixture, and provenance fields are documented in [Eligible legacy notes](docs/eligible-notes-manifest.md).

Repository note IDs use their tracked repository-relative path, such as `repo:docs/adr/007.md`. The read-only projection resolves `[[Title#Heading|label]]`, explicit `repo:`, `note:`, and eligible `legacy:` IDs, plus relative Markdown links. Duplicate heading anchors receive document-order suffixes (`rollback`, `rollback-2`). Missing and ambiguous targets are reported in the outgoing relationship status. Incomplete source scans are returned with pending freshness.

The browser UI keeps the existing depth-lane Trace view and adds a Graph mode in the same workspace. **Graph / Current trace** uses the already loaded, filtered trace. **Graph / Whole project** browses eligible repository, authored, and legacy notes, including isolated notes. Use origin and folder groups or text search to reach notes outside the bounded 120-node canvas view. The existing Graph navigation entry is now named **Table**; old `?tab=Graph` links continue to open that table. A direct whole-project link uses `?tab=Trace&mode=Graph&scope=project&project=<name>`.

The read-only `GET /api/v1/note-graph` route supports `action=overview|notes|search|detail`, with `project`, `group`, `query`, `id`, `origin`, `include_archived`, `limit`, and opaque cursors as applicable. Overview returns origin/folder groups and a bounded canvas payload. Group enumeration and search page the full captured projection, and detail pages outgoing links and backlinks. Cursors bind the project, operation, filters, and projection generation; a changed snapshot returns `409 cursor_expired` so the caller can restart. Symbol-bearing outgoing cursors also bind to code-index readiness and revision, while note-only pages remain stable across code-index changes. Responses report `generation`, `freshness`, `source_status` (`current`, `incomplete`, or `unavailable`), `incomplete_sources`, and visual truncation separately. `GET /api/v1/projects` advertises `capabilities.note_graph`; older servers keep Current trace and Table available and report Whole project unavailable.

Authored notes can keep an explicit symbol reference `{type:"symbol", qualified_name, file_path}`. `get_note` and note-graph detail resolve it only by exact tenant, project, normalized relative path, and qualified name against a ready, fresh code index. Resolved links include the canonical code identity and bounded source coordinates/signature; missing targets are unresolved only when index coverage is current, while unavailable, imported-only, stale, or rebuilding indexes remain pending. A rename requires an explicit note update. `locate` adds at most 10 reverse links from active authored-note metadata, scans at most 500 notes, and reports `partial` coverage when rows are capped or link metadata is malformed or oversized. Note bodies and legacy ADRs are not scanned for code references.

Setup:

```bash
npm run graph:setup                    # constraints and the vector index
npm run graph:ingest -- <path> <name>  # optional: map a folder from the command line
```

- Needs Neo4j 5.26 or later; Community Edition is enough.
- The first embedding downloads about 35 MB from huggingface.co into `<data dir>/models`. Later runs are local.
- Embeddings run on the CPU.
- A note is a Markdown file with front matter (`title`, `related`, `created`). You can edit it by hand; the watcher re-indexes it.
- If another vector index already covers `SemanticNode.embedding`, Neo4j skips creating `semantic_memory_index`. The server logs a warning; drop the other index yourself and run `npm run graph:setup`.

Limits: call linking is static and heuristic, so dynamic calls are missed. Files over 1 MB are skipped by the watchers.

Docker: the image is Debian-based (`linux/amd64`), and the model is cached in the data volume. `docker-compose.yml` mounts the workspace read-only. To let `synaptree_record_decision` write notes for one project, add the memory override:

```bash
mkdir -p <WORKSPACE_DIR>/<project>/.synaptree/memory
SYNAPTREE_MEMORY_PROJECT=<project> docker compose -f docker-compose.yml -f docker-compose.memory.yml up -d
```

Map the project first with `synaptree_map_codebase` on `/workspace/<project>`, using the same project name. Leave `SYNAPTREE_MEMORY_PROJECT` unset when `WORKSPACE_DIR` is the project itself. On Linux the folder must be writable by uid 1000.

### Project HTML export

`GET /api/v1/export/html?project=<name>` (bearer auth applies when `SYNAPTREE_TOKEN` is set) returns the code graph as one offline HTML page inside a JSON envelope: `{ filename, html, stats: { nodes, edges, bytes } }`. `filename` is `<project>-graph.html` with every character outside `A-Z a-z 0-9 . _ -` replaced by `_`. The UI button "Export project HTML" saves the file. It covers the whole project, not the visible trace.

Optional filters, which combine with AND:

* `folder` and `file`: repo-relative paths with forward slashes. `..`, absolute paths and drive letters return `400`.
* `language`: a short language id, for example `ts`.
* `edge_types`: comma-separated edge types. The default is the call-flow set: `CALLS`, `CALL_REFERENCE`, `USAGE`, `IMPLEMENTS`, `INHERITS`, `USES_TYPE`.
* `max_nodes` and `max_edges`: may only lower the caps below.

Caps: 2,000 nodes, 5,000 edges and 5 MB of HTML. A breach returns `413` with `{ error, code: "export_too_large", tripped, nodes, edges, limits }` and no partial file. Narrow the export with `folder`, `file`, `language` or `edge_types`. Document-only nodes are excluded.

The HTML carries the index identity in its data block as `index: { sha, indexed_at }` (the indexed commit and the last sync time in ms, or `null` when unknown), and the viewer banner shows the short sha.

The MCP tool `export_html` (deferred: not in the `core` profile) takes the same arguments as the route (`project`, `folder`, `file`, `language`, `edge_types`, `max_nodes`, `max_edges`) and returns `{ filename, stats: { nodes, edges, bytes }, index, route, note }`. It never returns the HTML, which can be up to 5 MB; open `route` to download the file. A cap breach fails with the same `export_too_large` error.

The file is a read-only snapshot. It contains file paths and symbol names, not source, and it cannot be imported or used to restore a project. A matching MCP tool is not provided yet.

## Guarded paths and completion scan

Three tools support repository hygiene: `validate_path` checks a root-relative create or modify and records in-root decisions; `get_repo_contracts` returns three pinned manifests; `upsert_manifest` updates the two writable manifests with an `expected_version` check. `manifest/directory-contract` is computed from the validator and read-only. `manifest/shared-primitives` and `manifest/doc-index` live in Neo4j, are seeded when missing, and are versioned. A doc-index entry is required for each newly added Markdown file under `doc/` or `docs/`, and each newly added indexed script under `scripts/`.

For creates, path validation rejects paths outside the repository, stray Markdown (except approved root files and `.claude/`), ad hoc scripts, parallel `helpers`/`common`/`misc` folders when `src/utils/` or `src/lib/` exists, and files in lookup locations until `get_repo_contracts` has been read. Existing-file modifications only need to stay inside the repository. The guard does not intercept shell writes.

The Synaptree Claude Code plugin hook checks new `Write` and `Edit` targets and records successful contract lookups after `search_graph`, `search_code`, `locate` or `get_repo_contracts`. It blocks static path violations and uses the store check for lookup locations. A refusal is returned to Claude Code; path decisions and lookup records are audited by the server. If the store cannot be reached, static rules still apply, lookup-location creates are blocked with `store_unreachable`, and other creates pass without a ledger record. Disable the Synaptree plugin in Claude Code to disable its hook; this also disables the plugin's MCP server.

The hook uses `SYNAPTREE_GUARD_TRANSPORT=docker` by default; set it to `local` to run `node src/cli.js guard` from the Synaptree checkout, which requires that local install to be available. There is no automatic fallback between transports. In Docker mode, `SYNAPTREE_COMPOSE_FILE` can specify the Compose file; by default the hook uses `docker-compose.yml` at the Synaptree checkout root.

`finish_project` and `set_phase` to `complete` run the completion gate from `implementation`. Entering implementation records the Git `HEAD` as the baseline if none is set. A successful finish updates it to the scanned `HEAD`. To replace a missing or invalid baseline, `finish_project` accepts `base` and `reason`; the base must be a strict ancestor of `HEAD`. The gate snapshots changed files and the pinned rules, scans added or modified code files, checks added paths and required doc-index entries, then snapshots again to detect changes during scanning. Semgrep findings with severity `ERROR` block completion; warnings do not. The scan and baseline are recorded, and every failure is returned together in `finish_blocked` and audited. Possible reasons are `wrong_phase`, `empty_ledger`, `incomplete`, `docs_not_done`, `gate_blocked`, `workspace_unavailable`, `baseline_invalid`, `scan_unavailable`, `scan_incomplete`, `scan_stale`, `scan_findings`, `path_violation`, `manifest_outdated` and `manifest_unavailable`.

`SYNAPTREE_SEMGREP_CMD` selects the Semgrep executable (default `semgrep`). `SYNAPTREE_SCAN_TIMEOUT_MS` sets the total timeout across batches (default `45000`). Scans use the server's `rules/` directory and also run the Node duplicate-body check. No Semgrep invocation is made when there are no targets.

For local scans, install the pinned Semgrep version in a Python virtual environment:

```bash
python3 -m venv .venv-semgrep
.venv-semgrep/bin/pip install semgrep==1.187.0
SYNAPTREE_SEMGREP_CMD="$PWD/.venv-semgrep/bin/semgrep" node --test tests/unit/semgrep-rules.test.js
```

On Windows, use `.venv-semgrep\\Scripts\\pip.exe` and `.venv-semgrep\\Scripts\\semgrep.exe` in place of the Unix paths.

## Guardrails: decisions, doc links, phase gate, ledger

Four advisory guardrails for agents using synaptree. State is stored per project in synaptree's own
store (`store.json`), never in your repository. There are no `manifest.yaml` or `execution-ledger.json`
files.

| Tool | Purpose |
| --- | --- |
| `record_decision` | Records a decision as PENDING, DECIDED or REJECTED. DECIDED needs a summary of 20+ characters. REJECTED, or reopening a decision, needs a reason. |
| `set_phase` | Sets the phase: `brainstorm`, `planning`, `goldfish_review`, `implementation` or `complete`. Moving forward into `goldfish_review` or `implementation` is blocked with a 409 `gate_blocked` while any decision is PENDING or any doc is `needs_review`. Moving backward is never blocked. |
| `create_doc` | Registers a doc. Uses an explicit `parent`, or a word-overlap suggestion. The suggestion auto-links only when at least 3 docs exist, the best score is >= 0.35 and it beats the runner-up by >= 0.10. Otherwise the doc attaches to the first doc and is marked `needs_review`. |
| `link_doc` | Sets a parent explicitly, clears `needs_review`, and rejects cycles. |
| `manage_ledger` | Adds, updates and lists tasks per doc. Task states: TODO, IN_PROGRESS, COMPLETED. |
| `complete_doc` | Returns 409 `incomplete` (listing the remaining tasks) or 409 `empty_ledger` until every task of that doc is COMPLETED. |
| `guardrail_status` | Read-only snapshot of the phase, decisions, docs and ledger. |
| `get_scoped_node` | Read-only. Takes `node_id` `K#` (doc), `T#` (task) or `D#` (decision) and returns it with its direct constraints (its own decisions and its parent's), project-wide decisions, tasks and children. Output is capped at about 12 KB. |
| `claim_task` | Claims a task for `agent_id` with a lease (`lease_seconds`, 30 to 3600, default 900). The same agent renews; an expired lease can be reclaimed. A live lease held by another agent returns 409 `claimed`. |
| `finish_project` | Closes the project by moving it to the `complete` phase. Refuses with 409 `finish_blocked` (see below). |

`set_phase` also accepts `complete`. Mutations are refused with 409 `project_complete` once the project is complete, except `set_phase`.

**The status line (HUD).** Tools that take a `project` add one line as a second content block of the
MCP response, once that project has guardrail state.

- The line always starts with `phase=`, `pending=` and `needs_review=`.
  In `implementation` and `complete` it also shows ledger progress with a 10-character bar.
- In other phases it appears only when something is PENDING, `needs_review` or an orphan.
- It is not added to REST responses, to `guardrail_status`, or to tools without a `project`.
- It is not counted in the token-savings figures.

**Decision scope and the orphan gate.** A decision has a `scope`: `doc` (the default for new decisions) or
`project` (applies everywhere, never an orphan). `record_decision` takes `applies_to` (doc ids), `create_doc`
takes `decisions`, and `link_doc` takes `decisions` and `remove_decisions`. A decision or doc can hold at
most 20 links. Decisions recorded before this change have no stored scope and count as `project`. Updating a
decision keeps its scope unless you pass one.

- `orphan_decisions`: a DECIDED, doc-scoped decision that no doc references.
- `unmanifested_docs`: a leaf doc with no ledger tasks, not `done`, and a kind other than `reference`, `note`
  or `research` (compared case-insensitively).

`gate_blocked` blockers have four keys: `pending_decisions`, `unlinked_docs`, `orphan_decisions` and
`unmanifested_docs`. Entering `goldfish_review` checks the first three. Entering `implementation` checks all
four. `link_doc` now takes an optional `parent`, but at least one of `parent`, `decisions` or `remove_decisions`
is required. A call without `parent` never clears `needs_review`.

**Completion.** `finish_project` and `set_phase` with `complete` both run the same check. It returns 409
`finish_blocked` with a `reasons` list (all failures, not just the first). The reason codes are `wrong_phase`,
`empty_ledger`, `incomplete` (up to 20 items), `docs_not_done` and `gate_blocked`. `complete_doc` must be
called for each doc that has tasks. Completing one doc is never blocked by another doc. Changing a task in a
`done` doc reopens that doc (`doc_reopened`). Moving back from `complete` to `implementation` is allowed, and
the next finish re-runs the check.

**Ledger and claims.** `manage_ledger` status accepts `TODO`, `IN_PROGRESS`, `COMPLETED` and the markers
`[ ]`, `[/]`, `[x]`. Results include a `marker` field. In the `implementation` phase, setting `IN_PROGRESS`
requires `agent_id` (400 `agent_id_required`). A task with a live lease can move to `COMPLETED` or `TODO` only
for its claimant (409 `claimed_by_other`). After a lease expires, anyone can release the task. `force: true`
with a `reason` overrides ownership and writes a `ledger_forced` audit event. `agent_id` is self-asserted and
advisory: it is a coordination label, not authentication, and anyone can pass any id.

**HUD fragments.** The status line is built in one fixed order: `phase=... | pending=N | needs_review=N | ledger n/n bar
| in_progress=N | stale=M | orphans=N`. The ledger fragment appears only in `implementation` and `complete`.
`in_progress` and `stale` appear only in `implementation`. `in_progress`, `stale` and `orphans` appear only
when their count is above zero.

**Store locking.** Writes from different processes on the same machine are serialized by a lock file,
`store.lock`, in the data directory. Each write reloads the store under the lock. A lock older than the stale
age is taken over. `SYNAPTREE_LOCK_TIMEOUT_MS` (default 5000) sets how long a write waits. `SYNAPTREE_LOCK_STALE_MS`
(default 10000) sets the stale age. A corrupt `store.json` returns 503 `store_unreadable` and is never
replaced by an empty store. The retriable 503 codes are `lock_timeout`, `lock_lost` and `store_unreadable`
(`retry: true`). A 503 means nothing was written, so the call is safe to repeat.

### What this does not do

- synaptree only sees tool calls. It cannot read the agent's prose and cannot stop file edits. The gate
  blocks only its own `set_phase` and `complete_doc` calls.
- Only decisions the agent records are tracked.
- The gate checks that records exist, not that they are true.
- Phase is per project and shared by every agent using that project.
- Processes on one machine may share a data directory; writes are serialized by `store.lock`. Sharing a data
  directory across hosts or over network filesystems is unsupported.
- A project with no indexed content cannot be cleared with `delete_project`, so its guardrail state
  stays until the project is indexed and then deleted.
- Word-overlap linking is a suggestion. Check the returned score.
- The store lock covers one machine with local disk. Its atomic file creation (`O_EXCL`) is not
  supported on network filesystems without it (for example NFSv2). Multiple replicas sharing one data volume
  are not supported; they need a database-backed store. Locking on Docker Desktop bind mounts is not verified.
  The tests cover local disk only.
- `agent_id` is advisory (see "Ledger and claims"). Claims coordinate cooperating agents; they do not stop others.

**Caps per project:** 200 docs, 500 tasks, 100 decisions. Doc content is cut to 4 KB.

## Accuracy: linking is heuristic

Cross-file linking is **not** a full language server. The "Hybrid LST/LSP" pass is Tree-sitter
definitions (Pass 1) plus a cross-file linker (Pass 2) that matches import paths and call
expressions against a global symbol table; no live language servers are run. Calls that match exactly one target become `CALLS`; ambiguous
ones are recorded as `USAGE`. Each stored edge also carries deterministic `provenance`: `extracted`
for parser-observed structure and imports, `resolved` for a unique linker binding, `inferred` for a
heuristic candidate, or `ambiguous` when multiple candidates remain. Trace API edges expose
`provenance` and `call_trust` separately; only `CALLS` in a ready index are trusted. Dynamic
dispatch, reflection, macros and generated code can be missed or mislinked. Treat the graph as a
fast, useful map rather than ground truth. Relationships
inferred by name or by a local LLM in an ERD are marked `inferred_name` / `inferred_llm`, not declared.

Edge types: the linker and indexer currently produce `CONTAINS_FOLDER`, `CONTAINS_FILE`, `DEFINES`,
`DEFINES_METHOD`, `MEMBER_OF`, `IMPORTS`, `CALLS`, `CALL_REFERENCE`, `USAGE`, `IMPLEMENTS`, `INHERITS`,
`USES_TYPE` and `HANDLES`. The other names in the schema are reserved for future passes and are never
written today; `get_graph_schema` lists them separately as `produced_edge_types` and
`reserved_edge_types`, plus `populated_edge_types` for what your graph really contains.

Stored source and summaries: each symbol node keeps a capped copy of its source (8 KB), so `get_code_snippet` works without the repo mounted (disk is the fallback) and `export_graph` leaves it out. Set `SYNAPTREE_SUMMARIZE_ON_INDEX=1` (off by default) to have a *local* LLM write a one-paragraph `summary` for functions, methods and classes without a docstring after each `index_repository`; `SYNAPTREE_SUMMARIZE_LIMIT` (default 25) caps symbols per run. Paid sources are never used for this.

Embeddings (optional, `embeddings.url`): at most `embeddings.maxNodes` nodes (default 5000) are embedded,
and a batch is dropped if the returned vectors do not match the index dimension, so a wrong model
cannot corrupt the vector index.

Extra languages: set `SYNAPTREE_GRAMMARS_DIR` to a folder holding `tree-sitter-<name>.wasm` files. A
grammar found there wins over the bundled one; anything missing falls back to the bundled set. A new
language also needs an entry in `src/langs.js` describing its definition and call node types.

Languages without a bundled Tree-sitter grammar (for example R, SQL, GraphQL, Protocol Buffers)
get lightweight pattern-based extraction instead of a full parse. Grammars run as WASM
(`web-tree-sitter`), so there are no native bindings and nothing to compile.

**Choosing `trace_path` parameters.** Callers / impact: `direction:"in"`, depth 1-3. True callees: `direction:"out"`, depth 1 (depth 2+ adds same-name noise). Test files are excluded unless `include_tests:true`. To find one route between two qualified symbols, pass `target`; the result is a bounded directed shortest path over trusted `CALLS` edges and reports `ok`, `no_path`, `hop_limit`, `unknown_source`, `unknown_target`, `ambiguous_source`, `ambiguous_target`, or `zero_hop` explicitly.

## Troubleshooting

```
Symptom                                        Cause and fix
index_repository: "No local path known"        Pass root_path (absolute, as seen by the server; /workspace/<repo> in Docker)
root_path is not a directory                   The path must exist inside the container; check WORKSPACE_DIR in .env
Git Bash rewrites /workspace/... to C:/...     Set MSYS_NO_PATHCONV=1 or use PowerShell
UI shows demo data                             Open /ui/ (with the trailing slash) and pick a project in the dropdown
Graph looks stale after a commit               Run index_repository, or enable the git hooks above
Tools return 401                               Send Authorization: Bearer <SYNAPTREE_TOKEN>
Cannot connect to Neo4j                        docker compose up -d; Bolt is on 17687, not 7687
EGM docs missing from the graph                Check the project name (SYNAPTREE_PROJECT) matches index_repository, and that the server started in the repo root
```

## Tests

```bash
npm test      # node --test tests/unit/*.test.js
```

The real-recognition test in `tests/unit/image-ocr-recognition.test.js` runs only when `SYNAPTREE_TEST_OCR_MODULES` names a `node_modules` folder that holds the three OCR packages at the versions above. Neo4j integration tests need `SYNAPTREE_TEST_NEO4J_URI` and should run against a disposable instance.

## License

Apache License 2.0. See [LICENSE](LICENSE).

## Support

I provide the vibes, the agents provide the code, and hopefully, you provide the coffee. ☕ Keep the local LLMs humming and my prompt-typing fingers caffeinated right here: https://buymeacoffee.com/maxh8086

<a href="https://buymeacoffee.com/maxh8086"><img src="docs/buymeacoffee-qr.png" alt="Buy Me a Coffee QR code" width="220"></a>
