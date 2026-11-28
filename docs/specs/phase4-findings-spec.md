# Phase 4: compact findings for the model

Status: approved on 2026-11-28, with the proposed choices for decisions A to D (section 7). Reviewed once (six review
lenses and a synthesizer) and revised; the revision was not reviewed again.

## 1. Goal

Synaptree reads the codebase and answers with details and findings. The model decides and makes every change.
Replies must cost the model as few tokens as possible.

Non-goals:
- No Synaptree tool added or changed here writes into the indexed repository. One existing tool does
  (`synaptree_record_decision` writes `.synaptree/memory/*.md`, `src/memory.js:201-210`); see decision A.
- The earlier Phase 4 plan (`synaptree_execute_change` mutating files, with a lockfile and ledger entry) is dropped.
- No new graph store, no embeddings work, no admin UI work.

## 2. Where we are

Measured on this repository (146 files, 13 tasks, tokens = characters / 4, server image built before the merge of
pull request 19):

| Task | Synaptree | Plain search |
| --- | --- | --- |
| Find and read a function (5) | 1,999 | 2,430 |
| Find callers (5) | 468 | 601 |
| Text search (2) | 1,455 | 1,955 |
| Project overview (1) | 378 | 1,002 |
| Total | 4,300 | 5,988 |

Saving on replies: 28%. The plain-search figures assume the exact symbol name and line range are already known.
Tool definitions are a separate cost, paid in each session: about 7,400 tokens for all 53 tools.

Defects:

| # | Defect | Evidence | Step |
| --- | --- | --- | --- |
| D1 | Re-indexing a changed file removes the caller links that come from unchanged files. Today three real callers of `sha256` (`src/ast-ingest.js:36`, `src/memory.js:95`, `src/scan-gate.js:50`) are missing, and so are the `src/server.js` calls to `runTool`. | `replaceFile` runs `DETACH DELETE` (`src/db.js:43`); only changed files are relinked (`src/indexer.js:79-89`) | 3 |
| D2 | A folder that cannot be read, or an empty mounted root, purges its files from the index. | `readdir` errors are ignored (`src/indexer.js:26`), then unseen files are deleted (`:103-107`) | 2 |
| D3 | A run that stops between writing nodes and writing links leaves links missing for good, because the file hash is already saved. | `src/indexer.js:73-74`, `:89` | 3 |
| D4 | Only 3 definitions of a shared name receive links, chosen in no fixed order, with no notice. | `src/linker.js:111-112`, `src/db.js:220-226` | 3, 4 |
| D5 | Search results stay old after an edit. The AST watcher writes a different graph (`ASTNode`). The `CodeNode` graph read by search changes only on `index_repository`, the `/sync` and `/index-file` pushes, and the design-document watcher. | `src/ast-watcher.js`, `src/server.js:136-158`, `src/watcher.js:62` | 3 |
| D6 | `trace_path` returns the caller's start line, not the call line. | `src/compact.js` `renderTrace` | 4 (`locate`; `trace_path` unchanged) |
| D7 | An unknown argument is dropped without an error. | `src/mcp.js:36` | 6 |

## 3. Terms

- Path guard: the hook that blocks creating some new files until a Synaptree lookup was made in the session.
- Baseline: the commit stored in guardrail state when a task starts; `finish_project` compares against it.
- Push-only project: one indexed through `/sync` or `/index-file`, with no folder the server can read.
- Static link: a graph edge derived from source code. Observed link: an edge added by `ingest_traces`.

## 4. Rules for every step

- Existing tool names, arguments and reply layouts do not change, except unknown arguments (step 6). Results can
  differ because links are corrected and the index is refreshed.
- Each step is merged before the next starts. The acceptance command passes.
- No step writes into the indexed repository.

## 5. Steps

### Step 1: repeatable measurement

- Add `scripts/benchmark-tokens.mjs`, which runs against a running server and prints the table in section 2, the
  tool-definition cost, and the time of one no-change index run.
- Tasks, on commit `dd8dacb`: find-and-read and find-callers for `claimTask`, `withHud`, `scopedNode`, `ingestAst`,
  `validateTargetPath`; text search for `finish_blocked` and `SYNAPTREE_PROJECT`; one project overview.
- Calls: `search_graph` (limit 5) then `get_code_snippet`, or then `trace_path` (in, depth 1); `search_code`;
  `get_architecture`.
- Plain search: `git grep -n -w <symbol> -- src` plus the function's lines; `git grep -n <text>`; `git ls-files`.
- Tokens: reply text including the status line Synaptree appends. Later steps add a `locate` column.
- Record the result in a new section of `docs/BENCHMARK.md`.

