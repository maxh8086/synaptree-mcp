# B6. Refactor candidates in `get_architecture`

Draft for owner review. See the [brief](refactor-candidates-brief.md).

## Behaviour

Pass `include_refactor_candidates: true` to `get_architecture` to see up to 10 files and 10 folders worth inspecting. The optional argument is a boolean and defaults to `false`. An omitted or false value follows the existing architecture path and returns its existing fields and MCP text, with no candidate queries or Git work. The REST architecture route accepts the exact query values `true` and `false` for this argument and returns JSON. The dashboard in `ui/src/tabs.jsx` uses the default request. The first release exposes candidates through the tool and its existing REST route.

Rank candidates by recent changes and physical lines. Show distinct external files calling in and called out as context. Defer centrality, transitive calls, quality scoring and automatic refactor recommendations.

## Source and call coverage

Start with indexed `File` nodes in the caller's tenant and project. Use case-sensitive, repository-relative paths with `/` separators, shared by the graph and Git. Reject empty paths, absolute or drive-relative paths, `.` or `..` segments, control characters and paths longer than 512 UTF-8 bytes. Reject ambiguous normalized aliases as `graph_invalid`. Filter out document-only files and endpoints. Apply the existing `TEST_PATH` rule and also exclude basenames matching `test_*.py` or `*_test.{py,go}`. Apply the default and configured index directory exclusions. Single-segment directory rules match whole segments at any depth. Multi-segment rules match from the repository root, as in the indexer. Reuse `langForFile` and exclude unsupported types and the `markdown`, `json`, `yaml` and `toml` language IDs. This leaves source formats such as HTML, CSS and SQL in scope. Exclude basenames whose stem is `changelog` or `changes`, or ends in `.lock`, regardless of the source extension.

Use a case-insensitive generated and vendor filter. Exclude paths under a segment named `generated`, `__generated__`, `vendor` or `third_party`. Exclude source basenames with a `.generated.`, `.gen.`, `.g.`, `.pb.` or `.min.` component, and names ending in `_pb2.py` or `_pb2_grpc.py`. Also exclude a file if one of its first five physical lines has a comment header beginning with `@generated`, `code generated`, `auto-generated`, or `automatically generated`, after stripping indentation and a leading `//`, `#`, `/*`, `*`, `<!--`, `--` or `;` marker. Match those phrases at word boundaries. Unmarked output and unconventional names can escape these rules. The filter applies to every metric.

In `src/indexer.js`, record `physical_lines` and `generated_header` on the `File` node when full source text is available. Count CRLF as one break and also accept LF and bare CR. Include blank lines, comments and the final unterminated line. Empty text has zero lines, and a terminal break adds no extra line. For existing local-source repositories, run a one-time force re-index to backfill these facts. Ordinary refresh can skip unchanged files. Omit potentially eligible rows that still lack either fact and count them in `omitted_files_without_source_facts`. The remaining rows use size ordering in that case.

Use direct `CALLS` from the ready graph, following its existing trust rule. Both endpoints must be in the same tenant and project and map to eligible files. Collect distinct ordered source and target file pairs from the full eligible edge set. Skip same-file pairs. For a file, count each external peer once in each direction. For a folder, count each peer file outside its immediate-parent group once in each direction across all member files. A call between `src/a.js` and `src/sub/b.js` crosses both folder boundaries. Root files are file candidates and can be external peers. The folder list omits a root rollup. Unresolved or inferred references outside `CALLS` are absent.

Finish the legacy architecture read under its existing readiness guard and capture its index revision. Then run the optional candidate read in a separate error boundary covering the entire guarded read, including its final readiness check. Require the candidate snapshot to match the legacy revision before and after the queries. Use one read transaction with a 2,000 ms database timeout for up to two candidate queries. Read at most 5,001 indexed file rows, then at most 100,001 distinct eligible file pairs, with the last row in each limit used for overflow detection. Bound the path projection in the database and treat overlong paths as outside scope. The second query can be skipped with fewer than two eligible files. If either cap is exceeded or either read fails, omit both candidate lists and give the reason. Return the completed legacy response with candidate status `unavailable` on a candidate failure. These limits bound rows sent to the app. The database may scan more edges to deduplicate them.

## History coverage and ordering

Size and call counts describe the indexed graph. Git commit counts describe path history through the captured `index_sha`. On an opt-in with eligible paths and no known coverage failure, first run `git ls-tree -r -z --full-tree <sha>` and require an exact path match to a regular tracked blob (mode `100644` or `100755`) for every eligible path. If any path is missing or has a different mode, skip history and use size ordering for the whole population. With complete membership, local edits, checkout line-ending conversion and an advancing `HEAD` leave history available.

