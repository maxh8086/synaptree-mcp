# Authored notes storage verification

## Scope and environment

- Implementation branch: `codex/neo4j-authored-notes`, based on `048f3d41ff3f04ac37f21455755d85ca026defac`.
- Integration target: disposable loopback Neo4j Community `5.26.34` at `bolt://127.0.0.1:50563`; synthetic tenant and project names only.
- Portable file limit: 10 MiB. Authored body limit: 64 KiB UTF-8.

## Commands and results

- `node --test tests/unit/note-store.test.js tests/unit/notes.test.js tests/unit/note-legacy.test.js`: 7 passed.
- `$env:SYNAPTREE_TEST_NEO4J_URI='bolt://127.0.0.1:50563'; node --test tests/integration/note-store.test.js`: 1 passed against Neo4j 5.26.34.
- `npm test`: 395 tests total, 393 passed, 0 failed, 2 skipped by existing environment/platform gates.

The Neo4j integration test covers concurrent same-key replay, archive filtering, compare-and-set update races, portable export/import to an isolated tenant, repeated import, restored request-key replay, and atomic rejection of a conflicting import. Unit tests cover typed link validation, portable envelope validation, explicit legacy manifest validation, provenance, effective guardrail filtering, compact mixed-origin paging, and legacy write rejection.

Additional live checks by the implementation reviewer exercised MCP create/search/get, core-profile exclusion, project isolation, the portable CLI, mixed-origin legacy enumeration and read-only legacy reads. Code graph full reindex, graph import/purge, and a rejected backup import were also checked against the synthetic project; the authored snapshot remained unchanged. These checks used only the disposable Neo4j service.

## Acceptance status

The authored store has composite tenant/project/note and tenant/project/request-key uniqueness. Mutations and export/import serialize under a transactionally acquired project state-node write lock. Export and import retain authored IDs, revisions, bodies, archive state, typed link intent, request-key fingerprints, and note IDs. Eligible legacy records remain read-only and require `.synaptree/eligible-notes.json`; no auto-discovery or migration is performed.
