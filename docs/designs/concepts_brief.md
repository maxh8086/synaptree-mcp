# Graph parity concepts brief

Source: [Revised brainstorm input](graph-parity-brainstorm.md)  
Date: 2026-11-29  
Status: Proposed scope for owner review. This brief supersedes the earlier scope in [the design draft](design_draft.md).

## Overview

Synaptree needs trustworthy code relationships and a way to find and follow project notes. The note graph includes repository Markdown, notes authored through Synaptree, and existing decision notes or architecture decision records (ADRs) that document shipped features or decisions still in effect. It supports wikilinks, backlinks, and browsing the whole project note graph through the Graph tab. The calling model should get compact results with enough source information to verify or act on them.

## Recommended first scope

| Work | Acceptance evidence |
| --- | --- |
| Correct linker precision (P0) | Preserve the distinction between a bare call and an unrecognized receiver. Remove the reproduced false `Llm.test` callers, retain the verified real call and representative legitimate calls, and keep unresolved references outside trusted results. Verify fresh indexing, an upgrade from the old index, recovery after interruption, and downgrade to a compatible index. Define one versioned rule for trusted calls and use it for both paths and hotspots. |
| Shared note identities, wikilinks and backlinks (9) | Define shared project-scoped identity and resolution rules before implementing either note origin. Resolve explicit targets before name-based lookup, surface ambiguity across origins, and preserve the source location and unresolved link intent. Define how edits reconcile parsed wikilinks with explicit links pinned by ID. Verify aliases, headings, ignored code examples, cross-origin links in both directions, renames, removal and reappearance of targets, and fresh versus incremental indexing. |
| Durable authored notes and MCP calls (9A) | Save Synaptree-authored notes in Neo4j and index repository notes from Git. Restart on the same persistent store and run full, incremental, and interrupted reindexing. Verify authored IDs, bodies, revisions, archive state, and stored link intent survive. Test a note save during a rebuild and confirm each project is isolated. Export and restore authored records with the same IDs and link intent, and establish how restore handles conflicts. Test restoring to a fresh database and repeating the same import. |
| Whole-project note graph with Trace / Graph switch (10) | Keep Trace as the existing depth-and-relations view. Graph shows the same trace as a node-link network and offers a whole-project note scope for notes outside the active trace. Keep the existing Table view available separately. Use bounded payloads and an overview with drill-down where scale requires it. Show each note’s origin, graph scope, and limits. Open authored notes through their saved bodies and repository notes through their source files. Verify on an over-cap fixture that every in-scope current note is reachable through browse or drill-down, including isolated notes. Check a cross-group link and restore Trace depth, direction, filters, and selection on return. Distinguish filtered empty, incomplete, and paged results. Measure query, layout, and interaction costs on representative data. |

Start the receiver fix on the trusted-code track. On the note track, agree on the shared identity contract, then prove one cross-origin wikilink and its backlink through MCP and the Trace / Graph UI. The first release should deliver these note capabilities together and preserve access to effective legacy records. Directed paths and hotspots depend on verified trusted-call data. Add a receiver-name heuristic only if labeled failures remain after the receiver fix.

## Notes and the MCP interface

Repository documents and Git-reviewed ADRs keep their authoritative copy in Git. Synaptree-authored notes have a stable ID, Markdown body, and revision in Neo4j. A design summary can be saved as an authored note and follows the same durability rules. An update can replace the saved summary. Retrieving older text requires an explicit revision-history feature or a Git-tracked source.

The first lifecycle proposal is archive and restore. Archived notes stay readable by ID and existing links can resolve to them. Default search and graph views omit them and show an archived target’s status where a visible link points to it. Permanent deletion and full revision history are separate scope decisions. Retention through restart assumes the same persistent database and project identity. Recovery after database loss depends on backup or portable export.