Use the registered repository root with a `.git` directory. Reject linked worktrees, submodule-style `.git` files, legacy grafts and layouts with a `commondir` pointer as `unsupported_git_layout`. Check `.git/shallow` through the filesystem before the first Git read and after each read. Presence at either check yields `shallow_history`. A metadata read error gives `git_error`. Use the explicit Git directory and work tree, disable replacement objects and lazy fetch, and remove inherited Git overrides that can redirect the repository, object database, shallow file or grafts. The filesystem checks launch no Git processes. Traditional full local clones are the supported first-release layout.

Take the upper time bound once at request start, in UTC whole Unix seconds. The lower bound is exactly 90 × 86,400 seconds earlier. After verifying tree membership, run `git log` on the full stored commit ID, with no pathspec, `--no-merges`, `--root`, `--since-as-filter`, `--until`, `--name-status`, `-z`, `--no-renames`, and a 5,001-commit lookahead. Use a NUL-framed header with full commit ID and committer timestamp. The lower bound uses `--since-as-filter` so an old timestamp does not stop traversal before a newer ancestor. Accept both endpoints and check timestamps in the parser. Force name-status only, suppress notes and signatures, disable external diffs and text conversion, and keep filenames literal. Run both Git reads asynchronously through `gitRaw`, each with a 2,000 ms deadline and an 8 MiB cap per output stream. Use byte output and the `C` locale for failure classification. Reject invalid filename encoding rather than decoding it to a different path. Discard partial output on timeout, overrun, nonzero exit or invalid framing. Each opt-in starts at most two Git subprocesses in sequence. The first release uses independent reads for concurrent requests. Sharing reads would require coordinating cancellation and matching the revision and time window.

Count each qualifying commit once for each current path it touches and once per immediate folder with a touched member. Match exact current path strings over all change statuses. History can miss activity under earlier path names.

Compute separate file and folder medians over their full eligible populations, including zero-change candidates. A folder's size sums only its eligible immediate members. Use the middle size for an odd population, the mean of the middle pair for an even population, and `null` for an empty population. With complete history, place recently changed rows at or above their median first, other recently changed rows second, and unchanged rows third. Within each group sort by recent commits descending, physical lines descending and then path ascending using ordinal string comparison. When history is unavailable, order by physical lines descending and path ascending. Apply the display cap after ordering.

For example, two files in `src/core` with 850 and 70 lines changed in five and 12 commits respectively, with one common commit. A 1,400-line file in `src/legacy` changed in zero commits. The file median is 850, so the 850-line file comes first, followed by the 70-line file and the unchanged file. The `src/core` folder shows 920 lines and 16 commits. A peer in `src/legacy` calling both `src/core` files contributes one incoming peer to that folder.

## Output

The opt-in JSON adds the following field after the legacy fields. The sample is a complete one-file result at the repository root.

```json
{
  "refactor_candidates": {
    "status": "complete",
    "reason": null,
    "order": "history",
    "revision": "1234567890123456789012345678901234567890",
    "window_start": "2026-09-03T00:00:00Z",
    "window_end": "2026-12-02T00:00:00Z",
    "omitted_files_without_source_facts": 0,
    "file_median_lines": 850,
    "folder_median_lines": null,
    "file_total": 1,
    "folder_total": 0,
    "files": [{"path":"main.js","physical_lines":850,"recent_commits":5,"calling_files":0,"called_files":0}],
    "folders": []
  }
}
```

Folder rows have the same keys as file rows. Totals count eligible rows before the display cap. `revision` is the full valid recorded SHA or `null`. Always show the requested UTC window. On `history_unavailable`, set `order` to `size` and every `recent_commits` to `null`. Zero requires complete history. On `unavailable`, set `order`, both medians, both totals and the omission count to `null`, and both lists to `[]`. An empty, fully observed scope is `complete` with null order and medians, zero totals, and no Git reads. If potentially eligible rows were omitted for missing source facts, report `history_unavailable` even when no candidate rows remain.

| Status | Reason | When to report it |
| --- | --- | --- |
| `complete` | `null` | The eligible scope is empty or the full requested history was read. |
| `history_unavailable` | `source_facts_missing` | At least one potentially eligible file lacks either indexed source fact. |
| `history_unavailable` | `no_workspace` | The registered local root is absent. |
| `history_unavailable` | `unknown_revision` | The recorded ID is absent or invalid, or Git reports it is absent or fails to resolve to the stored commit. |
| `history_unavailable` | `unsupported_git_layout` | The repository layout is outside the supported local layout. |
| `history_unavailable` | `shallow_history` | A shallow marker was observed. |
| `history_unavailable` | `git_missing` | The Git executable could not be started (`ENOENT` with a valid root). |
| `history_unavailable` | `git_timeout` | A Git read exceeded its deadline. |
| `history_unavailable` | `git_output_limit` | Git exceeded the byte cap. |
| `history_unavailable` | `path_not_tracked` | An eligible graph path is absent from the indexed tree or is outside its regular tracked files. |
| `history_unavailable` | `git_commit_limit` | The lookahead commit was observed. |
| `history_unavailable` | `git_error` | Any other Git, filesystem metadata, or parse failure. |
| `unavailable` | `graph_timeout`, `graph_file_limit`, `graph_pair_limit`, `graph_invalid`, `graph_error` | The candidate read timed out, hit its file or pair cap, found ambiguous path rows or invalid facts, or otherwise failed, including a readiness change. |

