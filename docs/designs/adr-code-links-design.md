# B5. Linked authored notes in `check_changes`

Revised for owner approval. See the [brief](adr-code-links-brief.md) and [review](adr-code-links-review.md).

## Behaviour

Every comparison mode automatically reports active authored notes with an exact link to a changed or removed historical symbol. The separate section labels them “linked authored notes.” Manual `locate` requires knowing which symbol to inspect. Opt-in would miss ordinary checks. A historical index would add storage and upkeep. If the bounded scan costs too much, defer automatic reporting and keep manual lookup.

The explicit `base` takes precedence over the stored baseline, then `HEAD`. The gate computes the merge base of that ref and checked-out `HEAD`. Historical text comes from that merge base and current text from disk, including dirty edits. Optional `head` validates the checkout. Invalid explicit base or head and a head pointing elsewhere keep their existing errors.

Use `langForFile` and the existing extractor. The registry covers JavaScript, TypeScript, TSX, Python, Go, Java, C#, C, C++, Rust, PHP, Ruby, Kotlin, Swift, Scala, Dart, Zig, Objective-C, Lua, Bash, HTML, CSS/SCSS, JSON, YAML, TOML, SQL, GraphQL, Protobuf, R, Terraform/HCL and Markdown. Eligible labels are `Function`, `Method`, `Class`, `Interface`, `Enum`, `Type` and `Resource` (including variables mapped to `Resource`). Exclude routes, structural nodes, `document_only` records and unsupported paths. A class or any other symbol changes only when its extracted, line-ending-normalized source range changes. Coverage is limited to what the existing extractors emit, including their pattern and resource limits.

Compare symbols for linked notes before legacy warning, caller and summary processing. Normalize paths with `normalizeSymbolPath`. Walk the extracted hierarchy from the file root and detect same-name collisions before line suffixes or node deduplication hide them. Use the local names and qualified-name construction from `buildFile`. A collision in either snapshot excludes the whole group, including the bare name, the corresponding identities in both snapshots even if one side has only one member, and all their descendants. Apply these exclusions before comparing exact path and qualified-name tuples. For a remaining old tuple, different normalized source at the same tuple is `changed`, and an absent tuple is `removed`, including renames and moves. Equal source produces no match.

Check each symbol link for collision ambiguity before looking up an exact match. On the same normalized file path, use the emitted local names and ancestry from both snapshots to recognize bare and line-suffixed spellings of excluded symbols. `buildFile` appends `~${s.start}` to a repeated qualified name and uses that spelling in descendants. When testing an excluded name path, allow any numeric line suffix at the end of each symbol segment, including unobserved suffixes on the symbol or its ancestors. Match the file root and literal local names as emitted, including dots and tildes. If the link could refer to an excluded symbol, report `files_not_compared` and omit the match even if the spelling also hits an exact candidate. Otherwise match only the exact stored path and qualified name, with the tuple required to denote the same identity wherever it occurs across the two snapshots. Report `files_not_compared` and omit a conflicting tuple. Return the stored spelling. Exclude note bodies, note-to-note matches, legacy notes and `manage_adr`.

## Comparison coverage

Use the gate snapshot, its stale check, the existing deletion diff and the bytes used for symbol comparison. Retain the original tracked diff in a private map keyed by snapshot and require the later deletion diff to agree with it, including deletions. A successful empty diff is evidence. Verify the bytes read for each supported current non-deleted file against its snapshot digest before line normalization. This describes the observations made by the call. Edits after observation may appear on the next call.

| Reason | When to report it |
| --- | --- |
| `no_base` | The gate reports `baseline_invalid` because it could not resolve a merge base. |
| `comparison_not_observed` | No usable gate snapshot or original tracked diff, unless the gate reported `baseline_invalid`. Includes missing workspace and failures in listing, hashing or rules after base resolution. |
| `comparison_stale` | The gate reports `scan_stale` or the two tracked diffs disagree. Suppress all candidates. |
| `deletions_not_listed` | The existing deletion diff fails, times out or cannot be decoded as a complete listing. Suppress all candidates even if none had been found. |
| `files_not_compared` | Either side of a supported file lacks valid evidence, or a scanned symbol link could refer to an excluded collision identity or has a conflicting tuple. Omit the affected file when its evidence is invalid and omit the affected match when a link is ambiguous. |

A Semgrep failure with a retained, non-stale snapshot does not by itself limit note coverage. Verify each side independently. A successful empty read is valid. An addition has an intentionally empty old side. A deletion has an intentionally empty current side only if the path is absent on disk. Use `lstat` for the deletion check so a dangling symlink also counts as present. A staged removal with a recreated path, an uncertain absence check, a type change, an unreadable side, a digest mismatch, a nullish or thrown extraction, a recovered parse or a Bash parser fallback makes that file incomplete. Invalid JSON absorbed by the resource extractor is also incomplete. Unsupported languages are outside coverage. Preserve the legacy extractor result and skipped-file accounting.

