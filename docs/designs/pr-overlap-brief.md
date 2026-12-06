# PR overlap (item 13 stage 2): `check_overlap`

* **Author:** Claude (Sonnet 5.5), after an Opus consult and six Goldfish lenses
* **Date:** 2026-12-02
* **Status:** draft, awaiting user approval of the design

## Overview

`check_changes` reports one checked-out tree against one base. It cannot say whether two local branches will collide, or whether one should merge first. This item adds a read-only tool `check_overlap` that takes 2 to 4 local branches in the same checkout and reports, per pair, what they share and whether git can merge them without a textual conflict. It writes nothing to the repo, work tree, index, refs, object store or graph. In stage 1 it does not guess a merge order, and it never says two branches are safe to merge.

Terms:

* **ref**: a local branch, tag or commit that resolves to a commit.
* **pair**: two refs, in input order.
* **pair merge-base**: `git merge-base A B`.
* **stacked**: one ref is an ancestor of the other.
* **level**: the highest-ranked rule that fired for a pair (table below).
* **risk**: `high | medium | low | unknown` for a pair. Never "safe".
* **merge-tree**: `git merge-tree --write-tree`, git 2.38 or newer.
* **skipped**: a file not compared, with a reason (`over_cap`, `unsupported_language`, `binary`, `submodule`, `read_failed`).

## Analysis

1. Only `symbolsOf` and the name-status parse in `check_changes` could serve several refs, and both are module-private. Symbols for a non-checked-out ref need extraction from git blobs, which is new machinery, so stage 1 does no symbol work.
2. Graph caller edges exist only for the indexed commit. A name match is not a graph edge and has no edge provenance (`EDGE_PROVENANCE` has four values and a test pins them).
3. A merge conflict is symmetric. Order matters only when one branch depends on or is rebased over the other. The honest first answer is: will they collide, where, and are they stacked.
4. `merge-tree --write-tree` writes objects. To keep "writes nothing", it must write to a temporary object directory with the repo objects as an alternate. This is untested on Windows here.
5. `git()` in `src/git.js` returns null on any non-zero exit, hides stdout and takes no env. merge-tree exits 1 on conflict, so a new helper is needed.
6. `design_draft.md` row 152 defines overlap as shared files, shared changed symbols and shared callers. The item 13 brief lists "PR overlap" and "a new MCP tool" as non-goals. This brief supersedes those two lines for stage 2.
7. Evidence is textual and file-level only. Config, lockfiles, migrations, schemas and unsupported languages show at most as shared files.

## Goals vs. Non-Goals

### Out of scope (stage 1)

* GitHub or other remote APIs, fetching, remote-tracking refs.
* Checkout, switch, stash, or any write to work tree, index, refs, objects or graph.
* Semantic, build or test conflict detection; auto-merge.
* A dashboard, an HTTP route, changes to `check_changes` behaviour, a `CORE_TOOLS` entry.
* A merge-order recommendation (`order_hint` is reserved and always null).
* Graph callers, name-match dependency edges, symbol-level overlap, a `base` argument.

### In scope

**Input.** Tool `check_overlap`, args `{project, refs: string[2..4], max_findings = 20 (1..100)}`. Each ref resolves once to a full SHA. Errors are `HttpError(400, msg, {code})`: `invalid_ref` (starts with `-`, or no commit), `duplicate_ref` (same resolved SHA), `not_a_repo`, `workspace_unavailable`. Paths are repo-relative; if the MCP root is a subdirectory, normalise or return a 400 (decide at T0). Unrelated histories give `no_merge_base` for that pair.

**Levels (single source of truth).**

| # | Rule | Severity | Meaning | Evidence |
|---|---|---|---|---|
| 1 | `textual_conflict` | ERROR | merge-tree reports conflicted paths | merge-tree on the pair |
| 2 | `stacked` | INFO | one ref contains the other; overlap is by construction | `merge-base --is-ancestor` |
| 3 | `shared_file` | INFO | both changed the same file since the pair merge-base, no conflict | commit diffs only |
| 4 | `shared_sensitive_path` | INFO | shared file matches a migration, lockfile, manifest or config pattern | path patterns |

`pairs[].level` is the lowest-numbered rule that fired, else `none`. A stacked pair reports only `stacked`.

**Risk per pair.** `high`: `textual_conflict`. `medium`: `shared_sensitive_path`. `low`: only `shared_file` or `none`, with nothing skipped. `unknown`: merge-tree did not run or timed out, a file was skipped, or the cap was hit (outranks `low` and `medium`, not `high`). Stacked pairs are `low` with reason `stacked`. Summary risk is the highest pair risk.

**Output.**

