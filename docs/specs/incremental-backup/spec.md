# ChatLiberate 增量备份实施规格

## Source / Status

- Repository: qingkongwujian-art/chatliberate
- Branch: main
- Reviewed baseline: 16e845535073ca9fa3cf34a846cf23245e21318e; scheduled-backup implementation introduced at dda269992dbe1f550f5433e0248934fa3d5c6030.
- Date: 2026-12-07
- Status: specified
- Decisions: Q1–Q30 approved; final architecture review approved. No pending product decisions.
- Evidence: source inspection only in Web planning; real Edge behavior and performance not independently measured. Acceptance gates below remain mandatory.
- Tracker: Git-tracked Markdown, no GitHub Issues. Explicit target path per user; repository tracker configuration not yet present.

## Problem Statement

现有 Edge 自动备份已经能按照配置时间运行、识别个人与团队工作区、保存完整分支和附件，并通过 Native Host 写入本机。但每次运行再次下载全部会话、附件，并生成独立完整目录，随历史会话增多产生大量网络等待、磁盘复制和重复 Markdown 计算。已有成功备份没有用于跨运行增量判断。用户需要可靠、可持续维护的本地备份，而不是每次重复全量导出；不能为提速牺牲数据完整性，也不能破坏现有自动任务、账号绑定或历史备份。

## Solution

保留既有 Edge 调度和 Node Native Host，将定时及手动运行统一接入持续更新的本地 Backup Repository。每次完整扫描云端索引，按用户/工作区及会话 ID 与本地记录比较，只下载新增、变化、缺损或无法可靠判断的内容；安全持久化完整 raw JSON 与附件，Markdown 按需更新，记录每次运行结果。旧 runs/ 和 ZIP 可安全导入，不删除原始文件。ZIP 仍可独立离线生成。失败不覆盖上一次有效数据；后续运行只补做未完成工作。

## User Stories

1. 作为现有 Edge 用户，我希望原地升级，以保留安装和设置。
2. 作为备份用户，我希望指定本机存储位置，以便管理磁盘数据。
3. 作为定时备份用户，我希望现有备份时间不变。
4. 作为定时备份用户，我希望 Edge 恢复运行后照常补跑。
5. 作为手动备份用户，我希望使用相同增量流程。
6. 作为长期用户，我希望未变更会话不重新下载，以节省时间。
7. 作为聊天用户，我希望新增会话被完整保存。
8. 作为聊天用户，我希望继续旧会话后重新保存最新完整树。
9. 作为聊天用户，我希望编辑、生成新分支、重命名、归档、项目迁移都得到正确处理。
10. 作为备份用户，我希望无法确定变化时保守刷新，以避免漏备份。
11. 作为多工作区用户，我希望个人和团队数据独立。
12. 作为多账号用户，我希望账号变化不混写数据。
13. 作为备份用户，我希望云端缺失会话被保留并明确标记。
14. 作为备份用户，我希望索引失败时不错误标记云端缺失。
15. 作为离线阅读者，我希望保留完整 raw JSON 和分支。
16. 作为离线阅读者，我希望 Markdown 正确反映标题和分类变化。
17. 作为附件使用者，我希望已保存附件不被重复下载。
18. 作为附件使用者，我希望缺失或损坏附件能自动补齐。
19. 作为备份用户，我希望不再引用的附件仍被保留。
20. 作为备份用户，我希望失败时保留上次有效会话。
21. 作为备份用户，我希望中断后继续增量备份，而不是重来。
22. 作为备份用户，我希望索引损坏后可从本地文件重建。
23. 作为备份用户，我希望会话和附件缺漏分别显示。
24. 作为备份用户，我希望部分失败不阻止独立会话的保存。
25. 作为备份用户，我希望 Memory 和 Custom Instructions 每次检查、只在变化时写入。
26. 作为备份用户，我希望上述接口失败时保留已有值并提示。
27. 作为备份用户，我希望自动利用现有 runs/ 初始化仓库。
28. 作为旧版用户，我希望可导入历史 ZIP 并核对身份和新旧版本。
29. 作为备份用户，我希望升级不删除任何历史备份。
30. 作为备份用户，我希望以后不再生成重复的全量运行目录。
31. 作为导出用户，我希望按需离线生成兼容 ZIP。
32. 作为导出用户，我希望原有单会话导出功能继续可用。
33. 作为备份用户，我希望可强制刷新当前会话或全部会话。
34. 作为备份用户，我希望关闭设置页不影响执行，重开可看到进度。
35. 作为备份用户，我希望看到新增、更新、跳过、失败、附件和耗时统计。
36. 作为备份用户，我希望查看每次运行的轻量报告。
37. 作为备份用户，我希望限速可配置并尊重限流退避。
38. 作为定时备份用户，我希望部分失败后按现有机制重试，而非误判成功。
39. 作为备份用户，我希望同时触发手动及自动操作不会并发破坏数据。
40. 作为维护者，我希望用可重复测试和真实请求统计判断是否真正解决重复备份问题。

