# 03: 已有 runs 与历史 ZIP 迁移

**Spec:** ../spec.md

**Phase:** P1

**What to build:** 利用现有备份初始化可对账仓库，不重新下载可信历史数据。

**Blocked by:** 02-safe-write-recovery.md

**Status:** resolved

**Traceability:** Q11,Q26,Q27; T02

## Acceptance criteria

- [x] 导入完整及部分 runs/、支持的历史 ZIP；验证账号/工作区、完整 mapping、摘要和附件完整性；不明身份拒绝或明确映射，不形成 skip 依据。
- [x] 冲突版本取最新可信有效数据，不以目录时间代替云端时间；不得覆盖更新的有效快照。
- [x] 重复/中断导入可恢复且幂等；源文件 hash 不变，ZIP 路径穿越拒绝，孤立附件保留。
- [x] 导入数据等待实际云端对账；未知 freshness 需刷新；P1 所有验收使用 fixture，生产默认仍不切换。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。

## Result

实现：

- `scripts/backup-repository.mjs`：`importLegacy({email, zipMappings})` 扫描 `runs/*` 与 `repository/imports/*.zip`；身份校验（manifest email / ZIP manifest 或显式 mapping）、raw mapping+摘要校验、`verification.files` 附件 bytes/sha256 校验、安全 ZIP 解压（拒绝绝对路径/盘符/反斜杠/`..`/NUL/大小与条目上限）、前后 fingerprint（sha256 排序相对路径+内容）比对、ledger/quarantine 持久化、严格较新覆盖（相等/未知不覆盖）、`importedFrom` 附加元数据、`freshness` 默认 pending 且 partial/ZIP 永不 trusted。`ensure()` 创建 `repository/imports/`；`commitFile` 新增 `verified`（false → `state:'unverified'`）；`commitConversation` 支持 `freshness`/`importedFrom`/`listing`/`fetchedAt` 覆盖，普通 host 路径行为不变。
- `scripts/backup-host.mjs`：新增 `repo-import` 操作（config `expectedEmail` 必填且大小写不敏感匹配、运行中拒绝、独占锁、`ensure`+`recoverAll`、无网络）。
- `scripts/backup-host.mjs`：首次 `repo-begin`（`repository/schema.json` 尚不存在）在 `recoverAll` 后自动执行一次 `importLegacy({email})`，之后才打开 scopes；导入异常仅记录 `repository-import-failed-auto` 日志，不阻塞新备份。`enroll` 在 `repoRun` 进行中同样拒绝（`if (this.runDir || this.repoRun)`）。
- `apps/backup-extension/background.js`：chat 页 native allowlist 不包含 `inventory`/`repo-import`（首次自动导入覆盖产品路径）；host 仍保留这两个 op 供直接测试与运维使用。
- `scripts/test/import.test.mjs`：6 个 fixture 测试（完整 run、较旧冲突+partial+错误身份、ZIP/未知身份/显式 mapping/路径穿越、故障中断后重跑幂等、首次 `repo-begin` 自动导入且源只读、损坏旧源不阻塞初始化）。

验收命令与结果（均在 `D:/Code/chatliberate-worktrees/03`）：

- `node --test scripts/test/import.test.mjs` → 6 pass, 0 fail。
- `npm test` → 35 pass, 0 fail（core 套件）。
- `npm run test:backup` → 101 pass, 0 fail（全量 backup 套件，含自动导入测试）。

未执行项：真实 ChatGPT 云端对账、真实生产根目录、VM extension 实机验证（P1 明确使用 fixture，生产默认未切换，导入快照仍待下一次云端 listing）。测试均使用 OS 临时目录，源 runs/ 与 ZIP 前后 hash 已断言不变。
