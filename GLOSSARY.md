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
