# Consolidated EGM review · Synaptree graph parity

**Reviewed artifact:** [Original technical plan](reviewed_design_draft.md), lines 1–97. The [revised technical plan](../design_draft.md) adds full prompt coverage and revises the UI modes; those changes are outside this review.  
**Review result:** Revise before implementation approval. The call repair and note graph can be unblocked independently.

The five review stages completed. Reviewers assessed the draft and its context. The primary agent checked relevant existing symbols using the host index. The note lifecycle and UI behavior are proposed. No implementation or acceptance tests ran during this review.

## Blockers

1. **Trusted call repair and rollback.** Specify what current `locate` and one-symbol `trace_path` readers see on a pre-upgrade index, during an interrupted rebuild, and after successful publication. Preserve their request and response contracts. Identify the trusted edge predicate and give the old/new format pair and a rollback path that preserves authored notes. Manually label the false sites rather than treating every unverified caller as false. The verified source is `ctx.llm.test()`, whose receiver text differs from the class name `Llm`; spell out evidence that retains this real call under the new rule. The current `runProject` queue is process-local, so state the supported writer model and how it serializes conflicting rebuilds. [Receiver splitting](../../../src/extract.js#L40) · [Linker](../../../src/linker.js#L96) · [Real call site](../../../src/server.js#L113) · [Index queue](../../../src/indexer.js#L65)
2. **Projection consistency and progress.** The authored change counter alone does not cover Git, legacy stores, or the code-symbol index. Define authoritative versions and invalidation signals for each origin. Specify a publication rule that avoids mixed data and a refresh strategy that progresses under ongoing writes. Separate note-to-note browsing from pending note-to-code relationships. Define what cursors do after a refresh. Verify mixed-origin changes and a concurrent save during an interrupted rebuild.
3. **Recovery and create replay.** Choose a versioned backup/import format and invocation, a consistent snapshot boundary, and exact conflict and resume behavior. Include create request keys and fingerprints or define a retry boundary after restore that cannot create a duplicate silently. Check restart, full and incremental reindex, interruption/retry, concurrent save, fresh restore, repeated restore, archive state, and code graph import. Compare note IDs, bodies, revisions, and stored link intent in each case.

## Major changes before approval

4. **Identity and effective legacy records.** Specify the Markdown roots and link grammar, normal form for paths and headings, and how callers explicitly target a note or symbol. List the actual legacy sources and their update paths. Assign an owner to approve and maintain the manifest, using records about shipped features or decisions still in effect. Include a worked example from legacy source key and qualification evidence through a stable graph ID, search, backlink, and aliasing of any duplicate Git ADR.
5. **Bounded MCP and Graph contracts.** Document request and reply examples, cursor ordering, and distinct pending, unavailable, capped, and no-match states. Set node, edge, body, and byte budgets. Use an over-cap, high-degree mixed-origin fixture to prove every eligible note is reachable. Verify restoration of Table state, old-backend fallback, keyboard navigation, and safe rendering of authored and repository Markdown.
6. **Work split and measurable acceptance.** Start with a shared identity contract and one cross-origin link shown through MCP and the Graph interface. Then widen the slice to include effective legacy records, recovery, and over-cap browsing before release. Add exact file and test paths, commands, baseline revision, datasets, units, and pass criteria. Compare before/after schema and reply tokens, tool calls, source rereads, and code query/index performance while notes are being edited and browsed.

## Traceability

| Consolidated item | Stage findings |
| --- | --- |
| 1. Trusted call repair and rollback | Z1, C1, D4, T1, I2, R1, R6 |
| 2. Projection consistency and progress | Z2, C3, D1, D3, I1, R3 |
| 3. Recovery and create replay | D2, I4, R2, R5, R6 |
| 4. Identity and effective legacy records | C2, C4, S1, T2, I3, R3 |
| 5. Bounded MCP and Graph contracts | C3, D3, S2, I4, R4, R6 |
| 6. Work split and measurable acceptance | Z3, Z4, I3, I4, R4, R5, R6 |

[Initial zoom-out](zoom_out_report.md) · [Comprehension](comprehension_report.md) · [Critic review](critic_report.md) · [Intermediate zoom-out](intermediate_zoom_out_report.md) · [Implementation readiness](implementation_readiness_report.md)
