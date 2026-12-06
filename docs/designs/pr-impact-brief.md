# PR triage and impact (item 13)

* **Author:** Claude (Sonnet 5.5), revised after six Goldfish lenses
* **Date:** 2026-12-02

## Overview

Make `check_changes` usable as a pull-request impact report. It compares the working tree with a base commit and lists gate findings, removed symbols still referenced, and callers of changed symbols. It does not say which exact commits were compared, whether caller data came from an index that matches them, or how far to trust each caller. This item adds that evidence and a short summary to the existing tool. No new tool, route or dashboard.

Terms: the *gate* is `runCompletionGate` (`src/scan-gate.js`); the *index* is the graph built at `index_sha`; the *core profile* is `CORE_TOOLS` in `src/mcp.js`; *strict args* means MCP calls reject unknown arguments.

## Analysis

1. Base and head are implicit. The gate already returns full `snapshot.base` and `snapshot.head` (null when the gate fails); the reply keeps only a 7-character `base`.
2. Caller data may be stale. It comes from edges built at `index_sha` (`meta(ctx, project).index_sha`, may be null). A refresh failure is only a note today.
3. Caller trust is dropped. The caller query (`src/check-changes.js` ~109) returns only file, lines; it matches `CALLS|CALL_REFERENCE|USAGE` and cannot feed `callTrustOf(type, readyIndex)` or `provenanceOf(edge)` from `src/edge-evidence.js`. `callTrustOf` returns only `trusted` or `untrusted`.
4. Arbitrary heads cannot be analysed: symbols are rebuilt from files on disk, so only the checked-out commit can be compared.
5. The default base is the stored baseline, else HEAD, so without `base` the report is empty or about local edits. A PR report needs an explicit `base`.
6. Scope: `design_draft.md` row 152 says verify one PR before expanding to overlap or a dashboard.

## Goals vs. Non-Goals

* **In-Scope Goals:**
  * Argument `head` (optional string). Validated before the index refresh, with `HttpError(400, msg, {code})` (the `invalid_base` convention; MCP and HTTP both surface `{error, code}`): no workspace root or not a repo -> `invalid_head`; does not resolve to a commit -> `invalid_head`; resolves to a different commit than HEAD (full-SHA compare, so branch names and short SHAs are fine) -> `head_not_checked_out`. Omitted: no check.
  * New reply fields (additive, null when unknown): `base_sha` and `head_sha` (from `gate.snapshot.base/head`; if absent, `head_sha` falls back to `headSha(root)` from `src/refresh.js`), `index_sha`, `index_matches_head` (true only when both are known and equal), `working_tree_dirty` (as in `detect_changes`, untracked files count; null outside a repo). `base` is kept and equals `base_sha.slice(0,7)`.
  * Caller items: the Cypher RETURN also takes `type(e) AS type`, and the stored provenance fields `edge-evidence.js` reads. Each caller item gains `call_trust` and `provenance`. `readyIndex` for `callTrustOf` is `refreshed && index_matches_head`, as `locate.js` does. Callers are deduplicated globally on `file:line:symbol`; if one site has several edges the most trusted wins. Other rules are unchanged.
  * `summary` (always present, zero-filled): `files {A, M, D, other}` (renames, copies, T and U go to `M` or `other`), `symbols_changed`, `symbols_removed` (all removed symbols, not only referenced ones), `callers` (distinct sites outside the change set after dedupe), `callers_by_trust {trusted, untrusted}` (sums to `callers`), `callers_complete` (false when the index is stale or refresh failed).
  * Freshness: a stale or unknown index (`index_matches_head` false) forces `clean:false` (a change to the existing field) and adds the note `# caller data from index @<sha7|none>, head @<sha7|none>`, placed first in `notes`. A dirty tree adds `# working tree has uncommitted changes; symbols compared from disk`.
  * Compact renderer (`renderChangeCheck`, `src/compact.js`): after the first line add one line `base <sha7> head <sha7> index <sha7|none> | A<n> M<n> D<n> | changed <n> removed <n> callers <n> (trusted <n>)`. Caller item lines end with ` [trusted]` or ` [untrusted]`. The line prints for clean results too.
  * Schema and description change at `src/tools.js` 746-747 (description mentions `head`).
  * Edge cases covered by tests: detached HEAD, no merge base (`base_sha` null, summary zero), empty diff, `head` as branch, short SHA and full SHA, no repo, null `index_sha`, gate failure (SHA fields null).
* **Out-of-Scope Non-Goals:** PR overlap, dashboard or UI, GitHub API calls, checking out another commit, a new MCP tool or route, changes to the gate, `finish_project`, baselines, existing finding rules or their order, `src/mcp.js`.

## Key Decisions & Staging for Next Steps

Conflicts between lenses, default chosen (change any on request):

* Keep `head` (cheap, existing error convention); the zoom-out lens would drop it.
* Keep `callers_by_trust` with its two keys, `index_sha`, and the file counts on one line.
* Keep one regression assertion each for strict args and the core profile.
* Follow the sibling `html-export-brief.md` staging format.

Tasks for a Haiku implementer, test first. Acceptance: `node --test tests/unit/check-changes-impact.test.js`, then `npm test` (baseline 519 tests, 517 pass, 2 skipped, 0 fail), then one manual check of a real branch against hand counts.

* T1. Tests and fixture: a temp git repo with a known diff (one changed symbol with two callers of different trust, one removed symbol still referenced, one added file, one deleted file), asserting hand-counted summary values. Reuse the existing `check_changes` test setup in `tests/unit/` (find it first).
* T2. `head` validation and the SHA and freshness fields in `src/check-changes.js`.
* T3. Caller query, dedupe, trust and provenance, `summary`, `clean` rule.
* T4. Compact renderer and the schema and description in `src/tools.js`.
* T5. README and CHANGELOG (docs revert with the code), then `npm test`.

Files to create: `tests/unit/check-changes-impact.test.js`. To modify: `src/check-changes.js`, `src/compact.js`, `src/tools.js`, `README.md`, `CHANGELOG.md`, and an existing check_changes test only if it breaks for a documented reason. Do not touch: `src/scan-gate.js`, `src/guardrails.js`, `src/mcp.js`, `src/edge-evidence.js`.

Open checks before T1: confirm the stored edge provenance property names; confirm which `ctx.gate.snapshot` test mocks omit `head`.

Rollout is additive; rollback is reverting the PR.
