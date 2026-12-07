# Final architecture decision review

Status: reviewed; ready for implementation specification, subject to user confirmation. All 30 decisions recorded in ADRs 0001–0005. Source baseline includes dda269992dbe1f550f5433e0248934fa3d5c6030. No separate P0 phase (Q5B); live assumptions are implementation acceptance gates, not verified facts.

## Architecture
- Existing Edge alarms/startup/catch-up, background runBackup, dedicated tab, account binding and fresh verified workspace sessions remain entry/routing mechanisms. Retain existing schedule options and slot/retry behavior.
- Core exposes index discovery and selective detail/attachment acquisition; retain existing full export/single-conversation behavior. Compare complete per-scope listing with durable inventory before downloading details. Conservative refresh on unknown freshness; no absence marking on incomplete scans.
- Native host remains the filesystem authority. Scope by validated user/workspace; retain existing root and lock, extend protocol with bounded/batched inventory/planning and per-item durable acknowledgements (existing native message size limits). Never treat a skipped valid snapshot as a missing transfer.
- Replace valid raw snapshots safely; retain separate attachment completeness and SHA-256 integrity; preserve older valid data on failures. Rebuild index from durable metadata and raw files, not memory-only maps; reconcile derived Markdown paths. No full JSON aggregation or full Markdown rewrite on routine unchanged runs; portable export generated on demand.
- Validated legacy runs/ZIP import is non-destructive and idempotent. Old runs stay intact; new reports lightweight. Never infer identity from an ambiguous ZIP or trust timestamps solely because a run directory is newer.
- Status distinguishes complete/partial/failed; compare cloud-visible IDs against durable valid records, not only newly transferred IDs. Cloud-missing records retained and excluded from missing-transfer errors. Complete current slot updates success pointer only after required scopes and components reconcile; manual partial/forced-current operations must not falsely mark the whole slot complete.

## Acceptance gates and risks
1. Real Edge probe verifies index update_time and summary metadata for new, edited, renamed, archived, project-moved and branched conversations. If changes cannot be reliably detected, refresh conservatively; disclose limitations; do not claim perfect detection.
2. Verify listing pagination/completeness across ordinary, archived and project scopes, deduplicate by conversation ID within workspace; never merge distinct workspace data. Existing account-cookie routing has shared-cookie side effects: preserve restoration and test mismatch/interruption handling.
3. Test second unchanged run with zero conversation-detail and attachment requests for valid unchanged records; index and Memory/custom instruction requests still expected. Test one changed conversation, missing/corrupt attachment, partial workspaces and retry. Unknown freshness is a documented exception.
4. Native host currently keeps per-run in-memory maps and rewrites aggregate Markdown/JSON at finish; replace those assumptions in the incremental path. Test abrupt disconnection, stale lock recovery, corrupted index rebuild, atomic replacement on Windows and bounded native messages.
5. Migrate representative complete/partial legacy runs, verify identity and hashes, retain source bytes untouched; ambiguous imports must not silently seed a skip decision. Check original ZIP and single-conversation export regressions.
6. Existing status/verification tooling assumes latest-success points to a full run directory; update readers and verifier coherently with new schema while preserving legacy support. Test schedule catch-up/30-minute retry and no-op full success, in-place install/extension ID and account settings.
7. Memory/custom instructions endpoint availability and scope are unverified; test with actual account and preserve last good data on failure; report unavailable/unsupported without falsely claiming a complete acquisition.
8. Real machine measures elapsed time and HTTP request counts before/after, using comparable scope, with no credentials or raw chat content in evidence. No performance percentage promised before measurements.

No implementation or live test performed during this design review. No GitHub Issues created.
