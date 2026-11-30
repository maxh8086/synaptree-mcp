# Item 10 EGM implementation-readiness review

Target: `docs/item-10-document-search-plan.md`  
Review stage: implementation readiness (EGM Stage 9)  
Review date: 2026-11-30

## Reviewers

- Sol design/owner delegate: approved item scope and final plan after multiple revision rounds.
- EGM Implementation Readiness Goldfish: checked actionable API, source transformation, PDF extraction, bounds, migration, and test criteria.
- EGM Codebase Details Goldfish: checked planned file seams and current code behavior through the main-checkout Synaptree index.

## Findings and resolution

1. The original loop row combined Markdown, PDF, image, audio, and video. The plan now limits item 10 to Markdown and local PDF text, and defers image OCR/vision and audio/video transcription until after items 10–13.
2. The original plan did not specify a search API, matching behavior, result fields, limits, or ordering. The revised plan defines full-profile-only `search_documents`, exact Unicode tokens, bounded excerpts/results, stable ordering, partial/truncation fields, and error semantics.
3. Neo4j full-text tokenization could diverge from JavaScript Unicode tokenization and cross-tenant candidate limits. The plan hashes normalized application tokens and tenant/project scope into ASCII index terms, uses a separate document full-text index, applies scope before result limits, and requires live Neo4j tests for Han text, stop words, operator words, and competing tenant results.
4. PDF bytes could flow through text-only callers or leave stale pages after a bad update. The plan keeps default traversal and existing text interfaces unchanged, opts only repository indexing and change detection into PDFs, uses one bounded raw-byte reader/hash, guards snippets, and distinguishes deterministic skip replacement from unexpected retryable failures.
5. Existing same-hash files could skip the new extractor. The plan defines `document_extraction_version: 1`, a separate `db.documentVersions(t)` map, checks in both no-op paths, automatic refresh backfill, and `force:true` recovery.
6. Markdown line locations, preamble, headingless files, duplicate headings, caps, and Unicode excerpts were underspecified. The plan now defines raw newline retention, exact offset-to-line mapping, synthetic IDs that reserve real heading IDs, the first-8,192-code-point cap, and before/after cutoff evidence.
7. Parser compatibility with the project's Node floor was unproven. Luna's first smoke found that the non-legacy PDF.js 4.10.38 build fails on Node 20.0.0 (`Promise.withResolvers` is absent) and stopped before editing code. Sol then verified the pinned legacy build with local CMap/font readers on Node 20.0.0 and Node 22.23.4, with networking disabled. The approved plan now requires the production extractor to repeat those checks; no engine-floor increase or global shim is allowed.

## Outcome

Sol approved the revised item 10 plan, including the legacy parser build and local-only assets. EGM Readiness and Codebase Details Goldfish reviewers confirmed the final plan had no remaining Blocker, Major, or Nit findings.

## Implementation verification outcome (2026-12-01)

The approved item 10 implementation is complete. The final outcome is clean against the reviewed scope:

- `npm.cmd test`: 447 passed, 0 failed, 2 skipped.
- Production extractor tests: 5/5 passed in Node 20.0.0 and 5/5 in the production Node 22 Debian image, networking disabled, with `process.getBuiltinModule` removed.
- Neo4j 5 integration: 1/1 passed, including tenant/project scope, exact token behavior, Markdown/PDF coordinates, update/removal, and preservation of the existing code full-text index.
- Python offline tests were unavailable because `.venv/Scripts/python.exe` is absent from the worktree and main checkout.

No known implementation blocker remains in item 10. No files under `docs/designs/` were modified, and no commit or push was made.

## Post-review blocker fixes (2026-12-01)

Sol's code review identified additional bounded-query, filesystem-race, identity-collision, document-only visibility, and push-only lifecycle gaps. The implementation now applies deterministic `ORDER BY` plus `LIMIT limit+1` after all search predicates; preserves `has_more` during byte trimming; reads PDFs into exact-size buffers with short-read loops and before/after nanosecond snapshot verification; returns explicitly tagged metadata fingerprints for oversized files; persists PDF skip reasons; and uses a path/kind-derived document-only namespace outside the project's qualified-name prefix without converting literal backslashes. PDF File nodes are document-only. Export filters edges to its returned node set in case nodes change between reads; import preserves edge-only merge patches while removing document-only payloads. Locate and embeddings exclude document-only resources, while existing Markdown heading nodes remain in the embedding batch. Only trusted disk reads from full indexing and the Markdown watcher add searchable body content; source-less ASTs lose document fields and `page`, and raw Markdown push paths keep only real heading Resources. `detect_changes` receives the configured ignore list. On a successful empty walk of the same registered root, missing document files are removed while legacy code-index empty-walk protection remains. A refused refresh of a different empty root preserves the old root registration and sync metadata.

Regression tests cover the concrete namespace collision fixture, POSIX backslash distinction, edge-only import, concurrent export filtering, raw AST stripping and reference preservation, raw Markdown heading-only behavior, watcher document refresh, wrong-root metadata preservation, and removal of the sole PDF or Markdown file from a registered empty root. Final verification: `npm.cmd test` passed 461 tests with 0 failures and 2 skipped; the focused regression set passed 85/85. No commit/push or `docs/designs/` edits were made.