## Note scan and output

Use zero note queries when there are neither exact candidates nor ambiguous identities for links to check. Otherwise, reuse the backlink scan’s scope and row window with a bounded metadata projection for this report. A collision alone does not add a coverage reason. Run at most one query over active `AuthoredNote` rows for the authenticated user and requested project. Order by stored ID and look ahead to row 501 for the cap flag. Return metadata for at most 500 rows. In the database, bound link JSON to 8,192 Unicode code points, IDs to 495 code points and `n.title` to 200 code points. Clip titles in the database and return flags or null for rejected fields. The lookahead row sends no metadata. Use `Untitled` for a missing, non-string or blank clipped title.

Emit `note:` plus the exact stored ID if it is a nonempty string and the full argument fits the public 500 UTF-16 code unit limit. Always prefix, including stored IDs beginning with `repo:`, `legacy:` or `note:`, to use the public authored-ID form. Skip uncallable IDs, oversized or non-string link payloads, invalid JSON and non-array rows. Missing or empty link JSON is an empty list, as in the note store. Within arrays, keep valid siblings and flag malformed elements. A symbol link needs a nonblank string name and a valid normalized path. Ignore well-formed note links with a nonblank string ID of at most 300 UTF-16 code units. Use `note_rows_skipped` for these skips or malformed elements, `note_scan_capped` for the lookahead flag and `note_read_failed` for a thrown note query. Preserve `locate` records, ordering, cap, early return and partial and failed reads.

Index exact tuples and collision name paths by normalized file path before scanning links. Check each scanned link once, with no candidate query parameters or extra candidate cap. Deduplicate candidates by tuple, matches by tuple within each note and notes by stored ID. Sort notes by ID and matches by path then qualified name using ordinal string order. For duplicate rows of one ID, union matches and keep the ordinal-first display title. Show up to 10 notes and three matches per displayed note. `omitted` and `more_matches` count only verified distinct notes and matches beyond those display limits. They do not estimate missed results.

Return one new JSON field. Reasons follow the table order, then `note_read_failed`, `note_scan_capped`, `note_rows_skipped`. Status is `unavailable` for `no_base` or `note_read_failed`, `incomplete` for any other reason, and `complete` for no reasons. Keep all applicable reasons when failures coincide. Display limits alone do not change status.

```json
{
  "linked_notes": {
    "status": "complete",
    "reasons": [],
    "items": [{
      "id": "note:n42",
      "title": "Retry policy",
      "matches": [{"file_path": "src/client.js", "qualified_name": "p.src.client.retry", "change": "changed"}],
      "more_matches": 0
    }],
    "omitted": 0
  }
}
```

In compact output, append a newline and `linked authored notes <shown count>`, one `note <id> <title>` line per note, then one two-space-indented `<path> <qualified name> <change>` line per displayed match. JSON-quote each string field and escape C1 controls and U+2028/U+2029 as well. Print `  # +N more matches` per note and `# +N more notes` after the list when nonzero. End exceptional sections with `# linked notes <status> (<reasons joined with comma-space>)`, including when zero notes are shown. Omit the entire compact section for a complete empty result.

All legacy JSON fields retain their values and order. The compact prefix stays byte-for-byte the same through existing overflow. `clean`, `blocking`, gate outcomes, warnings, callers, diagnostics, counts and `max_findings` keep their current behavior. Catch note-query failures only at the note query. Existing thrown errors still propagate.

At the cap, raw link payload is at most about 15.6 MiB of UTF-8. IDs, titles and driver overhead add to total transfer. Stable scan order can repeatedly leave later IDs out. Frequently edited symbols can repeatedly surface the same notes.

## Tasks for GPT-6 Luna

In order, write the listed tests first and capture legacy expectations before changing production code. Run each acceptance command and record its result.

