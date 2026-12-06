# EGM brainstorm input for Synaptree graph parity

Revised 2026-11-29. The measurements below come from the 2026-11-28 check of `main` at the Phase 4 merge and image `sha-5250f98`.

This revised input replaces the scope proposed in the earlier concepts brief and design draft where they differ. The feature list is open for EGM review. The test results establish the baseline.

## 1. Goal and decision rule

Owner's goal: synaptree is an MCP server. It reads the codebase, reports findings, and helps the calling model find details at the lowest token cost. The model acts on the replies, so synaptree must offer the calls and functions the model needs to act.

Judge every proposal on:

1. Does it reduce the tokens the model needs to find or verify something?
2. Is the reply trustworthy enough to act on without re-reading code?
3. What does it add to tool schemas, reply size, dependencies, image size and CPU time?
4. For human-facing features, which navigation or review task becomes easier, and how will we verify that?

Owner's priorities:

| Item | Priority |
| --- | --- |
| `[[wikilinks]]` and backlinks between notes | Must have |
| Neo4j-backed notes with MCP calls to manage them | Must have |
| Whole-vault visual graph of repository and Synaptree-authored notes, switchable with the existing Trace view | Must have |
| Markdown editor and vault | Not required (out of scope) |
| All other points | To be decided in the brainstorm |

## 2. Summary

| # | Point | Today | Suggested direction | Model needed | Token effect |
| --- | --- | --- | --- | --- | --- |
| 0 | Local tree-sitter code graph and language coverage | 29 registered file types with mixed extraction methods | Inventory actual programming-language coverage and assess the roughly 40-language target | No | Depends on extraction quality |
| P0 | Linker precision (found during testing) | Some `CALLS` edges are false | Fix first | No | Less noise, fewer re-reads |
| 1 | `ask_flow` on a small CPU model | Configurable already | Keep optional; fix defaults | Optional | Saves cloud tokens only if answers are right |
| 2 | Path between two symbols | Works through `query_graph` | Add `target` to `trace_path` | No | One call replaces several |
| 3 | God nodes | Missing | Add to `get_architecture` after P0 | No | Small reply, replaces exploration |
| 4 | Extracted or inferred tag | `ambiguous` flag only | Derive from linker rules | No | A few tokens per edge, only when uncertain |
| 5 | Docs, PDFs, images, audio, video | Markdown headings, config keys | Markdown body and PDF text first | Only for media | Depends on reply caps |
| 6 | Rationale comments and ADRs | Partial | Put both in the code graph | No | One line in `locate` can answer "why" |
| 7 | HTML export | None | Self-contained file over HTTP or CLI | No | None if never returned in a tool reply |
| 8 | PR triage and impact | Local diff only | Add `head` to `check_changes` | No | Impact without reading the diff |
| 9 | Wikilinks and backlinks | None | New link edge from Markdown | No | Finds related notes without search |
| 9A | Neo4j-backed notes and MCP calls | Decision notes and ADRs have separate existing workflows | Store Synaptree-authored notes in Neo4j and expose a compact note API | No | Search returns excerpts and full text is fetched by ID |
| 10 | Whole-vault visual graph with Trace / Graph switch | Table and call-flow only | Browse the indexed note graph from a bounded overview and drill down | No | Keep bulk graph data in the UI API |

## 3. Baseline: local code graph

- `src/langs.js` registers 29 file types, including data and markup formats. Some use pattern extraction. Treat Graphify’s roughly 40 languages as a comparison point and inventory Synaptree’s programming languages, tree-sitter grammars, and feature coverage separately.
- `locate`, `search_graph`, `trace_path`, and `query_graph` work without a model. `ask_flow` needs a configured LLM.
- Compare language breadth with extraction depth. For each candidate language, check a small fixture for symbols, imports, receiver calls and source locations. Record grammar and packaging cost. Decide whether to target roughly 40 languages or prioritize the languages used in the owner’s repositories.
- 55 tools exist; `SYNAPTREE_TOOLS=core` exposes 9. Every new tool or parameter adds schema text to each session, so prefer extending an existing tool.

## 4. Test setup and results

Throwaway `neo4j:5-community` plus image `sha-5250f98` on its own network, indexing the app's own `/app/src` (42 files, 1,368 links). Containers and network were removed afterwards. The project database was not used.

| Edge type | Count | Flagged ambiguous |
| --- | --- | --- |
| `CALLS` | 739 | 0 |
| `CALL_REFERENCE` | 334 | 0 |
| `USAGE` | 203 | 203 |
| `IMPORTS` | 92 | 0 |

