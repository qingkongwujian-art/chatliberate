# 04: 会话索引扫描与增量下载

**Spec:** ../spec.md

**Phase:** P2

**What to build:** 在受控增量入口中完整列举工作区，再只获取需要更新的完整会话。

**Blocked by:** 03-legacy-import.md

**Status:** resolved

**Traceability:** Q4,Q6,Q7,Q8,Q10,Q14; T06,T07,T08,T09

## Acceptance criteria

- [x] 复用 core 分离索引与选择性详情获取；原全量及单会话导出保持兼容。
- [x] 普通、归档、项目完整分页并去重；检测重复/空页、总数/cursor/格式异常、工作区交叉重复；不完整扫描不得标记缺失或完成。
- [x] 新增、修改、rename/archive/project move/new branch、本地缺损、未知或矛盾摘要刷新完整 mapping；可信一致的有效记录不请求详情；列表与详情竞争不伪造 freshness。
- [x] 完整扫描缺失仅标记保留，再出现正确恢复状态；详情失败保留原有效快照并继续独立项。
- [x] fixture 运行两次，第二次 unchanged 详情请求为零；单新增/变化仅请求相应会话。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。

## Result

实现：

- `packages/core/src/api.ts`：新增 `fetchConversationIndexPage(session,{offset,limit,archived})`（校验 offset/limit、Array items 与 id，返回 `{items,total,has_more}`，每次复制条目不改入参）与 `fetchProjectConversationPage(session,projectId,cursor)`（校验 items/cursor/has_more）；原私有 `indexConversations` 改为调用两者，保留重复页/空页检测与 `_archived`/`_projectId`/`_projectName` 标注，`exportAllConversations` 的选项与行为不变（仍用 28/页）。
- `packages/core/src/incremental.ts`：新增 `ConversationIndexKey`、`normalizeConversationSummary`（吸收 `is_archived/_archived`、`gizmo_id/_projectId/project_id`、`projectName`、snake/camel 时间字段）及别名 `conversationIndexKey`，由 `index.ts` 导出。
- `scripts/backup-repository.mjs`：导出 `listingHash`、`normalizeListing`、`mergeListing`、`mergeIndexItems`；新增 `readMeta` 公开读取（内部 `readMetaInScope`）、`reconcileIndex({complete})`、`planWorkspace`/`planReason`、`attachmentStates`、`attachmentSummary`。仅 `done && complete && 无错误` 的完整扫描写 meta `cloudMissing`/`freshness` 并一次写 catalog；不完整扫描不触碰任何缺失标记或信任状态。`freshness` 只在前后 listing hash+update_time 一致时维持既有信任或降级（`listing-changed`），从不凭空产生信任；导入/未知快照保持 `uncertain`。
- `scripts/backup-host.mjs`：repoRun 工作区状态改为 `{scope,index:Map,indexPages,indexDone,indexComplete,indexErrors,indexDuplicates,plan,planStats,stats{...},committed,planned,finished,...}`；`repo-begin` 校验并规范化 `options`（`forceAll`/`forceConversationIds`/`forceCurrent`）；新增 `index-page`（≤200 项、拒绝空非结束页 `empty-index-page`、重复 id 合并计数、errors 累积为 `{category:'index',message}` 且清 URL）、`plan`（缓存 planWorkspace，200/页，<900 KiB）、`conversation-refs`（`extractFileReferences`，无网络）；`conversation-commit` 用索引 listing 合并摘要并只在 index 完整且 raw 的 update_time/title 与摘要一致时给 `trusted:true`，否则 `listing-race`；`workspace-finish` 汇总索引/提交/附件延期错误并返回 `{ok,state,conversationCount,counts}`（含 `requests`）；`run-finish` 检测跨工作区重复 id（`workspace-overlap`）、报告含 `schemaVersion/runId/trigger/startedAt/finishedAt/state/indexComplete/errors/scopes{counts,requests,durationMs,errors}`，仅 `complete && !forceCurrent` 时写 `lastSuccessAt/lastSuccessSlot/latest-success.json`。旧 repo 客户端（未发送 index-page）保留原有完成语义；legacy 非 repo 操作未改动。
- `scripts/test/incremental.test.mjs`：13 个 fixture 测试覆盖验收 5 条（首轮全量+重复 id 去重、次轮零详情请求且 catalog 不变、changed/new、archive/project move/raw 更新、不完整索引、cloudMissing 往返、untrusted/未知/更旧摘要、raw/meta 缺损、listing race、详情失败、450 项分页 200/200/50、attachment-repair 计划与 `conversation-refs`、跨工作区重复 id）。附件仅生成计划项与引用，未下载/修复（留待 ticket 05）。

验收命令与结果（均在 `D:/Code/chatliberate-worktrees/04`）：

- `npm test` → 30 pass, 0 fail（core 套件）。
- `npm run test:backup` → 38 pass, 0 fail（原 25 + 新增 13）。
- `node --test scripts/test/incremental.test.mjs` → 13 pass, 0 fail。

未执行项：真实 Edge 扩展/真实 ChatGPT 云端；附件下载与修复、Markdown、辅助数据、调度与 UI（ticket 05–09）；`forceCurrent` 的整轮强制刷新未在 fixture 中单测（仅保留参数与成功标记抑制逻辑）。测试全部使用 OS 临时目录，生产根目录与工作区外文件未被写入。
