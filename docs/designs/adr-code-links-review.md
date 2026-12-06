# Goldfish Review Report

**Target** `docs/designs/adr-code-links-design.md`, lines 1–102  
**Verdict** Changes required before implementation approval.  
**Findings** 3 blockers, 6 major findings and 2 nits.

Six independent reviewers contributed findings. The Zoom Out reviewer covered both the initial and intermediate impact checks. The Design Critic reviewed the feature specification at lines 1–65, and Implementation Readiness reviewed lines 66–102. A separate synthesis consolidated their findings. Evidence comes from static review of the design and cited source, with no tests run.

## Blockers

### B1 — Establish comparison coverage before reporting success

**Design lines** 14–21, 55–64, 68, 74, 84–89  
**Lenses** Zoom Out, Comprehension, Structural, Design Critic, Implementation Readiness, Codebase Details

The design needs to distinguish base resolution from subsequent observation failures. The gate can resolve a merge base and then lose its snapshot during file enumeration, rules or hash evaluation, or comparable-file reads. A later Semgrep failure can retain the snapshot, and a stale-snapshot signal can accompany the original snapshot. The command separately lists deletions and rereads working-tree files, so it can combine observations from different states. A failed deletion listing currently becomes an empty list, which is indistinguishable from an actual empty result on that path. `scan-gate.js:25–59,151–164,177–182` and `check-changes.js:35–71,84–99`.

**Required change** Specify what observation is sufficient to claim full coverage, how stale or mixed observations affect the addendum, and what status and reason are returned when enumeration fails before any candidate exists. Reserve `no_base` for its explicitly defined base-resolution condition. Document the explicit base, stored baseline and `HEAD` fallback precedence, and preserve thrown errors for invalid explicit refs. The selected base is an input to the merge-base calculation with checked-out `HEAD`. Historical source comes from that merge base and current source normally comes from disk, including when optional `head` is provided. Keep existing gate behavior and define any separate observations needed for the addendum.

**Verification** Exercise a diverged explicit base, stored baseline, `HEAD` fallback, invalid explicit base and head, a post-resolution snapshot loss, a Semgrep failure with a retained snapshot, stale or mixed observations, and a failed or timed-out deletion listing with zero candidates. Assert the coverage and reason as well as the legacy outcome. Include a successful empty comparison as a control.

### B2 — Validate symbol evidence on both sides of the comparison

**Design lines** 14–21, 55–64, 68, 74, 84–89  
**Lenses** Zoom Out, Comprehension, Structural, Design Critic, Implementation Readiness, Codebase Details

`symbolsOf` converts nullish extraction into an empty symbol set. A failed current parse can make historical symbols appear removed, and a failed historical parse can hide real candidates. Earlier gate failures can precede the existing skipped-file collection. A deletion classification also synthesizes empty current source, even when a staged removal is followed by recreation of the same path as an untracked file on disk. `check-changes.js:26–32,84–99`, `indexer.js:108–120`, `parser.js:45–49` and `scan-gate.js:33–44`.

**Required change** Define evidence validity independently for each side. Cover nullish results, thrown reads or extraction, unsupported source, parser recovery, genuinely empty source and intentional absence for additions or deletions. Specify whether a path recreated on disk after staged removal is compared against its disk contents or falls outside a narrowed working-tree promise. Preserve current skipped-file accounting and legacy output.

**Verification** Inject historical and current read and extraction failures, and cover unsupported files, recovery, empty supported files, ordinary additions and deletions, and staged removal followed by disk recreation. Verify each case reports only justified matches and the promised coverage. Check existing skipped-file output for parity.

### B3 — Retain exact historical identity through candidate collection

**Design lines** 14–21, 25–51, 55–64, 68–74, 84–89  
**Lenses** Zoom Out, Comprehension, Design Critic, Implementation Readiness, Codebase Details

