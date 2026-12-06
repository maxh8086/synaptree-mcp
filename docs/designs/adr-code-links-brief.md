# Authored note links in `check_changes`

Prepared by Codex on 2026-12-02. EGM brainstorm brief synthesizing six independent reviews.

## Overview

The proposal depends on `check_changes` having enough evidence to identify a symbol as it existed before the change. For developers reviewing a code change, the proposed check would surface one informational finding per active authored note that explicitly links to an edited or removed symbol. Developers could use the note ID to open the note and decide whether its guidance still applies. [Item 11](../item-11-rationale-links-plan.md) approved manual backlinks in `locate` and deferred this automatic surface. The user authors design decisions in notes. The project currently has no active authored notes, and `manage_adr` is empty. Made-up notes can verify behavior, while usefulness in the project remains unmeasured.

## Analysis

1. **The prior symbol identity must come from the actual comparison base.** A link matches only the exact prior qualified name and normalized repository-relative path in the same tenant and project. Reuse the base selected by the existing check mode and the comparison against checkout files, including dirty worktree changes. The comparison already computes the old identity for removed symbols and can retain it alongside the bare name used by existing warnings. A rename within a file uses the old name. A path move is a removal at the old path for this check. An unavailable base, a failed deletion diff, or a skipped comparable file can hide candidates and needs a visible comparison coverage status, including when no candidates were recovered. Historical identity comes from the comparison itself. A current index lookup cannot establish that identity after removal. [Change comparison](../../src/check-changes.js#L66) · [Base selection](../../src/scan-gate.js#L31)
2. **A bounded scan can miss notes and still be expensive.** Collect the candidate tuples once and match them in one active-note metadata query using the existing backlink scanner's path normalization, scope, and guards. A query per symbol multiplies database round trips by the change count. The existing `locate` caps offer a starting point for measurement. At 500 note rows and 32 KiB per link field, the upper bound is about 15.6 MiB of raw link data before overhead. Stable ID order makes results reproducible. It can also repeatedly leave later IDs outside the scan. Show note scan status for unavailable or incomplete reads, including capped, malformed, and oversized rows. Distinguish that status and comparison gaps from extra verified matches omitted by the display limit. A complete comparison with no eligible changed symbols requires no note read. [Backlink scan](../../src/note-symbols.js#L59)
3. **Informational findings can change the public result.** The current clean result depends on whether the findings list is empty, while blocking depends on error findings. The compact output also shares a finding limit across existing items. Adding note findings to that list can change clean results or hide ordinary findings. Give note findings their own display allowance and keep clean, gate, blocking, and ordinary finding counts based on existing checks. Show a bounded title from note metadata, exact `get_note` ID, and evidence of a matched prior symbol. Group by ID so shared titles stay distinguishable and a note linked to several changed symbols appears once. [Clean result](../../src/check-changes.js#L158) · [Compact limit](../../src/compact.js#L196) · [Note metadata](../../src/note-store.js#L9)

The smallest implementation extends the existing scan to match several exact tuples in one pass. Manual `locate` backlinks remain an option if the automatic check's benefit fails to justify its scan cost. A historical symbol index adds storage and maintenance work beyond this proposal. If an existing check mode cannot supply trustworthy prior identities within the proposed scope, narrow support explicitly or defer the feature. The label “Linked authored note” describes the evidence available from metadata. A decision-only label would require a reliable way to identify decision notes that the proposal has yet to establish.

## Goals and non-goals

- **In scope**. Surface informational findings for active, in-scope authored notes with an existing typed symbol link to a changed or removed symbol. Match the prior identity exactly, including its path. Report incomplete coverage even when zero matches are displayed. Preserve existing check and gate behavior.
- **Out of scope**. Body reads or interpretation, inferred links, heuristic rename pairing, automatic link edits, symbols found only on the new side, new storage, new link types, and changes to `manage_adr`.

## Key decisions and staging for next steps

The working hypothesis is confirmed for design review. The following choices still need owner approval before implementation.

1. **Comparison scope.** Approve reusing exact prior identities from the existing comparison, with explicit incomplete coverage when old evidence is missing. Specify any check modes or cases to exclude, or defer if reliable evidence requires a historical index.
2. **Note scope and label.** Approve “Linked authored note” for every qualifying authored note, including notes whose titles or bodies do not identify them as decisions, or defer a decision-only design until an explicit classification exists.
3. **Public output and cost.** Choose automatic or opt-in display. Approve one finding per note ID, the title and evidence to show, scan and output limits, a latency budget, and how a user can retrieve additional verified matches. Require compact and structured responses to expose coverage and overflow while protecting clean, gate, blocking, and existing finding slots.

After these choices, the design draft can set the comparison coverage rules for each supported mode, define the exact response fields and limits, and record acceptance criteria before implementation approval.

## Proposed verification

- Exercise the public tool with made-up notes for an exact edit, a same-named symbol in another path, a rename within a file, a path move, a deletion, an unrelated newly added symbol, and a dirty worktree edit. Cover the actual comparison base used in each supported mode.
- Verify that archived notes, other tenants or projects, and notes without the existing typed symbol link produce no finding. Use multiple links on one note, multiple notes with the same title, and one symbol linked by many notes to exercise grouping, ordering, and limits.
- Check zero-result output for a completed scan, malformed or oversized note rows, the row limit, backend failure, missing base, failed deletion diff, and skipped comparable files. Verify the distinction between incomplete coverage and verified matches omitted from display. Check that a complete comparison without eligible symbols makes zero note queries.
- Compare baseline and note-enabled results in compact and structured output. Confirm that clean, blocking, gate outcomes, and ordinary findings including their counts and display slots are preserved. Check that displayed IDs can open the intended note with `get_note`.
- Measure warm latency, metadata payload, and database round trips with sparse and near-cap made-up data across small and large change sets. Check for at most one note query per call and compare the results with the approved limits.

Verification is planned. The brief records no implementation or test results for this proposal.
