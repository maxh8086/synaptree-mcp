# PR overlap stage 2 (symbol overlap) and the stacked order hint

* **Author:** Claude (Sonnet 5.5)
* **Date:** 2026-12-02
* **Status:** approved by the user on 2026-12-02
* **Builds on:** [stage 1 brief](pr-overlap-brief.md), merged as PR #42 (`53deea6`), code in `src/check-overlap.js`
* **Supersedes in stage 1 brief:** rule 6 treatment of `unsupported_language` (now separate from `skipped`), and the planned blob-SHA cache (cache is per call, by `commit:path`)

## Overview

Add `symbol_both_changed` to `check_overlap`, and give an order hint only when git ancestry proves it. Same arguments, read-only, never "safe". No dashboard, HTTP route or graph read.

**Deferred:** import-based order hints (`imports_added_export`), `imports_removed_symbol`, `cycle`, topological order across refs. The extractor keeps raw clipped import text and no export flag, so this needs real import and export analysis, and no real use has been cited.

## Which pairs and files

Files both refs changed since their pair merge-base (`shared_files`). Stacked pairs and pairs without a merge base are not analysed. Pairs with conflicts, a failed merge-tree or legacy merge-tree are still analysed. All stage 1 comparisons for all pairs run first; symbol work runs after, and checks the deadline before each read and parse.

**Languages (allowlist):** JavaScript, TypeScript (including TSX), Python, Dart. A language stays on the list only if its tests for two added methods and for decorators or annotations pass; otherwise remove it and say so. Everything else is `unsupported_language`.

## Reading blobs

Absence comes from the A or D status in `changedSince`, not from a git exit code. Check `git cat-file -s` first (over 1 MB is `too_large`), then `git cat-file blob`. Symlink and submodule modes are `not_regular`, content with a NUL byte is `binary`, any other failure is `read_failed`. Line endings are normalised.

## Symbol identity and own text (`src/symbol-diff.js`, new)

* Returns a status (`ok` or `parse_failed`) plus symbols with parent links. A null extraction or a tree with an error node is `parse_failed`, never an empty map. A test seam forces failure.
* `check_changes` is not changed; the new module does not reuse its private `symbolsOf`, so its behaviour cannot move.
* Qualified names are reported without the project prefix. Duplicate names (the builder adds `~<line>`) are grouped by unsuffixed name and compared in order of appearance.
* Own text is the symbol's lines minus child ranges, with blank lines ignored. Decorators, annotations and leading comments directly above a child belong to the child. If a child shares a line with its parent, that line stays in the parent.
* Code outside symbols (imports, top-level statements, plain constants) is not compared; a note says so.
* Parse trees are checked for disposal before adding many parses.

## Rule, level and risk

`symbol_both_changed` (WARNING): both sides changed the same symbol relative to the base (`modified`, `added`, `removed`), unless both ended identical. Item: `where` = file path, message `both branches changed <symbol> (<a kind> / <b kind>)`, `refs: [a, b]`.

Level order: `textual_conflict` > `stacked` > `symbol_both_changed` > `shared_file` > `none`.

| Condition (first match) | risk | risk_reason |
|---|---|---|
| conflicts | high | textual_conflict |
| merge-tree not run, legacy, files skipped, or a stage 1 reason | unknown | as stage 1 |
| an allowlisted file is not compared (`read_failed`, `parse_failed`, `too_large`, `deadline`) | unknown | symbols_not_compared |
| `symbol_both_changed` | medium | symbol_both_changed |
| sensitive shared path | medium | sensitive_path |
| otherwise | low | as stage 1 |

`unsupported_language`, `binary` and `not_regular` do not change risk, because the file comparison and merge-tree still ran.

## Output