The historical symbol map holds the qualified name as its key, and the comparison loop supplies the historical file path. Later removal shaping loses the qualified name. Legacy warnings can deduplicate by file and bare name, suppress a removed symbol when a bare name survives in the current index, and filter callers. The summary also deduplicates by bare name. Those steps can discard independently linkable historical identities. `check-changes.js:26–32,84–99,106–139,150–161`.

**Required change** Capture eligible changed and removed historical tuples at comparison time, with the prior qualified name and the path normalization used for note links. Preserve nested names and duplicate qualified-name suffixes such as `~start`. Define changed, removed and moved behavior using the old tuple, and keep the existing warning, caller and summary pipelines intact. See `note-symbols.js:6–12` and `linker.js:118–157`.

**Verification** Match two removed symbols with the same bare name in one file, and match a removed symbol whose bare name survives elsewhere. Cover nested names, duplicate suffixes, a changed symbol and a move under the agreed old-tuple semantics. Assert legacy warning suppression and deduplication in the same fixtures.

## Major findings

### M1 — Define deterministic JSON and compact output

**Design lines** 25–51, 55–64, 69, 74, 91  
**Lenses** Structural, Comprehension, Design Critic, Implementation Readiness, Codebase Details

Specify tuple, match and note deduplication and ordering. Define how status aggregates comparison and note-read outcomes, including simultaneous failures, and give reasons a stable order. Explain which counts are verified and which coverage they represent. Define compact rendering with multiple matches, multiple reasons, both overflow counts, and empty unavailable or incomplete results. Escape and delimit user-controlled paths, names, IDs and titles, including line separators. `compact.js:179–199` and `note-symbols.js:6–12`.

**Verification** Use JSON assertions and compact golden fixtures for reordered inputs, duplicate tuples and links, a note with several matches, simultaneous coverage and read failures, both overflow counts, empty exceptional states, and delimiter and line-separator characters.

### M2 — Specify note scope, row validity and callable IDs

**Design lines** 25–51, 69, 74, 78, 91  
**Lenses** Zoom Out, Comprehension, Design Critic, Implementation Readiness, Codebase Details

Document project and authenticated-user scoping, the title source, title default and clipping, and database-side transfer bounds for IDs as well as payload. Define handling of missing or invalid IDs, malformed JSON and non-array rows, invalid link elements and valid siblings. The current scanner orders by ID, looks ahead to row 501 without returning link payload for it, bounds link JSON at the database, omits title projection and coerces IDs to strings. Some malformed rows are flagged, while malformed elements may be skipped. Preserve `locate` records, order, early return, cap, and behavior on partial or failed reads. `note-symbols.js:59–89` and `locate.js:119–123`.

The public `get_note` tool applies its 500-character input check before stripping `note:` and handles `repo:` and `legacy:` specially. Specify an ID representation that callers can actually pass to the tool, with a rule for IDs that fall outside its contract. `tools.js:573–588`.

**Verification** Cover project and user isolation, missing and invalid IDs, malformed rows, mixed valid and malformed links, title fallback and clipping, and `locate` parity for clean, partial and failed reads. Round-trip a returned ID through public `get_note`, including applicable length and prefix edge cases.

### M3 — Preserve the existing public report across outcomes

**Design lines** 25–51, 55–64, 69, 74, 91  
**Lenses** Zoom Out, Comprehension, Structural, Design Critic, Implementation Readiness, Codebase Details

Freeze the pre-feature structured result apart from the new field and preserve the compact prefix byte-for-byte through existing overflow rendering. This includes ordering, warnings and findings, caller impact, failure diagnostics, clean and skipped states, counts, gate state and `max_findings`. Limit note-read error handling to the separate note operation so existing thrown errors still propagate. The tool already offers the output modes. `check-changes.js:84–161`, `compact.js:190–199` and `tools.js:388–389,752–756`.

**Verification** Compare the full legacy JSON and compact prefix against pre-feature fixtures for matches, no candidates, no matches, a failed note read, deletions, skipped files, and ordinary legacy overflow. Assert invalid explicit refs retain their error behavior.

### M4 — Define eligible symbols and the scope of a change

