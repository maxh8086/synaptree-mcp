# Item 11: Rationale and ADR links

## Problem

Authored notes already accept typed symbol links containing `qualified_name` and `file_path`. `note_graph` detail and `get_note` each perform partial symbol lookups, while the projection still reports links as `pending_code_index`; the UI already opens a linked Trace. The project code graph has the authoritative symbol rows, but resolution is duplicated and does not expose consistent bounded source coordinates or code-to-note backlinks from `locate`.

## Approved scope

Centralize and enrich the existing explicit authored-note symbol-reference bridge. Resolve `{type: "symbol", qualified_name, file_path}` against the tenant- and project-scoped code graph. Reuse `{form,status,target_id,symbol}`; add bounded line, end-line, signature, and canonical graph identity to resolved targets. Preserve stored link intent. Missing or renamed symbols stay unresolved. A defensive duplicate exact match is ambiguous with at most three deterministic metadata candidates. Never fuzzy-match or silently retarget a rename.

Centralize the duplicated `get_note` and `note_graph` detail lookups through one batched code-index read guarded by `withReadyIndex`; do not implicitly reindex. Preserve existing UI Trace navigation and allow it only for a resolved canonical target. On the code side, `locate` reports bounded backlinks from active authored-note metadata only. Do not read note bodies, build the full note projection, or read legacy ADR stores for this lookup. If the backlink read fails, preserve the normal code result.

## Ownership and boundaries

- The code graph is authoritative for symbol identity, path, source coordinates, and whether a target currently exists.
- Authored-note storage remains authoritative for the reference intent and note body.
- Existing legacy ADRs keep their current store, visibility, and note-to-note relationships. This item does not add ADR-to-code references, change the legacy ADR store, scan ADR files, or infer links from ADR prose. These remain deferred until source ownership is decided.
- Do not extract tagged code comments, infer citations from source text, add a node label or relationship type, merge the note and code graphs, or integrate `check_changes`.
- Keep the public `save_note` shape backward compatible. Reuse the existing typed symbol link input. Never resolve by bare name.

## Resolution and freshness rules

1. Normalize the path lexically as a repository-relative POSIX path at lookup time. Preserve case and literal spaces. Reject absolute paths, drive prefixes before and after normalization (including `./C:/...`), traversal, NUL, and backslash. Do not resolve against disk or rewrite stored input.
2. Use one batched, tenant/project-scoped read guarded by `withReadyIndex`. Require readiness `ready` (not `imported`), matching policy, and stable before/after graph revision. Match both normalized path and exact qualified name; exclude `File`, `Folder`, `Project`, and document-only rows.
3. Before interpreting an empty match as missing, check existing project index freshness: compare `index_sha` with current checkout `head_sha` when available and apply the existing stale-age/snooze rule. Missing metadata, a missing index, unavailable root/HEAD, imported-only state, rebuilding, failed read, known staleness, or revision change yields pending/incomplete coverage, never `unresolved`. Include effective freshness plus `index_sha`/`head_sha` in symbol-bearing cursor generation so ready-to-stale and unavailable-to-ready transitions invalidate cursors. Hash the complete symbol-bearing cursor scope (kind/direction, project, note ID, note generation, and code generation) to a fixed-width token, retaining only version/kind/token/offset in the encoded cursor. This keeps long project and imported note IDs under the existing 500-character cursor limit. Keep note-only cursor format unchanged.
4. One exact row is `resolved`; no row in a ready, fresh graph is `unresolved`; more than one defensive duplicate is `ambiguous` with at most three deterministic metadata candidates. Preserve original user intent in every status.
5. A rename remains unresolved until an explicit optimistic-concurrency note update. No migration or implicit target repair.
6. Bind only symbol-bearing detail/outgoing cursors to code-index readiness, policy, revision, and effective freshness before decoding and enrichment. Hash the complete cursor scope (kind/direction, project, stable note ID, note generation, code generation) to a fixed-width token. Keep the note-only projection generation and unrelated note pages/backlinks stable when code changes. Rebuilding, freshness, or revision changes invalidate the symbol-bearing cursor. Keep cursor validation outside the code-index failure fallback; malformed, wrong-scope, or stale-generation cursors remain errors.
7. `locate` uses a separate query over active authored-note metadata/link intent only. Scan at most 500 active rows in stable note-ID order (fetch 501 to detect truncation), parse `links_json` and compare the exact normalized tuple. Return at most 10 backlinks plus one match lookahead, sorted by note ID. Preserve exact note IDs up to the public 500-character `get_note` limit; skip longer imported IDs with partial coverage rather than truncating. `partial` is true if the row scan reaches its cap or any row is skipped; `has_more` reports additional matches within scanned rows. Do not read bodies, build the projection, or read ADR data.
8. Enforce the 32 KiB UTF-8 byte cap before returning link metadata from Neo4j. Since Cypher `size()` counts Unicode code points, use a conservative DB-side ceiling of 8,192 code points (four UTF-8 bytes per code point) before returning a link field; optionally verify `Buffer.byteLength` in JS. Rows above that ceiling are skipped and set `partial`, including when no backlinks match. Do not transfer or parse oversized JSON. Malformed JSON within the ceiling is guarded, skipped, and sets `partial`.
9. Clip signatures to 200 characters and cap other returned string metadata. Expose identical bounded backlink data in compact and JSON `locate` output.
10. Full source remains available through the existing symbol tool.

## Acceptance criteria

