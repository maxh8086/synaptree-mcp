# Synaptree graph parity design

**Revision after EGM review** · 2026-11-29

## Overview

Synaptree should return trustworthy call relationships and let users find and follow project notes. The first release fixes the reproduced false call edges and delivers a project-wide note graph with repository Markdown, Neo4j-authored notes, and relevant legacy decisions. A Trace / Graph switch preserves the existing depth-and-relations format and offers a node-link view of the current trace or the whole-project note graph. Directed paths and hotspot rankings follow verification of the call graph.

## The Problem

The linker can mistake a call on an unrecognized receiver for a bare call. The brainstorm observed 17 cross-file caller edges to `Llm.test` and verified one real call. The remaining sites need manual labels for the regression set. Markdown links also lack indexed relationships, while the current Graph tab shows a table of the active trace. Authored notes and decisions need stable identifiers and a lifecycle that survives repository indexing.

## Goals

1. Remove the reproduced false `Llm.test` callers while preserving the verified call and representative valid calls. Use one versioned trusted edge rule for follow-up paths and hotspots.
2. Find and navigate repository, authored, and still-effective legacy notes through one project-scoped note graph. Surface unresolved and ambiguous targets with source context.
3. Let MCP callers create, retrieve, update, archive, and restore authored notes. Preserve their bodies, revisions, link intent, and archive state through restart, reindex, and backup recovery.
4. Switch between the existing Trace format and an interactive Graph. Reach every eligible note in the whole-project Graph scope, including isolated notes and notes outside the trace, while keeping query and layout work bounded.

## Non-goals

Markdown editing, vault administration, permanent deletion, full note revision history, and bulk legacy migration are outside the first release. The coverage matrix records the follow-up work and evidence for the remaining product proposals.

## Critical user journeys

- An agent saves a design summary, receives a stable ID, and reads it after a restart and an interrupted repository rebuild. If it retries a create, it gets the same ID. If another caller has edited the note, the agent receives a revision conflict and can fetch the current version.
- A maintainer sets a symbol, direction, and depth in Trace, switches to Graph to view those same relationships as nodes and edges, changes Graph scope to the whole project to reach an out-of-trace note, then returns to the original Trace state.
- A reviewer searches for the rationale behind a shipped feature, opens an effective legacy decision, and can identify its original record and any known source links after upgrading Synaptree.

## Technical Plan

### Call-edge evidence and upgrade behavior

The Phase 4 sample contained 17 cross-file `CALLS` edges to `Llm.test`; one real call was verified. Label the other sites from source before using them as acceptance data. Retain the verified call and require zero false trusted calls in the labeled regression set without losing its verified true calls.

Bump the serialized reference format from v1 to v2. Extractor records carry receiver state `absent`, `parsed`, or `opaque`, and parsed receiver segments where available. The linker emits trusted `CALLS` for a unique lexical bare binding, a unique imported binding, or a receiver proven to bind to the owning type. Name-only matches on parsed but unproven receivers are `CALL_REFERENCE` candidates. An opaque receiver never falls back to a bare match. Keep ambiguous candidates visible only as such when tools request them.

For the verified case, follow `new Llm(store)` into the object field `llm` at the composition root in `src/cli.js`. Propagate that field binding through the direct server-factory call to the `ctx` parameter in `src/server.js`; only that proved binding may justify `ctx.llm.test() → Llm.test`. The fixture must exercise the composition-root/import path, a conflicting field assignment, an opaque regex receiver, and the same method name on a different type. If the bounded resolver cannot prove the real call on the repository image, the fixture stays red and the release does not promote guessed edges. No method-name allowlist is part of this release.

Use project-scoped readiness in Neo4j with `rebuild_required`, `building`, `failed`, and `ready` states, a policy version, and a monotonically increasing revision. Support one indexing process per project in the first release. The existing in-process queue serializes its index jobs. Claim a durable writer token before mutation and verify it in each index-write transaction; a stopped worker must be fenced before a replacement can take over. A rebuild starts by publishing `building` and becomes `ready` only after all v2 references are re-extracted and relinked. A failed or interrupted attempt requires a full v2 retry rather than publishing mixed data.

