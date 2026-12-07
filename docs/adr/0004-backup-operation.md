# Backup operation and export compatibility

Accepted in grilling round 4: Q19A, Q21A–Q25A. Add a backup management interface while retaining the existing single-conversation capabilities. Support forced refresh of the current conversation and all conversations. Closing the popup must not interrupt backup; reopening it exposes progress. Browser shutdown may interrupt work and recovery follows the durable repository design. ZIP export remains compatible with legacy format and can run offline. Retain configurable conservative request throttling and rate-limit backoff. Show detailed backup counts, elapsed time and failures.

Q20 remains unresolved: the user asked whether automatic backup already exists. Source inspection of v0.1.4 manifest, popup and content script shows manual export initiation and resume, not scheduled backup. Automatic scheduling behavior requires confirmation.
