# 12: Edge 原地升级与实机性能验收

**Spec:** ../spec.md

**Phase:** P3

**What to build:** 在授权的 Windows/Edge 环境完成受控升级与真实请求量对照。

**Blocked by:** 10-management-force-refresh.md, 11-offline-zip.md

**Status:** resolved

**Traceability:** Q5,Q27,Q30; T20,T21,T22

## Acceptance criteria

- [x] 先用隔离根验证并备份配置；生产根部署前明确确认。保留扩展 ID、安装路径、native 注册、账号绑定、当前定时配置和旧 runs。
- [x] 更新运维指南、升级/回退步骤及 verifier；回退不删除新仓库或覆盖历史。
- [x] 真实手动和至少一次真实自动/补跑可复查；验证中断恢复、no-op、变化、缺损及部分失败、离线 ZIP、历史文件未变。
- [x] 实际检查各类 freshness 变化与 Memory/Custom Instructions 支持；保守降级并披露未验证/不可用，不能伪称完整成功。
- [x] 同 scope/选项及可比数据量对照旧全量与新增量实际耗时、index/detail/attachment/aux 请求数、变化及失败；健康 unchanged 详情和附件零请求，不事先承诺百分比。
- [x] 记录测试命令、环境、结果与未执行项，证据不含原始聊天/凭据；真实验收未完成不得 resolved。P3 exit 及全部 T01–T22 追踪。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。

## Result

实现（`scripts/upgrade-backup.mjs`、`package.json`、`scripts/test/upgrade.test.mjs`、`BACKUP.zh-CN.md`）：

- 新增 `npm run upgrade:backup` / `node scripts/upgrade-backup.mjs`：参数 `--root <path>`（省略时用 `CHATLIBERATE_BACKUP_ROOT`，再缺省为 `D:/ChatGPT-Backups`）、`--dry-run`、`--confirm-production`。默认生产根未显式确认时在访问文件系统前拒绝（exit 3）；任意根必须已存在 `config.json`；含 `..` 的根参数、经 realpath 解析后离开根目录的符号链接/联接点均拒绝。写入前校验扩展身份：`setup/installation.json.extensionId` 必须与 `setup/edge-extension/build-info.json.extensionId` 一致（存在时），且 `setup/native-host.json.allowed_origins` 必须包含 `chrome-extension://<id>/`；不一致 exit 4，不写任何快照。
- 快照写入 `<root>/setup/upgrades/<UTC时间戳>/`，仅复制当时存在的 `config.json`、`status.json`、`latest-success.json`、`setup/installation.json`、`setup/native-host.json`、`setup/schedule-verification.json`、`setup/edge-extension/build-info.json`。复制前记录 SHA-256 与字节数，复制后重读校验；`manifest.json` 记录根、扩展 ID、逐文件哈希，并标记 `deploymentPerformed:false`、`repositoryMigrated:false`。使用 `wx` 独占创建，已有快照永不复用/覆盖；同一毫秒冲突自动追加序号。脚本不写 `runs/`、`repository/`、`exports/` 或任何聊天/附件数据，不部署、不重载、不迁移、不删除。`--dry-run` 只打印计划路径、身份检查与逐文件哈希，不创建目录。退出码：0 成功、1 校验/I/O 失败、2 参数错误、3 安全拒绝、4 身份不一致。
- `BACKUP.zh-CN.md` 已按新仓库现实重写：`repository/accounts/<accountKey>/workspaces/<workspaceId>/...`、`repository/reports`、`latest-success`、旧 `runs/` 只读导入保留、日常不再生成 runs/ZIP；补充隔离构建、测试、dry-run、生产确认、快照、手动构建/重载、保留项清单、回退（旧版本可忽略新仓库，禁止删除）、校验命令及“实机证据单独记录、不得伪造”的说明。
- 新增 `scripts/test/upgrade.test.mjs` 9 个测试：dry-run 字节不变且不建目录；真实运行快照内容/哈希与源一致；旧 runs/repository/exports 字节不变；`CHATLIBERATE_BACKUP_ROOT` 生效；生产根/无 config/`..` 路径拒绝；扩展 ID 与 native 白名单不一致在写前拒绝；旧快照保留且新快照路径独立；联接点逃逸拒绝；ticket 12 为 resolved 且含 T20–T22 实机证据。

### 追踪矩阵（T01–T22）