**Design lines** 14–21, 55–64, 84–89  
**Lenses** Zoom Out, Comprehension, Design Critic, Codebase Details

List supported languages and actual symbol labels. The comparison excludes `Route` and `document_only`, while note links can include source-less routes. Explicitly exclude routes from this report or define a comparison rule for them. Tie class-change claims to the ranges actually returned by extraction. `check-changes.js:15,27–32`, `note-symbols.js:23–28` and `linker.js:177–182`.

**Verification** Exercise a route link, a `document_only` symbol, supported class edits inside and outside the extracted range, and representative eligible symbol kinds. Assert output according to the documented eligibility rules.

### M5 — Define and measure the cost of the note scan

**Design lines** 69, 74, 78, 91  
**Lenses** Zoom Out, Design Critic, Implementation Readiness, Codebase Details

Specify exact tuple-set membership and its scaling as candidate and link counts grow. Require zero note queries for an empty candidate set even when comparison coverage is partial, and at most one scan otherwise. Define the separate bounds for candidate processing, scanned note rows, returned matches and transferred fields. The 15.6 MiB estimate covers raw link JSON at the stated limits. IDs, titles and driver overhead contribute additional bytes.

**Verification** Assert query count on empty and nonempty inputs, exercise both output/scan caps and a large candidate set, and measure a disposable Neo4j instance with 0, 50 and 500 notes using comparable candidates. Record query and end-to-end latency, result sizes and available cost indicators. Include concurrent calls if they affect the acceptance decision, and specify acceptable measurements or a measurement-based owner decision before shipping.

### M6 — Make the design and implementation phases reviewable

**Design lines** 1–65, 66–92  
**Lenses** Structural, Design Critic, Implementation Readiness, Codebase Details

Bring the alternatives and tradeoffs into the design. Cover manual `locate`, opt-in versus automatic reporting, and a historical index or deferral, drawing on the concept brief where appropriate. Present the chosen flow and its main risks in the feature specification. In the implementation section, name the files to create, modify and test. Give each phase a buildable boundary, an exact verification command, fault-injection points and acceptance criteria. Cover scanner and `locate` parity, comparison and public JSON, compact output and tool description, and Neo4j measurement.

**Verification** A reviewer should be able to trace each requirement to a phase, entry point, fixture and command. Include the three base modes, invalid refs, exact old tuples, deletion and skipped-file faults, both caps, and the public `get_note` round trip.

## Nits

### N1 — Make the JSON example self-contained

**Design lines** 25–51  
**Lenses** Structural, Comprehension

Wrap the property fragment in a complete JSON object or label it as a fragment. Confirm any example presented as complete JSON parses as shown.

### N2 — Clarify the scan count and payload wording

**Design lines** 69, 74, 78  
**Lenses** Structural, Design Critic, Codebase Details

Use “at most one scan” consistently. Label the raw link payload estimate separately from metadata and total transfer. Check that the feature and implementation sections use the same terms.

## Reviewer traceability

| Reviewer lens | Contribution | Findings |
| --- | --- | --- |
| Zoom Out | Initial and intermediate impact checks covered failure visibility, snapshot consistency, exact matching, eligibility, legacy behavior, and scan cost. | B1–B3, M2–M5 |
| Structural | Reviewed the feature and implementation split, coverage and result contracts, parity requirements, alternatives and example wording. | B1–B2, M1, M3, M6, N1–N2 |
| Comprehension | Traced source selection, parse and deletion behavior, historical identity, note IDs, and how a caller interprets complete or partial output. | B1–B3, M1–M4, N1 |
| Design Critic | Evaluated the feature specification for comparison semantics, alternatives, matching, failure states, scope and bounded work. | B1–B3, M1–M6, N2 |
| Implementation Readiness | Checked implementation phases, fault injection, preservation fixtures, cap and round-trip tests, and measurement criteria. | B1–B3, M1–M3, M5–M6 |
| Codebase Details | Checked actual gate and parser behavior, where qualified names survive, the scanner and public note contract, compact handling and eligibility. | B1–B3, M1–M6, N2 |
