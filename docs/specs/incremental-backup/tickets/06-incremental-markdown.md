# 06: 增量 Markdown 与派生路径更新

**Spec:** ../spec.md

**Phase:** P2

**What to build:** 从权威 raw 生成可读 Markdown，在标题、分类或附件变化时只改相关派生文件。

**Blocked by:** 05-attachment-repair.md

**Status:** resolved

**Traceability:** Q9,Q18; T07,T14

## Acceptance criteria

- [x] 完整分支、项目、归档与本地附件链接正确；只重建 raw/布局/链接变化或缺损项。
- [x] 新路径写入并校验后才清理旧派生路径；不触及 raw、历史 runs、其他会话。
- [x] 未变化会话 Markdown 不重写，必要 INDEX 更新；日常不产生全量 conversations.json 或 ZIP。
- [x] fixture 验证 rename、archive、project move、链接变化、派生文件修复及无变化文件 hash/mtime。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。

## Result

实现（`scripts/backup-repository.mjs`、`scripts/backup-host.mjs`）：

- `BackupRepository.deriveMarkdown({email, workspaceId})` 在 `workspace-finish` 时对 scope 内每个会话从 `raw.json` + `meta.listing`（projectName/archived）+ `files.json` 扩展名映射（fileId -> 从 `entry.fileName`/`path` 取扩展名）渲染 Markdown：`conversationToMarkdown({includeAllBranches:true})`、`markdownExportPath`，并以 `markdown/...`、`files/...`、`INDEX.md` 为布局；`meta.markdown = {path, sha256, sourceHash, layoutHash, builtAt}`。
- 写入为临时文件 + 原子替换 + 读回校验；仅当 `path/sourceHash/layoutHash` 与磁盘 sha256 全部一致时跳过（不改 mtime）。布局变化时先写并校验新路径、更新 meta/catalog，再删除旧派生路径；删除前确认无其他会话引用，且只允许 `markdown/` 内的路径。
- `INDEX.md` 使用由会话时间戳推导的稳定 `exportedAt`（非 `new Date()`），字节相同不写；条目指向 `markdown/...`。日常运行不生成 `conversations.json` 或 ZIP。
- `workspace-finish` 返回 `counts.markdownWritten / markdownRepaired / markdownUnchanged / markdownIndexUpdated`；派生失败按 `markdown` 错误类别上报并使运行 partial，成功时不变。
- `commitConversation` 保留旧的 `markdown` 记录（哈希故意保持陈旧），使 rename/archive/project move 在提交后仍能定位并清理旧派生路径。

测试：新增 `scripts/test/markdown.test.mjs`（真实 Host 临时根目录 + 完整协议）覆盖：新建会话生成 Markdown/INDEX；第二次未变化运行不改写 Markdown/INDEX（hash+mtime）且不请求详情；标题重命名写新删旧且 raw 不变；archive/project move 路径迁移；附件修复后仅更新受影响会话的链接；派生文件缺失在 finish 修复。每例断言 scope 内无 `conversations.json`、无 ZIP、无 `runs/`。

命令与结果（2026-12-07，Windows，本地临时根目录，模拟 fixture 数据，非实机验收）：

- `npm test` — 通过，30/30（core 包测试）。
- `npm run test:backup` — 通过，56/56（50 个既有备份测试 + 6 个新 Markdown 测试），其中包含 `build:backup` 构建成功。
- `node --test scripts/test/markdown.test.mjs` — 通过，6/6。

未执行项：真实 Edge/Windows 实机升级与真实账号数据验证（属 P3 T20/T22，需显式授权环境）；本 ticket 未生成 ZIP 导出（P3 离线导出范围）。

残留风险：`layoutHash` 仅覆盖路径、`filesRelPath`、项目名、归档标记及被引用附件的扩展名；若后续渲染新增影响输出的布局字段，需要同步扩展该哈希。旧 `markdown` 元数据在 `repo-import` 后可能短暂陈旧，直到下一次 `workspace-finish` 重建。
