# 09: 自动调度集成与运行报告

**Spec:** ../spec.md

**Phase:** P3

**What to build:** 原自动及手动全范围入口使用同一增量引擎，产出轻量可追踪运行结果。

**Blocked by:** 08-engine-acceptance.md

**Status:** resolved

**Traceability:** Q20,Q25,Q28,Q29; T15,T16,T19

## Acceptance criteria

- [x] 保留 Edge alarms、startup、catch-up、时间配置、暂停与独占运行标记；手动/自动统一调用；诊断/迁移互斥，专用 tab 和 cookie 恢复。
- [x] 每次报告 scope/trigger/slot/开始结束/扫描新增更新跳过缺失失败未知强制刷新/附件下载复用失败/请求数耗时/错误分类，不复制全量数据或记录凭据内容。
- [x] 基于持久有效仓库与完整列表对账，complete（含 no-op）才更新 full-run success slot；partial/failed/force-current 不抵扣全范围时段。
- [x] 保留两时段、跨日最近到期补跑、30 分钟失败重试、手动重试；区分 force-current 状态与全范围调度状态。
- [x] 更新 status/latest-success 及 verifier 兼容旧格式；mock 计数核对。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。

## Result

- 自动（`automatic:backup-catchup`、`backup-daily-HHMM`）与手动（`manual`）入口都经 `background.js:runBackup(trigger, options)` → 专用 inactive tab 的 `backup-run` → `content.js:backup(trigger, options)` 同一增量引擎；Edge alarms、startup/catch-up、两时段、暂停、30 分钟失败重试、手动重试、原生独占锁与 cookie 恢复保持不变。`runBackup` 增加可选 `options`（含 `forceCurrent`）供 ticket 10 使用，未添加强制刷新 UI。
- `run-finish` 报告新增 `slot`（由运行开始时间与配置时段经 `dueSlot` 推导）与 `fullRange`；per-scope 结构统一由 `backup-host.mjs:scopeReports()` 生成（workspaceId/state/indexComplete/conversationCount/counts/attachmentsDownloaded/Reused/Failed/auxiliary/requests/durationMs/errors），`abort()` 也写入同构的 failed 报告。报告不含标题、聊天正文、token 或签名 URL。
- status 与 latest-success 记录 `reportPath`/`runId`，latest-success 额外含 `repositoryRoot`、`fullRange`、`slot`；仅 `state=complete` 且 `fullRange=true` 时更新（forceCurrent 与 partial/failed 不抵扣全范围时段）。`content.js` 在索引消息中携带真实索引请求数（`indexRequests`），host 据此累计 `requests.index`，使报告计数与实际请求数一致。
- `scripts/verify-backup-setup.mjs` 改为复用新的纯函数模块 `scripts/backup-verification.mjs`：仓库格式校验 latest-success/report（state、email、slot、每 scope raw SHA/字节与 meta、文件 SHA/字节、markdown 链接存在且不越出 scope、workspace 无重叠、`automatic:*` 证据、无原始聊天内容），并保留旧 `runs/` manifest+verification 格式回退；native registry/launcher 与 schedule evidence 校验不变。
- 测试：`scripts/test/schedule-report` 相关场景并入 `scripts/test/backup.test.mjs`（自动/手动同引擎、报告请求计数=实际 mock 请求、slot 边界与运行开始时间、complete no-op 更新 slot/latest-success、partial 与 forceCurrent 不更新且 30 分钟节流仍生效），新增 `scripts/test/verifier.test.mjs`（新仓库与旧格式 fixture，无需真实 Edge）。
- 验证（非实机）：`npm test` 30 通过；`npm run test:backup` 70 通过（基线 61 + 新增 4 + 5）；`npm run build:backup` 在临时 `CHATLIBERATE_EXTENSION_DIR`/`CHATLIBERATE_BACKUP_ROOT` 下隔离构建成功。未执行真实 Edge 安装/实机备份（ticket 09 无实机要求）。