| Index state | Current readers |
| --- | --- |
| v1, before upgrade on the baseline binary | Existing v1 behavior. |
| v1 opened by the new binary, or v2 building/failed | `locate` caller lookups, `trace_path`, current-trace HTTP data, and code-graph queries report structured `index_rebuild_required` or `index_unavailable`. Keep file-only and direct authored-note operations available. Check the code-index revision before and after a graph read and discard results if it changed. |
| v2 ready | Keep existing request and success-response shapes. Default caller and one-symbol trace views show trusted calls and otherwise keep their existing structural relations. Candidate relations require an explicit edge-type request where supported and are labeled as inferred. The default views no longer surface a candidate as a caller. |
| Rollback | Stop the new writer, export authored notes and their request keys, and run the baseline from commit `5250f98a8c5c8da5802e9a661831c9706f3d4be6` in a separate Neo4j database or separate instance. Build a fresh v1 index from the same checkout. Keep the upgraded database intact. Re-upgrade by starting the new binary on that preserved store and rebuilding v2 if required. Verify that intervening authored writes survive on the upgraded store. |

The rollback fixture pairs the recorded baseline with the candidate first-release build and records both image digests. Later directed paths and hotspots read only ready trusted `CALLS`.

### Note ownership and identity

| Origin | Authoritative source and identity |
| --- | --- |
| Repository Markdown, including Git ADRs | Normalized repository-relative path scoped to tenant and project. Proposed first corpus is the tracked root `README.md` and tracked Markdown beneath `docs/`, read from the indexed checkout. Respect repository ignore rules and never follow a path outside the checkout. Record the checkout commit and a digest of included file content to distinguish local edits. |
| Synaptree-authored note | `AuthoredNote` record in Neo4j with a generated stable ID scoped to tenant and project. Code graph clear, import, and reindex operations cannot mutate its label, record, or link intent. |
| Effective legacy decision or ADR | Stable origin and source key scoped to tenant and project. Read-only graph projection from the existing store through the approved manifest below. |

Use stable transport IDs with an origin prefix, for example `repo:docs/deploy.md`, `note:<stable-id>`, and `legacy:adr:<original-id>`. Backlinks traverse the same resolved relationships in reverse. Store each link's source location and its original target intent. A missing or ambiguous target preserves that intent without a resolved edge. A repository rename changes the path ID. Path-based links remain unresolved until their source is edited or a replacement is explicitly provided. Authored rename preserves the authored ID. A Git-reviewed ADR that is also listed as a legacy record uses one repository identity with the legacy key registered as a lookup alias.

| Supported form | First-release resolution |
| --- | --- |
| `[[Deploy]]`, `[[Deploy#Rollback]]`, `[[Deploy\|release guide]]` | Resolve a title or lookup alias. For repository and legacy-file notes try the source directory first, then require a unique project-wide match. Authored and non-file legacy notes begin at project scope. The text after the pipe is a display label and never a lookup alias. |
| `[[repo:docs/deploy.md#rollback]]`, `[[note:<id>]]`, `[[legacy:adr:ADR-007]]` | Resolve an explicit project ID without a name fallback. Authored notes can use these forms to link across origins. |
| `[Rollback](deploy.md#rollback)` | Resolve a relative Markdown note path against the source file's directory. For authored or non-file legacy notes, require an explicit note ID or repository path. External links do not create project relationships. |
| Structured `links` on `save_note` | A pinned note ID or a typed symbol reference using its qualified name and file path. For example, a symbol reference can identify `src/server.js` and its indexed qualified name. A bare wikilink never resolves to code. |

Normalize paths to repository-relative forward slashes and preserve path case. Normalize titles and configured lookup aliases for matching, and return all applicable ambiguity counts with at most five candidate IDs. Normalize heading anchors for every Markdown body with a stable duplicate suffix in document order, such as `rollback` and `rollback-2`. Skip fenced and inline code. Every supported form that resolves to a note or heading produces a backlink, including a link read from an eligible legacy body. Body edits replace parsed intents. Pinned intents change through the explicit structured field.

