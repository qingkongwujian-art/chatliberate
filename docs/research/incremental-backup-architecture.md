# Incremental backup implementation architecture

Status: local implementation design for `docs/specs/incremental-backup/spec.md`.
Product decisions remain in the spec and ADR 0001–0006; this note fixes the
file layout, durable metadata and native protocol so the implementation tickets
fit together. Change a decision here only with a corresponding spec/ADR reason.

## Ownership boundaries

- `apps/backup-extension/content.js` — all ChatGPT network reads, identity and
  workspace-cookie validation, selective detail/attachment fetches, chunked
  transfer. Never receives filesystem paths or filesystem write authority.
- `scripts/backup-host.mjs` — the only filesystem writer. Validates every
  scope, identifier, hash, path and protocol payload. No network access.
- `packages/core/src/incremental.ts` (new) — pure index discovery, listing
  hashes and plan comparison. Exported so both the extension and tests use it.
- `apps/backup-extension/background.js` — alarms/startup/catch-up, dedicated
  tab, run mutual exclusion, status relay. It never downloads chat data.
- `apps/backup-extension/options.*` — management UI only.

## Repository layout

The new data area is `<root>/repository/`, separate from `<root>/runs/`.
Default root stays `D:/ChatGPT-Backups`; tests always use a temporary root.

```
<root>/repository/
  schema.json                         # {schemaVersion, createdAt, updatedAt, migration}
  reports/<runId>.json                # one lightweight report per run
  imports/                            # user-supplied legacy ZIPs (read-only input)
  accounts/<accountKey>/
    account.json                      # {schemaVersion, email, createdAt}
    workspaces/<workspaceId>/
      workspace.json                  # {schemaVersion, email, workspaceId, name?, createdAt}
      catalog.json                    # rebuildable derived index (safe to delete)
      conversations/<conversationId>/raw.json
      conversations/<conversationId>/meta.json
      files/<fileId><ext>             # attachments, deduplicated in this scope
      files.json                      # attachment metadata + integrity
      files/.quarantine/              # replaced corrupt bytes (never auto-deleted)
      markdown/...                    # derived tree
      INDEX.md                        # derived index
      auxiliary/memory.json|.md
      auxiliary/custom-instructions.json|.md
      auxiliary/state.json
```

`accountKey = sha256(lowercase(trim(email))).slice(0, 24)` (hex). It is not a
credential and avoids an email in a directory name. `workspaceId` is the
validated server workspace id. A scope is exactly one `(email, workspaceId)`
pair. The same conversation id may exist in two scopes; never share state.

Every read opens `workspace.json` and refuses when the stored email or
workspace id differs from the requested scope. Missing/ambiguous identity is
an error, never a silent write to a fallback directory.

## Durable metadata

`schema.json` (`schemaVersion: 1`) is created once. `catalog.json` may be
deleted at any time; it is rebuilt by scanning `conversations/*/meta.json` and
`files.json`. No freshness may exist only in `catalog.json`.

`conversations/<id>/meta.json`:

```json
{
  "schemaVersion": 1,
  "id": "conversation-id",
  "title": "optional title",
  "createTime": 1700000000,
  "updateTime": 1700000001,
  "listing": {
    "updateTime": 1700000001,
    "title": "optional title",
    "archived": false,
    "projectId": "optional-project-id",
    "projectName": "optional project name",
    "hash": "sha256(canonical listing fields)",
    "seenAt": "ISO timestamp"
  },
  "snapshot": {
    "sha256": "raw.json bytes",
    "bytes": 1234,
    "fetchedAt": "ISO timestamp",
    "valid": true
  },
  "freshness": { "trusted": true, "reason": "listing-match|legacy-verified|unknown|..." },
  "cloudMissing": null,
  "markdown": {
    "path": "markdown/2026-01-01_title_abcd1234.md",
    "sha256": "rendered markdown bytes",
    "sourceHash": "raw.json sha256",
    "layoutHash": "sha256(canonical layout fields)",
    "builtAt": "ISO timestamp"
  },
  "updatedAt": "ISO timestamp"
}
```

`listing.hash = sha256(JSON.stringify([updateTime ?? null, title ?? null,
archived === true, projectId ?? null, projectName ?? null]))`. Archived and
project fields are part of freshness because rename/archive/project moves may
not change `update_time`. `createTime`/`updateTime` mirror the raw conversation.