1. **Scan notes.** Edit `tests/unit/note-symbols.test.js`, `tests/unit/locate.test.js` and `src/note-symbols.js`. Test scoped query parameters and projection guards, zero and one query, 501-row lookahead, large candidate sets, duplicate and reordered inputs, both display limits, title fallback and clipping, ID limits, malformed rows and valid siblings. Assert zero queries with neither candidates nor collision identities and one query when either or both are present. Verify that a collision alone leaves coverage complete when all scanned links are unrelated, including links on the same file path, and that a possible collision link takes precedence over an exact candidate. Stub rejected queries and check `locate` clean, partial, failed and early-return parity. Keep its existing query results and behavior. Acceptance: `node --test tests/unit/note-symbols.test.js tests/unit/locate.test.js`.
2. **Keep comparison observations.** Edit `tests/unit/scan-gate.test.js`, `tests/unit/check-changes.test.js`, `src/scan-gate.js`, `src/locate.js` and `src/check-changes.js`. Test the retained raw tracked listing and bytes before normalization, including CRLF. Use the gate snapshot and scan stubs to fail after base resolution, retain a snapshot on scan failure, and change the worktree between observations. Use a test Git stub to fail or time out the later diff. Keep evidence private and reuse the existing reads. Preserve gate snapshot serialization, `finish_project` behavior, `readLines` text and the legacy check response. Acceptance: `node --test tests/unit/scan-gate.test.js tests/unit/check-changes.test.js tests/unit/finish-project.test.js`.
3. **Report exact historical matches in JSON.** Edit `tests/unit/check-changes.test.js`, `tests/unit/check-changes-impact.test.js`, `src/check-changes.js`, `src/indexer.js` and `src/extract.js`. Test a diverged explicit base, stored baseline, HEAD fallback, optional head with dirty disk edits, invalid refs, an empty control and every comparison reason. Inject historical and current read and extraction faults and test recovery, empty files, additions, deletion and staged recreation. Cover routes, document-only, unsupported files, representative eligible labels and edits inside and outside a class range. Exercise duplicates on both sides, only at the base and only on disk, including edits, line shifts and deletions. For bare names, suffixes observed on either side, and unobserved `~line` suffixes on a symbol or its ancestors, assert `files_not_compared` and no `changed` or `removed` match for the group or its descendants. Include duplicate parents with different children, a child observed on just one side, and a noncolliding symbol in the same file that still matches exactly. Include a removed name surviving elsewhere, a rename and a move. Assert exact legacy JSON with the addendum removed, including skipped files, warning deduplication and suppression, caller counts and note-read failure alongside a file coverage gap. Keep symbol naming, extractor output and existing warning and caller logic. Acceptance: `node --test tests/unit/check-changes.test.js tests/unit/check-changes-impact.test.js tests/unit/extract.test.js tests/unit/indexer.test.js`.
4. **Render and exercise the public tools.** Edit `tests/unit/compact.test.js`, `tests/unit/check-changes.test.js`, `tests/unit/tools.test.js`, `src/compact.js` and `src/tools.js`. Golden-test the full legacy prefix, including overflow, and the suffix for multiple matches and reasons, both overflow counts, empty exceptional states and escaped delimiters and line separators. Exercise the public tool in both formats. Pass returned IDs to `get_note` for ordinary IDs, reserved prefixes, and the 495-unit boundary. Reject longer IDs, including ones that exceed the limit only in UTF-16. Add one sentence to the tool description covering the separate linked-note section. Keep its arguments, formats and legacy output and leave `get_note` behavior intact. Acceptance: `npm test`.
5. **Measure before merge.** Edit `tests/integration/check-changes-impact.test.js` and `docs/designs/adr-code-links-design.md`. Add the opt-in test first. Use the existing `SYNAPTREE_TEST_NEO4J_*` settings for disposable Neo4j. At 0, 50 and 500 notes, use the same nonempty candidates and repeat warmed calls with representative and near-limit payloads. Record note-query and end-to-end latency, returned rows, UTF-8 field bytes and available database cost figures. Compare end-to-end time with the legacy path and verify the query-count and transfer bounds. Require a recorded owner decision on the measured cost before merge. Use serial calls and let the owner set any performance target from the measurements. Keep production code and database configuration intact. Acceptance: `node --test tests/integration/check-changes-impact.test.js` with the disposable connection set and the measurement test reported as passed.

## Measured cost (2026-12-02)

Throwaway `neo4j:5-community`, serial calls, median of 9 after warm-up, small git fixture on one machine. The owner decides about merging from these figures; no target was set in advance.

| Notes | Payload | `check_changes` without note scan (ms) | With scan (ms) | Note query alone (ms) | Rows | UTF-8 field bytes | DB hits |
|---|---|---|---|---|---|---|---|
| 0 | representative | 394 | 399 | 3 | 0 | 0 | 1 |
| 50 | representative | 431 | 407 | 4 | 50 | 8,340 | 551 |
| 500 | representative | 438 | 465 | 8 | 500 | 83,890 | 5,501 |
| 0 | near-limit | 422 | 441 | 2 | 0 | 0 | 1 |
| 50 | near-limit | 424 | 458 | 5 | 50 | 441,750 | 551 |
| 500 | near-limit | 420 | 499 | 33 | 500 | 4,417,500 | 5,501 |
