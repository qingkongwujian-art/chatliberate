# ChatGPT 本机自动备份

当前部署根目录是 `D:\ChatGPT-Backups`。项目位于 `D:\Code\chatliberate`。请保留这两个目录和 Node.js 安装。

## 当前状态

本机保存组件已注册，扩展已加载到当前 Edge，账号已核对并绑定。配置为每天本机时间 12:30 和 18:00（每天两次）。升级后的版本把日常备份写入持久增量仓库 `<root>/repository/`，历史 `runs/` 目录只读保留，日常运行不再生成全量 runs 或 ZIP。

本仓库代码的自动化验证已在隔离临时根目录完成（见“校验命令”）。真实 Edge 原地升级、真实手动/自动补跑以及升级前后请求量与耗时对照必须按“升级与实机验收记录”单独取证；在取得这些证据前，不得把模拟测试或构建成功当作实机验收完成。

## 目录结构（升级后）

```
<root>/config.json                    绑定账号、两次定时、启用状态
<root>/status.json                    最近运行状态（含持久 running 状态）
<root>/latest-success.json            最近一次“全范围完整成功”的轻量指针
<root>/repository/schema.json         仓库版本
<root>/repository/accounts/<accountKey>/account.json
<root>/repository/accounts/<accountKey>/workspaces/<workspaceId>/workspace.json
<root>/repository/accounts/<accountKey>/workspaces/<workspaceId>/conversations/<id>/raw.json|meta.json
<root>/repository/accounts/<accountKey>/workspaces/<workspaceId>/markdown/...
<root>/repository/accounts/<accountKey>/workspaces/<workspaceId>/files/ + files.json
<root>/repository/accounts/<accountKey>/workspaces/<workspaceId>/memory.*、custom-instructions.*、INDEX.md
<root>/repository/reports/<runId>.json   每次运行的轻量报告（计数、请求数、耗时、失败）
<root>/runs/<旧时间戳>/                  旧版全量备份，只读保留
<root>/exports/*.zip                     按需离线导出，不自动清理
<root>/setup/                            安装、native 注册、定时核对、扩展构建
<root>/setup/upgrades/<UTC时间戳>/       受控升级前的配置快照与 manifest
```

`accountKey` 由绑定邮箱派生，同一台机器上的不同账号、不同工作区互不混写；身份不明或校验失败时拒绝读取或写入聊天。仓库内每个会话独立持久化，中断后重新扫描即可恢复，不会产生虚假成功。

## 日常备份与核对

每次运行都完整扫描会话索引，但只为新增、变化或不确定的记录获取详情；健康且未变化的会话详情请求为 0。附件按 scope 内 ID 去重，只补取缺失或损坏的附件；未变化时附件请求同样为 0。Memory/Custom Instructions 每次获取，只有内容变化才写入，失败保留上一次有效文件。每次运行都写一份 `repository/reports/<runId>.json`，包含 scanned/new/updated/skipped/uncertain/forced/failed/cloudMissing、index/detail/attachment/auxiliary 请求数、耗时和脱敏错误。

只有全部工作区、索引对账、聊天和附件都通过的全范围运行，才会更新 `latest-success.json`。部分成功、附件下载失败、身份不符或索引不完整会保留已保存的有效数据并明确标为 partial/failed；此时不要当作完整成功。附件若被服务器永久拒绝（404/410），会记录为 `unavailable` 并在报告中列出，但不会阻塞完整成功。`status.json` 是最近状态，日志不含标题、正文、令牌或 URL。

首次初始化仓库（`repository/schema.json` 尚不存在）时会自动执行一次**有上限**的旧数据导入：只导入 `<root>/latest-success.json` 指向的那一次运行（`runDir` 目录名，缺失时退回最新的 `runs/` 目录）以及 `repository/imports/*.zip`，其余旧运行只记录延迟数量，留给显式 `repo-import`；导入经校验后以只读方式进行（可信数据才导入，源文件哈希不变，重复导入幂等）；导入失败只记录日志，不会阻塞新的备份。显式 `repo-import` 会扫描全部旧 `runs/`（可用 `runIds`/`runPaths` 收窄）。旧目录本身从不删除或改写。日常运行不生成 `runs/`、`conversations.json` 聚合文件或 ZIP；ZIP 仅在设置页按需导出到 `<root>/exports/`。

## 首次使用：在当前 Edge 中完成

1. 打开 `edge://extensions/`，开启“开发人员模式”。
2. 点击“加载解压缩的扩展”，选择 `D:\ChatGPT-Backups\setup\edge-extension`。
3. 设置页会自动打开。核对页面显示的当前 ChatGPT 邮箱，输入你指定要备份的邮箱，点击“核对账号并立即备份”。邮箱必须与当前登录会话一致；无需粘贴密码或令牌。
4. 保持 Edge 开启，等待最近结果。可以关闭扩展设置页。显示“部分备份”时查看缺漏文件，不能把它当作完整成功。