Query times were 40 to 280 ms. This is a small repository; large-repository cost is untested.

## P0. Linker precision (prerequisite, not in the original list)

**Evidence.** The linker matches calls by simple name (`src/linker.js:95-120`).

- `Llm.test` shows 17 cross-file `CALLS` callers. A search of `src/*.js` finds one real `llm.test()` call (`src/server.js:113`). The rest are very likely `regex.test()`.
- Top fan-in over unflagged edges: `linkRefs.push` 85 (84 are `CALL_REFERENCE`, apparently array `.push()`), `guardrails.has` 65 (57 `CALL_REFERENCE`), `Store.set` 39 (all `CALL_REFERENCE`).
- Likely cause of the false `CALLS`: `splitCallee` empties any receiver with other characters (regex literal, call chain) at `src/extract.js:46`, so the linker treats it as a bare call.

**Effect.** `trace_path` and `locate` can list callers that do not exist. The model then has to read code to check, which works against the goal.

**Options.**

- A. Keep a per-language list of built-in method names (`test`, `push`, `has`, `set`, `get`) and do not link them when the receiver is unknown. Cheap; can drop a real edge.
- B. Distinguish "no receiver" from "receiver not understood" in the extractor and never emit `CALLS` for the second. Small change; needs `REFS_VERSION` bump.
- C. Resolve receivers through imports and local types. Most accurate; large work per language.

Suggested: B, then A for what remains.

## 1. Replace the `ask_flow` model with a small CPU model

**Today.** Provider defaults to `local`, OpenAI-compatible, `http://localhost:11434/v1`, model `llama3.2:3b-16k` (`src/llm.js`). Any local model can be set with `set_llm_settings`. No code change is required to use a smaller one.

**Problems found.**

- The default model is not installed on this machine (`llama3.2:3b-64k` is). The host server still reports `local_ready: true`.
- `docker-compose.yml` sets no model URL. Inside a container, `localhost` is the container itself, so the default would not reach Ollama on the host. The container's saved settings were not checked.
- `timeout_s` is 120.

**Measurement.** Ryzen 7 7840HS, 31 GB RAM, GPU disabled (`num_gpu: 0`, 0 VRAM confirmed). About 2,000 prompt tokens (`src/linker.js`), two questions, one run each.

| Model | Size on disk | First answer incl. load | Prompt tok/s | Output tok/s | Answers right (of 2) |
| --- | --- | --- | --- | --- | --- |
| `llama3.2:1b` | 1.3 GB | 25 s | 116 | 24 | 0 |
| `qwen2.5:1.5b` | 986 MB | 15 s | 186 | 27 | 1 |
| `ts-granite4-micro-65536` (3.4B) | 2.1 GB | 36 s | 69 | 13 | 2 |
| `prism-bonsai-4b-q1` | 572 MB | 73 s | 29 | 13 | 0 (second partly right) |

Two questions show direction only, not a quality score. `docs/BENCHMARK.md` reports that models under 3B were not enough for review and summaries (`llama3.2:1b` 21/36, `llama3.2:3b-16k` 28/36).

**Limit.** `ask_flow` can send the start symbol plus up to 30 neighbours of up to 80 lines. At 20,000 prompt tokens and 69 tok/s, reading alone is about 290 s, past the 120 s timeout (extrapolated, not run).

**Options.**

- A. Keep `ask_flow` optional. Default to an installed 3B-class model, check that the model exists in `local_ready`, set the container URL, cap context for CPU.
- B. Bundle a small model in the image. Adds gigabytes; not advised.
- C. Leave `ask_flow` out of the core profile (it already is) and let the calling model read compact `trace_path` output.

Suggested: A plus C.

## 2. Path between two symbols

**Today.** `trace_path` takes one symbol (`src/tools.js:331`).

**Tested.** Cypher `shortestPath` and `allShortestPaths` pass `query_graph` and work on Neo4j 5 community.

| Case | Result |
| --- | --- |
| Directed, 3 hops | Correct path, all `CALLS`, 100 to 180 ms |
| Reverse direction | 0 rows |
| Undirected, any edge | Path through two ambiguous `USAGE` edges (misleading) |
| Same start and end | HTTP 500 with a long Neo4j message |
| Unknown symbol | 0 rows, same as "no path" |

**Gap.** The model must know the Cypher, put symbol names into the query text (only `$user_id` and `$repo_name` are passed), and interpret errors.

**Verification for a direct tool.** Re-run the five cases above after the linker fix. Add duplicate symbol names, two equally short routes, and a path that exceeds the depth cap. Check whether guided use of `trace_path` reduces total tokens and calls compared with the tested Cypher workflow.

