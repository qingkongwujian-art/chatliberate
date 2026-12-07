# Existing backup migration and deployment compatibility

Accepted in grilling round 5: Q26A–Q30A.

- Q26A: Initialize the durable repository from existing local runs/ backups as well as supported legacy ZIPs. Validate account/workspace identity, raw payload, freshness and attachment integrity per item; prefer the newest valid snapshot, never overwrite newer valid data with older or ambiguous material. Reconcile with the live cloud index before skipping downloads. Import is resumable/idempotent; uncertain records require refresh.
- Q27A: Keep all pre-upgrade runs untouched; new routine backups do not create full duplicate datasets. No automatic deletion.
- Q28A: Keep an independent lightweight report for each run, including added, updated, skipped, missing, failed, attachment outcomes and duration.
- Q29A: Preserve current schedule-slot and retry semantics (complete success only, existing 30-minute failure retry); partial runs preserve valid data and retry outstanding work without re-fetching unchanged complete records.
- Q30A: In-place upgrade: retain native host registration, extension ID, install path, bound identity and schedule configuration. Preserve old backup data and existing manual/scheduled entry points.

Use the existing Node native host for persistent filesystem access; retain the configured/default root and place the new repository separately from legacy runs. No additional browser filesystem permission mechanism is required for the current deployment. Validate root selection and safe migration during implementation.
