# EGM review · Revised coverage and Trace / Graph design

**Target:** [Reviewed 125-line draft](reviewed_trace_graph_draft.md). The [plan revision](../design_draft.md) addresses these findings and has yet to be re-reviewed.  
**Result:** All 12 requested topics appear. Revise before implementation approval.

Three fresh reviewers checked prompt coverage, feature design, and implementation readiness. The primary agent verified the existing Trace and Table wiring with the current host index and bounded source reads. This review covers the revised documentation. No feature code or acceptance tests ran.

## Blockers carried forward

| ID | Draft lines | Finding and required revision |
| --- | --- | --- |
| B1 | 32–36, 112, 117 | Define how current `locate` and one-symbol `trace_path` behave on pre-upgrade, interrupted, ready, and downgraded indexes. Specify receiver evidence that retains the real `ctx.llm.test()` call, manually label the known false sites, and document writer ownership and the supported rollback pair. |
| B2 | 46–58, 113–115, 121 | Bind source-version and invalidation rules to Git, authored notes, effective legacy records, and code-symbol indexing. Define publication and retry progress during concurrent writes. Make note-to-note browsing usable while code links are pending. Agree on Markdown roots and the owner-approved effective legacy manifest. Test mixed-source changes and a concurrent save during an interrupted rebuild. |
| B3 | 56–60, 117 | The proposed backup omits the create request-key mapping. Define how retry remains nonduplicating after restore, plus the versioned format, commands, snapshot boundary, conflict and resume behavior, and archive-state checks. Test restart, fresh and repeated restore, and replay of a pre-backup create. |

## New or remaining changes in the revised scope

1. **Specify a distinct Graph mode and its entry point** (major, lines 71–80, 106, 116). Trace already renders a depth-based node-link diagram in React Flow. State what Graph does differently, such as a non-lane network layout with search, filtering, and selected-item details. Name where the two-mode switch lives, where the existing Table is exposed under its own label, and which details stay in Trace. State the fallback on a server without the whole-project graph capability. [Current Trace and Graph branches](../../../ui/src/App.jsx#L474) · [Depth-based layout](../../../ui/src/layout.js#L7) · [Current table component](../../../ui/src/tabs.jsx#L136)
2. **Define one shared filtered trace and its state** (major, lines 77–80, 116). Existing Trace renders a derived subset based on root, depth, direction, collapsed lanes, hidden edge types, and caps. The current Graph table is fed the larger `full` dataset. Use the same filtered trace and stable node/edge IDs in both visual modes. Specify selection and filter behavior in both directions, including re-rooting, switching to and from a project-wide note, and levels 4–5 where additional rings load. Verify equality of IDs and that the original Trace state, keyboard actions, and table access still work. Include `ui/src/App.jsx` in task 5, where the view selection, trace input, and state currently live. [Trace state and ring handling](../../../ui/src/App.jsx#L250) · [Filtered trace](../../../ui/src/App.jsx#L395) · [Table branch](../../../ui/src/App.jsx#L556)
3. **Prove full-vault reachability past caps** (major, lines 58, 71–80, 115–116, 122). Specify deterministic no-query browsing, group and note cursors, and what happens when a refresh invalidates a cursor. Search must cover the selected scope across pages. When selection becomes filtered out, show the status and preserve a route back. Bound database work, relationship fan-out, payloads, and layout. Test a high-degree node, an isolated note, a cross-group link, pages beyond both caps, and a cursor held across publication. Compare reachable note IDs against the eligible manifest.
4. **Finish the explicit wikilink grammar** (major, lines 46–48, 105, 113). Distinguish a display label such as `[[note|label]]` from a lookup alias and specify whether relative Markdown links and heading fragments are in the initial release. Give examples for repository, authored, and eligible legacy notes, and show which forms produce backlinks.
5. **Make edge provenance and hotspot outcomes concrete** (major, lines 98–99). Include the requested `extracted` state explicitly and define provenance separately from eligibility for trusted traversal. State whether `get_architecture` delivers the UI’s hotspots field, what completes the fan-in and fan-out workflow, and when file/folder rollups and centrality would be evaluated. These are follow-up plan gaps, separate from the first-release UI gate.
6. **Turn measurements into release criteria** (major, lines 110–123). Start with one repository-to-authored link and backlink flowing through the MCP calls and both Graph scopes. Add the exact touched UI and API files, fixture and test commands, expected node/edge and legacy note IDs, baseline metrics, and performance budgets. Keep the remaining roadmap entries visible without marking them implementation-ready.

## Coverage disposition

The 12-row matrix retains every requested topic. The direct-symbol-path and CPU claims point to earlier experiments. Trace / Graph, Neo4j-authored notes, and Wikilinks/backlinks have first-release scope. Language breadth, CPU defaults, direct paths, expanded hotspots and provenance, deeper document/media retrieval, rationale and ADR linkage, HTML export, and PR triage have further design or evidence work. The open issues above do not remove those items from the product scope.

[Prior consolidated review](consolidated_review_report.md) · [Original reviewed draft](reviewed_design_draft.md)