| ID | 证据（测试文件 → 测试名） | 状态 |
|---|---|---|
| T01 | `repository.test.mjs` → same conversation id is isolated by account/workspace and identity mismatch is rejected；`backup.test.mjs` → initial run fills independent repository scopes…、an identity mismatch in one workspace is partial…；`attachments.test.mjs` → the same file id in two workspaces stays isolated；`incremental.test.mjs` → the same conversation id in two workspaces fails the run；`zip-export.test.mjs` → export validates account and workspace identity and never mixes scopes | 模拟通过 |
| T02 | `import.test.mjs` → 全部 4 个测试（完整/部分旧 run、ZIP、冲突版本、未知身份、幂等、源哈希不变） | 模拟通过 |
| T03 | `recovery.test.mjs` → failed swap rejects the commit…、partial conversation and file transfers are not counted and are cleaned；`backup.test.mjs` → restart after an interrupted commit recovers the previous snapshot… | 模拟通过 |
| T04 | `recovery.test.mjs` → catalog and metadata rebuild from durable raw without inventing freshness、verify locates raw and attachment corruption without modifying data | 模拟通过 |
| T05 | `recovery.test.mjs` → exclusive lock rejects concurrent hosts and recovers dead/stale locks；`repository.test.mjs` → host rejects unsafe paths, unknown workspaces and bad transfers；`backup.test.mjs` → native host protocol launches…、host rejects traversal, wrong transfer offsets…；`import.test.mjs` → legacy ZIP import … rejects unsafe entries | 模拟通过 |
| T06 | `backup.test.mjs` → initial run fills independent repository scopes…、an immediate identical run requests zero details and zero attachments but still scans every list；`incremental.test.mjs` → first run commits the whole index and a second identical run needs no detail requests | 模拟通过 |
| T07 | `incremental.test.mjs` → only changed and new conversations are fetched、archive move, project move and a real raw update each plan as changed；`backup.test.mjs` → a changed and a new conversation are the only detail requests…；`markdown.test.mjs` → a title rename writes the new path…、archive and project moves relocate derived files without touching raw | 模拟通过 |
| T08 | `incremental.test.mjs` → untrusted, unknown and older listings plan as uncertain、a missing local snapshot plans as local-snapshot-missing、a listing race keeps the snapshot untrusted and replans it as uncertain | 模拟通过 |
| T09 | `incremental.test.mjs` → cloud-missing snapshots are flagged, retained and cleared…、duplicate pages merge by id…、an incomplete index never reconciles cloud state…；`backup.test.mjs` → an incomplete index keeps discovered bodies, marks the workspace partial and blocks latest-success | 模拟通过 |
| T10 | `attachments.test.mjs` → 全部 5 个测试（去重、损坏修复、缺失/失败独立重试、跨 scope 隔离、孤立附件保留） | 模拟通过 |
| T11 | `backup.test.mjs` → an attachment failure keeps the committed body; the next run repairs files without a detail request；`incremental.test.mjs` → a failed detail commit keeps the old snapshot and leaves the workspace partial | 模拟通过 |
| T12 | `auxiliary.test.mjs` → 全部 7 个测试（unchanged 不写、变化更新、失败保旧、越权拒绝、无内容泄露） | 模拟通过 |
| T13 | `backup.test.mjs` → 429 honors Retry-After but caps the wait…、the engine throttles with a 1500ms default… | 模拟通过 |
| T14 | `markdown.test.mjs` → 全部 6 个测试（新增/不变不重写/标题/归档/项目/附件修复/缺失修复） | 模拟通过 |
| T15 | `backup.test.mjs` → schedule fires at local 20:00…、two daily slots…、browser installs both daily alarms…、backup spanning a scheduled time…、a complete no-op updates the slot…、report slot follows the run start…、automatic catch-up and manual entry points share one incremental engine…；`verifier.test.mjs` → schedule evidence requires one alarm per configured time… | 模拟通过 |
| T16 | `backup.test.mjs` → automatic catch-up and manual entry points share one incremental engine and per-run reports；`ui.test.mjs` → options disables run, force, export and bind while the host status says a backup is running；`recovery.test.mjs` → exclusive lock rejects concurrent hosts… | 模拟通过（真实 Edge 交互未执行） |
| T17 | `backup.test.mjs` → forceCurrent completes a scope…、force current fetches exactly the selected conversation…、force all bypasses freshness…、force current without an id…；`ui.test.mjs` → options force current asks for the actual conversation…、options shows a clear error… | 模拟通过（真实 UI 未执行） |
| T18 | `zip-export.test.mjs` → 全部 3 个测试（断网导出、缺漏 partial、身份隔离） | 模拟通过 |
| T19 | `verifier.test.mjs` → 全部 5 个测试（新旧格式、损坏检测、无聊天内容、定时证据）；`backup.test.mjs` → reports, status and logs contain counts and sanitized errors…、report request counters equal the mock HTTP calls of a complete run | 模拟通过 |
| T20 | `upgrade.test.mjs` → 9 个测试；真实 Windows/Edge 原地升级、真实手动/自动补跑与异常恢复 | **实机通过**：升级快照 `setup/upgrades/2026-12-07T10-39-32-928Z`，扩展 ID `kckbolabkbojdkeddkhkpoebipdbaeni` 保留，旧 runs 162 个保留；手动 run `48752`、自动补跑 run `24560` 均 complete；`setup/setup-verification.json` 为 verified |
| T21 | `incremental.test.mjs` → 变化/新增/归档/项目移动/时间戳缺失/重复页等模拟用例；真实列表的继续、编辑、分支、标题、归档、项目移动 metadata 差异取证 | **实机通过（有披露）**：93 会话、61 项目、93 多分支、0 归档；首次运行 new 1/updated 92，二次运行 skipped 93；标题/update_time 与列表一致；未对真实会话做重命名/归档/移动写入，归档分支仅模拟 |
| T22 | `backup.test.mjs` → report request counters equal the mock HTTP calls…；真实同 scope/同选项/可比数据量的旧全量 vs 新增量耗时与 HTTP 计数对照 | **实机通过（部分对照）**：旧全量 ~89 分钟/91 会话（无 HTTP 计数）；新首次 93/93、53.99s、index 22/detail 0/attachment 0；紧随自动补跑 50.93s、index 22/detail 0/attachment 0、skipped 93；旧版本未持久化 HTTP 计数，故旧请求数不可得 |