## Implementation Decisions

### 决策追踪（全部已批准）

| ID | 决策 |
|---|---|
| Q1A | 浏览器扩展优先，核心逻辑尽量复用。 |
| Q2A | 用户选定的持久化本地目录；当前部署复用 Native Host/configured root。 |
| Q3A | 日常备份与按需 ZIP 导出分离。 |
| Q4A | 云端缺失仅标记，本地保留；完整成功扫描才允许标记。 |
| Q5B | 不设独立 P0；技术可行性验证纳入阶段验收。 |
| Q6A | 每次全量扫描索引，仅获取需要的详情。 |
| Q7A | 更新完整会话快照，不按消息合并。 |
| Q8A | 时间戳及已知摘要字段比较；不确定保守刷新；可强制刷新。 |
| Q9A | raw JSON 权威，Markdown 派生。 |
| Q10A | 用户与工作区自动隔离，身份不明禁止混写。 |
| Q11A | 支持旧 ZIP 导入与身份、新旧版本对账。 |
| Q12A | scope 内按附件 ID 去重，缺损重取。 |
| Q13A | 保留孤立附件。 |
| Q14A | 每个会话独立持久化；重新扫描恢复。 |
| Q15A | 部分成功、正文与附件完整性分离、失败保留旧有效数据并重试。 |
| Q16A | 本地索引可重建，安全写入。 |
| Q17A | Memory/Custom Instructions 每次获取、仅变化写入、失败保旧。 |
| Q18A | 增量 Markdown，旧派生路径对账。 |
| Q19A | 扩展现有备份管理界面，保留单会话功能。 |
| Q20A | 复用 Edge alarms 与 Native Host，不引入第二调度器。 |
| Q21A | 强制当前会话或全量刷新。 |
| Q22A | 设置页关闭不终止任务，重开能查看进度。 |
| Q23A | 兼容旧 ZIP，支持离线导出。 |
| Q24A | 保守可配置限速和退避。 |
| Q25A | 详细计数、耗时、失败报告。 |
| Q26A | 识别并导入旧 runs/，校验身份、完整性及新旧。 |
| Q27A | 保留历史目录，日常不再生成全量副本。 |
| Q28A | 每次保留轻量运行报告。 |
| Q29A | 保留现有成功时段判定与 30 分钟自动失败重试。 |
| Q30A | 原地升级，保留扩展 ID、注册、路径、账号、配置。 |

### 现有实现证据及改造边界

以下文件仅用于定位已阅读的基线证据，不是要求未来实现固定在这些路径。

| 基线证据 | 发现及约束 |
|---|---|
| apps/backup-extension/background.js | setupAlarms、runBackup、check、onStartup/onAlarm；专用后台标签页、运行标志、native port。保留入口与调度配置。 |
| apps/backup-extension/schedule.js | scheduleTimes、dueSlot、shouldRun；两个独立时段、跨日补跑最新时段、30 分钟失败重试。 |
| apps/backup-extension/content.js | getAccounts、fresh session 校验、共享 _account cookie 切换与恢复；exportAllConversations 每次全量，96 KiB 分块。保留身份校验与恢复，改造选择性获取。 |
| scripts/backup-host.mjs | BackupHost 使用配置根（默认 D:/ChatGPT-Backups）、独占锁、临时文件、逐条传输；当前 workspace maps 仅本次运行有效，finish-workspace 生成完整聚合 JSON/Markdown，finish 对账及写 latest-success。改为持久化索引及完整仓库对账。 |
| apps/backup-extension/options.html / options.js | 已有账号绑定、时间、手动/补跑、诊断、进度入口；增量信息扩展此界面而非重建。 |
| scripts/verify-backup-setup.mjs、BACKUP.zh-CN.md | 旧版校验及运维约定依赖完整 runs；升级读者、校验、说明，保留旧数据兼容。 |
| scripts/test/backup.test.mjs、package.json | Node test、模拟 API、真实 Host 临时目录、VM extension、schedule 与协议测试；优先扩展此 seam。 |

### P1 — 持久化仓库与历史迁移

**目标**：在现有 Native Host 内建立后续运行可用的数据基础；此阶段不切换生产自动备份默认路径。