```
{ scope: "textual + file evidence only; not semantic, build or test",
  refs[]:  {ref, sha, files, skipped: [{file, reason}], truncated},
  pairs[]: {a, b, merge_base, level, risk, stacked, textual_conflicts: string[]|null,
            shared_files, order_hint: null, order_hint_status: "not_computed"},
  items[]: {severity, rule, where, message, refs: [a, b]},
  summary: {pairs, by_level, files_not_compared},
  notes[], truncated, omitted }
```

Pairs keep input order. Items sort by severity, `where`, rule (code-point order). `max_findings` caps `items` with `truncated` and `omitted`. The compact render (`renderOverlapCheck`) starts with the scope note, for example:
`# textual + file evidence only | 2 refs, 1 pair | high 1`

**Caps.** 200 changed files per ref (sorted by path, extras `over_cap`) and a total deadline that sets `unknown` with a note.

**Must never** (each maps to a named test):

1. Check out, switch, stash or fetch.
2. Write the work tree, `.git/index`, refs or object store (snapshot equality, including `count-objects`).
3. Leave a temp object directory behind, even after a failure.
4. Index, refresh the graph, or run the gate.
5. Use graph callers or name-match evidence in stage 1.
6. Emit `risk: safe`, or `low` when anything was skipped or merge-tree did not run.
7. Read the working tree to make a claim about a ref.
8. Accept a ref starting with `-`.

## Key Decisions & Staging for Next Steps

* New tool, not a mode of `check_changes`.
* Pairwise merge-base only; a shared `base` is deferred.
* Textual conflict is the only ERROR. `symbol_both_changed` returns in stage 2 as WARNING.
* Cut from stage 1: `shared_caller`, `depends_on_changed`, `order_hint`, `behind_base`, `differs_from_upstream`, `callers_available`, the blob cache.
* Keep `--write-tree` with a temp object dir only if a Windows test passes at T0; otherwise use the legacy three-argument merge-tree and label results "possible conflict".
* Reserve `order_hint` and `order_hint_status` now so stage 3 is additive.
* Extract shared helpers (`symbolsOf`, `eol`, `rel`, `short`, `clip`) into one module only when stage 2 needs them; stage 1 needs none.
* Stages: 1 this brief; 2 `symbol_both_changed` via `git diff --raw` blobs, cache keyed by blob SHA plus path, `cat-file --batch`; 3 `depends_on_changed` and a topological `order_hint` only if real use asks.

Open checks before T1:

1. T0: record `git --version`, the merge-tree probe (exit 129 means unsupported) and a clean `npm test` baseline in a fresh worktree off `main`.
2. Windows test of the temp object dir plus alternates (`path.delimiter`, alternates file contents, cleanup of read-only loose objects).
3. Root versus repo toplevel path handling.
4. A merge-tree timeout for a large repo.

Tasks for a Haiku implementer, test first:

* **T1.** `tests/unit/check-overlap.test.js` with a temp-repo fixture: `main` has `src/lib.js`, `src/other.js`, a 10-line `docs.txt`. Branches: two editing the same `docs.txt` line differently; two editing different lines of `src/other.js`; one stacked on another; one adding `src/new.js`; two changing `package-lock.json`. Cover each level and risk, stacked, unrelated histories, a leading-dash ref, a short SHA, a tag, the cap (injected small cap), an unsupported-git seam, the compact text, registry tests (in `TOOLS`, not `CORE_TOOLS`, strict args, `refs` of length 1 and 5 rejected), the never-write snapshot test and temp-dir cleanup. Acceptance: it fails only because the module is missing.
* **T2.** `gitRaw(root, args, {env, timeout})` in `src/git.js` returning `{code, stdout, stderr}`, `GIT_OPTIONAL_LOCKS=0`; `git()` untouched.
* **T3.** `src/check-overlap.js`: validation, pairwise merge-base, stacked, diff, merge-tree adapter with probe and temp dir, levels, risk, reply.
* **T4.** `renderOverlapCheck` in `src/compact.js`; registration in `src/tools.js` next to `check_changes`.
* **T5.** README, CHANGELOG, `design_draft.md` row 152, `npm test` against the T0 baseline, then one manual run on two real branches against a hand-run `git merge-tree`, with `git status` and `count-objects` unchanged.

Files to create: `tests/unit/check-overlap.test.js`, `src/check-overlap.js`. To modify: `src/git.js`, `src/tools.js`, `src/compact.js`, `README.md`, `CHANGELOG.md`, `docs/designs/design_draft.md`. Do not touch: `src/mcp.js`, `src/edge-evidence.js`, `tests/unit/edge-evidence.test.js`, `src/scan-gate.js`, `src/check-changes.js`.

Rollout is additive; rollback is reverting the PR.
