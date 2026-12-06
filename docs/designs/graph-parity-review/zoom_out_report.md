# Stage 5 — Initial zoom-out review

Reviewed the full design draft and both linked context documents using the EGM zoom-out standard.

| ID | Severity | Draft lines | Finding and action |
| --- | --- | --- | --- |
| Z1 | Major | 7–15, 34–36, 84 | Specify the first-release behavior of existing affected readers, including `locate` and one-symbol `trace_path`, with old, interrupted, and ready indexes. Preserve their contracts and verify the reproduced false callers disappear after rebuilding. |
| Z2 | Major | 46, 56–58, 95 | Compare scoped refresh with generation publication. A project-wide compare-and-retry can discard repeated work under concurrent edits. Specify a progress condition or bounded pending behavior. |
| Z3 | Major | 64–71, 87–95 | Set measurable before/after workflows and thresholds for schema tokens, replies, calls, rereads, and code indexing and query costs under note workloads. |
| Z4 | Nit | 80–89 | Prove a narrow cross-origin note link and backlink through MCP and the UI before extending coverage to legacy, recovery, and over-cap browsing. |