- `get_note` and `note_graph` detail share one exact batched resolver and return the same bounded canonical symbol identity, path, coordinates, and signature; original link intent is preserved, and the UI Trace action is limited to resolved canonical targets.
- Wrong path, missing, deleted, or renamed symbol is unresolved without losing original reference; duplicate exact rows are ambiguous with at most three metadata candidates.
- Absent, stale, rebuilding, import-only, or unavailable code indexes produce pending/incomplete coverage, never a false missing-target claim.
- Symbol-bearing detail/outgoing cursors invalidate on code readiness/revision/effective freshness change; hashing the complete scope keeps cursors within the existing 500-character limit for long project and note IDs. Unrelated note pagination and note-to-note backlinks remain stable, and cursor errors are not swallowed by failure fallback.
- Symbol queries exclude `File`, `Folder`, `Project`, and document-only rows. Public-tool tests cover ready-to-stale and unavailable-to-ready cursor transitions and `get_note`/`note_graph` round trips using the 68-character deployment project name with both UUID and 500-character note IDs.
- `locate` scans no more than 500 active authored-note rows, with a DB-side 8,192-code-point guard (at most 32 KiB UTF-8) before each serialized link field is returned. The 501st lookahead checks existence only and does not return its link field. Malformed/oversized link rows make coverage partial. It returns at most 10 backlinks plus one match lookahead, sorts by note ID, and reports partial coverage when capped. IDs through 500 chars remain exact; longer imported IDs are skipped with partial coverage. It clips signatures to 200 characters, escapes controls in compact output while preserving exact JSON values, returns the same bounded data in compact and JSON output, and preserves the normal code result if backlink lookup fails.
- Archive, cross-tenant, cross-project, document-only, punctuation/long-field, imported JSON key order, and over-cap cases are covered.
- Updating a note replaces its structured link intent using the existing optimistic-concurrency contract.
- Existing note-to-note links, legacy ADR visibility, export/import, and clients that omit `links` retain behavior.
- This phase does not ship ADR-to-code links, automatic code-comment extraction, or `check_changes` integration. These remain follow-up work and are called out in completion/status notes.

## Verification

Implementation evidence (2026-12-01):

- Focused command: `node --test tests/unit/note-symbols.test.js tests/unit/note-symbol-resolution.test.js tests/unit/note-projection.test.js tests/unit/note-graph.test.js tests/unit/locate.test.js` — 33 passed, 0 failed.
- Full unit command: `npm.cmd test` — 479 tests, 477 passed, 0 failed, 2 skipped by existing environment-gated tests.
- UI/client build: `npm.cmd run build` — completed and emitted `dist-client/synaptree-client-windows-x64.exe` (93 MB). Existing esbuild `import.meta` CJS warning and postject signature warning were emitted; build returned success.
- Neo4j 5 integration: `node --test tests/integration/ask-flow.test.js tests/integration/document-search.test.js tests/integration/note-store.test.js tests/integration/note-symbol-links.test.js` with test connection variables loaded from the main checkout `.env` — 4 passed, 0 failed against the running `neo4j:5-community` container.
- `git diff --check` — passed with no whitespace errors.

Public `get_note` regressions verify that ready-to-stale `index_sha` transitions and unavailable-to-ready recovery invalidate symbol-bearing outgoing cursors even when graph revision is unchanged. Cursor validation errors pass through the backend failure fallback. Symbol-bearing cursor scopes hash the complete scope and encode only `v`, `kind`, `token`, and `offset`; note-only cursors keep their existing fields. `runTool` round trips for both `get_note` and `note_graph` use the 68-character deployment project name with UUID and 500-character note IDs; resulting cursors remain within the public 500-character schema cap.

## EGM and Sol decisions

- Sol approved authored notes as the only owner of persisted typed symbol intent. Legacy ADRs remain visible and keep note-to-note links; ADR-to-code linkage, comment extraction, and `check_changes` integration are deferred.
- Sol approved `locate` as the only reverse-link surface. It scans active authored metadata only and preserves normal code results on errors.
- Identity is exact tenant/project/normalized repository-relative POSIX path/qualified name. Path normalization occurs at lookup time only. A rename requires explicit optimistic-concurrency update.
- `withReadyIndex` is insufficient by itself because it permits imported indexes; require `ready`, matching policy, stable revision, and existing project freshness.
- Bind symbol-bearing detail/outgoing cursors to a fixed-width hash of the complete scope (kind, direction, project, stable note ID, note generation, and code generation); encode only `v`, `kind`, `token`, and `offset`. Keep the note-only cursor shape unchanged. Preserve cursor validation errors across index-failure handling. Verify public round trips with the long project name and both UUID and 500-character imported note IDs stay within 500 characters.
- The exact active-note scan is capped at 500 rows in stable ID order, and a DB-side 8,192-code-point guard bounds each transferred link JSON to at most 32 KiB UTF-8. Oversized/malformed rows set `partial`; lookahead checks existence only. It returns 10 results plus one match lookahead and separate `partial`/`has_more` signals. Signatures are clipped to 200 characters.
- Symbol matches exclude `File`, `Folder`, `Project`, and document-only nodes. Preserve public note IDs exactly through 500 characters and skip longer imported IDs with partial coverage. Compact output escapes controls; JSON keeps exact IDs. Reject drive prefixes after path normalization too.

## Additional verification details

The Neo4j integration checks exact tenant/project lookup, path normalization, structural and document-only exclusion, active/archive filtering, oversized Unicode link JSON protection, and the 500-row scan cap. Public `get_note` tests cover stale-head and unavailable-to-ready transitions. `runTool` round trips for both detail endpoints use the 68-character deployment project name with UUID and 500-character note IDs, and assert cursors remain under the 500-character public schema limit. `locate` preserves IDs through 500 characters, marks longer imported IDs partial, escapes controls in compact output while keeping JSON IDs exact, and preserves code results when backlink lookup fails.