备份期间只会创建一个新的非活动 ChatGPT 标签页，完成或失败后关闭该专用标签页，不关闭原有标签页。各工作区通过本机工作区选择与重新获取的会话分别导出；核对邮箱及服务端工作区后才读取聊天，结束时恢复原工作区选择。不要手动关闭正在执行导出的专用标签页。若出现验证码或登录页，请自行在现有 ChatGPT 页面处理后重试。

## 自动运行与补跑

扩展加载并完成账号绑定后，使用 Edge 扩展 alarms 每天 12:30 和 18:00 分别触发，并每 5 分钟检查一次是否漏跑。中午时段的成功备份不会抵扣傍晚时段；备份跨过下一运行时间时仍会补跑下一时段。电脑休眠、Edge 关闭或网络不可用时不能导出；恢复可用后会补跑最近一个到期时段。跨过多天时补跑一次最新快照，不制造过去日期的虚假快照。失败后自动重试间隔至少 30 分钟；可随时手动重试。

电脑、相应 Edge 配置、扩展和网络必须可用，ChatGPT 登录必须有效。扩展不负责在电脑关机时启动电脑。若希望无人操作时也执行，请让该 Edge 配置持续运行；关闭后下次启动会补跑。不是 Windows 计划任务，因此任务计划程序里没有每日备份任务。

点击 Edge 工具栏中的本扩展图标打开设置，可以分别调整两次备份时间（须为不同时间）、取消“启用自动备份”并保存，或者点击“立即手动备份”。“检查自动补跑”会触发实际补跑定时器；已有当前时段的成功备份时不会重复导出。“检查工作区连接”可在没有备份运行时检查工作区和实际定时配置，结果保存在 `setup/workspace-diagnostics.json`。当前浏览器实际创建的两组定时器、5 分钟补跑定时器和核对时间另存于 `setup/schedule-verification.json`，不保存密码或令牌。关闭扩展也会停止自动执行，不会删除历史备份。

## 受控升级（原地，不删除数据）

升级只更新代码与扩展构建，保留扩展 ID、安装路径、native 注册、账号绑定、当前定时配置和全部旧 runs。升级脚本只做升级前配置快照，不部署、不重载扩展、不迁移仓库、不运行备份、不删除任何文件。

1. **隔离构建与测试**（不写入生产根）：

   ```
   CHATLIBERATE_EXTENSION_DIR=<临时目录>/edge-extension CHATLIBERATE_BACKUP_ROOT=<临时目录>/root npm run build:backup
   npm test
   npm run test:backup
   ```

   上述命令使用虚构账号、mock 请求和临时目录，不访问真实聊天，也不覆盖生产部署。

2. **预演**（只打印计划，不写任何文件）：

   ```
   node scripts/upgrade-backup.mjs --root D:/ChatGPT-Backups --dry-run
   ```

   输出会列出计划快照路径、要复制的配置文件和每个文件的 SHA-256，并核对扩展 ID 与 native 注册一致。此时不会创建目录。

3. **明确确认生产根**后执行真实快照：

   ```
   node scripts/upgrade-backup.mjs --root D:/ChatGPT-Backups --confirm-production
   ```

   未加 `--confirm-production` 时，默认生产根（`D:/ChatGPT-Backups`，或 `CHATLIBERATE_BACKUP_ROOT` 指向该根）会被直接拒绝。其他自定义根也要求已存在 `config.json`；含 `..` 的路径、解析到根目录之外的符号链接/联接点、扩展 ID 不一致（`setup/installation.json` 与 `setup/edge-extension/build-info.json`）或 native 白名单缺少 `chrome-extension://<id>/` 都会在写入前失败。

4. **检查快照**：新目录位于 `<root>/setup/upgrades/<UTC时间戳>/`，只包含当时存在的 `config.json`、`status.json`、`latest-success.json` 及 `setup/installation.json`、`setup/native-host.json`、`setup/schedule-verification.json`、`setup/edge-extension/build-info.json`。复制前记录 SHA-256，复制后重新校验；`manifest.json` 记录来源根、扩展 ID 与逐文件哈希。脚本不写入 `runs/`、`repository/`、`exports/` 或任何原始聊天/附件数据。已有快照永不复用或覆盖；同一时刻重复执行会得到新的独立目录。

5. **手动构建并重载扩展**：在项目目录执行 `npm run build:backup`（默认写入 `D:/ChatGPT-Backups/setup/edge-extension`，沿用 `manifest.json` 中的 key，因此扩展 ID 不变），然后在 `edge://extensions/` 点击“重新加载”。本机组件无需重新注册；只有提示找不到本机组件时才执行 `npm run install:backup`（已有 `config.json` 不会被改写，账号与定时保留）。

