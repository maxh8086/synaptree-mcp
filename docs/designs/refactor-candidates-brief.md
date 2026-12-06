# B6 Refactor Candidates

## Overview

Six-lens EGM brainstorm synthesis, 2026-12-02. The owner has confirmed the hypothesis. The owner approved the history, concurrency and MCP implementation constraints reflected in the [design](refactor-candidates-design.md).

B6 helps maintainers choose which source areas to inspect for refactoring. An opt-in view in `get_architecture` would return short file and folder lists with physical lines, recent Git changes, and the counts of distinct external files calling in and called out. Recent changes and size would determine the order. Call counts would give maintainers context for deciding where to inspect next.

## Analysis

The current `get_architecture` implementation in [src/tools.js](../../src/tools.js#L802) returns labels, edges, languages, and symbol hotspots. It uses trusted `CALLS` edges within the active tenant and project, excludes test endpoints, and returns the top 10 distinct symbols in each direction. The description mentions folders, but the response has no folder list. File and folder coverage would require aggregating the full eligible edge set because the limited symbol results omit edges needed for those counts.

Three objections drive the proposed design.

1. **Request cost and compatibility.** Git traversal can increase tool latency, block the server if run synchronously, and repeat across concurrent requests. Use an additive opt-in with up to two asynchronous, bounded Git reads per call and size ordering when history is unavailable. Run each call independently in the first release. Measure latency, deadlines and caps before release.
2. **Incomplete or mismatched evidence.** A shallow clone, capped scan, missing Git data, or an eligible path missing from the indexed tree can make active files appear quiet. Repeated edges and commits touching multiple siblings can inflate counts. Recommend explicit history coverage, unknown values for incomplete change counts, and distinct external file and commit counts using indexed graph facts for size and calls and the recorded index revision for path history. Use size ordering when coverage is incomplete.
3. **Size must affect selection.** With churn ordered first and size used only for ties, a large established area would rarely move ahead of a frequently edited small file. Recommend putting active candidates at or above the median size first, then the remaining active candidates, then dormant candidates. Within each group, sort by recent change count descending, physical lines descending, and path ascending. Compute the median separately for eligible files and folders. The owner should confirm that this priority fits the intended inspection workflow.

For example, suppose a 70-line file changed 12 times, an 850-line file changed five times, and a 1,400-line file had no changes. The median is 850 lines, so the recommended order is the active 850-line file, the active 70-line file, then the dormant 1,400-line file. Churn still distinguishes candidates within a size group. The tool would expose the input measures and describe the ordering rule.

### Alternatives considered

- Keep the symbol hotspots as the sole inspection aid. They remain useful for following call relationships after a maintainer selects an area, while B6 would add file and folder granularity.
- Order by churn alone or churn with size as a tie-breaker. Both are easy to explain, but frequent edits dominate the result. Separate churn and size views leave the comparison to the maintainer and add more lists to scan.
- Order by coupling or centrality. That would prioritize dependency structure while answering a different question from recent maintenance activity. Keep direct coupling visible as context and defer centrality.
- Compute change history at index time. This lowers request cost but adds indexing work and freshness rules. Revisit that approach if the measured cost of on-demand calculation warrants it.

## Goals and non-goals

- Provide short, deterministic file and folder lists that guide a maintainer to areas worth inspecting.
- Use the same production-source scope for size, Git activity, and trusted direct call counts. Exclude tests and report the limitation that unresolved calls are absent from the counts.
- Preserve the existing `get_architecture` response and request path for callers who leave the view disabled.
- Defer automated refactor recommendations, a single quality score, transitive call analysis, and centrality.

## Key decisions and next steps

### Proposed data flow

1. Resolve the indexed production source file set for the tenant and project with normalized, nonempty repository-relative paths. Reuse the existing test and index exclusions. Exclude known generated and vendored files, lockfiles, changelogs, and other non-source files. Define how to recognize generated or vendored files during design and document any gaps. Use physical lines from the indexed graph. A one-time force re-index backfills source facts for existing repositories with local source. Omit rows that still lack these facts and use size ordering for the remaining rows. Count each text line once, including blank and comment lines. Include the final line if it lacks a newline. Group files by immediate parent, omit the root-wide rollup, and sum the included member file sizes for each folder. Root-level source files remain eligible for the file view.
2. Aggregate trusted direct `CALLS` edges with both endpoints in the eligible set. For a file, count distinct other files on each side of its boundary. For a folder, count distinct files outside the folder across all member files. Repeated edges from the same caller count once and calls between siblings inside a folder add zero to its external counts.
3. For Git-based ordering, first check that every eligible graph path is a regular tracked file at the captured `index_sha`. Then count distinct non-merge commits reachable from that revision with committer timestamps in the preceding 90 days through request time. Count each commit once per current file path it touches and once per folder if it touches any included member. Missing membership or an unavailable revision or history window triggers size ordering for the whole list. Local edits and an advancing `HEAD` leave history available when membership and history are complete.
4. Return additive coverage metadata and the short lists. Recommend up to 10 entries each. Use a complete window for Git-based ordering. For a shallow, capped, or unavailable window, return graph-only lists ordered by physical lines and path, label the fallback, and return unknown recent change counts. Reserve zero for a complete window with no qualifying activity. Keep coverage and timing diagnostics available for verification.

The response should let a maintainer select a reported path and inspect its symbols and trusted call relationships using existing symbol search and call tracing. Treat the folder view as useful only if a worked example shows what it reveals beyond the file list.

### Acceptance checklist for implementation

- [ ] Verify legacy byte parity for omitted and false opt-ins through supported MCP, direct and REST calls, with zero candidate queries or Git work. Routine and search-triggered refreshes perform zero candidate Git reads. Opt-in callers receive at most 10 files and 10 folders with deterministic tie-breaking and clearly labeled coverage.
- [ ] The worked fixture orders the active large, active small, and dormant large paths as shown. Verify stable tie-breaking and a folder result that exposes shared callers or shared activity across files.
- [ ] Repeated edges from one peer count once, calls inside a folder count zero toward its external peers, and a commit touching multiple included siblings counts once for the folder. Verify that tests, known generated and vendored files, lockfiles, and changelogs contribute to none of the candidate metrics, and that physical line counts follow the agreed rules.
- [ ] Verify the 90-day cutoff, exclusion of merge commits, current-path rename behavior, missing tree membership, a missing recorded revision, clean LF blobs with a CRLF checkout, and the indexed revision rule when `HEAD` advances. Exercise complete, shallow, capped, and unavailable history. Incomplete windows show graph-only ordering and unknown counts.
- [ ] Measure request duration and Git deadlines and caps on representative repositories. Run four concurrent opt-ins and record starts and peak concurrent children for both Git reads. Verify that Git failures and readiness changes after candidate queries preserve the completed baseline response.

Evidence at this stage consists of the inspected `get_architecture` code and six completed Goldfish reviews covering design critique, codebase details, scope, comprehension, implementation readiness, and structure. The examples and checklist describe expected behavior for future verification. Implementation, runtime measurements, and acceptance checks are pending. The design defines the interface, coverage rules and measurement plan.
