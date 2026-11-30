# Eligible legacy notes

Legacy records remain in their current stores. The notes tools expose only records named by the project owner's explicit manifest at `.synaptree/eligible-notes.json`; there is no automatic discovery or bulk migration. Removing an entry makes that record unavailable through note search while leaving its original store untouched.

The version 1 JSON format is:

```json
{
  "schema": "synaptree-eligible-notes/1",
  "owner": "team-or-owner",
  "revision": 1,
  "entries": [
    {"id":"legacy:adr:ADR-007","kind":"adr","source_id":"ADR-007","reason":"Current rollback policy","repo_path":"docs/adr/007.md"},
    {"id":"legacy:memory:.synaptree/memory/20260101-release.md","kind":"memory","source_id":".synaptree/memory/20260101-release.md","reason":"Approved release decision"},
    {"id":"legacy:guardrail:D3","kind":"guardrail","source_id":"D3","reason":"Current project decision"}
  ]
}
```

`owner` identifies the person or group maintaining the list. Increment `revision` whenever the list changes. IDs are stable and project scoped; they must match their source: `legacy:adr:<ADR id>`, `legacy:memory:<repository-relative path>`, or `legacy:guardrail:<decision id>`. Memory paths must stay under `.synaptree/memory/`. `reason` records why the owner considers the record eligible.

An ADR entry may optionally set `repo_path` to a tracked Markdown file under `docs/` when that Git-reviewed file is the same decision. The canonical note is then the repository note `repo:<repo_path>`; the legacy ID remains an explicit lookup alias for `get_note` and link resolution, and search returns only the canonical repository row. The file remains read only through note tools; edit it through Git. `repo_path` is limited to Markdown paths under `docs/` and is ignored as an alias if the tracked repository note is unavailable.

The ADR adapter reads the named record from the existing `manage_adr` JSON store. The memory adapter reads the named Markdown file. The guardrail adapter exposes a record only while it remains `DECIDED`; pending or rejected decisions are not effective notes. Results report adapter kind, source ID/path, source revision or digest, manifest revision, owner, and eligibility reason. These adapters are read only and do not change existing tool behavior or write paths.

See [the sample registry fixture](../tests/fixtures/eligible-notes-manifest.json). It is test data and should not be copied into a project without owner review.
