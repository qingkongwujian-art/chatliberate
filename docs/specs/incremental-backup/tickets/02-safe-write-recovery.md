# 02: 安全写入、索引重建与中断恢复

**Spec:** ../spec.md

**Phase:** P1

**What to build:** 从 Native Host 写入会话和附件后，即使异常断开也能恢复可验证的有效数据。

**Blocked by:** 01-durable-repository.md

**Status:** resolved

**Traceability:** Q7,Q12,Q14,Q15,Q16; T03,T04,T05

## Acceptance criteria

- [ ] 正文/附件/metadata 独立安全提交，临时文件验证后替换，持久化才 ack；Windows 替换/中断不破坏旧有效数据。
- [ ] 模拟写入失败、断连、部分文件及重启；残留不计成功，旧快照可读。
- [ ] 删除或破坏 index 后从 raw 和 durable metadata 重建；缺失 freshness 不伪造，附件大小/hash 缺损可定位。
- [ ] 跨进程独占锁覆盖写入与迁移，测试并发及 stale lock；生产路径不切换。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。

## Result

Implemented transactional durable writes and recovery in the repository, plus a
hardened exclusive lock and recovery wiring in the native host. Conversation
commits stage raw+meta in `conversations/<id>/.commit-<pid>-<random>`, validate
the staged pair (id/mapping, sha256/bytes, listing hash), move the current pair to
`raw.previous.json`/`meta.previous.json`, swap each file, then write `catalog.json`
last. Any thrown error rolls back to the previous valid pair; a failed first write
leaves no raw/meta that could look acknowledged. File commits restore the previous
bytes and keep the previous `files.json` on failure. Recovery (`recoverAll`, run at
`repo-begin` under the lock) drops `.part`/atomic-`.tmp`/`.commit-*`/`.staging-*`
leftovers and reconciles each conversation: valid current pair wins, else a valid
previous pair is restored, else meta is derived from raw with
`freshness:{trusted:false, reason:'missing-metadata'}`, else the item is kept with
`snapshot.valid:false` and reason `raw-missing`/`raw-hash-mismatch`/`raw-corrupt`.
`rebuildCatalog` validates catalog email/workspaceId/schema and rebuilds
`files.json` from disk (state `unverified`) when missing/corrupt; inventory adds
`attachments.unverified`/`attachments.corrupt` and surfaces invalid items instead
of dropping them. `verify()` is read-only and reports
raw/meta/file missing, corrupt, size- and hash-mismatch issues. `cleanupTransfers`
is called for every scope on abort and `run-finish`. `acquireLock` retries stale
locks up to 3 times (pid liveness, EEXIST/ENOENT races) and `releaseLock` only
deletes a lock whose content is this process pid. The legacy
`begin`/`workspace`/`chunk`/`finish-workspace`/`finish` pipeline and the production
default root are unchanged; test fault hooks exist only via the `faults` option and
no environment flag was added.

Files: `scripts/backup-repository.mjs`, `scripts/backup-host.mjs`,
`scripts/test/recovery.test.mjs` (new).

Commands and results (Windows, Node v24.19.0, temporary backup/extension roots):

- `npm test` — pass, 30/30 core tests.
- `npm run test:backup` — pass, 21/21 tests (16 previous + 5 new recovery tests:
failed metadata swap rollback and retry; partial conversation/file transfers
cleaned and not counted; catalog/meta deletion and corruption rebuilt without
trusted freshness plus files.json rebuild as unverified; verify locating raw and
file corruption without modifying data; cross-process/stale/in-process lock
exclusivity). The runner points `CHATLIBERATE_BACKUP_ROOT` and
`CHATLIBERATE_EXTENSION_DIR` into an OS temp directory and deletes it, so no test
writes `D:/ChatGPT-Backups`.

Not executed: real Edge/Windows acceptance (real atomic replace behavior, actual
browser disconnect/restart) and migration ZIP import (not implemented until a
later ticket, 03); no production root was written.
