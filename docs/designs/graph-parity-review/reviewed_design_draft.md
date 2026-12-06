# Synaptree graph parity design

**Draft for review** · 2026-11-29

## Overview

Synaptree should return trustworthy call relationships and let users find and follow project notes. The first release fixes the reproduced false call edges and delivers a project-wide note graph with repository Markdown, Neo4j-authored notes, and relevant legacy decisions. The existing Table view remains available. Directed paths and hotspot rankings follow verification of the call graph.

## The Problem

The linker can mistake a call on an unrecognized receiver for a bare call. That produced false callers for `Llm.test` in the brainstorm. Markdown links also lack indexed relationships, while the current Graph tab shows a table of the active trace. Authored notes and decisions need stable identifiers and a lifecycle that survives repository indexing.

## Goals

1. Remove the reproduced false `Llm.test` callers while preserving the verified call and representative valid calls. Use one versioned trusted edge rule for follow-up paths and hotspots.
2. Find and navigate repository, authored, and still-effective legacy notes through one project-scoped note graph. Surface unresolved and ambiguous targets with source context.
3. Let MCP callers create, retrieve, update, archive, and restore authored notes. Preserve their bodies, revisions, link intent, and archive state through restart, reindex, and backup recovery.
4. Reach every eligible note in the Graph view, including isolated notes and notes outside the trace, while keeping query and layout work bounded.

## Non-goals

Markdown editing, vault administration, permanent deletion, full note revision history, and bulk legacy migration are outside the first release. Language expansion, CPU model changes, media indexing, HTML graph export, and PR impact remain separate proposals.

## Critical user journeys

- An agent saves a design summary, receives a stable ID, and reads it after a restart and an interrupted repository rebuild. If it retries a create, it gets the same ID. If another caller has edited the note, the agent receives a revision conflict and can fetch the current version.
- A maintainer opens Graph from a code trace, reaches an out-of-trace authored note, follows its backlink from a repository file, then returns to the original Table selection and filters.
- A reviewer searches for the rationale behind a shipped feature, opens an effective legacy decision, and can identify its original record and any known source links after upgrading Synaptree.

## Technical Plan

### Call-edge repair and publication

`splitCallee` in `src/extract.js` will distinguish a bare call, a recognized receiver, and an unrecognized receiver. A serialized reference carries that state. `linkRefs` in `src/linker.js` will assign trusted `CALLS` only when the resolver has positive evidence. Proposed initial evidence is a unique same-file bare target, a uniquely resolved import, or an explicitly matched receiver owner. A unique cross-file name or unresolved receiver is a candidate reference. Advance `REFS_VERSION` so unchanged files are re-extracted and stale edges are relinked.

The current file index replaces data in place. Before the first write of a rebuild that changes trusted edges, mark trusted calls unavailable for the affected project. Publish the new policy version and mark it ready only after successful relinking. Record the last successful revision and retain the unavailable state on interruption until a successful retry. Existing one-symbol traversal retains its tool shape and legacy edge-selection behavior. Future directed paths and hotspots require the ready version and exclude candidate and note relationships. Test trusted and legacy modes separately.

### Note ownership and identity

| Source | Authoritative record | Project identifier and update path |
| --- | --- | --- |
| Repository Markdown, including Git ADRs | Repository file | Repository-relative path. Use the existing tenant/project tuple plus a normalized path. Edits and renames come through indexing. |
| Synaptree-authored note | Durable Neo4j node with a separate label from the code graph | Generated stable note ID scoped to the project. Update with the MCP note API and an expected revision. |
| Still-effective legacy decision or ADR | Existing decision store or file | Existing API or source key, namespaced by legacy source and project. Preserve existing write paths. Index a read-only projection. |

Authored records and their pinned link intent live outside the code graph root label and file-index replacement path. The note graph reads a derived projection with note identity, origin, headings, and resolved links. Link records retain their source position or explicit link field, target intent, and an outcome such as resolved, missing, or ambiguous. Backlinks use the reverse direction of the same relationship. Keep explicit symbol links keyed by a scoped symbol identity and resolve them again after code index changes.

Resolve explicit note IDs and paths first. For an unqualified name in a repository note, try a same-directory file before looking across the project; require a unique match at the applicable step. Authored notes start at project scope. An ambiguous result returns bounded candidates with origin and identifier. Headings use a documented normalized anchor with a disambiguator for repeated headings. A rename may change a repository note ID; report an unresolved old path and relink after the target or source is updated. Authored title changes preserve ID-based references. Parse wikilinks outside fenced and inline code. Body edits replace parsed intents; structured pinned links change through an explicit field. Code resolution requires an explicit symbol reference.

### Legacy decisions that still apply

Build a project-scoped manifest of included legacy source IDs, feature or decision references, and evidence of current relevance. Approve the manifest against shipped behavior or owner-maintained decision status. Give each retained record a stable graph identity and provenance, expose known links, and verify it through both old and new readers. Keep unclassified records in their current stores. Treat a Git ADR already included as repository Markdown as one note with its legacy reference as an alias. A future migration would need an ID mapping, durable backfill, reconciliation, and recovery that preserves writes after cutover.

### Note writes, refresh, and recovery

Use existing tenant and repository scoping for every read, mutation, and index operation. A create writes the authored note and a scoped request key in one Neo4j transaction. Replaying the same key and payload returns the original note ID. Reusing the key with a different payload returns a conflict. Updates and state changes compare the current revision under a write lock and increment it only on a successful mutation. In the same transaction, save link intent and increment a project change counter.

