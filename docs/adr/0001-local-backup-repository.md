# Local backup repository independent of ZIP export

Accepted in grilling round 1 (Q1A–Q4A): prioritize the browser extension, keep reusable incremental logic in core where practical, persist backups in a user-selected local directory, and generate ZIP only on demand. Cloud deletion must not delete the local copy; absence may be recorded only after a complete successful scan. This prioritizes durable independent backups over browser-managed storage or mirror synchronization.

Q5B: no separate P0 phase; proceed directly to implementation planning. Directory access and update detection are unverified and must be addressed during implementation and acceptance. The concrete filesystem API and fallback remain open.
