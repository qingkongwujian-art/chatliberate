# ChatLiberate Backup

Local preservation of ChatGPT conversations and related data, separate from portable export.

## Language

**Backup Repository**:
The user-selected local directory holding durable backed-up data.
_Avoid_: Resume cache

**Incremental Backup**:
A backup run that acquires new or changed conversations while retaining previously backed-up conversations.

**ZIP Export**:
A portable archive produced from the Backup Repository independently of a backup run.

**Cloud-missing Conversation**:
A locally retained conversation no longer present in a successful, complete cloud listing. Absence alone does not prove deletion.
_Avoid_: Deleted local conversation

**Conversation Index**:
The cloud listing of conversation identities and summary metadata within a workspace.

**Conversation Snapshot**:
The latest locally preserved complete raw conversation message tree and its metadata.

**Backup Scope**:
The distinct user and workspace identity to which backed-up data belongs.

**Legacy ZIP Import**:
Initialization of a Backup Repository from a previous ChatLiberate export, subject to identity and freshness validation.

**Attachment Record**:
A locally preserved attachment identified by its cloud file ID within a Backup Scope.

**Partial Backup**:
A backup with successfully preserved data and outstanding conversation or attachment failures that still require retry.

**Backup Index**:
A rebuildable inventory of locally preserved data and its backup status, distinct from the cloud Conversation Index.

**Derived Markdown**:
A human-readable representation of a Conversation Snapshot, not the authoritative backup data.

**Legacy Backup Run**:
A pre-upgrade independent local full-backup directory under runs/, preserved unchanged and eligible for validated repository initialization.

**Backup Run Report**:
A lightweight per-run record of backup outcomes and elapsed time, not a duplicate full dataset.
