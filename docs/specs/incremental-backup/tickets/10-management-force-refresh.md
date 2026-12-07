# 10: 备份管理界面与强制刷新

**Spec:** ../spec.md

**Phase:** P3

**What to build:** 用户在现有管理页操作增量备份、查看进度及强制刷新。

**Blocked by:** 09-scheduled-backup-reports.md

**Status:** resolved

**Traceability:** Q19,Q21,Q22,Q25; T16,T17,T19

## Acceptance criteria

- [x] 现有绑定、配置根、时间/暂停、手动、补跑、诊断功能保留，显示当前进度、最近完整成功、详细报告与计数。
- [x] 关闭管理页任务继续，重新打开从实际状态读取；运行中互斥操作正确提示。
- [x] force current 验证当前会话及 scope，无有效选择明确提示；force all 绕过 freshness，不默认重新获取健康附件；只全范围完整成功可抵扣 slot。
- [x] 原有单会话导出仍工作；fixture 验证 UI 操作及请求行为。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。

## Result

实现（`apps/backup-extension/options.html`、`options.js`、`background.js`、`content.js`、`scripts/backup-host.mjs`）：

- 管理页保留原有绑定/配置根/两时段/暂停/手动/补跑/诊断/刷新，新增当前阶段与 current/total 进度、最近完整成功时间与时段、最近完整成功报告（状态、slot、trigger、开始/结束、scanned/new/updated/skipped/cloudMissing/failed/uncertain/forced/planned/committed、附件下载/复用/失败、index/detail/attachment/auxiliary 请求数、耗时、错误）、本次运行报告路径，以及「强制备份当前对话」「强制刷新全部」「离线导出 ZIP」。所有动态文本使用 `textContent`，报告只渲染明确的结构字段，即使报告混入标题/正文也不会显示。页面状态全部来自 `backup-ui:status`（Host `config()` + 持久 `status.json`），关闭/重开不依赖内存；`running` 或持久 `status.state==='running'` 时禁用运行、强制、导出、绑定并显示中文运行提示。
- `backup-ui` 新增 `current-conversation`：`chrome.tabs.query({url:'https://chatgpt.com/*'})`（未增加 `tabs` 权限），优先 active tab，逐个发送 `backup-current-conversation`，跳过无 content script 的标签页，返回首个有效 `{id}`，否则抛出「未找到当前 ChatGPT 对话…」。`backup-ui:run` 现转发 `message.options` 到 `runBackup('manual', options)`。content 端从 `location.pathname` 解析 `/c/<id>`（兼容项目 `/g/<id>/c/<conversation>`），不发起网络请求。
- force current 在 content 端要求恰好一个 `forceConversationIds`，否则报「强制当前对话需要一个有效的对话 ID」；各 scope inventory/plan 时记录该 id 出现在哪些 scope，`run-finish` 前若 0 个报「不在任何可访问的备份范围」，>1 个报「同时属于多个备份范围」，随后 `abort`，不写 latest-success。Host 已有 `forceCurrent → fullRange=false` 且只更新 per-run 状态，故强制当前成功/失败都不抵扣全范围 slot。force all 传 `{forceAll:true}`，跳过 freshness 获取全部详情，但仍走现有 `planReason`/`repairAttachments`：健康附件不下载。
- Host `config()` 新增 `latestReport`：安全读取 `latest-success.json → reportPath`，仅接受备份根内、可解析且含 `state` 的报告；缺失、旧版 `runDir` 指针、越界路径、损坏 JSON 均返回 `null`。
- 测试：`scripts/test/ui.test.mjs` 覆盖 options 进度/成功/报告渲染（含报告夹带聊天内容不显示）、force current 先查询后传 id、force all 选项、无当前对话不启动、运行中禁用、background 活动标签识别与无内容标签跳过、无标签时报错、run options 转发、content `/c/` 解析、`latestReport` 安全读取；`scripts/test/backup.test.mjs` 新增 force current 仅取目标会话且不移动 latest-success/slot、force all 取全部详情但健康附件 0 下载、缺 id/不存在/跨 scope 歧义三类明确失败且无成功指针，并更新原 forceCurrent fixture 传入有效 id。

命令与结果（2026-12-07，Windows，临时根目录与 mock fetch/VM extension，非实机验收）：

- `npm test` — 通过，30/30（core）。
- `npm run test:backup` — 通过，84/84（原 73 个备份测试 + 新增 3 个 force 测试 + 8 个 UI/协议测试），其中包含隔离构建。
- `CHATLIBERATE_EXTENSION_DIR=<temp> CHATLIBERATE_BACKUP_ROOT=<temp> npm run build:backup` — 通过，extensionId `kckbolabkbojdkeddkhkpoebipdbaeni`，未写入生产目录。

未执行项：真实 Edge 中点击强制当前/全部/导出的完整交互、真实 `chrome.tabs.query({url})` 在该 Edge 配置下的行为、真实账号 URL 变体、真实报告数据的管理页显示（属 ticket 12 实机验收）；本 ticket 不宣称实机通过。

残留风险：`chrome.tabs.query({url})` 依赖 host permission 读取标签 URL，若目标 Edge 版本要求 `tabs` 权限需在实机验收确认（未添加该权限）；force current 在某个 scope 索引不可用时只能根据已 plan 的 scope 判定，可能与未索引 scope 存在极少数歧义；管理页每 5 秒读取最近报告，报告文件异常大时会有额外读取开销（报告为轻量结构）。
