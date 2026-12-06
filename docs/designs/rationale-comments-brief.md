# B4 rationale comment extraction

- **Author** EGM brainstorm contributors
- **Date** 2026-12-02
- **Status** Brainstorm for owner review

## Overview

B4 follows [Item 11, Rationale and ADR links](../item-11-rationale-links-plan.md), which added explicit links from authored notes to indexed symbols and deferred comment extraction. B4 would let someone using `locate` find rationale written beside a declaration in source code.

Recognize `WHY:` and `NOTE:` in parser-recognized comments immediately above declarations. Anchor each recognized comment to its repository-relative path and line range in the indexed revision. Add a symbol link only when placement identifies exactly one indexed symbol. Keep the anchor without a link when there are zero or multiple qualifying symbols. Surface the results through `locate` from a ready, fresh code index.

There is no real repository demand for B4. The owner chose to prove the behavior using made-up examples only.

## Analysis

### 1. The comment and declaration must come from the same indexed source

A line number can point at the wrong code if an editor changes a file during indexing or if a checkout has local edits under the same commit. A ready, fresh index built before B4 could also return an empty list simply because it never extracted comments.

The proposed rule is to derive anchors from the exact source bytes the parser used for symbols and publish them with that index revision. Check readiness, policy, freshness, and revision stability using Item 11 as the starting point. Track whether that revision includes B4 coverage. A successful covered lookup may return zero matches. An older, imported, stale, rebuilding, changing, or unreadable index needs an unavailable result, and a capped or partly covered lookup needs to say so. Preserve the normal `locate` result when the rationale lookup fails.

### 2. An anchor without a symbol link needs a way to be found

A symbol lookup can find comments linked to that symbol. It has no reliable route to a comment whose placement identifies zero or several symbols. Returning unlinked comments on every symbol hit in the same file would imply a connection the parser could not establish.

The owner needs to choose which `locate` input should find an unlinked anchor. The proposal is a bounded file lookup by exact repository-relative path, with a line range if the existing interface supports it. Check whether the current interface can express that lookup before asking to expand it. If a new lookup is required, the owner must decide whether to approve that scope or defer the proof of the full `locate` behavior.

### 3. Synthetic success does not establish a reason to ship

Fixtures can show that the parser finds the intended comments, keeps uncertain links out, and reports reliable coordinates. They cannot show who needs this result or how often it would be used. Shipping would add indexing work and a public output contract that clients could rely on.

The owner can defer B4 or approve a limited synthetic proof with a separate decision on shipping. Before considering rollout, name a concrete retrieval task for a real repository and explain where authored notes or existing source navigation fall short.

### Secondary findings

- Define “immediately above” for the first supported parser. Decide how blank lines, ordinary comments, decorators or attributes, multiline blocks, repeated markers, empty marker text, and declarations sharing a line affect the result. Use one-based inclusive ranges if consistent with the existing index conventions. A marker inside a string is a fixture for parser false positives.
- Decide what `locate` returns. The smallest proposed result carries the tag, path, line range, indexed revision, and optional canonical symbol. Returning comment text also requires a byte limit, project source visibility checks, and safe rendering of multiline text and control characters. Agree on stable ordering and result caps and show when records are omitted. Compact and JSON output should convey the same results and coverage.
- Index-time extraction can bind comments to the same source snapshot as symbols and keep lookup work bounded. Parsing during `locate` adds work per request and would need access to the exact indexed bytes. Authored notes already support deliberate symbol references and can cover some retrieval needs. Deferral avoids an index and output change while demand is unknown.

## Goals and non-goals

- Demonstrate parser-recognized marker extraction, revision-bound source anchors, unique symbol linkage, and discovery through `locate` using only synthetic fixtures.
- Keep code comments owned by the code index and authored link intent owned by the existing note system. Item 11 authored backlinks, legacy ADRs, and `check_changes` are outside B4.
- Leave broader language support, cross-file comment search, an index backfill, and a production rollout outside the proposed proof. The brief leaves storage design open.

## Key decisions and next steps

1. Choose one parser already used by the index and agree on its exact placement rules and the cases the synthetic proof must pass. Decide what real retrieval need would justify revisiting rollout.
2. Approve the rule for publishing anchors and symbols together. Choose how `locate` communicates complete, incomplete, and unavailable coverage, including indexes created before B4.
3. Choose the `locate` input that can retrieve an unlinked anchor. Confirm whether the output includes comment text and agree on the limits.

### Proposed verification after approval

- Through the public `locate` path, show a synthetic comment linked to one eligible symbol and an unlinked comment found by file. Cover zero and multiple eligible symbols, comment-like strings, and the placement rules approved for the parser.
- Verify path, inclusive line range, and revision against the bytes used by the parser. Edit, move, and delete a comment across rebuilds. Simulate an edit during indexing and a changed revision during lookup to check that no response mixes revisions.
- Prove that a ready, covered lookup with zero matches differs from older, imported, stale, rebuilding, failed, and partial coverage. Verify ordinary code results and Item 11 backlinks still work if rationale lookup fails.
- Compare compact and JSON responses for the same fixtures, including deterministic ordering and truncation. If text is exposed, exercise Unicode, multiline content, and control characters within the agreed bounds.

These checks are proposed. They have not been run.

## Review lenses

Six independent EGM reviews informed the brief. The design critic examined coupling and lookup cost. Codebase details examined coverage and diagnosis. Zoom-out challenged the need to ship. Comprehension tested authoring and discoverability. Implementation readiness examined older indexes and rebuilds. Structural review examined parser rules and maintainability.