### Legacy decisions that still apply

The project owner approves and maintains a versioned list of eligible source IDs with the shipped feature or live decision each record supports. Use existing `manage_adr` entries in the project JSON ADR store, Markdown records from `synaptree_record_decision` under `.synaptree/memory/`, and effective project guardrail decisions exposed by `record_decision`. Keep existing stores and write paths authoritative. Record adapter kind, source revision, source ID, and eligibility reason. Unclassified notes stay in the legacy store.

Example for test data: manifest entry `legacy:adr:ADR-007` identifies the live rollback policy and points to the existing ADR record. If the owner confirms that the same decision also lives at `docs/adr/007.md`, the manifest maps that source key to `repo:docs/adr/007.md`. Both IDs read the same note and its backlinks. A different legacy record still has its own ID. Legacy edits, removals, and manifest changes refresh the projection; a removed target leaves existing references unresolved. Recovery instructions identify the original legacy stores and files to back up. Do not move or delete them as part of rollout.

### Note writes and projection consistency

Enforce uniqueness for `(tenant, project, noteId)` and `(tenant, project, requestKey)`. Create stores the note, the normalized request fingerprint, the request key mapping, and the new authored revision in one Neo4j transaction. Same key and payload return the existing note ID, including after restore. Same key with different payload returns a conflict. Updates and archive changes lock the scoped note, check the expected revision, then atomically commit the new revision and link intent. An archived note stays readable by ID. Default discovery and Graph omit it and identify archived link targets when relevant.

Use a single fenced worker per project to publish immutable, derived **note** generations. It captures completed snapshots of three inputs and publishes those snapshots and their version vector together.

| Source | Completed snapshot and invalidation |
| --- | --- |
| Repository notes | Checkout identity and digest from a completed Markdown scan. File edits, renames, deletions, checkout and manual reindex request a scan. An interrupted scan keeps the previous completed snapshot. |
| Authored notes | A transactionally captured authored revision watermark and its stored note revisions. Save, archive, restore, and import queue refresh. |
| Effective legacy records | Approved manifest revision plus per-adapter content digest. Write hooks on supported legacy tools and a bounded rescan on startup and manual refresh discover edits, file removals, and changes outside the tools. |

Once a generation starts, finish that captured vector and publish it if its writer token is still current and it would advance the published sequence. Coalesce subsequent changes into the next run. Newer writes mark the published view pending and never restart the in-progress run indefinitely. Readers can see the published vector and pending status. Publish a complete note-to-note graph independently from code indexing. Code-symbol link resolution is a separate projection keyed to the current ready code index and note generation; until both match, show `pending_code_index` for that link while note browsing remains available. A direct read returns the newest authored body and its committed revision, with older relationship data labeled pending. Keep only immutable input snapshots needed by the published and in-progress generations. This does not expose an authored revision history. A restarted worker discards incomplete staging and resumes from the last published generation and current source snapshots.

### Backup and restore

Add proposed CLI commands `synaptree-mcp notes export --project <project> --output <file>` and `synaptree-mcp notes import --project <project> --input <file>`. Use a versioned JSON file with schema version, project identity, export revision, authored IDs, current bodies and revisions, archive state, typed link intent, plus request keys, payload fingerprints, and result note IDs. Export a coherent snapshot under the same short project write guard as authored mutations. Keep key mappings for the life of the authored record. Preserve the mappings when restoring within the same project. Derived links and search entries are rebuilt.

Validate the entire envelope and its project before writing. Apply the first-release portable restore as one bounded transaction. Enforce the same documented portable size limit on export and import. Larger stores use the separately tested whole-database backup and restore procedure. Identical records and keys are no-ops, and conflicting IDs, revisions or key mappings reject the import with record-scoped errors before any write. Do not overwrite existing content. On interruption, re-run the same import. Queue projection refresh after commit. The verification set exercises restart, concurrent save, full and incremental reindex, interruption and retry, fresh and repeated restore, an old create request replay, pre-existing ID/key conflicts, archive state, and old code-graph import. Compare IDs, bodies, revisions, link intent, state and request-key mappings. Recovery from a lost Neo4j store requires a current backup.