- 定义版本化 repository schema 和可识别的配置/迁移状态；在既有根内建立与旧 runs 分离的数据区域，可通过明确配置选择根。账号校验复用绑定邮箱及可验证稳定身份，workspace 用实际服务端 ID，别名归一化仅依据可靠证据。路径安全、ZIP 解压安全、禁止越界/凭据落盘。
- 每个 scope 的 raw snapshot、附件文件、可重建状态元数据、派生 Markdown 和报告独立；会话 ID 唯一键仅在 scope 内有效。记录可信索引摘要、采集时间、快照有效性、附件引用及 sha256/大小和完整性；采集时间不等于云端更新时间。持久化必要元数据使索引删除后可重建而不伪造 freshness。
- 原子/可恢复提交：同目录临时文件、完整校验、Windows 安全替换，持久化成功才 ack；正文更新失败不能覆盖最后有效版本，附件失败独立记账。中断残留不算有效；恢复后重建/对账。保持跨进程独占锁，可靠处理失效锁，禁止同时迁移与写入。
- 读取旧 runs 完整/部分记录与 ZIP，校验身份、scope、完整 mapping、索引/附件哈希和元数据；选择每项最新可信有效版本。首次自动导入必须有上限：只迁移 `latest-success.json` 指向的那次运行（缺失时退回最新 runs 目录）及显式 ZIP；其余旧运行留给显式 `repo-import` 全量扫描，并记录延迟数量。旧目录更新时间不足以证明快照新旧；身份不明需显式可靠映射，否则隔离/拒绝，不能用于 skip。旧文件只读、不删除；重复导入和中断安全。导入后仍须与云端对账，不相信仅有文件存在。
- 明确定义本地状态接口：inventory/planning 分批交换，避免超过现有 native 消息限制（输入 1 MiB，响应约 900 KiB）；chunk 按现有 bounded transfer 方式继续。不得把任意路径写权限交给网页内容脚本；沿用 native op allowlist 及工作区校验。
- P1 exit: fixture 导入两次不重复写有效数据，旧数据哈希不变；不同 scope 不混写；模拟中断/损坏索引可恢复；缺失或损坏附件可识别。核心行为不依赖真实账号。

### P2 — 核心增量引擎

**依赖 P1。目标**：完整索引扫描 + 选择性下载 + 可恢复持久化，先在 fixture 和受控实机验证，不破坏现有导出消费者。

- Core 拆出可复用的索引发现、详情/附件获取与增量计划边界；原全量和单会话 export 保持兼容。每 workspace 验证身份后扫描普通、归档、项目分页，去重同 workspace 重叠会话。处理重复页、异常空页、缺字段、项目失败、总数/cursor 不一致；只有确认全部相关列表完成才标记 cloud-missing。不同 workspace 绝不合并，沿用重叠异常防误判。
- 会话计划：新增、可信变化、未知 freshness、本地缺损和强制刷新 => 获取完整 mapping；可信摘要一致且有效 => 不获取详情。比较 update_time 及可靠 title/archive/project 等字段；缺失或矛盾保守刷新。变化过程中避免把旧详情和新列表组合成虚假 freshness；不匹配则重试或标为不确定。不得通过索引提前停止分页。
- 对所有现有 valid snapshot 使用本地引用清单判断附件健康；只请求未保存/缺损/待重试的附件，已验证 file ID 在 scope 内复用。能从本地 snapshot 重试附件时不重复正文请求；若需要新上下文才获取正文并报告原因。保存附件大小/hash，处理生成文件、图片、普通附件和永久失效；无自动孤立清理。
- 每会话提交完整 raw JSON，不做逐消息合并；独立维护正文有效、附件完整及派生状态。更新失败保留旧有效快照，不能标记新版本完成；独立记录继续处理。恢复时重新扫描，无需另建持久任务队列。
- Markdown 仅对 raw/布局/附件链接发生变化或派生缺损的项目重建；新路径有效后才清除旧派生路径，不触及原始文件和未受影响会话，更新必要 INDEX。日常不生成全量 conversations.json 或全量 ZIP。
- 每次获取 Memory / Custom Instructions，明确账号与 scope，变化才安全写入；接口不可用、权限不足、格式未知或失败时保旧并报告，不能伪称已成功获取。真实 endpoint/账号支持属于验证事项而非已证实能力。
- 速率限制：默认至少保持现有保守 1500ms 策略，提供合理配置；429/暂时性失败采用有界退避（尊重 Retry-After），终止/身份异常停止相关 scope；不以无限重试或绕过安全验证换速度。日志去敏。
- P2 exit: 同 scope 的两次 unchanged fixture 中第二次详情/附件请求均为 0；新增/修改仅对应会话下载；缺附件仅补附件（必要上下文例外）；部分失败与恢复不重取已完成且未变化项。验证真实列表更新时间与摘要字段，不可靠时保守处理；未验证的 live 假设不得标记通过。