`files.json`:

```json
{
  "schemaVersion": 1,
  "files": {
    "file-id": {
      "path": "files/file-id.ext",
      "bytes": 1234,
      "sha256": "...",
      "contentType": "text/plain",
      "fileName": "file-id.ext",
      "state": "valid|missing|failed",
      "fetchedAt": "ISO timestamp",
      "verifiedAt": "ISO timestamp",
      "error": "optional sanitized reason"
    }
  }
}
```

A `valid` entry may be reused without network when the file exists and
`stat.size === bytes` and the file mtime is not newer than `verifiedAt`.
Otherwise re-hash once; matching hash refreshes `verifiedAt`, mismatch moves
the bytes to `files/.quarantine/<fileId>-<timestamp>` and marks the entry
`missing`. Entries never disappear automatically: unreferenced attachments are
kept (orphans are allowed).

## Atomic writes and recovery

All durable writes are: write `.<name>.<pid>.<random>.tmp` in the same
directory, `fsync`, validate content, then atomically replace the target
(`fs.renameSync` on the same volume; on Windows retry once after `EPERM`).
Only a successful replace is acknowledged to the browser.

Conversation commit order is raw, then meta, then markdown. A crash between
raw and meta leaves the old meta pointing at the old hash: the raw is readable
but freshness is untrusted until the next scan. A crash between meta and
markdown leaves `meta.markdown` stale; the next run sees the missing/old file
and rebuilds it. Stale `.tmp` files are ignored and cleaned on the next commit.

The repository lock is the existing `<root>/backup.lock`, acquired before any
repo write or migration. Stale locks (pid not alive) are removed and retried
once. Legacy `begin` and incremental `repo-begin` are mutually exclusive.

Catalog rebuild: scan every `meta.json`; if a raw exists but meta is absent,
create meta with `snapshot.valid: true`, `snapshot.sha256` recomputed,
`fetchedAt: null`, `freshness.trusted: false`, `reason: "missing-metadata"`.
This preserves data without inventing freshness. Attachments found on disk
without a `files.json` entry are adopted with a recomputed hash and marked
`state: valid` only when a currently valid snapshot references the file id;
otherwise they stay orphaned but are never deleted.

## Native protocol

Existing legacy ops (`begin`, `workspace`, `progress`, `chunk`,
`finish-workspace`, `finish`, `abort`, …) remain for old runs. New ops are
allowlisted only for the ChatGPT content script:

| Op | Request | Response |
|---|---|---|
| `repo-begin` | `{email, accounts:[{id,name}], trigger, options:{forceAll,forceConversationIds,forceCurrent}, routing}` | `{runId, repositoryRoot, scopes:[{workspaceId}]}` |
| `inventory` | `{workspaceId, offset=0, limit=200}` | `{items:[inventoryItem], nextOffset}` |
| `index-page` | `{workspaceId, items:[summary], done, complete, errors}` | `{ok:true}` |
| `plan` | `{workspaceId, offset=0, limit=200}` | `{items:[planItem], nextOffset, indexComplete}` |
| `conversation-refs` | `{workspaceId, id}` | `{refs:[{fileId,type,metadata,conversationId}]}` |
| `chunk` (repo mode) | `{workspaceId, kind:'conversation'|'file', id, data, offset, last, meta}` | `{ok:true, file?}` |
| `conversation-commit` | `{workspaceId, id, summary, sha256, bytes}` | `{state, markdownPath, attachments:{valid,missing,failed}}` |
| `aux` | `{workspaceId, kind:'memory'|'customInstructions', status, data?, sha256?, error?}` | `{status:'updated'|'unchanged'|'unsupported'|'failed'}` |
| `workspace-finish` | `{workspaceId, indexComplete, errors, stats}` | `{state, counts, reportPath}` |
| `run-finish` | `{}` | `{state, reportPath, fullRange, counts}` |
| `repo-import` | `{runIds?, runPaths?, zipMappings?}` | `{imported, skipped, quarantine, deferred, sources}` |
| `repo-export-zip` | `{workspaceIds?, outputPath?}` | `{path, entries, missingAttachments, cloudMissing}` |