**Options.**

- A. Add `target` to `trace_path`: directed by default, ambiguous edges excluded unless asked, depth limit, clear replies for "unknown symbol", "same symbol" and "no path". Compact output, one line per hop with file and line.
- B. New `find_path` tool. Clearer, but another schema in every session.
- C. Document the query only. No code; unreliable use.

Suggested: A.

## 3. God nodes

**Correction.** `get_architecture` returns label counts, edge counts and languages only (`src/tools.js:349-356`). Its description says "top folders", and `README.md:67` and `:185` promise layers, entrypoints and hotspots. The UI reads `hotspots` (`ui/src/tabs.jsx:56`) and the live server never sends it. An earlier comparison answer that said hotspots are reported was wrong.

**Tested.** Fan-in and fan-out queries run in about 50 ms. Fan-out looked plausible (`buildTools` 95). Fan-in is distorted by P0. Neo4j Graph Data Science is not installed (`gds.version` unknown).

**What "fully" could mean.**

1. Top-N fan-in and fan-out in `get_architecture`, `CALLS` only, tests excluded, file and line included.
2. Aggregation to file or folder level.
3. Centrality (PageRank, betweenness) and communities: needs the GDS plugin (a download; check its licence and limits) or an in-process library.

Suggested: 1 and 2 after P0. Decide 3 only if a real question needs it. Also fix the README or deliver what it promises.

## 4. Edges tagged extracted or inferred

**Answer to "smaller model on CPU?": no model is needed.** The linker already knows how it resolved each edge.

| Proposed tag | Rule in `src/linker.js` |
| --- | --- |
| `extracted` | Structure edges and resolved relative imports |
| `resolved` | Single candidate, same file or matching receiver |
| `inferred` | `CALL_REFERENCE`, single candidate in another file with no import link |
| `ambiguous` | Several candidates (up to 3 `USAGE` edges) |

`ambiguous` is already stored (`src/db.js:83`), exported, and shown as `?` in compact output (`src/compact.js:135`). A tag must not overstate certainty: today a false `regex.test()` edge would be tagged as a call.

A CPU model could re-check uncertain edges. This repository has 203 ambiguous edges in 42 files; at a few seconds each that is many minutes per full index (estimate), with the accuracy shown in point 1. Not advised.

**Brainstorm decision.** Compare deterministic tags with an optional CPU model that reviews only unresolved cases. Evaluate both against manually labeled edges for precision, recall, and reproducibility. Record added index time and token cost. Consider a model only if it produces a measured benefit on those cases. Decide whether compact replies should display only uncertainty markers.

## 5. Docs, PDFs, images, audio and video

**Today.** `extractMarkdown` emits one `Resource` per heading and no references (`src/extract.js:299-323`). Config files emit one `Resource` per key. Decision notes are chunked and embedded (`src/memory.js`).

| Tier | Content | Needs | CPU cost | Suggestion |
| --- | --- | --- | --- | --- |
| A | Markdown body, links, code mentions | No new dependency | Low | Do first, with point 9 |
| B | PDF text layer | One parser dependency | Low to medium | Do if the repositories hold PDFs |
| C | Images, scanned pages | OCR or vision model | High | Defer |
| D | Audio, video | Speech-to-text model | High | Defer |

For C and D, an alternative that fits the goal: the calling model reads the file once and saves a note with `synaptree_record_decision`, linked to symbols. Later sessions search the note instead of the media.

**Rule for the brainstorm.** Search replies must return location and a short excerpt, never whole documents.

## 6. Rationale comments and ADRs linked to code

**Today.**

- Leading comments become the symbol docstring (`src/extract.js:55-71`, clipped).
- Comments inside a body (`NOTE:`, `WHY:`, `HACK:`) are not captured separately.
- `manage_adr` keeps ADRs in the synaptree JSON store, outside the graph (`src/tools.js:387`). They link to no symbol.
- Decision notes link to named symbols through the second graph (`ASTNode`), built by `synaptree_map_codebase` for JavaScript and TypeScript only. Unmatched names return as `unresolved`.

**Proposal.**

1. Extract tagged comments and attach them to the enclosing symbol.
2. Index ADR files and stored ADRs as graph nodes with edges to the symbols they name.
3. Detect citations such as `ADR-012` in comments and link them.
4. Link decision notes to `CodeNode` symbols, so every indexed language works.
5. `locate` shows one line per linked item; full text on request.
6. `check_changes` reports a linked ADR or note when its symbol changes, and a citation of a missing ADR.