Use the first observed graph failure. Check history prerequisites in table order through `shallow_history`. After each Git read, give a shallow marker precedence over subprocess outcomes. Classify subprocess failures before interpreting output. Require valid framing before checking membership or the commit lookahead. Keep raw Git stderr out of the response.

Use the existing MCP dispatcher. In `src/tools.js`, let the architecture-specific optional string `format` take precedence over the shared compact enum in the strict MCP schema. Validate `compact` and `json` only when candidates are requested. MCP defaults to compact for the opt-in, while REST returns JSON. Preserve previously accepted direct and REST calls with the opt-in disabled, where `format` was ignored.

When candidates are absent, return the existing `JSON.stringify(out, null, 2)` from the MCP renderer. In compact opt-in output, print the legacy pretty JSON first, then a `refactor candidates` line with status, reason when present, order, revision, and window. Print `files <shown>/<total> median <lines>` and the equivalent `folders` line. Add one row per result with the JSON-quoted path, lines, commits, calling files and called files. Escape C1 controls and U+2028/U+2029 as in the linked-notes renderer. Render nulls as `unknown`. Show the number of files omitted for missing source facts when positive. `format: "json"` returns the full result as JSON.

## Tasks and acceptance

Implement in order. Record each command result and the implementation commit in this design. Use temporary local Git repositories and graph doubles for unit tests. The unit suite runs through `npm test`. Run any graph measurement with a disposable database and explicit test connection settings. Never load `.env` or connect to its Neo4j.

1. **Record source facts.** Edit `src/indexer.js` and add `src/refactor-candidates.js` for source facts and shared eligibility. Cover line endings and empty source, generated and test rules, unsupported paths, and the same multi-segment exclusion at the root and deeper in the tree. Verify that unchanged refresh can skip legacy rows, force re-index adds facts for locally available source, and rows still missing facts yield size fallback. Acceptance `node --test tests/unit/indexer.test.js tests/unit/refactor-candidates.test.js`.
2. **Read and count history.** Edit `src/refactor-candidates.js` and `src/git.js`. Add optional process limits and failure classification while preserving existing `gitRaw` behavior. Use real Git fixtures for cutoff endpoints, non-monotonic dates, future commits, merges, root commits, repeated touches, current-path counts after a rename, clean LF blobs with a CRLF checkout, dirty tracked files, advancing `HEAD`, missing tree membership, missing or unresolvable recorded revision, and shallow history. Cover missing Git, timeout, output and commit caps, invalid framing, unsupported layouts, shallow status changing during a read, and subprocess counts including a skipped history read. Acceptance `node --test tests/unit/refactor-candidates.test.js tests/unit/git-raw.test.js`.
3. **Expose the view.** Edit `src/tools.js`, `src/refactor-candidates.js`, `src/compact.js` and `src/server.js`. Cover opt-in through the existing MCP dispatcher and REST route, MCP format validation and rendering, REST boolean parsing, and byte parity for valid legacy MCP and previously accepted direct and REST calls. Verify zero candidate queries and Git work for omitted and false opt-ins, and zero candidate Git work during routine and search-triggered refreshes. Cover scoped endpoints, repeated edges and sibling commits, nested folders and root files, medians and tie-breaks, both orders, deterministic top-10 results, empty scope and graph caps. Verify that candidate timeout, errors and a readiness change after the candidate queries preserve the completed legacy response. Acceptance `npm test`.
4. **Measure before merge.** Add `tests/unit/refactor-candidates-cost.test.js` with an explicitly enabled disposable graph fixture and a temporary Git repo, then record the results here. Acceptance `node --test tests/unit/refactor-candidates-cost.test.js` with `SYNAPTREE_TEST_NEO4J_*` set for the disposable graph and the measurement test reported as passed. The default unit suite skips this database fixture.

## Cost to measure

Measure small, representative and near-limit fixtures. Record indexed file count, distinct eligible file pairs, qualifying Git commits and Git output bytes. After three warm-up runs, measure 20 alternating calls per mode and report median and p95 wall time for default, opt-in complete and opt-in fallback. Measure duration and starts for each Git read, candidate query count and duration, returned graph rows, response bytes for JSON and compact text, and database hits from an isolated `PROFILE` of the candidate queries. Run four concurrent opt-ins against the same project and record starts and peak concurrent children for both tree and history reads, with totals across both. Exercise forced timeout and cap cases and record elapsed time and whether fallback was returned. The proposed caps and deadlines are release bounds on the specified work. Review measured end-to-end overhead with the owner before merge. Measurements and acceptance results are pending.