`inventoryItem` contains only summary/integrity fields: `{id, title,
update_time, create_time, archived, projectId, projectName, snapshotValid,
rawSha256, rawBytes, fetchedAt, freshnessTrusted, freshnessReason,
attachments:{valid,missing,failed}, markdownPath, cloudMissing}`.

`planItem`: `{id, summary, reason, fileIds?}`. Reasons: `new`, `changed`,
`uncertain`, `local-snapshot-missing`, `force`, `attachment-repair`.
`attachment-repair` carries the file ids to fetch and must not request
conversation detail.

The extension paginates inventory/plan in bounded pages (200 entries, and the
host must reject any response that would exceed the ~900 KiB native response
limit). Chunk payloads stay below the existing 96 KiB base64 slice. The host
rejects requests above the existing 1 MiB input frame limit.

A full index is transferred in pages. Only `done && complete` allows the host
to mark `cloudMissing`; duplicate ids, malformed items or an incomplete scan
leave all existing missing flags unchanged and force the workspace into
`partial`. Project and archived page failures are surfaced in `errors`, never
silently dropped.

## Planning rules

For each listing summary in a complete index:

1. No local valid snapshot → `new`.
2. `forceAll` or id ∈ `forceConversationIds` → `force` (force bypasses
   freshness, not healthy attachments).
3. Local snapshot exists but `freshness.trusted === false`, missing
   `update_time` on either side, or listing update_time older than stored
   update_time → `uncertain`.
4. `listing.hash` differs, or `update_time` differs, or raw/meta is invalid →
   `changed`.
5. Otherwise `skipped`; if a referenced attachment is missing/corrupt/failed →
   `attachment-repair` for that file set only.

No conversation detail request may be paired with an earlier listing in a way
that writes a false freshness. At commit, compare the raw `update_time` /
`title` with the summary that triggered the fetch. If they disagree, store the
raw with `freshness.trusted: false` and `reason: "listing-race"`; the next run
refreshes it.

`cloudMissing` is only set for catalog ids absent from a complete workspace
listing. Retained missing records are reported separately and are not counted
as transfer failures. When an id appears again, clear `cloudMissing`; refresh
if its listing differs from the stored one.

## Attachments

- Deduplicate by `fileId` within one scope; never copy bytes across scopes.
- A healthy snapshot with a missing attachment uses `conversation-refs` and
  downloads only the affected file ids. No detail request.
- A new/changed snapshot downloads its missing files after raw commit. Failure
  is recorded per file; the conversation raw remains valid.
- File commit validates actual bytes length and sha256 against metadata before
  atomic replace and acknowledgement. A failed download records `failed` with
  a sanitized reason; the next run retries only that file.
- Generated sandbox files, ordinary uploads and images all use the same path.
- Nothing deletes orphaned or cloud-missing attachments.

## Markdown

Markdown is derived only from the authoritative raw + listing + attachment
extension map. On each conversation commit, render with
`toMarkdownExportLayout([conversation], {fileMeta, index:[summary]})`, compute
`layoutHash`, and skip the write when `sourceHash` and `layoutHash` and the
rendered hash already match. Write the new path, verify it, then delete a
previous derived path that differs. Never touch `raw.json`, legacy runs, or
another conversation's markdown. `INDEX.md` is rebuilt once per workspace
finish from catalog entries.

Routine runs never write a full `conversations.json` aggregate or a ZIP.

## Auxiliary data

Each incremental run fetches Memory and Custom Instructions with the verified
workspace session. `aux` hashes canonical JSON and writes JSON + Markdown only
when the hash differs. 401/403/404/unsupported/parse failures return
`unsupported`/`failed`, keep the last good files, and report the status; never
claim a successful acquisition. State lives in `auxiliary/state.json`.

## Reports, status and scheduling

Per-run report:

```json
{
  "schemaVersion": 1,
  "runId": "...",
  "trigger": "manual|automatic:...",
  "slot": "ISO or null",
  "forceCurrent": false,
  "fullRange": true,
  "startedAt": "ISO",
  "finishedAt": "ISO",
  "state": "complete|partial|failed",
  "scopes": [{
    "workspaceId": "...",
    "state": "complete|partial|failed",
    "indexComplete": true,
    "scanned": 12, "new": 1, "updated": 1, "skipped": 9,
    "cloudMissing": 1, "failed": 0, "uncertain": 0, "forced": 0,
    "attachmentsDownloaded": 2, "attachmentsReused": 8, "attachmentsFailed": 0,
    "requests": {"index": 3, "detail": 2, "attachment": 2, "auxiliary": 2},
    "durationMs": 1234,
    "auxiliary": {"memory": "updated", "customInstructions": "unchanged"},
    "errors": [{"category": "attachment|detail|index|auth|rate-limit|disk|unknown", "message": "sanitized"}]
  }]
}
```

No chat text, titles, tokens, signed URLs or cookies in reports or logs.
`status.json` keeps `state`, `runId`, `reportPath`, `phase`, progress,
`lastSuccessAt`, `lastSuccessSlot` (full-run success), `lastAttemptAt`,
`problem`, counts. `latest-success.json` gains `{runId, reportPath,
repositoryRoot}` while legacy readers still accept `runDir`.

Only a complete full-range run (including a no-op) sets
`lastSuccessAt`/`lastSuccessSlot` and rewrites `latest-success.json`. Partial,
failed and force-current runs never do. The existing Edge alarms, five-minute
catch-up, two daily slots, cross-day catch-up, 30-minute failure retry and
manual retry behavior stay unchanged.

## Legacy import

Migration is idempotent and non-destructive. The automatic migration that
`repo-begin` performs when `repository/schema.json` is missing is bounded: it
imports only the run named by `<root>/latest-success.json` (`runDir` basename),
falling back to the newest `runs/` directory, and logs the deferred count. A
history of many large runs therefore cannot stall repository initialization.
Every other run stays untouched for an explicit `repo-import`, which still
scans all legacy runs unless the caller narrows it with `runIds`/`runPaths`.
ZIPs in `repository/imports/*.zip` are always scanned: they are a deliberate
user-supplied input, not unbounded local history.

Import rules:

- Scan `<root>/runs/*` for manifests whose email matches the bound account
  and whose account ids are valid. A complete/partial run may contribute
  individual valid snapshots; an ambiguous identity is quarantined, not used.
- Validate raw id/mapping, raw sha256, index entry and attachment hashes.
  Prefer raw files; `conversations.json` is a fallback. Missing/invalid
  attachments become `missing`.
- Trust a legacy listing for freshness only when the run was complete, the
  index matched the raw update time/title, and attachments were complete;
  otherwise import with `freshness.trusted: false`.
- Keep the newest valid snapshot by cloud `update_time`; equal or unknown
  versions never overwrite an existing valid record. Source files are read
  only; source hashes are verified before and after.
- Scan `<root>/repository/imports/*.zip` with fflate. Reject absolute paths,
  `..`, symlinks, oversized entries, and ZIPs without a trustworthy
  ChatLiberate manifest identity (plain OpenAI exports have no scope identity
  and are quarantined). Imported zip hashes are recorded so a rerun is a no-op.
- Imported snapshots always face the next cloud listing; file presence alone
  never seeds a skip.

## Offline ZIP export

`repo-export-zip` reads only the repository. Output goes under
`<root>/exports/` unless a path inside the root is explicitly supplied. It
produces the legacy-compatible structure per scope: `conversations.json`,
`raw/<id>.json`, `files/…`, `markdown/…` with relative links, `INDEX.md`,
`verification.json`, `export-stats.json`, auxiliary memory/instructions, an
`import-context-for-claude-gemini.md`, and a `manifest.json` recording scope,
export time, cloud-missing and missing-attachment status. It makes zero
network requests and never claims a partial export is complete.

## Testing seams

- `BackupHost` with a temporary root; `CHATLIBERATE_BACKUP_ROOT` and
  `CHATLIBERATE_EXTENSION_DIR` must point at temporary directories in tests.
- Mock `fetch` + VM-loaded `content.js` (existing `scripts/test/backup.test.mjs`
  seam) for request-count assertions.
- Fault injection hooks on repository writes (fail before/after raw/meta
  replace) for recovery tests; production code must not depend on them.
- Real Edge/Windows verification is a separate, explicitly authorized step;
  simulated tests must never be reported as live acceptance.