**Questions.** One source of truth for ADRs: files in the repo or the store? New `Rationale` label and edge type (the lists in `src/constants.js` are closed sets), or reuse `Resource` and `HAS_DOC`? Merge the two graphs, or only bridge them?

## 7. Whole-graph HTML export

**Today.** The baseline includes JSON graph export and import. The tested `export_graph` returns the whole graph as JSON inside the tool reply (`src/tools.js:526`), which can be very large for the model. Traces export to SVG, PNG, CSV and Mermaid in the UI.

**Proposal.** One self-contained HTML file (data and viewer inline), served by the HTTP API and the UI, or written by the CLI. Reuse the viewer from point 10.

Constraints:

- Never return the HTML in an MCP reply.
- The Docker workspace is mounted read-only, so offer a download.
- Escape all repository content; file names and comments must not run as script.
- No external CDN, so it opens offline.
- Source code excluded unless asked; exports may be shared.

A wiki or report was not requested beyond HTML.

## 8. PR triage and impact

**Today.** `check_changes` compares the files on disk with a base: gate findings, removed symbols still referenced, callers of changed symbols (`src/check-changes.js`). `detect_changes` lists changed files against the index. Neither reads GitHub, and neither can assess a branch that is not checked out.

**Levels.**

1. Add `head` to `check_changes` and read both sides with `git show`. The graph reflects the checkout, so the reply must say callers may differ on that branch.
2. Impact summary per range: changed symbols, caller count, untested callers, risk order.
3. Overlap between several ranges (same symbols changed), for merge order.
4. Dashboard listing open PRs. Needs GitHub access: a token held by the server, or the model passing PR refs it got from `gh`.

**Brainstorm decision.** Define what full PR triage should cover: single-PR impact, comparison across PRs, and a dashboard if it serves a review workflow. For each result, identify the exact base and head commits and the index used for caller counts. Compare server-side GitHub lookup with caller-supplied refs. Verify against one PR with hand-checked changed symbols and downstream callers.

## 9. Wikilinks and backlinks between notes (must have)

**Today.** No edge comes from any Markdown link. Backlinks exist for code only, as callers.

**Proposal.**

- Parse `[[note]]`, `[[note#heading]]`, `[[note|alias]]` and relative `[text](path.md#heading)` links. Skip code blocks.
- New edge type (for example `LINKS_TO`) from the heading or file that holds the link, recomputed by the linker (`RELINK_TYPES`), with a `REFS_VERSION` bump so existing files are re-read.
- Backlinks: `trace_path` direction `in` on a note or heading; `locate` accepts a note name.
- Links to code symbols (`[[symbol]]` or `[[file.js]]`) join notes to code, which covers part of point 6.
- Broken and ambiguous links become `check_changes` findings.

**Questions.**

- Resolution order for duplicate names: same folder, then unique file name, then report as ambiguous?
- Which folders count as notes: all Markdown, `docs/`, `.synaptree/memory/`?
- Should links in decision notes (`.synaptree/memory`) be included? Check they are indexed by the code graph.

## 9A. Neo4j-backed notes and MCP calls (must have)

**Storage.** Neo4j owns notes created through Synaptree, such as investigation findings and agent decisions. A note has a stable ID, title, Markdown body, project scope, origin, revision, and lifecycle state. Repository documents and Git-reviewed ADRs are indexed from their files and carry source locations. Each note has one authoritative source.

**Relationships.** Index wikilinks and backlinks across both origins within the project. Allow explicit links from authored notes to code symbols. A title match spanning both origins can be ambiguous. Return bounded candidates and allow callers to store a link by stable ID. Preserve stored link intent if a target becomes unavailable, and report the unresolved relationship.

**Proposed MCP calls.** Names and schemas are for EGM review.

| Call | Behavior |
| --- | --- |
| `search_notes` | List or search project notes, with optional filters for origin and lifecycle state. Return IDs, titles, short excerpts, and a cursor. |
| `get_note` | Read a note by stable ID. Request body text or a bounded page of outgoing links, backlinks, and linked symbols. Include source and revision. |
| `save_note` | Create a note or update an existing authored note by ID and expected revision. Accept an idempotency key for creates. Save the body and its resolved relationships together. Return the ID, new revision, and unresolved targets. |
| `set_note_state` | Archive or restore an authored note by ID and expected revision. Decide during design if a separate permanent-delete operation is needed. |

**Effective legacy records.** Include existing decision notes and architecture decision records (ADRs) that document shipped features or decisions still in effect. Inventory their source IDs and evidence of current relevance. Project those records into the note graph from their existing stores for the first release, with stable references and source provenance. Preserve existing read and write behavior and verify that reindexing, upgrades and recovery retain their content and links. Keep unclassified records in the legacy store and review them before making a lifecycle decision. Any later migration requires identity mapping and verified recovery. Compare the proposed schemas against the core profile token budget.