### P3 — 系统集成、部署及实机验收

**依赖 P2。目标**：原地切换到增量默认流程，操作、调度、ZIP 与实际性能验收均通过。

- 自动 alarms、启动、catch-up、手动全范围调用同一增量管线。保留 existing config、extension ID、Native Host 注册及安装目录；保留独占锁和运行标记，整合设置、诊断、迁移与运行互斥。后台专用 tab 不关闭原用户页面，工作区 cookie 恢复；浏览器退出允许中断，之后恢复。
- 管理界面显示 repository 根、绑定身份、进度、状态、最近完整成功及报告；原时间配置、暂停、手动、补跑和诊断不回归。支持 force current（必须识别当前会话及 scope；无有效选择明确提示）/force all；强制仅绕过 freshness，不默认重下健康附件。设置页关闭后继续；重开状态来自实际运行/持久状态。
- 每次 run 产生轻量独立报告：scope、trigger、slot、开始/结束、已扫描、新增、更新、跳过、云端缺失、失败、未知/强制刷新、附件下载/复用/失败、请求数与耗时、错误分类。运行结果 complete/partial/failed，原因可定位；不记录 token、签名 URL、聊天内容。
- 完整性按本次完整云端 listing 与持久有效快照/附件对账，不能只依赖当次传输 map。被保留的 cloud-missing 项不算本次缺失；未知/失败不伪装成功。全范围 complete（含 no-op）才更新完整成功指针及对应启动时段；部分运行不更新，force current 不抵扣全范围时段；保持 30 分钟自动失败重试与手动允许重试、跨多个时段仅补最新到期时段。区分 per-run 状态与 full-run scheduling 成功，避免 force current 失败/成功改变全范围时段策略。
- 更新现有 status/latest-success/验证工具和文档，使新 schema 不再假设每次 runDir 包含全量数据；保留历史格式读兼容。旧完整快照目录不删除，新增 routine reports 不复制 raw/files。
- 从已校验的 repository 离线按需输出兼容原 ZIP raw/JSON、全部分支、附件及 Markdown 结构；记录缺漏与导出范围（含保留的 cloud-missing 记录时明确状态）；不同 scope 不混合。导出不得触发云端请求；保留现有单会话和原导出接口行为。
- 升级前备份配置并在受控测试根验收迁移；构建/安装路径保留，部署真实根前明确确认。更新运维指南、回退说明：旧版本可继续访问原 runs/config；回退不得删除新 repository 或覆盖历史。实机证据不包含个人内容。
- P3 exit: 现有 Edge 原地更新、账号/时间不变，手动与一次真实自动/补跑均成功且可复查；验证 no-op、更新、附件恢复、失效/部分成功、离线 ZIP 与历史不变；测量可比工作区的前后耗时及实际请求数。没有实机证据不得宣称生产验收完成。

## Testing Decisions

测试只验证外部可观察行为（网络请求、持久化内容、报告、用户界面、调度行为及恢复），不锁死内部函数名或数据结构。优先沿用 Node fixture + mock fetch + VM extension + 真实临时目录 BackupHost seam 和现有 scheduler/protocol tests。测试使用虚构数据；实机只在用户授权环境执行，不导出敏感证据。

