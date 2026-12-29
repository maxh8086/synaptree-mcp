---
name: synaptree
description: Use Synaptree MCP code-graph, symbol tracing, document search, and repository guardrails for codebase exploration and safe edits.
---

# Synaptree Codebase Intelligence

Use Synaptree MCP tools to explore, trace, and verify codebases before making edits.

## 1. Check Index Health First

1. Call `index_status` for the current project (checkout folder slug).
2. If the index is missing or stale, call `index_repository` before relying on graph results.

## 2. Symbol Discovery & Tracing

- **`locate`**: Find where a symbol is defined and who calls it in one call.
- **`search_graph`**: Search symbols (`Function`, `Method`, `Class`, `Interface`, `Route`, `Type`, `Module`, `File`) by name or regex pattern.
- **`search_code`**: Search file contents by regex.
- **`trace_path`**: Trace callers (`inbound`) or callees (`outbound`) up to a given depth.
- **`get_code_snippet`**: Read the exact source lines for a `qualified_name`.
- **`get_architecture`**: Get a high-level summary of counts, layers, entrypoints, and hotspots.
- **`query_graph`**: Run read-only Cypher queries scoped with `$user_id` and `$repo_name`.
- **`check_changes` / `check_overlap`**: Inspect impact of local edits or branch collisions.
- **`check_commit_signing`**: When commits show Unverified on GitHub: returns checks to run on the user's machine; show the user only the missing steps and never create keys, enter passphrases or upload for them. SSH signing is not covered.

## 3. Guardrails & Repository Contracts

- Before creating new files in lookup-gated locations, call `get_repo_contracts` (or `locate` / `search_graph` / `search_code`) so the guard hook records the lookup.
- Use `validate_path` to check root-relative create or modify paths against repository hygiene rules.
- For phase-gated workflows, use `guardrail_status`, `record_decision`, `set_phase`, `create_doc`, `link_doc`, `manage_ledger`, `claim_task`, `complete_doc`, and `finish_project`.
