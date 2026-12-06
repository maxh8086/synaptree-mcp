# Goldfish Review Report

**Target** [B6. Refactor candidates in `get_architecture`](refactor-candidates-design.md#L1-L94)

**Verdict** Revise before owner approval. Three blockers and four major findings. Six reviewer lenses contributed to this report. Source inspections and the Windows checkout observations are evidence about the current repository. All proposed fixture results and measurements remain pending.

## Blockers

### 1. The snapshot proof exceeds the required history coverage

**Reviewer lenses** Design Critic, Codebase Details, Zoom Out, Comprehension, Implementation Readiness, Structural.

The draft hashes indexed source bytes, verifies every eligible file against the committed blob, and stores a population proof during local refresh. The current owner direction requires history through the recorded indexed revision. The brief’s earlier recommendation to establish byte alignment is superseded. Its separate requirement to determine tracked path membership at that revision still needs a design decision. The existing refresh path runs from multiple entry points, so the new tree read would also add Git work outside an opt-in architecture call. [Draft source facts and proof](refactor-candidates-design.md#L17-L29) · [Brief history scope](refactor-candidates-brief.md#L41) · [Refresh stamp](../../src/refresh.js#L14-L32) · [Refresh callers](../../src/tools.js#L688-L783)

Reviewers observed `core.autocrlf=true` and `i/lf w/crlf` on clean tracked sources in this checkout. For an inspected source file, the working bytes and `HEAD` blob produced different Git IDs while the path-filtered bytes matched `HEAD`. The indexer reads the checkout as UTF-8, so the proposed raw-byte comparison would fail even after a force refresh for these files. The push routes also update sync state without stamping `index_sha`, which can leave the graph without a history anchor. [Indexer read](../../src/indexer.js#L411-L412) · [Push routes](../../src/server.js#L165-L186)

Under the draft, one dirty or untracked eligible file can disable history ordering for the entire population. Force re-indexing can populate missing source facts, but it preserves local edits, untracked files, and checkout line endings. A clean checkout at request time also gives no evidence about the bytes indexed earlier.

**Recommended change** Replace the refresh-time proof with an opt-in history contract anchored at the captured `index_sha`. Preserve the brief’s tracked-path scope with a bounded opt-in tree read for regular tracked paths, with a documented two-process ceiling for the tree read and history scan. Keep the existing size fallback when an eligible graph path is absent from the indexed tree or the window cannot be read, and report the specific reason. With a recorded SHA and complete path coverage, ordinary edits to tracked files and an advancing `HEAD` leave history available. Describe size and calls as graph facts and commit counts as path history at the indexed revision. Remove the blob IDs, persisted proof, refresh changes, `snapshot_unverified` reason, and proof-related tasks and measurements.

### 2. The implementation plan edits a protected MCP file

**Reviewer lenses** Design Critic, Codebase Details, Comprehension, Implementation Readiness, Structural.

The owner prohibits edits to `src/mcp.js`. Task 3 lists it even though its existing dispatcher forwards arguments and selects the renderer. The shared tool schema injects an enum for `format` when the tool declares compact support. The strict MCP schema can reject undeclared arguments, while direct and REST calls handle them through their own paths. The promise about preserving an ignored `format` value needs to identify the entry point to which it applies. [Draft output and task](refactor-candidates-design.md#L81-L89) · [MCP dispatch](../../src/mcp.js#L21-L25) · [Schema construction](../../src/tools.js#L388-L389)

**Recommended change** Route the feature through the existing MCP dispatcher and remove `src/mcp.js` from Task 3. Register an architecture-specific `format` field in `src/tools.js` that validates values only for the opt-in, and have the renderer return the existing `JSON.stringify(out, null, 2)` when candidates are absent. Document the added field in the strict MCP schema and verify byte parity for existing valid legacy MCP calls and the previously accepted direct and REST calls.

### 3. The candidate readiness failure can escape into the legacy response

**Reviewer lenses** Codebase Details, Implementation Readiness.

The design promises to preserve baseline architecture when the candidate read fails or readiness changes. The existing readiness guard performs a final check after the callback and can throw there. If legacy and candidate reads share that guard, a catch inside the callback cannot protect the already computed baseline result. [Draft isolation requirement](refactor-candidates-design.md#L21) · [Draft failure contract](refactor-candidates-design.md#L77-L79) · [Readiness guard](../../src/db.js#L154-L161)

**Recommended change** Finish the legacy read under its existing guard, then place the entire optional candidate transaction and its final readiness check inside a separate error boundary. Bind its snapshot checks to the legacy revision and verify that a readiness change after the candidate queries preserves the completed legacy result and yields the documented candidate failure status. [Existing transaction support](../../src/db.js#L48-L64)

## Major findings

### 4. Existing repositories need an explicit source-facts upgrade path

Normal refresh can skip unchanged content at both indexer hash gates. Older rows can therefore remain omitted across ordinary refreshes. Force indexing bypasses the relevant skips with available local source, can reparse, relink and embed, and is already available through the indexing and sync interfaces. Document a one-time force re-index for existing local-source repositories and define the fallback for rows that still lack source facts. Verify the unchanged-refresh behavior and the force-upgrade path against legacy rows. [Draft source facts and acceptance](refactor-candidates-design.md#L17) · [Hash skips](../../src/indexer.js#L188-L198) · [Refresh skip and indexing work](../../src/indexer.js#L274-L355) · [Force tool](../../src/tools.js#L391-L395) · [Force route](../../src/server.js#L150) · [Dashboard sync action](../../ui/src/tabs.jsx#L278)

### 5. Directory rules need to match the indexer’s anchoring

The draft describes whole path segments and multi-segment sequences without specifying where a multi-segment match starts. The indexer and README define multi-segment exclusions relative to the root. Reuse that rule and cover the same sequence at the root and deeper in the tree so the candidate population follows indexing semantics. [Draft eligibility](refactor-candidates-design.md#L13) · [Indexer rules](../../src/indexer.js#L69-L76) · [README exclusions](../../README.md#L122)

### 6. The rename flag overstates what an addition establishes

With `--no-renames`, an addition can come from a root commit, a new file, a move or the recreation of a deleted path. The proposed flag is set for every current-path addition and has no effect on ranking. Remove it from file and folder rows, compact text, and tasks. Disclose once that history is attributed to current path names and can miss activity under earlier names. Keep verification of actual current-path counts in rename fixtures. [History semantics](refactor-candidates-design.md#L29-L31) · [Public result](refactor-candidates-design.md#L55-L61) · [Rendering and tests](refactor-candidates-design.md#L79-L88)

### 7. The concurrency decision and cost plan need to agree

The brief calls for concurrent scan reuse, while the draft specifies independent scans with no request cache and proposes measuring four concurrent calls. Record the first-release decision explicitly. If opting for independent calls, revise the brief’s acceptance language and count starts and peak children for both bounded Git reads proposed in finding 1. Record that alternate design and the reason for the choice. Keep the disposable-graph `PROFILE`, latency and forced-fallback measurements pending until implementation. [Brief constraints](refactor-candidates-brief.md#L15) · [Brief acceptance](refactor-candidates-brief.md#L52) · [Draft process budget](refactor-candidates-design.md#L29) · [Cost plan](refactor-candidates-design.md#L90-L94)

## Cuts for the next draft

- Refresh-time byte alignment, both Git blob properties, the stored snapshot proof, and their refresh work and measurements.
- `src/mcp.js` from the planned edit list.
- `possible_rename_gap` and its per-row rendering. Retain one coverage statement about history under earlier paths.

## Evidence to record before merge

The current review provides source evidence and observed checkout behavior. The revised acceptance plan should record Git fixtures for clean LF blobs with a CRLF checkout, an advancing `HEAD`, missing membership and a missing recorded revision. It should also capture access through the existing MCP and REST entry points, legacy response and zero candidate Git work for omitted and false opt-ins, zero candidate Git work during routine and search-triggered refreshes, readiness changes after candidate queries, and the legacy source-facts upgrade. Record the disposable graph and concurrent Git measurements and the implementation commit after running them. [Draft acceptance and measurements](refactor-candidates-design.md#L83-L94)