Refresh projections against a captured source revision or change counter. A refresh may publish only if that counter still matches; otherwise retry from newer inputs. Publish the active projection generation with readiness metadata in one transaction. Readers can use the last published graph and see its age and pending changes. Direct reads by authored ID can return the committed body immediately and mark older link results pending. Repository clear, code graph import, and refresh operations must preserve authored records. Verify fresh and interrupted rebuild, concurrent note save, and repeated restore on a separate database.

Portable backup should contain authored IDs, current bodies and revisions, state, and link intent. Repeated import with the same records is a no-op. Report conflicts per record and preserve the destination record until resolved. Legacy sources remain covered by their existing backup and recovery paths. Archived authored notes remain readable by ID; default discovery and the graph omit them. Existing references show an archived target status.

### MCP and UI contracts

| Proposed MCP call | Request and response |
| --- | --- |
| `search_notes` | Query or list with origin, state, result limit, and cursor. Return stable IDs, compact excerpts, and the next cursor when available. |
| `get_note` | Fetch one note by ID. Return metadata and the requested body or a bounded page of typed relationships. Report the revision and any pending projection status. |
| `save_note` | Create with a request key or update with ID and expected revision. Respond with committed ID and revision, projection status, and bounded unresolved-link details. A repository or legacy record points the caller to its source workflow. |
| `set_note_state` | Archive or restore an authored note with ID and expected revision. Return the committed state and revision. |

Register the calls through the existing tool builder. Propose including them in the full tool profile and measure the schema cost before considering core exposure. Keep the current `/graph` endpoint and Table state. Add a project-scoped note graph endpoint with capability detection, cursors, grouped overview, and drill-down. Reuse the existing renderer initially. Clearly label project scope, origin filters, result limits, and stale or pending data. The two views keep their own selections; switching back restores the Table state. Within the Graph view, both search and drill-down can reach isolated notes and notes past the initial cap. Repository notes open their source and authored or legacy notes open the saved body.

## Alternatives Considered

- File-only notes would inherit Git workflows and limit the first release’s ability to write durable records directly through the existing server. Neo4j-authored notes add database backup and recovery work.
- A bulk legacy migration would put more records in the new store immediately and would require ID mapping and a write-safe cutover. Read-only inclusion preserves both current APIs and the original records.
- A flat unbounded graph would simplify browsing on small projects and increase response and layout cost as collections grow. A bounded project overview with drill-down preserves access beyond the first result cap.
- A built-in method-name denylist could reduce some false calls and suppress real methods with the same names. Start with receiver evidence and revisit the heuristic only if labeled errors remain.

## Detailed Implementation Plan

| Task | Proposed files and changes | Verification evidence required |
| --- | --- | --- |
| 1. Receiver evidence and readiness | `src/extract.js`, `src/linker.js`, `src/constants.js`, `src/indexer.js`, `src/db.js` and `tests/unit/indexer.test.js` plus focused linker fixtures. Carry versioned receiver state and gate trusted reads. | Record precision/recall before and after on labeled bare, imported, receiver, regex and chained calls. The known false callers disappear, the verified real call survives, and warm upgrade, interruption and retry succeed. |
| 2. Durable note storage and resolver | Proposed `src/notes.js` and `src/note-store.js`; update `src/extract.js` and `src/indexer.js` to project repository notes. Add note resolver and store tests. | Verify collision and rename behavior, target removal/reappearance, same-key retry and collision, revision conflicts, archive/restore, and cross-project isolation. Run a full or interrupted reindex while writing a note, then check current revision and link intent. |
| 3. Effective legacy records | Note service and read adapters for the existing legacy stores, with source contracts in `src/memory.js` and `src/tools.js`. Add legacy continuity fixtures and update user-facing docs. | Confirm inclusion of owner-verified effective records and known links. Check legacy API replies before and after, on warm upgrade and recovery. |
| 4. MCP and note graph read API | `src/tools.js`, `src/server.js`, and proposed note API tests. Add bounded discovery, writes, and graph browsing while preserving the existing tool and Table contracts. | Compare API and MCP revisions, test stale and pending output, and verify cursor completeness and project scope. Record tool-schema and end-to-end task token cost. |
| 5. Graph view and release verification | `ui/src/tabs.jsx`, the existing UI graph client and renderer, and `README.md`. Add a Table/Graph switch, note navigation, and note origin labels. | With a mixed-origin fixture beyond the initial cap, reach every eligible note and follow a cross-origin link. Verify Table restoration and keyboard use. Measure payload size, query time, layout and interaction latency on representative repositories. |
| 6. Recovery and compatibility | Note-store tests and user-facing recovery instructions in `README.md`. Exercise backup and code graph import boundaries on Neo4j 5. | Restore to a fresh database twice, compare IDs, bodies, revisions and link intent, and report conflicts. Verify code graph import and supported downgrade preserve authored records. |

### Owner decisions and evidence still needed

- Confirm the first-release Markdown roots and the procedure for approving the effective legacy manifest.
- Choose representative repositories and agree on budgets for call precision and recall, model tokens, payloads, and latency. The brainstorm has one tested repository image and a two-prompt CPU sample. It has no measured note lifecycle or large-vault results.
- Confirm the note API and read model after review. Record the exact files and tests when each task is split for implementation.

[Concepts brief](../concepts_brief.md) · [Brainstorm evidence](../graph-parity-brainstorm.md)
