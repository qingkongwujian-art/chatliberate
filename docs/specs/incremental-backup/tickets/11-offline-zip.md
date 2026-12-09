# 11: 离线 ZIP 导出与兼容性

**Spec:** ../spec.md

**Phase:** P3

**What to build:** 从已校验本地仓库按需生成兼容 ZIP，无网络请求。

**Blocked by:** 08-engine-acceptance.md

**Status:** resolved

**Traceability:** Q3,Q23; T18,T17

## Acceptance criteria

- [x] 离线生成旧格式兼容导出，包含 raw/JSON、完整分支、附件、Markdown 分类及相对链接；按 scope 隔离。
- [x] 记录导出范围、cloud-missing 保留状态和缺漏，不将 partial 宣称 complete。
- [x] 断网 fixture 下可解压并核对数据与链接，网络请求为 0；原有单会话及全量导出回归通过。
- [x] 普通日常备份不生成 ZIP 或全量聚合文件。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。

## Result

实现（`scripts/backup-repository.mjs`、`scripts/backup-host.mjs`、`apps/backup-extension/background.js`）：

- 新增 host op `repo-export-zip {email, workspaceId?}`：校验 `config.expectedEmail` 与绑定身份后，仅在无运行中备份时持锁执行；仓库未初始化、未知 workspace、路径穿越（`segment`）均拒绝。省略 `workspaceId` 时由 `BackupRepository.listScopes(email)` 枚举该账号下 `workspace.json` 身份匹配的 scope，逐个导出，返回 `{exports:[{workspaceId,path,state,conversations,files,missing,cloudMissing,bytes}]}`，任何路径都限制在 `<root>/exports/` 内。
- `exportScopeZip` 只读持久仓库：每个会话重新读取 `raw.json` 并校验 `meta.snapshot.sha256`；附件按引用去重后重新读取字节并校验 `files.json` 的 `bytes`/`sha256`；`cloudMissing` 快照保留导出（不在 manifest 中伪称缺失）。缺 raw/附件、哈希或长度不符、snapshot 未验证分别进入 `missing`/`corrupt`/`unverified`，被报告并从 ZIP 省略（`conversations.json`、Markdown、`INDEX.md` 与 `files/` 均不含未验证会话/附件），`state` 仅在此三类为空时为 `complete`，否则 `partial`。
- ZIP 内容：`conversations.json`（core `toOpenAIExportFormat`，完整保留 `mapping` 分支）、`INDEX.md`（`buildExportIndexMarkdown`，projects/chats/archived 分类）、`markdown/...`（由 raw 重新渲染 `includeAllBranches:true`，项目/归档路径与仓库一致）、`files/<fileId><ext>`（普通附件、图片、sandbox 生成文件，扩展名来自元数据）、`memory.json|md`、`custom-instructions.json|md`（仅当 JSON+Markdown 均可读）、`manifest.json`。Markdown 中缺失图片改写为显式「unavailable in this offline export」文本，sandbox 下载链接改写为 ZIP 内相对附件路径，正文外附 `## Attachments` 相对链接列表，保证所有链接指向 ZIP 内条目。
- 确定性/原子性：条目名排序后按 `zipSync(level 6)` 打包，共享 mtime=exportedAt；文件名 `chatliberate-<workspaceId>-<exportedAt>.zip` 经安全字符校验后 `atomicWrite`（临时文件 + rename），失败不留下半成品。
- extension：`backup-ui` 新增 `export` 路由（不打开 chat tab、不抓取），chat 页 allowlist 未加入该 op；完整导出管理 UI 仍属 ticket 10，未实现。

测试：新增 `scripts/test/zip-export.test.mjs`（真实 Host 临时根目录 + 完整协议，`globalThis.fetch` 置为抛错以断言 0 网络请求）：

- 两 scope（personal/team）fixture：分支会话、项目会话、归档会话、普通/图片/sandbox 附件、aux、第二个 complete listing 使归档会话 cloud-missing。断言日常运行不产生 `exports/`、`conversations.json`、`export-stats.json`；导出 ZIP 条目排序、所有文件字节一致、`conversations.json` 分支与 raw 相同、INDEX/markdown 链接全部解析到 ZIP 内条目、aux 位于根目录、manifest 字段与 `cloudMissing` 正确、`state=complete`；同 id 不同 scope 的附件/正文不串 scope。
- 删除一个附件、同长度篡改另一附件、截断一个 raw：manifest `state=partial`，精确列出 `file-missing`、`hash-or-size-mismatch`、`raw-invalid`，坏文件与坏会话被省略、缺失图片链接改写、INDEX 不链接被省略会话。
- 未验证会话与未验证附件：只出现在 `manifest.unverified`（`snapshot-unverified` / `provenance-unverified`），不进入 ZIP/`conversations.json`/Markdown/INDEX；永久 `unavailable` 附件进入 `manifest.missing`（`permanently-unavailable`）且不要求字节，导出保持 `partial`。
- 未知 workspace、`../escape`、错误/缺失 email、运行中导出、未初始化仓库均被拒绝；单 scope 导出不含其他 scope 字节；exports 目录只含 `.zip`。

命令与结果（2026-12-07，Windows，本地临时根目录，mock 断网 fixture，非实机验收）：

- `npm test` — 通过，35/35（core 包测试）。
- `npm run test:backup` — 通过，101/101（review-fixes 修订后的全量 backup 套件），包含 `build:backup` 构建成功。
- `node --test scripts/test/zip-export.test.mjs` — 通过，4/4（新增未验证/永久不可用条目）。

未执行项：真实 Edge/Windows 与真实账号数据的导出结果核对（属 P3 实机验收，需显式授权环境）；完整管理 UI（ticket 10）。

残留风险：`<root>/exports/` 不自动清理旧 ZIP（按需导出，保留历史）；同一毫秒内重复导出同名文件会覆盖；ZIP mtime 使用导出时间而非会话时间，仅用于可复现；sandbox 链接改写依赖 `metadata.sandboxPath`，缺失时保留原样（仍以 `## Attachments` 提供可用链接）。

### 复核修订（review-fixes）

- 未验证会话不再导出：只记录 `manifest.unverified {kind:'conversation',reason:'snapshot-unverified'|'metadata-missing'}` 并跳过；`conversations.json`、Markdown、INDEX 与 `files/` 均不含该会话。
- 未验证附件只记录 `{kind:'attachment',reason:'provenance-unverified'}` 并跳过，不写 ZIP 字节，Markdown 不保留悬空链接。
- 永久 `unavailable` 附件记录到 `manifest.missing`（`reason:'permanently-unavailable'`），不写字节，导出保持 `partial`；验证器允许 `unavailable` 引用但不会要求其 bytes（见 `scripts/backup-verification.mjs`）。