Files: `scripts/benchmark-tokens.mjs`, `docs/BENCHMARK.md`, script entry in the doc index.
Acceptance: `node scripts/benchmark-tokens.mjs` prints the table. Must not change: `src/`, `Benchmark/`.
Tool-call limit: 20.

### Step 2: safe shared refresh

- Move the body of the `index_repository` handler (`src/tools.js:196-205`, without summaries) into
  `refreshIndex(ctx, project)` in `src/refresh.js`: same root check, ignore list, embedder and metadata.
- The file walk reports read errors. After any read error, or when it finds no files while the index has some,
  nothing is deleted and the reply says why.
- A push-only project is not refreshed.

Files: `src/refresh.js`, `src/indexer.js`, `src/tools.js`, `tests/unit/indexer.test.js`,
`tests/unit/refresh.test.js`.
Acceptance: `npm test`, with tests for a missing root, an empty root and an unreadable folder.
Must not change: `index_repository` arguments and reply. Tool-call limit: 30.

### Step 3: keep links correct and results fresh

- Each `File` node stores `refs`: a version number, the whole `pending` list from `buildFile` (including `exact` and
  `fromQn`) and the import strings.
- One function, `applyChanges(upserts, removals)`, serves disk indexing, `/sync`, `/index-file` (including deletion)
  and the design watcher. It writes and deletes nodes, then rebuilds all static links of the project from the stored
  `refs` in one transaction. If nothing changed and the project is not dirty, it does nothing.
- Crash safety: each node write raises a project counter `write_seq` in the same transaction. Relinking records the
  value it saw as `linked_seq`. Unequal values mean dirty, and the next refresh relinks.
- Concurrency: one run at a time per project in a process. Across processes, the relink transaction takes a write
  lock on the project's metadata node before it reads `refs`.
- A `File` without `refs` counts as changed even when its hash matches. A push-only file gains `refs` when pushed
  again; until then its existing outgoing links are kept.
- Candidates are sorted by qualified name before the cut to 3.
- Observed links: `ingest_traces` sets `observed` only on edges it creates and never clears an existing line.
  Relinking deletes static edges that are not observed and clears line data on observed ones before rebuilding.
  Observed links are still lost when a file at either end is replaced. Links ingested before this step have no flag
  and are removed.
- Each edge stores up to 5 call lines as `lines`. `export_graph` and `import_graph` carry `lines` and `observed`.
- `search_graph`, `trace_path` and `get_code_snippet` call `refreshIndex` first. `get_code_snippet` reads code from
  disk, falls back to the stored copy, and says when that copy is cut (it is limited to 8,192 characters).

Files: `src/indexer.js`, `src/linker.js`, `src/db.js`, `src/constants.js` (list of relinked edge types),
`src/tools.js`, `src/server.js`, `src/watcher.js`, `tests/unit/indexer.test.js`, `tests/unit/linker.test.js`,
`tests/unit/watcher.test.js`.
Acceptance: `npm test`, with tests showing that after one file changes, static links equal those of a forced full
index; plus: unchanged caller keeps its link, new symbol gains an existing caller, removed symbol loses it, a stopped
run is repaired by the next one, four same-named symbols give the same result both ways, observed links survive a
relink. Must not change: `src/ast-ingest.js`. Tool-call limit: 60.

### Step 4: `locate`, one call to find a symbol

Arguments: `project`, `symbol` (simple or qualified name), `include_tests` (default false).

- Refreshes the index; on failure answers from the stored index with `# index not refreshed: <reason>`.
- Matches symbols, not files or folders: qualified name exactly, else name exactly.
- One match: location, code read from disk (at most 120 lines), and up to 10 callers one hop away
  (`CALLS`, `CALL_REFERENCE`, `USAGE`), ordered by file, with all stored call lines and the text of the first
  (at most 200 characters). `?` marks an uncertain link. Test files (the pattern `trace_path` uses) are counted but
  hidden. A file-level call is shown with the file name.
- Several matches: up to 10 lines of `qualified_name`, `file:line`, signature; no code.
- No match: `# no match` and up to 5 text-search suggestions.
- Every cut is stated. With more than 3 definitions of a name:
  `# callers may be incomplete: N definitions share this name; check search_code`.

Reply (line numbers are examples):

```
src/guardrails.js:630-655 synaptree-mcp.src.guardrails.claimTask
<code>
callers 2 (+3 in tests)
src/tools.js:508,512 buildTools: const out = mutate(ctx, a.project, (s) => claimTask(s, a));
src/guardrails.js:540 ledger?: claimTask(s, a)
```

`locate` counts as a lookup for the path guard (the hook records the session), and joins the savings estimate with
the matched file and the caller files.

