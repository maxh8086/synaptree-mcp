# Changelog

## Unreleased

### Changed

- The `delete_project` confirmation phrase is now `yes, delete the index` (was `yes, delete my repo`): only the synaptree index is removed, never the repository. Tool text, web UI and docs say the same. Scripts that send the old phrase must be updated. Branch `fix/v1.2.4-delete-index-wording`.

### Fixed

- `fix/v1.2.5-launcher-keeps-stack`: recreating or stopping the server container no longer makes the launcher stop the whole stack; only the last client leaving stops it.
- A build that stopped partway no longer blocks re-indexing. Writers hold a lease renewed every 15s; after 2 minutes of silence the next `index_repository` takes over, and projects already stuck recover on their next `index_repository`. Branch `fix/v1.2.1-stale-writer-token`.

### Added

- `feat/v1.2.2-commit-signing-check`: `check_commit_signing` (read-only) reports whether recent commits are signed and under which committer email (GitHub-made commits kept apart) and returns the gpg/GitHub checks for the agent to run on the user's machine. Guide only; SSH signing is not covered. See the README.

#### Document search and indexing

- `search_documents` can find text recognised from PNG and JPEG files. Off by default (`SYNAPTREE_IMAGE_OCR=1`); English OCR runs on the local CPU and only during an explicit `index_repository`, never on read-tool refreshes. Image hits have no `line` or `page` and carry `ocr: true`. The OCR packages (`tesseract.js` 7.0.0, `tesseract.js-core` 7.0.0, `@tesseract.js-data/eng` 1.0.0) are installed separately, and `WITH_OCR=1` bakes them into the Docker image. Recognised text is stored in the graph and can contain secrets; see the README.
- Semgrep findings now have an opt-in live check (`SYNAPTREE_SEMGREP_CMD` plus `SYNAPTREE_TEST_NEO4J_URI`) that runs `check_changes` with a real Semgrep and no scan stub.
- Full-profile `search_documents` indexes bounded Markdown sections and local PDF text pages with exact Unicode-token search and tenant/project-scoped excerpts. PDF edits are refreshed through `index_repository`; native text extraction uses local parser assets and does not OCR scans by default.
- PDF scan OCR is independently opt-in with `SYNAPTREE_PDF_OCR=1` on explicit `index_repository`. It recognizes English offline and returns the physical page with `ocr: true`. Docker needs a separate `WITH_OCR=1` image build for the OCR packages. See the README for operator setup.
- Local indexing recognizes Zig and Objective-C through the shared Tree-sitter extractor. Dart is indexed through a vendored, pinned ABI 14 grammar (`grammars/tree-sitter-dart.wasm`, MIT, `tree-sitter-dart-orchard@0.7.1`) because the bundled ABI 15 grammar cannot load on the current runtime. See `docs/language-coverage-baseline.md` for the runtime inventory and the Dart gate.

#### Code graph and traces

- `get_architecture` accepts `include_refactor_candidates: true` for up to 10 file and 10 folder candidates, ranked by recent commits and physical lines with distinct caller/callee file counts. A one-time force re-index backfills source-size facts; when history is unavailable, candidates sort by size. History requires an ordinary full local clone and matches current paths, so commits under earlier file names are not counted.
- `ask_flow` now returns a bounded, tenant-scoped `synaptree-flow-evidence/1` package with stored edge direction and provenance, continuous paths, source references, explicit coverage and host-neutral grounding guidance. It does not invoke a model. The Trace inspector renders this evidence. The Chat tab directs users to select an indexed node first.
- `get_architecture` now includes bounded, deterministically ordered fan-in and fan-out hotspots from distinct trusted `CALLS` symbols in a ready index. Test files are excluded, and each row includes its symbol and source location; the Architecture tab displays both rankings.
- Graph edges now persist deterministic `provenance` (`extracted`, `resolved`, `inferred`, or `ambiguous`). Trace API, `trace_path`, and `locate` expose edge evidence separately from call trust; only `CALLS` in a ready index are trusted. Reference policy v3 rebuilds prior links with provenance.
- `trace_path` accepts an optional `target` for bounded directed shortest paths over trusted `CALLS` edges, with explicit outcomes for unknown or ambiguous endpoints, zero-hop identity, disconnected symbols, and routes beyond the hop limit. Existing one-symbol trace responses are unchanged.
- Code graph call precision: v2 stored references distinguish absent, parsed and opaque receivers. Bare calls remain trusted; known receiver calls require binding evidence, unresolved parsed receivers remain labeled `CALL_REFERENCE` candidates, and opaque regex or chained receiver calls are not linked. The verified `ctx.llm.test()` call is trusted only after a bounded `cli.js` boot/object-field/`createApp(ctx)` proof tied to the sibling `llm.js` class.
- Project-scoped index readiness and writer fencing protect v2 rebuilds. Graph readers verify ready policy/revision before and after reads, failed or incomplete builds remain unavailable for retry, and unchanged refreshes keep revisions stable. Imported graphs use an explicit unverified state and imported `CALLS` become inferred `CALL_REFERENCE` edges.