### MCP and Graph read contracts

The following tool names are proposed for the full tool profile. Leave the core profile unchanged until the token measurements justify a change. Use the existing tenant/project resolution and preserve existing tool names and response shapes.

| MCP call | Input and result |
| --- | --- |
| `search_notes` | Project, optional search text, origin and archive filters, limit, and cursor. Return compact ID, title, origin, excerpt, generation, and `next_cursor`. Without a search term list notes in stable order. |
| `get_note` | Project and stable ID, optional body, and a paged relationship selector. Return committed note revision, relationship generation, and freshness. An archived ID remains readable. |
| `save_note` | Create requires a request key, title, and body. Update requires ID and expected revision. Reject mixed create/update inputs. Return committed ID and revision even if link resolution is pending or unresolved. Reject edits to repository and legacy notes with the applicable source workflow. |
| `set_note_state` | Project, authored ID, expected revision, and archive or restore. Report the committed state and current revision on conflict. |

Expose proposed `GET /api/v1/note-graph` for project overview, group expansion, relationship pages, and search. Advertise it through an additive capability on the project response. Keep existing `/graph` and Trace endpoints and schemas. Use stable keyset ordering by group key and note ID for browse. Search uses score then ID within the same index generation. Bind cursors to tenant, project, generation, operation, group, and filter/query digest. On a changed generation return `cursor_expired` and offer a restart under the same filters. A response reports generation, freshness, scope, cap, and cursor. Distinguish empty project, filtered empty, page with more results, source pending, and source unavailable. A pending code-symbol projection does not make a note generation incomplete.

Start whole-project browse with origin-grouped notes and repository folder groups within the repository origin. Maintain origin/group counts in the published generation. Every eligible note—including disconnected notes—must be discoverable by enumerating group and note pages without a query. Search spans all eligible pages of the selected scope and can load the page for the selected note. Represent out-of-page relationships by a bounded detail list with a navigation action rather than expanding unlimited neighbors on the canvas. Mark results and detail panels as filtered or unavailable as applicable.

### Trace and Graph modes

Put a two-mode **Trace / Graph** control in the existing Trace workspace toolbar. Keep the existing navigation entry for the table under **Table**, and route the existing direct `tab=Graph` link to the old table for compatibility. A project Graph link enters the workspace with an explicit mode and scope.

| Mode | Behavior |
| --- | --- |
| Trace | Keep the current depth-lane layout, symbol, direction, depth, relationship and lane controls, node/edge inspector, keyboard actions, and existing exports. |
| Graph / Current trace | Render the same filtered trace IDs in a distinct, non-lane radial network. Use a deterministic layout around the active symbol, with search and filters beside the network and details for the selected node or edge. |
| Graph / Whole project | Browse the combined note graph using the overview, search, and drill-down. Show note origin and relationship type. Open repository notes at their file location and authored or legacy notes in the body viewer. |

Use `ui/src/App.jsx` as the owner of root, direction, depth, loaded rings, relationship and lane filters, cap, and node/edge selection. Both current-trace views consume its filtered trace model, including incremental rings at depths 4–5. Use domain node IDs and an edge key built from endpoint IDs, type and source location or server ID. Canvas layout and pan/zoom are local to each mode. A renderer change never fetches a separate trace. Switching views round-trips the selected node or edge and filters. Explicit re-rooting changes the shared root. Whole-project scope keeps independent filters and selection. Back to Trace restores the prior trace state unless the user explicitly opens a linked code trace. If an item is filtered out, retain its selection ID and show a clear-filter action. Keep the renderer read-only and render note text and excerpts safely.

If the server lacks the new project-note capability, show Graph / Current trace from the existing data, mark Whole project unavailable, and keep Table and exports usable. If a graph page exceeds the render budget or layout fails, show a paged list and selected-item details with a smaller-scope action; all note IDs must remain reachable. Use the supplied reference for the search/network/inspector arrangement and Synaptree’s design for the interface.

### Edge provenance and hotspot follow-up