| Candidate call | Expected behavior |
| --- | --- |
| `search_notes` | Return a bounded, paginated list of project notes with IDs, origin, and short excerpts. |
| `get_note` | Return a note by ID. Allow the caller to request the body, backlinks, outgoing links, or linked symbols with bounded relationship pages. |
| `save_note` | Create or update an authored note. Verify that a retried create returns the same ID, conflicting reuse of a retry key is reported, stale revisions are rejected, and the saved body and links agree. |
| `set_note_state` | Archive or restore by ID and expected revision. Verify that links and content remain recoverable across a restart or reindex. |

These are candidate call names. The proposed caller flow is to find a note with `search_notes`, then read it and traverse its relationships with `get_note`. Keep code traversal on the code tools. Keep the existing decision-note and ADR calls and stores authoritative for their records. Include legacy notes that document shipped features or decisions still in effect in first-release search, direct lookup and the graph through a read-only projection. Preserve their source IDs and provenance, and keep unclassified records in the legacy store pending review. Verify access and known links for a labeled sample before and after reindex and upgrade, and recover the records from backup. A later migration needs an ID mapping, restart-safe backfill, compatibility checks and a rollback plan.

## After linker verification

- **Call-edge confidence (4).** Derive trust and uncertainty from deterministic evidence. Keep uncertain and legacy edges outside default trusted traversal. Consider CPU review of unresolved edges only if a labeled evaluation shows a measurable gain in precision or recall at acceptable indexing cost.
- **Directed paths (2).** Consider an optional `target` on `trace_path`. Keep existing one-symbol behavior, return one bounded directed route with source locations, and distinguish ambiguous or unknown symbols, zero hops, disconnection, caps, and stale data. Compare total model tokens and calls with the tested Cypher workflow.
- **Fan-in and fan-out hotspots (3).** Propose bounded rankings over distinct callers or callees, with explicit test-file scope and source locations. Check repeated call sites against hand counts and align the output with the UI and documentation.

## Follow-up candidates

| Proposal | Condition to consider implementation |
| --- | --- |
| Local language coverage (0) | Inventory actual programming languages, tree-sitter extraction, and per-language capabilities. Use symbol, import and receiver-call fixtures before moving toward the roughly 40-language comparison point. |
| Optional CPU `ask_flow` (1) | Keep optional. Verify configured model readiness and context and deadline limits. Evaluate accuracy and warm and cold latency on a larger labeled prompt set before changing defaults. |
| Broader document search, PDFs, and media (5) | Start with Markdown link discovery. Add full-text retrieval if source-located excerpts improve a measured workflow. Revisit PDF text, OCR, image, audio, and video as repository demand justifies bounded extraction. |
| Rationale and ADRs (6) | Verify explicit note-to-symbol references first. Consider automated rationale extraction and deeper ADR-to-code linking after source ownership and symbol identity rules are agreed. First-release visibility of effective legacy records is required. |
| Offline whole-graph HTML export (7) | Confirm the sharing workflow, bound the export size, and verify safe offline rendering. The portable authored-note backup format has a recovery purpose and can be designed independently of HTML output. |
| PR triage and impact (8) | Verify exact base and head commits and caller snapshot provenance. Consider range comparison and a dashboard after a single-PR impact workflow is verified. |
| Expanded analytics or UI | Revisit centrality, file and folder rankings, and a second renderer when measured workflows require them. Markdown editor and vault administration stay outside this scope. |

## Decisions and verification before implementation

1. Define the repository Markdown corpus and the rules for explicit note references, heading identity, and ambiguous matches across origins.
2. Specify the storage and recovery boundary. Identify which records a reindex may replace, when refreshed relationships become visible, and how readers detect stale or incomplete results. Store authored records and original link intent durably. Derived edges can be reconciled. Keep authored records outside the code graph import and rebuild lifecycle. Expose the last successful index revision and bounded reason codes for missing, ambiguous, and stale links.
3. Agree on the note API contract, legacy compatibility, representative repositories, and performance and token budgets. Measure schema tokens, reply tokens, calls and source rereads for model-facing workflows. Compare indexing cost and code-only query performance under note writes and browsing.
4. Record acceptance tests and verification evidence in the approved design. The current evidence includes a 42-file extraction sample and two CPU-model prompts. The note durability and combined graph checks above are proposed tests.
