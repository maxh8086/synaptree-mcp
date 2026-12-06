# Stage 9 — Implementation readiness

Readiness, codebase-details, and style reviewers completed their assigned reads. The readiness and codebase-details reviewers applied the EGM implementation-readiness standard.

| ID | Severity | Draft lines | Finding and action |
| --- | --- | --- | --- |
| R1 | Blocker | 34–36, 84, 89 | Specify persistent readiness, writer serialization, existing-reader behavior, and the exact compatible rollback version and procedure. Verify warm upgrade, interruption, retry, and rollback. |
| R2 | Blocker | 56–60, 85, 89 | Define constraints and transaction ownership, versioned backup/import entry points, snapshot and conflict behavior, and how create retry keys survive or expire after restore. Verify concurrent duplicates, round-trip, replay, partial restore, and recovery. |
| R3 | Major | 52, 56–58, 85–86, 93 | Name legacy stores, adapters, and publication triggers. Verify an existing legacy write during a projection refresh and continuity through upgrade and recovery. |
| R4 | Major | 82–95 | Name exact files, change type, owners, test commands, fixtures, expected outputs, evidence paths and rollout checkpoints. Set measurable limits for paths, schemas, graph browsing, and refresh. |
| R5 | Major | 85, 89 | Test restart, full and incremental reindex, interruption and retry, and a concurrent save. Check identical IDs, bodies, revisions, archive state and link intent. Require repeated identical restore to leave records unchanged. |
| R6 | Major | 84, 87–89, 94 | Name the rollback pair, representative datasets and tasks, and precise release thresholds for precision, recall, tokens and browse performance. |