Keep provenance and trust as separate values. Use `extracted` when the parser directly identifies a structural relationship, such as containment, with its source location. Use `resolved` when a reference is linked to a unique proven binding, `inferred` for a candidate derived from heuristic evidence, and `ambiguous` when several candidates remain. Trust for a call requires the ready v2 `CALLS` policy independently of its provenance label. Candidate results remain clearly identified. A CPU model may be evaluated offline on unresolved examples; it cannot change trust unless a later design approves measured accuracy and indexing cost.

After P0, extend `get_architecture` additively with `hotspots` rows carrying the existing `name`, `file`, and `callers` fields plus stable symbol ID, line, and `callees`. Include bounded top fan-in and fan-out rankings with deterministic tie-breaking over distinct adjacent trusted symbols, selected project, and explicit test-file policy. Repeated call sites count once. Show rankings for a ready index and surface an unavailable state during rebuild. Completion means the server and UI agree, existing counts still work, and both rankings match hand-counted fixtures. Defer file/folder rollups and centrality until distinct user workflows justify them.

## Alternatives Considered

- File-only notes would inherit Git workflows and limit the first release’s ability to write durable records directly through the existing server. Neo4j-authored notes add database backup and recovery work.
- A bulk legacy migration would put more records in the new store immediately and would require ID mapping and a write-safe cutover. Read-only inclusion preserves both current APIs and the original records.
- A flat unbounded graph would simplify browsing on small projects and increase response and layout cost as collections grow. A bounded project overview with drill-down preserves access beyond the first result cap.
- A built-in method-name denylist could reduce some false calls and suppress real methods with the same names. Start with receiver evidence and revisit the heuristic only if labeled errors remain.

## Coverage of the original request

