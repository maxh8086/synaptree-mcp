# Item 11 EGM review: rationale and ADR links

## Review outcome

Implementation readiness approved by Sol after the scope was narrowed to the existing explicit authored-note symbol-link contract. Independent EGM reviewers identified the ADR ownership contradiction, the cost of rebuilding the complete note projection during `locate`, missing freshness/cursor rules, and the need for an input-work bound separate from output count; these were resolved in the plan. One reviewer could not access Synaptree from its context and based its critique on inherited indexed excerpts. The readiness reviewer verified the relevant indexed projection behavior.

## Baseline evidence

- `normalizeNoteInput` already validates typed `{type:"symbol", qualified_name, file_path}` links.
- `buildNoteProjection` currently leaves these links at `pending_code_index`.
- `get_note` and `note_graph` detail contain duplicated partial code lookups; the NoteGraph UI already opens a linked Trace.
- `locate` returns code results but no note backlinks.
- Legacy ADR projection is read-only and existing note-to-note links are already supported.
- The code index is tenant/project scoped and uses the current Neo4j unique identity. Index readiness and freshness must be checked before interpreting an absent row as a missing symbol.

## Decisions

1. Only authored notes persist typed symbol-link intent. Legacy ADRs remain visible and retain existing note-to-note links. Defer ADR-to-code persistence, ADR prose parsing, comment extraction, and `check_changes` integration.
2. Centralize `get_note` and `note_graph` detail enrichment in one batched `withReadyIndex` read. Do not trigger implicit reindexing.
3. Match exact tenant, project, normalized relative POSIX path, and qualified name. Do not use bare-name fallback or automatic rename repair. Preserve original intent until an optimistic-concurrency note update changes it.
4. Distinguish confirmed missing targets from absent, unavailable, rebuilding, import-only, and known-stale indexes. The latter remain pending/incomplete.
5. Bind symbol-bearing detail/outgoing cursors to code readiness/revision, while keeping unrelated note pages and note-to-note backlinks stable.
6. Add code-to-note backlinks only to `locate`, using a capped scan of active authored-note metadata/link intent; return at most 10 plus one lookahead with a partial marker. Do not load bodies, build the full projection, or read legacy ADR data. Preserve the normal code result if backlink lookup fails.
7. Normalize paths at lookup time only; preserve stored input and request-key behavior. Parse serialized link objects before matching because imported JSON property order can vary.
8. Reuse existing result shapes/statuses. Bound symbol metadata and ambiguity candidates to three. Existing uniqueness makes ambiguous exact matches defensive.
9. Bound locate work independently of returned rows: at most 500 active note rows in stable ID order; return up to 10 plus one lookahead. Cap each serialized links field at 32 KiB before database return or parsing; skip malformed/oversized metadata and set `partial`, so no-match is not presented as complete in those cases. Clip signatures to 200 characters and expose compact and JSON output.
10. Neo4j `size()` counts Unicode code points rather than UTF-8 bytes. Enforce the transfer bound in the Cypher query with an 8,192-code-point conservative ceiling (maximum 32 KiB UTF-8 at four bytes/code point); optionally verify `Buffer.byteLength` after return. The 501st lookahead tests row existence only and does not return link JSON. Malformed rows within the cap are guarded and mark coverage partial. A regression must assert the oversized field never reaches application code.

## Acceptance criteria

See [the item 11 plan](item-11-rationale-links-plan.md). Tests must cover exact match and wrong path, tenant/project isolation, renamed/deleted/missing symbols, stale/unavailable/rebuilding/import-only index, document-only exclusion, archive filtering, cursor invalidation, unrelated pagination stability, imported JSON order, row and byte caps (including multibyte payload), partial coverage, lookup-failure isolation, existing note links/legacy ADR visibility, and safe UI Trace navigation.

## Verification

Implementation and final blocker fixes verified on 2026-12-01. No merge SHA applies because this work remains uncommitted for parent review.

- Focused command: `node --test tests/unit/note-symbols.test.js tests/unit/note-symbol-resolution.test.js tests/unit/note-projection.test.js tests/unit/note-graph.test.js tests/unit/locate.test.js` — 33 passed, 0 failed.
- Full unit command: `npm.cmd test` — 479 tests, 477 passed, 0 failed, 2 environment-gated skips.
- Build command: `npm.cmd run build` — succeeded; produced the Windows client executable. Existing warnings: esbuild reports `import.meta` under CJS, and postject reports the executable signature may be corrupted before injection.
- Neo4j 5 command: `node --test tests/integration/ask-flow.test.js tests/integration/document-search.test.js tests/integration/note-store.test.js tests/integration/note-symbol-links.test.js` with `SYNAPTREE_TEST_NEO4J_*` loaded from the main checkout `.env` — 4 passed, 0 failed against the running `neo4j:5-community` container.
- The Item 11 Neo4j test exercised exact tenant/project code lookup, normalized path, document-only exclusion, active vs archived and cross-scope authored notes, an oversized multibyte JSON field, and the 501st scan lookahead. The application received no oversized JSON text.
- Handler regressions verified `get_note` and `note_graph` return matching exact symbol metadata, stale/imported states remain pending, unresolved is returned only for a fresh ready empty lookup, duplicates are capped at three candidates, and pinned note links remain present. Public `get_note` cursors now expire on ready-to-stale `index_sha` changes and unavailable-to-ready recovery without a graph revision change; validation errors pass through the fallback. Public `runTool` round trips for both detail endpoints use the 68-character deployment project name with UUID and 500-character note IDs and stay within the 500-character cursor schema limit.
- `locate` tests cover exact reverse-link matches, compact output, archived/foreign filtering, malformed and oversized metadata partial flags, 500-character ID preservation, over-limit imported ID partial coverage, escaped compact control characters, and scan/output caps. Its code response remains intact when the backlink query fails.
- Final focused suite: 33 passed, 0 failed. Final full suite: 479 tests, 477 passed, 0 failed, 2 skipped.
- `git diff --check` — passed with no whitespace errors.

## Latest Sol review findings and resolution (2026-12-01)

- Restored `File`, `Folder`, and `Project` exclusions in exact symbol resolution, alongside `document_only` filtering.
- Included effective checkout freshness (`fresh`, `index_sha`/`head_sha`) in symbol-bearing cursor generation. Public-tool tests cover ready-to-stale and unavailable-to-ready transitions, and cursor validation errors are not swallowed by the index-error fallback.
- Preserved note IDs exactly through the public `get_note` 500-character limit; out-of-contract imported IDs are skipped with partial coverage.
- Compact output escapes control characters while JSON retains exact IDs; path normalization rejects `./C:/...`.
- Sol's direct repros are covered by the added regression tests. The query also uses normalized paths and returns only 10 backlinks, with separately reported partial and has-more status.
- Sol found a public cursor-size regression: concatenated HEAD/index SHAs produced 523- and 532-character cursors for a 68-character project and UUID note, exceeding the 500-character tool limit. Luna hashed the code-generation tuple and UUID round trips passed.
- Sol then found that raw project and note IDs still made symbol-bearing cursors too long for supported imported note IDs: 116-character ID cursors were 578/587 characters, while the public contract allows up to 500. Fixed this by hashing the complete cursor scope (kind/direction, project, note ID, note generation and code generation), retaining only version/kind/token/offset; note-only cursor shape remains unchanged. Public `runTool` round trips pass for UUID and 500-character IDs at the 68-character project. The focused/full suite, build, Neo4j 5 integration, and diff checks all passed after this fix. Sol approval remains pending.
