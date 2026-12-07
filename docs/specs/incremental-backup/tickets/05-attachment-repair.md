# 05: 附件去重、完整性检查与补齐

**Spec:** ../spec.md

**Phase:** P2

**What to build:** 复用已验证附件并独立补齐缺损，在 unchanged 运行中不重复下载。

**Blocked by:** 04-incremental-conversations.md

**Status:** resolved

**Traceability:** Q12,Q13,Q15; T06,T10,T11

## Acceptance criteria

- [x] 按 scope/file ID 保存及复用 size/hash 有效文件；跨 scope 隔离，支持生成文件、普通附件和图片。
- [x] 从本地快照引用清单补齐缺少/损坏附件，不重复正文；若确需新上下文则报告原因并刷新。
- [x] 附件不可用或失败标为独立缺漏，正文有效不被降格为损坏；下次仅补失败/变化项，孤立附件不删除。
- [x] 两次健康 unchanged fixture 第二次详情及附件请求均为 0，单附件损坏仅执行必要请求。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。

## Result

实现（全部使用真实 Host 临时根 + 真实 `chunk`/`conversation-refs`/`workspace-finish`/`run-finish` 协议，无网络）：

- `scripts/backup-repository.mjs`：
  - `commitFile` 不再默认 `verified=true`。只有调用方同时提供 `sha256` 与整数 `bytes` 且与刚写入字节完全一致时才记为 `state:'valid'`；缺失/不完整元数据一律 `state:'unverified'`、`verifiedAt:null`。显式 `verified:false`（ZIP 导入、无可信哈希）保持 `unverified`。哈希/大小不匹配仍抛错且不覆盖旧字节。
  - 同 `fileId` 且 `state:'valid'`、磁盘字节仍健康、`sha256`/`bytes` 与新传输一致时直接返回 `{...entry, reused:true}`，不重写文件（mtime/内容不变）。
  - 新增 `fileState(scopeDir, entry)`：`valid` 仅在文件存在、`stat.size===bytes` 且（mtime 不新于 `verifiedAt` 或重新哈希匹配）时为 `valid`；磁盘缺失→`missing`，大小/哈希不匹配→`corrupt`，持久状态 `failed`/`unverified` 原样返回。`attachmentsFor`（inventory 计数）与 `attachmentStates`/`attachmentSummary`（plan/refs/finish）统一使用它，因此损坏文件不再被当作可复用。
  - 新增 `markFileFailed({email,workspaceId,id,error,meta})`：独立记录 `state:'failed'` 与去敏 `error`，不触碰 raw/meta；若已有 `valid` 且磁盘仍健康则拒绝降级。`commitFile` 覆盖旧字节前，如旧字节与其 files.json 记录不一致，先复制到 `files/.quarantine/<id>-<ts>-<rand>`（不删除任何原始字节，孤立附件永不自动删除）。
- `scripts/backup-host.mjs`：
  - `conversation-refs` 返回每个 ref 的 `state`（`valid|missing|failed|corrupt|unverified`），客户端可只请求损坏项；仍是只读操作。
  - `repoChunk` 文件完成后：校验 `meta.sha256`/`meta.bytes`；不匹配则 `markFileFailed`、`attachmentsFailed += 1` 并返回 `{ok:true,state:'failed'}`（不写入损坏字节、不抛错中断独立会话，raw 仍有效）；匹配且本地同哈希健康文件存在则 `attachmentsReused += 1` 并复用；否则 `commitFile(...,verified)` 后 `attachmentsDownloaded += 1`。每个完成的文件传输 `requests.attachment += 1`。
  - `workspace-finish`：所有 planned ids（含本轮已提交的 changed/new）都用 `attachmentSummary` 复核；全部 refs 已 `valid` 或 `unavailable` → 允许 `complete`，仍有 missing/failed/corrupt/unverified → `partial`，`errors[{category:'attachments',message:'N conversations still need M attachments (...)'}]` 与 `counts.deferred` 反映真实剩余量。正文有效的会话快照本身不因附件缺失降级（`snapshot.valid`/freshness 不变），但运行结果会诚实标为 partial。
  - `run-finish` 报告 scopes 增加 `attachmentsDownloaded/attachmentsReused/attachmentsFailed/attachmentsUnavailable`；`counts` 同步暴露附件与 deferred/repaired，`requests.attachment` 见 `requests`。