**Indexing and recovery.** Full and incremental code reindexing must preserve authored notes and their revisions. A rebuild may refresh links to indexed files and symbols. Back up authored note content, and define a portable export and restore that round-trips IDs, bodies, and link intent. Define how removed repository files affect links and how archived notes appear in searches and graph views.

**Acceptance evidence.** Create, update, archive, restore, and retrieve a note through MCP. Verify a retried create produces one note and a stale update reports a revision conflict. Verify cross-project lookups and mutations are scoped correctly, repository note edits go through the file workflow, and links between authored notes, repository notes, and code appear in both directions where applicable. Force a repository reindex and verify that authored notes and their link intent survive. Restore exported authored notes and verify stable IDs and relationships.

## 10. Whole-vault visual graph and view switch (must have)

**Today.** The Graph tab is a filterable table of the current trace with a relationships panel (`ui/src/tabs.jsx:136-186`). The Trace tab draws one call flow with `@xyflow/react`. `/graph` returns a trace or up to 100 search results (`src/server.js:44-48`).

**Requirement.** Provide two modes. Trace preserves the current depth-and-relations view. Graph renders the current trace as a node-link network and offers a Whole project scope that includes repository Markdown, Neo4j-authored notes, and effective legacy decisions beyond the active trace. Keep the existing Table view separately. Carry compatible filters and selection across the switch and restore Trace state on return. The reference image illustrates search and filters, a central network, and a selected-item detail panel.

| Renderer | For | Against |
| --- | --- | --- |
| `@xyflow/react` (present) | No new dependency | Needs a layout; may slow with thousands of nodes (untested) |
| Canvas or WebGL library | Handles large graphs | New dependency and second drawing style |

**Options.** Use an overview grouped by folder or file with drill-down, or load a complete note graph for small repositories and switch to a bounded overview at larger sizes. Decide whether code nodes appear through an optional layer. Reuse the existing renderer if measurements support it. The test repository had 563 total graph nodes.

**Acceptance evidence.** From a trace, switch views and navigate to a note outside that trace. Verify that note links and backlinks appear, scope and result caps are visible, and switching back restores Trace depth, direction, filters, and selection. Measure payload size, layout time and interaction latency on representative repositories.

## 11. Suggested order

Each row is its own feature for EGM review.

| Order | Work | Depends on |
| --- | --- | --- |
| 1 | P0 linker precision | None |
| 2 | Wikilinks and backlinks (9, 5A) | None |
| Parallel with 2 | Neo4j-backed notes and MCP calls (9A) | Shared note identity and link resolution contract |
| 3 | Confidence tags (4) | 1 |
| 4 | Path (2) and god nodes (3) | 1 |
| 5 | Whole-vault Graph view and switch (10) | 9 and 9A for live note relationships |
| 6 | HTML export (7) | 5 |
| 7 | Rationale and ADRs (6) | 2 |
| 8 | PR impact (8) | 1 |
| 9 | `ask_flow` defaults (1) | None |
| 10 | PDF and media (5B to 5D) | Real demand |

Wikilink extraction and Graph view design can proceed in parallel. The live vault graph depends on indexed note relationships. Review additional languages by demonstrated repository demand and fixture coverage.

## 12. Open questions for the brainstorm

1. Is P0 accepted as a prerequisite, and what false-edge rate is acceptable?
2. Extend existing tools, or add new ones? What is the schema token budget?
3. How will token savings be measured per feature (`scripts/benchmark-tokens.mjs`)?
4. Which points serve the model, and which serve a human (HTML export, graph view, dashboard)?
5. Which new dependencies are acceptable (layout or graph renderer, PDF parser, graph algorithms)?
6. How large are the target repositories? Reply caps and graph rendering depend on it.
7. Which language and extraction capabilities would make the roughly 40-language comparison meaningful?
8. Which Markdown folders contribute repository notes, and should code nodes appear alongside notes in the overview?
9. What completes the PR triage and hotspot workflows for the people who will use them?
10. Which evidence identifies a still-effective decision or shipped feature, and how will the first release verify continuity for those legacy records?

## 13. Not verified

- Performance on large repositories.
- Graphify claims come from its README and package page, partly summarised: <https://github.com/Graphify-Labs/graphify>, <https://pypi.org/project/graphifyy/>.
- Model results: two questions, one run, one machine.
- Whether other languages show the same false-call pattern as JavaScript.