#### Project notes

- Neo4j-authored project notes add `search_notes`, `get_note`, `save_note`, and `set_note_state` without changing the core tool profile. Stable scoped IDs, request-key replay, compare-and-set revisions, archive/restore, typed link intent, atomic JSON backup/restore, and explicit read-only legacy eligibility are included.
- Note reads now include an on-demand read-only projection of tracked `README.md` and Markdown under `docs/`, with stable path IDs, wikilink and relative-link resolution, duplicate heading anchors, generation-bound cursors, bounded outgoing/backlink pages, canonical Git ADR aliases, and explicit unresolved, ambiguous, archived, and code-index pending symbol states. Incomplete source scans remain visible in read freshness.
- Authored-note symbol links now resolve by exact path and qualified name in a ready, fresh code index, with bounded canonical source metadata and code-revision-bound outgoing cursors. `locate` returns bounded reverse links from active authored-note metadata, with capped scans and explicit partial coverage; note bodies and legacy ADRs are not scanned.

#### UI and HTML export

- The UI now has Trace and Graph modes in the same workspace, with a deterministic network view for the current filtered trace and whole-project note browsing through bounded, generation-bound API pages. The prior Graph table is labeled Table and remains available through its old `tab=Graph` URL.
- `GET /api/v1/export/html` and the UI "Export project HTML" button save a whole-project, read-only, offline HTML snapshot of the code graph with `folder`, `file`, `language` and `edge_types` filters. It is capped at 2,000 nodes, 5,000 edges and 5 MB (HTTP 413 beyond that), exposes only file paths and symbol names, and cannot be imported. The MCP tool `export_html` returns stats and a route only.

#### Change and overlap checks

- `check_changes` lists active authored notes linked to symbols that were changed or removed, in a separate `linked_notes` section (compact and JSON). Existing findings and `clean` are unaffected. Symbols sharing a name in one file are not matched, and gaps are reported as `incomplete` or `unavailable`.
- `check_changes` accepts an optional `head` (must be the checked-out commit) and reports the compared base, head and index SHAs, a dirty-tree flag, a per-site caller trust and provenance, and a `summary` for PR review. A stale index forces `clean` to false.
- `check_overlap` (read-only) reports, for 2 to 4 local refs in one checkout, each pair's merge base, stacking, textual conflicts from `git merge-tree` (high risk), shared files and shared sensitive paths (medium), with `unknown` whenever a check did not run or a file was skipped. Evidence is textual and file-level only; it never reports a pair as safe. Writes go to a temp object directory that is removed afterwards.
- `check_overlap` lists renames per ref as notes (`# <ref>: renamed <old> -> <new>`, at most 5 then a count). The comparison still treats a rename as delete plus add, so shared files do not follow renames. A failed rename check adds a `renames not detected` note and does not change risk.
- `check_overlap` compares symbols (functions, methods, classes) in shared files of JavaScript, TypeScript, TSX, Python and Dart. A symbol that both sides changed since the merge base is `symbol_both_changed` (medium risk) and is listed in `shared_symbols` (capped at 100 per pair). Decorators, annotations and leading comments belong to the symbol below them, and code outside symbols is not compared. Allowlisted files that cannot be read or parsed, or are over 1 MB or past the deadline, make the pair `unknown` and are listed in `symbols_not_compared`. A stacked pair gets an `order_hint` from git ancestry; other pairs report `order_hint_status` `no_evidence`. Renamed or moved symbols are not matched.
- `check_overlap` adds import-based order hints for JavaScript and TypeScript. When one ref adds an export and the other newly imports or re-exports it by name through a relative path that `resolveSpec` resolves, the exporting ref goes first (`order_hint` reason `imports_added_export`, status `from_import`, with evidence). A removed export that the other ref newly imports is an `imports_removed_symbol` WARNING (medium risk), with no order. A cycle gives status `cycle`; an import that uses an export the other ref removed gives `removed_import` (precedence: cycle, removed_import, incomplete, from_import, no_evidence); an unreadable or unparsable changed file, a skipped file or the deadline gives `incomplete`. Neither `cycle`, `removed_import` nor `incomplete` gives a hint. An unfinished import check makes the pair `unknown` (reason `imports_not_checked`, ranked with `symbols_not_compared`). `export *`, default and namespace imports, `require`, dynamic import and bare specifiers are not evidence. A `.js` specifier reaches a `.ts` file only as `resolveSpec` does. Corrections before release: an import that resolves to a different existing file in the other ref, or that the base already resolved to a file exporting the name, is not evidence; export forms the extractor does not record (destructuring, spread, method or computed keys in `module.exports`, `module.exports = require()` or a factory, `export =`) make the module opaque, so it gives no claim; exports inside a TypeScript namespace or `declare module` and a local variable named `exports` are not module exports; the import pass reads one `git ls-tree -r -l -z` per commit and at most one `git cat-file blob` per changed file, reading importers first and export targets only when an import reaches them.
- `check_overlap` names why a shared file was not symbol-compared: `submodule` for a gitlink (mode 160000) on either ref or the merge base, and `binary` for a file git reports as binary (`git diff --numstat` shows `-`), whatever its extension. Neither changes risk. Symlinks keep `not_regular` and other unsupported text files keep `unsupported_language`; a failed classification gives `read_failed` only for supported extensions.
- `check_overlap` caps `imports_removed_symbols` and each `order_hint.evidence` at 100 per pair, with `imports_removed_symbols_truncated` and `order_hint.evidence_truncated` set when cut; level, risk and status still count every removal. The symbol and import passes now share one commit listing and at most one blob read per file, so git runs fewer calls with the same reasons.
- `node scripts/perf-budgets.mjs <path>` times file discovery, extraction and JavaScript/TypeScript linking without a database, and reports peak memory. Graph writes, queries and search are not measured.