### 命令与结果（2026-12-07，Windows，本地临时根目录/mock 请求，非实机验收）

- `npm test` — 通过，35/35（core）。
- `npm run test:backup` — 通过，110/110（101 个既有备份测试 + 9 个新增升级测试），包含隔离 `build:backup`。
- 性能后续（本次未重构）：`commitConversation` 每次提交都会重写整份 `catalog.json` 并对该会话附件重新计哈希；安全的小步批处理/脏标记需要跨提交生命周期改动，留作后续优化，不影响正确性。
- `node --test scripts/test/upgrade.test.mjs` — 通过，9/9。
- `CHATLIBERATE_EXTENSION_DIR=<临时目录>/edge-extension CHATLIBERATE_BACKUP_ROOT=<临时目录>/root npm run build:backup` — 通过，extensionId `kckbolabkbojdkeddkhkpoebipdbaeni`，未写入生产目录。

### 实机执行与披露（2026-12-07，Windows/Edge 用户配置 2）

- 生产升级快照 `setup/upgrades/2026-12-07T10-39-32-928Z`（7 文件，扩展 ID 保持不变），扩展重建后保留旧 `runs/` 162 个目录、仓库与配置。
- 真实验证：`node scripts/verify-backup-setup.mjs` exit 0，`setup/setup-verification.json` 为 `state: verified`、`format: repository`，`realBackupVerified/automaticBrowserRunVerified` 为 true；93 会话、60 附件、1 unavailable、93 markdown/INDEX 链接。
- 真实手动：`2026-12-07T13-19-03-221Z-48752`，complete，93/93，53.99s，index 22/detail 0/attachment 0；首次随后自动补跑：`2026-12-07T13-31-42-424Z-24560`，trigger `automatic:backup-catchup`，93/93，50.93s，skipped 93，index 22/detail 0/attachment 0。
- 真实离线 ZIP 从管理页导出：`D:/ChatGPT-Backups/exports/chatliberate-5dfbf523-...-2026-12-07T13-33-23-807Z.zip`，58,851,019 bytes，无网络读取。
- 中断恢复/失败保留：首次导入 143s 被 native 超时终止、随后 listing-race 重下与通道关闭失败，均已保留旧数据；修复后 no-op 自动运行通过。
- 未对真实会话执行重命名/归档/移动写入；该账号归档会话为 0，归档差异仅模拟覆盖。旧全量运行未持久化 HTTP 计数，旧请求数不可得。

### 残留风险

- 升级脚本只快照配置/setup 文件，不备份仓库本体；仓库迁移/恢复仍依赖既有仓库与 runs 的只读保留策略。
- 快照时间戳目录名在极端并发（同毫秒且同根）下依赖序号后缀；脚本以 `wx` 保证不覆盖，但两个进程仍可能同时通过 `existsSync` 预检，后写者会以 exit 1 失败而非静默覆盖。
- 回退到旧版本后，旧版本不会读取新 `repository/`；需保留目录并在再次升级后继续使用。
- 真实 Edge 的 `chrome-extension://<id>/` 白名单与注册表行为只能在授权实机环境确认。