* `pairs[].shared_symbols: [{file, symbol, a, b}]`; null when not analysed, `[]` when analysed with no finding. Capped at 100 per pair with `shared_symbols_truncated`.
* `pairs[].symbols_not_compared: [{file, reason}]`, separate from `skipped` and `files_not_compared`.
* `scope`: `textual, file and symbol evidence; not semantic, build or test` (constant, test and tool description change).
* `order_hint`: `{first, then, reason: 'stacked'}` for stacked pairs, else null. `order_hint_status`: `from_stacking`, `no_evidence` (analysed, nothing proven; order may still matter) or `not_computed` (no merge base or failed pair).

Compact render adds, under each pair:

```
symbols both changed: src/lib.js total (modified/modified)
symbols not compared: docs.txt (unsupported_language)
order: main-fix before feature-x (stacked)
```

## Must never

No checkout, switch, stash or fetch. No write to the work tree, index, refs, object store (outside the removed temp directory) or graph. No indexing. No graph callers or name matches as evidence. No `safe`, and no `low` when an allowlisted check did not run. No working-tree reads. No ref starting with `-`.

## Limits

Renames and moves between files are not matched. Alternative considered: mapping diff hunks to symbol ranges; rejected because it reports a container for any child edit unless own ranges are computed anyway.

## Tasks (tests first)

1. Tests: same function edited on different lines (medium); two methods of one class and two added methods (no finding); decorators; duplicate names; identical edits; modify/remove; add/add; Python and Dart cases; unsupported file; `parse_failed`, `too_large`, `read_failed`, deadline (unknown); legacy mode; CRLF vs LF; stacked hint; compact output; never-write snapshot.
2. `src/symbol-diff.js`.
3. `src/check-overlap.js` (two-pass order, levels, risk, reply) and `renderOverlapCheck` in `src/compact.js`.
4. `src/tools.js` description, README, CHANGELOG.
5. `npm.cmd test`, then one manual run against two real branches.

Do not touch `src/mcp.js`, `src/edge-evidence.js`, `src/scan-gate.js`, `src/check-changes.js`.

## Addendum 2026-12-02: import-based order hints (requested by the user; not Goldfish reviewed)

Follows the review fix for blocker B3.

* JavaScript and TypeScript files only. Use `extractAst` and `resolveSpec` from `src/ast.js`, not raw import strings. The file set per commit comes from `git ls-tree -r --name-only`.
* Compare export sets, not symbols. Ref A "adds export X in file M" when A exports X from M and the merge base does not. "Removes" is the reverse.
* `imports_added_export`: B has a named import or named re-export of X resolving (in A's tree) to M, which the base version of that file in B did not have, and B's own M does not export X. Hint: A before B, `reason: "imports_added_export"`, `evidence: [{file, symbol}]`, status `from_import`.
* `imports_removed_symbol` (WARNING item, level `imports_removed_symbol` ranked just below `symbol_both_changed`, risk `medium`): B newly imports X from M and A removed that export. No order fixes it.
* Both directions give status `cycle`, hint null. A candidate file that cannot be read or parsed, or the deadline, gives status `incomplete`, hint null, unless a cycle was already proven. Status order: `cycle`, `incomplete`, `from_import`, `no_evidence`. `incomplete` does not change risk.
* No evidence, never a guess, when M uses `export *`, for default or namespace imports, `require`, dynamic import, path aliases or bare specifiers.
* Candidate files: files each side changed since the merge base (existing caps), read as blobs with the existing size limit. Runs after the symbol pass. Stacked pairs keep `from_stacking`.
* Hints are per pair; there is no combined order across three or four refs.

## Corrections 2026-12-02 (supersede the addendum where they differ)

* "Added" and "removed" are judged against what the specifier resolved to in the merge base. A specifier that resolves to a different existing file in the importing ref gives no evidence.
* A module with export forms that are not recorded is opaque, like `export *`. Only top-level exports count.
* Status order: `cycle`, `removed_import`, `incomplete`, `from_import`, `no_evidence`. A removed import gives no hint.
* An unfinished import check makes risk `unknown` (`imports_not_checked`).
* One `git ls-tree` per commit; importers are read first and export targets on demand.
