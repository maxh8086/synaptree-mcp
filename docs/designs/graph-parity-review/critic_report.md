# Stage 7 — Critic review

Design, structural, and style reviewers completed their assigned reads. Design and structural reviewers applied the EGM feature specification standard.

| ID | Severity | Draft lines | Lens | Finding and action |
| --- | --- | --- | --- | --- |
| D1 | Blocker | 46, 52, 56–58 | Design, structural | Only authored writes advance the proposed fence. Define publication watermarks or equivalent consistency guarantees for repository, code, authored, and legacy data. Specify source triggers and test mixed-origin concurrent changes. |
| D2 | Major | 26, 56, 60 | Design | Restore the scoped create retry key and payload fingerprint, or explicitly bound retry validity through a restore. Test a replay after recovery. |
| D3 | Major | 18, 58, 66–77 | Design | Bound database work, result bytes, high-degree links, indexed cursor order, refresh retry, and cleanup. Test under browsing, edits, and rebuild load. |
| D4 | Major | 15, 34–36 | Design, structural | Define affected existing call readers, their treatment of demoted candidates, and rollback compatibility. |
| S1 | Major | 16–18, 38–52, 71 | Structural | Define first-release repository roots, the snapshot source, link forms, and exclusions. Name the legacy manifest owner and maintenance trigger. |
| S2 | Nit | 30–79 | Structural | Collect key risks and mitigations, including safe rendering of repository content, in one place. |
| T1 | Major | 7–15, 34 | Style | Distinguish the observed 17 cross-file callers, the verified real call, and evidence still to label. State serialized receiver states and name the candidate edge type. |
| T2 | Nit | 44, 50–52 | Style | Use one eligibility definition for legacy records documenting shipped features or still-effective decisions. |