#### Tool profile and guardrail checks

- Ignored local agent instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`) in `.gitignore` and untracked `CLAUDE.md`.
- Added `skills/synaptree/SKILL.md` and Antigravity hook payload support in `scripts/guard-hook.mjs` (`hookEventName`, `toolCall`, `write_file`/`edit_file`, JSON `allow`/`deny` stdout) so the Synaptree plugin works natively in Antigravity as well as Claude Code.
- `SYNAPTREE_TOOLS=core|all` (default `all`) limits the MCP tool list to the finding and checking tools. Any other value stops startup. MCP calls now reject unknown arguments; the HTTP API is unchanged.
- `locate` returns a symbol's code and direct callers in one lookup.
- `check_changes` lists findings for the changes since a base: completion gate reasons and findings, removed symbols still referenced, and callers of changed symbols. Read-only.
- Repository guardrails: path validation, pinned repository manifests, a Claude Code hook, and an audited completion gate with Semgrep 1.187.0 and duplicate-body checks.

#### Graph storage and semantic memory

- GraphRAG schema on Neo4j 5.26 Community: `ASTNode` and `SemanticNode` labels with composite keys, and the 384-dimension cosine vector index `semantic_memory_index`. Embeddings are stored as `LIST<FLOAT>`. `npm run graph:setup` applies the schema.
- Local CPU embeddings with `@huggingface/transformers` (`Xenova/bge-small-en-v1.5`, quantised by default). The model is downloaded from huggingface.co on first use and cached under `<data dir>/models`.
- JavaScript and TypeScript AST graph built with Babel, with `IMPORTS`, `EXPORTS`, `IMPLEMENTS` and `CALLS` edges: new tool `synaptree_map_codebase`, a file watcher that keeps it current, and `npm run graph:ingest`.
- Semantic memory: new tools `synaptree_record_decision` (writes Markdown to `.synaptree/memory/` and indexes it) and `synaptree_search_memory` (vector similarity plus code relationships), a header-preserving Markdown chunker and a memory-folder watcher.
- New variables `SYNAPTREE_AST_WATCH`, `SYNAPTREE_MODEL_DIR` and `SYNAPTREE_EMBED_DTYPE`.
- Optional `docker-compose.memory.yml`, a writable `.synaptree/memory/` mount for one project, and a `.dockerignore`.

#### Agent guardrails and export

- Guardrails for agents: new tools `record_decision`, `set_phase`, `create_doc`, `link_doc`, `manage_ledger`, `complete_doc` and `guardrail_status`. Project-scoped MCP responses get a one-line status line (HUD) once the project has guardrail state. Per-project state is kept in the synaptree store, not in the repository.
- Guardrails: new tools `get_scoped_node`, `claim_task` and `finish_project`, and a new terminal `complete` phase, reachable only from `implementation`.
- Guardrails: decision scope (`doc` or `project`), `applies_to` on `record_decision`, and `decisions` on `create_doc` and `link_doc`, with an orphan gate (`orphan_decisions`, `unmanifested_docs`). Legacy decisions without a scope count as project-scoped.
- Guardrails: task claim leases (default 900 s) with `agent_id`, a `force` override with `reason` on `manage_ledger`, and marker aliases `[ ]`, `[/]`, `[x]` for ledger status.
- New deferred MCP tool `export_html` (not in the `core` profile) takes the export route's filters and returns `filename`, `stats`, `index`, the download `route` and a note, never the HTML. The HTML data block and viewer banner now carry the index identity (`index.sha`, `indexed_at`).

### Changed

- The Docker image is based on `node:22-bookworm-slim` instead of Alpine, installs no CUDA files, and is larger (about 980 MB instead of 450 MB).
- The store is now safe across processes: writes take a lock file and reload the store under it.
- The store constructor and reads fail with 503 `store_unreadable` on a corrupt `store.json` instead of silently starting empty.
- `gate_blocked` blockers have four keys: `pending_decisions`, `unlinked_docs`, `orphan_decisions` and `unmanifested_docs`.
- `link_doc` `parent` is optional. At least one of `parent`, `decisions` or `remove_decisions` is required.
- In `implementation`, setting a task `IN_PROGRESS` through `manage_ledger` requires `agent_id`.
- `index_repository` no longer stops at a file it cannot read: the other files are indexed and the reply carries `not_removed`.
- The first refresh after an upgrade re-indexes every file once and rebuilds data tied to the replaced nodes. Push-only files keep their old outgoing links until you push them again.
- That rebuild removes links added with `ingest_traces` before the upgrade. Send those traces again.
- `export_graph` edges now include `lines` and `observed`. In index replies, `links` counts all static links in the project.
- Graph search, traces and snippets refresh the index before reading. Snippets prefer the file on disk.

### Fixed
- The documented OCR install command installed nothing because the packages were declared as optional peer dependencies; the declarations are removed.
- `get_architecture` and the HTML graph export failed on a real Neo4j with `is not a valid value` because their row limits were sent as floating-point numbers. Both now pass integers to `LIMIT`.
- `check_overlap` legacy `merge-tree` (git before 2.38) now reports a modify/delete conflict when the surviving side differs from the base. A clean delete is still not reported, and the pair stays `unknown`.
- Scan findings take the rule id from the last `synaptree-` path segment of the Semgrep check id, so a repository folder named `synaptree-*` no longer replaces the rule id.

- A folder that cannot be read, or an empty mounted root, no longer purges its files from the index. After any read error, or when no files are found while the index has some, nothing is deleted and the `index_repository` reply says why in `not_removed`.
- Files ignored by git (for example under `data/`) are no longer indexed or picked up by the file watchers, when git is available and the folder is a checkout. Re-index to purge ones indexed earlier. Files pushed by the sync client are not filtered.
- `search_code` could return lines from gitignored files through its JavaScript fallback. The fallback now skips them.
- The "tokens saved" estimate was heavily overstated. It no longer counts `get_architecture`, credits at most 5 files per call and 2,000 tokens per file, counts each file once per day, and subtracts all reply text actually sent. Totals recorded by the old method are no longer shown.
- The Synaptree plugin declares its MCP server in `.claude-plugin/plugin.json` (version 1.0.1) and `.mcp.json` is removed, so opening this repository no longer adds a project server that fails to start on the unfilled `${CLAUDE_PLUGIN_ROOT}`.
- Local embeddings failed to load in the Alpine image (`ld-linux-x86-64.so.2` not found).
- The store now saves via a temp file and rename, so a crash cannot truncate `store.json`.
- The plugin launcher looks up the synaptree container by its compose service label (`docker compose ps -q synaptree`) instead of a fixed name. A stale hash-prefixed container no longer breaks the bridge. `SYNAPTREE_CONTAINER` still overrides the lookup.
- The default data directory is anchored to the repository root, not the process working directory. A server launched from `C:\Windows\System32` no longer fails with `EPERM` creating its store. `SYNAPTREE_DATA_DIR` still overrides it.
- Incremental indexing rebuilds cross-file links, recovers interrupted relinks and preserves observed calls between surviving nodes.
- Docker Compose gives the Neo4j container the fixed name `synaptree-neo4j-1`, so it no longer keeps a hash prefix after an interrupted recreate. Run `docker compose up -d neo4j` to apply it; the data volume is kept.
