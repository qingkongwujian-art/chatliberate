# Conversation snapshots and backup scope

Accepted in grilling round 2 (Q6A–Q11A). Scan all cloud indexes on every backup, but fetch complete conversation trees only for new or changed conversations. Compare timestamps and known summary metadata; missing reliable freshness information requires a conservative refresh. Retain a manual force-refresh option. Raw JSON is authoritative and Markdown is derived. The latest complete snapshot replaces the previous snapshot rather than merging individual messages or preserving every historical revision.

Isolate repositories automatically by user and workspace identity; do not silently write under an ambiguous identity. Support importing legacy ChatLiberate ZIPs to initialize local data, then reconcile against cloud indexes and refresh uncertain records. Exact identity validation, attachment handling and crash recovery remain open. Timestamp reliability has not been verified against the live service.