| ID | 阶段 | 验收场景与可观察断言 |
|---|---|---|
| T01 | P1 | 两账号/工作区相同 ID 隔离；身份错误时拒绝读取或写入聊天。 |
| T02 | P1 | 完整/部分旧 runs、ZIP、冲突版本、损坏与未知身份；仅可信数据导入，源哈希不变，重复导入幂等。 |
| T03 | P1 | 中断于 raw/attachment/metadata 替换前后、断连、磁盘写入失败；旧有效内容仍可读，重启恢复无虚假成功。 |
| T04 | P1 | 删除/损坏本地索引后重建；缺失 metadata 不产生虚假 freshness；附件 hash/大小失败可定位。 |
| T05 | P1 | 并发 lock、失效锁、超限/分批 native 消息、非法路径/ZIP、非授权协议操作拒绝。 |
| T06 | P2 | 首次获取全部必要数据；第二次未变化且健康的已知记录详情与附件网络请求均为 0，仍完整扫描索引。 |
| T07 | P2 | 单新增、单修改、rename/archive/project move/new branch；仅相关详情刷新，最新完整树与派生路径正确。 |
| T08 | P2 | 缺失时间戳、矛盾字段、扫描与详情间变化；保守刷新或保持不确定，不静默跳过。 |
| T09 | P2 | 完整扫描缺失标记、本地保留；项目/归档分页异常、重复/空页、跨工作区重叠不得误判缺失或成功。 |
| T10 | P2 | scope 内附件去重，跨 scope 隔离，损坏/缺失补取，孤立附件保留；已知失败不伪装成功。 |
| T11 | P2 | 一项详情/附件失败不覆盖旧 valid snapshot，不阻塞独立项；下次只补未完成/变化项。 |
| T12 | P2 | Memory/Custom Instructions unchanged 不改文件；变化安全更新、失败保旧并报告。 |
| T13 | P2 | 429/Retry-After、暂时失败与重试上限；请求节流配置有效，身份错误停止。 |
| T14 | P2 | unchanged Markdown 不重写；标题/分类/链接变化只更新相关派生文件与索引。 |
| T15 | P3 | 原定时两时段、startup/catch-up、跨时段、跨日、暂停、30 分钟失败重试；complete no-op 可更新 slot，partial/force-current 不可。 |
| T16 | P3 | 手动、自动和诊断/迁移并发保护；设置页关闭/重开可见进度；专用 tab 清理与 cookie 恢复。 |
| T17 | P3 | force current/all 跳过 freshness 判断，scope 校验正确；旧单会话导出仍有效。 |
| T18 | P3 | 关闭网络从 repository 导出可解压兼容 ZIP；验证完整树、分类、附件、本地相对链接、缺漏说明。 |
| T19 | P3 | 新旧状态和 verifier 能读对应格式，轻量报告指标与 mock 实际请求吻合，日志不含凭据/内容。 |
| T20 | P3 | Windows/Edge 真实升级保留注册、ID、绑定、配置及旧 runs；真实手动与自动路径证据、异常恢复。 |
| T21 | P2/P3 | 真实列表对新增、继续、编辑、分支、标题、归档、项目移动的 metadata 差异取证；逐类记录可靠性，若未知需保守刷新。 |
| T22 | P3 | 同 scope/同选项/可比较数据量记录旧全量与新增量耗时、index/detail/attachment/aux HTTP 计数、失败和变化量；不假定提升比例。 |

Regression commands: npm test; npm run test:backup; npm run build:backup（使用临时测试根/构建目录，避免测试覆盖生产部署）；按升级后的 verifier 和运维指南执行真实验证。记录命令、环境、结果、失败、未执行项。不能将模拟通过、构建通过或源码审查冒充实机验收。

**性能硬验收**：在已获得可信 freshness 且本地健康的 unchanged 场景，第二次运行会话详情和附件请求为 0；索引和辅助数据检查仍存在。未知 freshness、损坏、强制刷新、真实变化为明确例外，必须报告原因。无预设耗时百分比；不能减少扫描范围换取速度。

## Out of Scope

- Windows 计划任务、第二套调度器、关机/Edge 完全退出时执行。
- 重做扩展架构、改用浏览器专用文件权限 API、云端同步服务。
- 自动删除历史 runs、云端缺失会话或孤立附件；每次保留完整历史新版本；逐消息增量 patch。
- 绕过身份、限流、权限、验证码；推断未经验证的私有 API 能力。
- 无关 UI 重设计、其他浏览器平台专项移植、GitHub Issues。
- 本规格提交不修改程序代码、不执行安装或生产迁移。

## Further Notes

- 领域术语见 [GLOSSARY](../../../GLOSSARY.md)；已确认决策见 [ADR 0001](../../adr/0001-local-backup-repository.md)、[0002](../../adr/0002-conversation-snapshots-and-scope.md)、[0003](../../adr/0003-durable-backup-and-recovery.md)、[0004](../../adr/0004-backup-operation.md)、[0005](../../adr/0005-existing-backup-migration.md)、[0006](../../adr/0006-final-architecture-review.md)。
- ADR 0001/0003 中浏览器文件系统 API 的早期开放项已由实际 Fork 的 Native Host 基线与 Q26–Q30 收敛；使用已有 Node 文件系统边界。具体 schema/协议及事务实现由本地 Agent 在不破坏约束的前提下决定。
- 未验证事项：真实云端 freshness 字段可靠性、Memory/Custom Instructions 访问范围、现存历史文件完整性、Windows 原子替换及实际性能。必须记录通过/失败/未运行和保守降级结果；重大不可解决的产品行为冲突再报用户，不隐式改决策。
- Phase order: P1 → P2 → P3. to-tickets 按可独立验收的垂直切片拆分，使用 Markdown tasks，不建立 Issues；阶段 exit 是后续阶段依赖，不另建 P0。