Files: `src/locate.js`, `src/tools.js`, `src/compact.js`, `src/savings.js`, `scripts/guard-hook.mjs`,
`hooks/hooks.json`, `scripts/benchmark-tokens.mjs`, `tests/unit/locate.test.js`, `tests/unit/savings.test.js` and
`tests/unit/guard-hook.test.js` (both assert exact tool lists).
Acceptance: `npm test`. Then, checked with the benchmark: on the five symbols, `locate` costs less than the current
two sets of calls and at most 75% of plain search, and its callers match `git grep` call sites.
Must not change: existing renderers. Tool-call limit: 40.

### Step 5: `check_changes`, findings after an edit

Arguments: `project`, `base` (optional commit), `max_findings` (default 20, at most 100).

- Base: `base` if given, else the baseline, else `HEAD`. An invalid `base` is an error. The first line names the base
  used. Changes include commits since the base, staged, unstaged and untracked files. Without a baseline the reply
  says `# no baseline: finish_project will block` and never says `clean`.
- Findings: all of `runCompletionGate`'s findings and blocking reasons (path rules, manifest entries, Semgrep,
  duplicate function bodies, scan unavailable or incomplete).
- The duplicate check runs even when Semgrep cannot, so its findings are kept. The scan failure still blocks.
- Symbols: compare each changed or deleted file at the base and now.
  A removed name with no definition left, and still referenced, gives `WARNING removed_symbol`.
  A symbol whose text changed gives `INFO caller` for each caller outside the changed files.
- Read-only: no change to guardrail phase, scan record or baseline.

Reply, errors first:

```
base 3a1f2c9, 3 files changed, 3 blocking
ERROR synaptree-duplicate-function-body src/a.js:40 Function b duplicates a
ERROR manifest_outdated scripts/x.mjs add it to the doc index
WARNING removed_symbol src/server.js:46 runTool no longer defined
INFO caller src/server.js:12 uses callTool (changed in src/mcp.js)
# +12 more, raise max_findings
```

Files: `src/check-changes.js`, `src/scan-gate.js`, `src/tools.js`, `src/compact.js`,
`tests/unit/check-changes.test.js`.
Acceptance: `npm test`, with tests showing that on the stored baseline every `runCompletionGate` reason is reported
and guardrail state is unchanged. Ledger, phase and document blockers stay with `finish_project` and
`guardrail_status`. Must not change: whether `finish_project` passes or blocks. Tool-call limit: 40.

### Step 6: smaller tool list and strict arguments

- `SYNAPTREE_TOOLS=core|all`, read in `src/config.js`; any other value stops startup. It limits the MCP tool list
  only; the HTTP API keeps every tool.
- `core`: `locate`, `check_changes`, `search_graph`, `search_code`, `trace_path`, `get_architecture`,
  `index_repository`, `validate_path`, `get_repo_contracts`. It is for finding and checking. Clearing guardrail
  findings and finishing a task (`upsert_manifest`, `finish_project` and the rest) need `all`.
- `all` costs more per session than today, because two tools are added.
- MCP calls reject unknown arguments (`z.strictObject` at registration). The HTTP API stays lenient.
- Tool descriptions say: use `locate` first, and `check_changes` after editing.

Files: `src/mcp.js`, `src/config.js`, `src/tools.js` (descriptions), `tests/unit/tool-profile.test.js`.
Acceptance: `npm test`, with tests that `core` definitions are under 1,700 estimated tokens and that
`search_graph` called with `name_pattern` returns an error naming that argument. Must not change: `runTool`, HTTP
routes. Tool-call limit: 25.

## 6. Risks

- Steps 3 to 5 read every file on each search call to refresh, and relink the whole project after any change,
  including each single-file push. This costs server time, not model tokens. Step 1 records the time; measure again
  after step 3 and add change batching only if it is too slow.
- Without Semgrep on the server, rule findings are missing and `check_changes` says so.
- Links are matched by name. Dynamic calls are not found.

## 7. Decisions for approval

| # | Decision | Proposed | Alternative |
| --- | --- | --- | --- |
| A | `synaptree_record_decision` writing into the repository | keep as the one stated exception | move the files to the server's data store, or disable the tool |
| B | Default tool profile (step 6) | `all`: current setups keep working | `core`: saves at least 5,700 tokens per session, drops the task workflow tools |
| C | `check_changes` with no baseline (step 5) | compare with `HEAD` and warn that finish will block | return an error |
| D | Push-only projects (step 3) | support them with stored `refs` | drop support and re-read files from disk, which is simpler |

Approving the document also accepts: dropping the old Phase 4, rejecting unknown MCP arguments (step 6) and counting
`locate` as a path-guard lookup (step 4).