6. **核对**：在扩展设置点击“检查工作区连接”，再执行：

   ```
   node scripts/verify-backup-setup.mjs
   ```

   结果写入 `setup/setup-verification.json`。校验器同时支持新仓库（`latest-success.json → reportPath`）和旧 runs（`→ runDir`）两种格式；缺少真实成功备份时不会通过。

7. **保留项检查清单**：扩展 ID 与 `edge://extensions/` 显示一致；native 注册指向当前 `setup/native-host.json`；账号绑定与两次时间未变；旧 `runs/` 文件数量与哈希未变；升级快照存在且 manifest 哈希匹配；没有删除任何仓库、导出或历史文件。

退出码：`0` 成功；`1` 复制后哈希校验或 I/O 失败；`2` 参数错误；`3` 根目录/生产确认/符号链接等安全拒绝；`4` 扩展身份不一致。

## 回退

1. 取回上一版代码（例如 `git checkout <上一提交或标签>`），用同一 `manifest.json` key 重新执行 `npm run build:backup`，在 `edge://extensions/` 重新加载。扩展 ID 与 native 注册保持不变。
2. 旧版本只读取 `latest-success.json` 的 `runDir` 和 `runs/`；升级后的新仓库对旧版本不可见，可能被忽略。**不要删除 `repository/`、`runs/` 或 `exports/`**：新版本回退后可继续使用，旧版本也不会因此丢数据。
3. 旧 `runs/` 与 `config.json` 始终可读；如确需恢复升级前配置，可手工从 `<root>/setup/upgrades/<时间戳>/config.json` 复制回去（脚本不自动回滚，避免覆盖升级后的新配置）。账号、时间和 native 注册均保留在快照中。
4. `scripts/verify-backup-setup.mjs` 对新旧两种格式都能校验；回退后重新运行即可确认本机注册、最新真实备份和定时证据。

## 登录过期或故障

先在同一 Edge 配置打开 `https://chatgpt.com/`，登录指定账号并完成验证，再打开扩展设置点击“立即手动备份”。账号不一致时会停止读取聊天。若要改绑定账号，请先备份现有 config.json，明确核对后再修改 expectedEmail；不同账号不应混用同一备份根目录。更换账号时可在项目目录执行 `npm run rebind:backup`（`--dry-run` 可先预览）：脚本读取 Edge 当前登录账号，备份旧 config.json 后只改写 expectedEmail，保留定时设置。

若提示找不到本机组件，在项目目录执行 `npm run install:backup`。重新构建使用 `npm run build:backup`，然后在 `edge://extensions/` 点击扩展“重新加载”。先在扩展设置点击“检查工作区连接”，再于项目目录运行 `node scripts/verify-backup-setup.mjs`，可重新核对本机注册、最新真实备份、原始分支、索引文件、附件校验和，以及已记录的实际自动入口和浏览器定时配置。结果保存在 `setup/setup-verification.json`；缺少真实成功备份时检查不会通过。

## 校验命令

- `npm test` — core 包测试。
- `npm run test:backup` — 备份套件：隔离构建 + 真实 Host 临时目录 + mock 请求/VM extension，不访问真实聊天。
- `CHATLIBERATE_EXTENSION_DIR=<临时目录> CHATLIBERATE_BACKUP_ROOT=<临时目录> npm run build:backup` — 隔离构建，不写生产根。
- `node scripts/upgrade-backup.mjs --root <根> --dry-run` — 升级预演，不写文件。
- `node scripts/verify-backup-setup.mjs` — 在真实部署上核对注册、备份与定时证据（需要已存在的真实成功备份）。

## 升级与实机验收记录

实机证据必须单独记录命令、环境、时间、结果和未执行项，且不得包含原始聊天内容、附件或凭据。至少覆盖：真实手动备份、至少一次真实自动/补跑、中断恢复、unchanged no-op（详情/附件 0 请求）、会话变化、附件缺损修复、部分失败、离线 ZIP，以及历史 `runs/` 与配置在升级前后未变。升级前后对照需使用相同 scope、相同选项和可比数据量，记录实际耗时与 index/detail/attachment/auxiliary 请求数；不预设提升百分比。真实 Edge 升级与上述实机项在未执行前应明确列为未执行，不能以模拟测试通过代替。

## 停用与撤销

先在扩展设置关闭自动备份，或从 Edge 扩展页移除扩展。若要移除本机组件注册，可在命令行执行 `reg delete "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\org.chatliberate.backup" /f`。历史备份不受影响。修改后的代码、安装脚本和 manifest 都位于项目目录，未把凭据写入源码；本机注册只允许固定 ID 的此扩展调用。