The implementation table below covers the first release. The following rows retain the full feature set and specify what a later design or experiment needs to establish. The path and CPU results refer to the [2026-11-28 experiments](graph-parity-brainstorm.md#4-test-setup-and-results).

| Requested item | Status and planned work |
| --- | --- |
| Local tree-sitter code graph and roughly 40 languages | The baseline has 29 registered file types, including markup and configuration, and uses mixed extractors. Inventory actual programming languages and tree-sitter support. Prioritize gaps by repository demand, then validate symbols, imports, receiver calls, and source locations per added language. Treat roughly 40 as a target to evaluate. |
| Core graph tools and CPU `ask_flow` | Keep `locate`, `search_graph`, `trace_path`, and `query_graph` model-free. `ask_flow` uses a configured LLM. In the two-prompt CPU trial, the tested 3.4B Granite model answered both correctly while the 1B and 1.5B models answered zero and one correctly, respectively. Compare warmed and cold latency, memory, and quality on a larger suite before changing defaults. |
| Path between two symbols | Neo4j 5 Community accepted directed Cypher `shortestPath` and `allShortestPaths` via `query_graph`. The prototype exposed identical-symbol, unknown-symbol, and ambiguous-edge cases. After P0, design an optional `target` for `trace_path` with a depth cap, trusted edges, and explicit outcomes. Verify against the existing Cypher route. |
| Hotspots and high-degree symbols | The tested `get_architecture` returned counts and languages. The UI expects a hotspots field. After P0, make `get_architecture` supply the UI hotspot rows and bounded fan-in/out rankings. Verify distinct caller/callee counts against fixtures. File or folder rollups and centrality are follow-ups. |
| Extracted and inferred edge labels | Start with deterministic evidence from the extractor and linker, using explicit extracted, resolved, inferred, and ambiguous provenance. Evaluate call trust separately. Evaluate a small CPU model as a reviewer of unresolved edges only if it improves precision or recall on labeled examples at acceptable index cost. |
| Markdown, config, PDFs, images, audio, and video | Markdown headings, config keys, and searchable decision notes are the baseline. First release adds Markdown link indexing. Plan full-text excerpts and text-layer PDF extraction next. Evaluate OCR or vision for images and scanned pages. Audio and video transcription is parked until the owner reopens it. Measure source-location fidelity, retrieval value, and CPU cost. |
| Code rationale, ADRs, and decision notes | Preserve still-effective decisions and ADRs in first-release search and the graph. Support explicit authored-note links to code. Plan tagged rationale comment extraction, source anchors, and reliable symbol links for existing decisions and ADRs as follow-up work. Verify rename, unresolved references, and impact lookups. |
| JSON and trace export, whole-graph HTML | Preserve JSON import/export and SVG, PNG, CSV, and Mermaid trace exports. Built (PR #38, #40): a self-contained offline HTML snapshot via `GET /api/v1/export/html` and the `export_html` MCP tool (stats and route only), with scope filters, drill-down, caps of 2,000 nodes, 5,000 edges and 5 MB, safe rendering under a hash-pinned CSP, and the index sha in the file. The viewer was verified in a real browser. A separate wiki is not planned. Keep HTML sharing distinct from durable note backup and restore. |
| PR triage and impact | Extend the existing `check_changes` and `detect_changes` workflows using exact base and head commits and caller-index provenance. The single-PR report is built and verified against hand counts on a live graph (PR #39, #40). PR overlap stage 1 is built as `check_overlap` (2 to 4 local refs, pairwise textual conflicts via merge-tree, stacked detection, shared and sensitive files; no symbol or caller evidence). Symbol overlap is stage 2 and order hints stage 3, only if real use asks. A dashboard stays out of scope. Update 2026-12-02: symbol overlap and stacked order hint built (PR #45); import-based hints deferred. |
| Neo4j-backed note store | First release uses Neo4j for authored note bodies, revision and archive state, and link intent. Use the proposed MCP note calls. Repository Markdown remains readable and indexed from Git. A separate vault folder and in-app Markdown editor remain outside the first release. |
| Wikilinks and backlinks | Required in the first release across repository, authored, and eligible legacy notes. Verify forward and reverse navigation, heading and alias resolution, ambiguous and missing targets, and reindex behavior. |
| Two UI modes and a whole-project note graph | Required in the first release. **Trace** keeps the existing depth-and-relations format. **Graph** shows a node-link rendering of the same bounded trace and lets users switch to the whole-project note graph. Keep the existing Table view available separately. |

## Detailed Implementation Plan

P0 can ship independently. For notes, finish the shared identity contract, then deliver the narrow end-to-end slice before expanding to full coverage. The file names marked **create** are proposed. Keep exact run commands and results in the implementation review as evidence when each task is delivered.

| Task | Files and changes | Pass criteria and evidence |
| --- | --- | --- |
| 1. Receiver evidence and readiness | Modify `src/extract.js`, `src/linker.js`, `src/constants.js`, `src/indexer.js`, `src/db.js`, `src/locate.js`, `src/tools.js`, and `src/server.js`. Extend `tests/unit/linker.test.js`, `tests/unit/indexer.test.js`, `tests/unit/locate.test.js`, `tests/unit/tools.test.js`, and `tests/unit/smoke.test.js`. | On labeled bare, imported, proven receiver, regex and chained calls, retain every fixture true call and emit zero fixture false trusted calls. Log old, interrupted, failed, ready, and rolled-back reader results and baseline/candidate build IDs. |
| 2. Durable storage and resolver | Create `src/notes.js`, `src/note-store.js`, `src/note-projection.js`, `tests/unit/notes.test.js`, and `tests/unit/note-store.test.js`. Modify `src/indexer.js` and `src/watcher.js` to hand completed Markdown inputs to projection refresh. | Test each link form, duplicate headings, path escape, ambiguity, archived links, renamed and reappearing targets, and project isolation. Concurrent same-key creates produce one note. A competing revision update produces one commit and one conflict. |
| 3. Cross-origin end-to-end slice | Modify `src/tools.js`, `src/server.js`, `ui/src/App.jsx`, `ui/src/tabs.jsx`, and `ui/src/styles.css`. Create `ui/src/NoteGraph.jsx`, `ui/src/note-graph-model.js`, `tests/unit/note-graph-ui.test.js`, and `tests/unit/note-graph-api.test.js`. Keep the Trace toolbar, existing export handlers and the Table component. | Save `note:summary-fixture` via MCP. Resolve a link from `repo:docs/release.md` and retrieve the backlink via MCP and the Whole project inspector. Open its linked symbol in Current trace and compare exact visible node and edge IDs with Trace. Exercise direction, depth 4–5 ring loading, node and edge selection, re-rooting, keyboard access, both scope transitions, and an old backend. |
| 4. Legacy continuity and complete browse | Create `src/note-legacy.js` and `tests/unit/note-legacy.test.js`. Extend the project API and graph fixtures. Add refresh signals from `src/memory.js`, `src/tools.js`, and `src/guardrails.js` where those sources are written. | Approve a fixture manifest with an effective legacy ADR, a Git ADR alias, a still-effective guardrail decision, and an unclassified record. Verify mixed-origin changes during refresh and compatibility with legacy calls. Enumerate isolated, high-degree, cross-group, and beyond-cap notes without knowing their titles, and compare discovered IDs with the manifest. Verify cursor expiration and restart across publication. |
| 5. Backup, restore, and upgrade | Create `src/note-backup.js`, `tests/unit/note-backup.test.js`, and `tests/integration/note-graph.test.js`. Modify `src/cli.js`, `src/db.js`, and `README.md` for operations and recovery. | Use isolated Neo4j 5 databases for warm upgrade, interruption/retry, separate-store rollback, and fresh and repeated restore. Check exact authored-state and key-map equality, replay a pre-backup create, and attempt a conflicting import. Verify code graph import and reindex leave the authored records intact. |
| 6. Release verification | Update `README.md` with the tool and UI contracts, legacy continuity, and rollback procedure. Record corpus, approved thresholds, versions, environment, commands, and results with the release review. | Run `npm test`, `npm --prefix ui run build`, and the isolated integration suite. Gate release on all fixture assertions, verified recovery, over-cap reachability, and agreed performance budgets. |

### Verification fixtures and proposed budgets

- Execute the baseline comparison on `sha-5250f98` and the candidate image against the same 42-file corpus. Record tested commit, image digest, database version, and manually labeled sites. The larger mixed-origin fixture must contain more groups and notes than one page, a 150-neighbor note, a disconnected note, and known cross-group relationships.
- Planned targeted commands are `node --test tests/unit/linker.test.js tests/unit/indexer.test.js tests/unit/locate.test.js tests/unit/tools.test.js tests/unit/smoke.test.js`, `node --test tests/unit/notes.test.js tests/unit/note-store.test.js tests/unit/note-graph-api.test.js tests/unit/note-graph-ui.test.js tests/unit/note-legacy.test.js tests/unit/note-backup.test.js`, and `node --test tests/integration/note-graph.test.js` against the disposable database. New test paths are proposed and do not exist yet.
- Draft limits for review are 24 groups per page, 50 notes per group page, 120 rendered relationships per canvas, 25 note or relationship results by default with a maximum of 50, 240 Unicode code points per excerpt, and a 128 KiB graph reply cap. Cap the authored body at 64 KiB and portable imports at 10 MiB for the initial single-transaction format. Oversize imports report a clear error and leave the store unchanged.
- Draft performance targets are p95 local graph queries within 500 ms and layout within one second on the capped fixture. Set the final budgets against the owner-selected representative repositories. Record schema and reply tokens, calls, and source rereads for discovering a note, opening it, and following a backlink. Compare single-symbol code lookup and indexing before and after under concurrent note work. Propose no more than 10% p95 regression for existing code-only lookups on the same environment. The values are design targets awaiting baseline measurements and owner confirmation.

### Owner decisions and evidence still needed

- Confirm the proposed Markdown roots and select the owner who approves and updates the eligible legacy manifest. Use approved sample records when running the integration suite.
- Confirm the trusted-binding release criterion, note API and backup contracts, and performance budgets against measured repositories. Changing follow-up features or defaults requires its own evidence.
- The plan revisions address the findings in the [revised EGM report](graph-parity-review/revised_review_report.md). The plan still needs review before implementation. The current evidence consists of the source inspection and prior path and CPU experiments. The new lifecycle, recovery and UI checks have yet to run.

[Concepts brief](concepts_brief.md) · [Brainstorm evidence](graph-parity-brainstorm.md)