- `packages/core/src/api.ts`：`downloadFile` 改为 `export`，供后续扩展复用；未接完整引擎循环（08 负责编排）。
- `scripts/test/attachments.test.mjs`：5 个 Host 级临时根测试：
  1. 健康首轮 1 次附件下载，次轮同索引 `plan=[]`、`detail=0`、`attachment=0`、complete。
  2. 同长度篡改已 valid 文件 → 次轮仅 `attachment-repair`（fileIds），refs 显示 `corrupt`；一次文件传输修复（`detail=0`、downloaded=1、deferred=0）后 workspace/run 均 complete。
  3. 首轮缺附件时正文仍 valid，但 run 为 partial（已提交会话的 broken refs 计入 deferred/latest-success 不更新）；次轮只计划附件修复；错误 sha 传输记录 `failed`、不写字节、raw 仍 valid、refs 显示 `failed`；仅补该文件后 complete（`attachmentsFailed=1`、`attachmentsDownloaded=1`、`detail=0`）。
  4. 两个 workspace 同 `fileId` 不同内容：各自 `files.json`/字节独立、refs 均 valid、run complete。
  5. 变化详情后重复传输同哈希文件返回 `reused:true` 且 mtime/内容不变；会话移除引用后孤立附件与 files.json 条目仍保留。
- `scripts/test/recovery.test.mjs`：两处文件 chunk fixture 补传 `meta.bytes`/`meta.sha256`（与新"无哈希不判 valid"契约一致），断言意图（重建/校验）不变。

验收命令与结果（均在 `D:/Code/chatliberate-worktrees/05`，测试使用 OS 临时目录）：

- `node --test scripts/test/attachments.test.mjs` → 5 pass, 0 fail。
- `npm run test:backup` → 101 pass, 0 fail（review-fixes 修订后的全量 backup 套件）。
- `npm test` → 35 pass, 0 fail（core 套件，含 dist 构建）。

未执行项 / 残余风险：

- 未接真实 Edge content-script 下载与重试循环（08 编排），未在真实 ChatGPT 云端验证 `meta.sha256/bytes` 是否总能提供；缺失时文件会保守记为 `unverified` 并在下次计划修复，可能多一次请求。
- `fileState` 使用 size/mtime 快路径；同大小、mtime 被回退的篡改只有在重哈希时才能发现（架构允许该权衡）。
- 有损坏文件被修复时，旧损坏字节会复制到 `files/.quarantine/`（不删除）；本票未实现隔离区清理策略（按 Q13A 保留）。
- 未执行真实 Windows/Edge 或生产根验收；未运行 `npm run build:backup` 之外的真实安装/调度流程。

### 复核修订（review-fixes）

- 新增持久状态 `unavailable`：`BackupRepository.markFileUnavailable` 写入 `files.json` 的 `state:'unavailable'` 与去敏 `error`，不触碰 raw/meta，也不降级健康 `valid` 文件；`fileState`/`attachmentsFor`/`attachmentStates`/`attachmentSummary`/`conversation-refs` 均暴露该状态，`planReason` 不把它算作阻塞 broken ref。
- `packages/core/src/api.ts` 的 `downloadFile` 返回类型改为 `{data,...} | {unavailable:true,reason}`：HTTP 404/410、`noRetry` 404 与 null/failed metadata 为永久失败；未知 metadata 状态仍抛错以保留重试/修复语义。content script 对永久失败发送新 host op `file-unavailable {workspaceId,id,reason}`（`BACKGROUND` chat allowlist 加入该 op），host 调 `markFileUnavailable` 并累加 `attachmentsUnavailable`。
- `acquireLock` 的 stale-lock 回收改为 `backup.lock.guard` 原子串行化：仅 guard 持有者读取 pid、删除 stale lock 并重试 `wx`；guard 超过 30s 视为残留可移除，任何路径都清理 guard；`backup.lock` 格式不变，仍只写 pid。`scripts/test/recovery.test.mjs` 新增两 host 并发回收 stale lock 的 3 轮 stress 测试，断言每轮恰好一个持有者且无 guard 残留。
- 新增测试：`packages/core/test/download.test.js` 5 个（404 不重试、failed/null metadata、未知状态可重试、成功字节）；`incremental.test.mjs` 新增“永久 unavailable 不阻塞完整运行且报告中可见”，并断言下一轮 plan 为空；`zip-export.test.mjs` 新增 unavailable 进入 `missing(permanently-unavailable)`。
