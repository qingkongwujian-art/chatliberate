# ChatGPT 本机自动备份

当前部署根目录是 `D:\ChatGPT-Backups`。项目位于 `D:\Code\chatliberate`。请保留这两个目录和 Node.js 安装。

## 当前状态

本机保存组件已注册，扩展已加载到当前 Edge，账号已核对并绑定。已完成真实自动补跑及一次手动备份，个人与团队工作区分别核对；结果见 `setup/setup-verification.json` 和 `latest-success.json`。配置为每天本机时间 12:30 和 18:00（每天两次），保留每次运行的全部历史版本。正式备份不包含模拟测试数据。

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

## 备份内容和核对

每次写入 `runs/<UTC时间戳>-<进程号>/<工作区ID>/`，不同个人和团队工作区分开保存。每个工作区包含：

- `raw/*.json`：逐条保存的原始聊天，包括完整 mapping 和分支。中断时已写入内容仍保留。
- `conversations.json`：兼容 OpenAI 数组格式的聊天。
- `INDEX.md` 与 `markdown/`：可读索引和 Markdown，包括归档、项目与所有分支。
- `files/`：成功下载的图片、上传附件和可识别的生成文件。
- `conversation-index.json`、`export-stats.json`、`verification.json`：发现的会话清单、统计、逐项缺漏、抽样类型及附件 SHA-256。

运行目录中的 `manifest.json` 标明工作区及 complete/partial/failed。只有全部工作区、索引对账、聊天和附件都通过时，才更新根目录 `latest-success.json`。附件失效、接口格式变化或部分范围无法访问会保留已保存文件并明确标为部分完成/失败。`verification.json` 中不存在的样本类型会标为 absent；这不表示已经人工阅读实际聊天内容。

`status.json` 是最近运行状态，`backup.log` 是结构化运行日志。扩展设置页还显示连接失败等错误；如果本机组件无法启动，就无法将该错误写入本地日志。正式备份生成前可能还没有 status.json 或 backup.log。所有历史快照均保留，不自动清理。

## 登录过期或故障

先在同一 Edge 配置打开 `https://chatgpt.com/`，登录指定账号并完成验证，再打开扩展设置点击“立即手动备份”。账号不一致时会停止读取聊天。若要改绑定账号，请先备份现有 config.json，明确核对后再修改 expectedEmail；不同账号不应混用同一备份根目录。更换账号时可在项目目录执行 `npm run rebind:backup`（`--dry-run` 可先预览）：脚本读取 Edge 当前登录账号，备份旧 config.json 后只改写 expectedEmail，保留定时设置。

若提示找不到本机组件，在项目目录执行 `npm run install:backup`。重新构建使用 `npm run build:backup`，然后在 `edge://extensions/` 点击扩展“重新加载”。先在扩展设置点击“检查工作区连接”，再于项目目录运行 `node scripts/verify-backup-setup.mjs`，可重新核对本机注册、最新真实备份、原始分支、索引文件、附件校验和，以及已记录的实际自动入口和浏览器定时配置。结果保存在 `setup/setup-verification.json`；缺少真实成功备份时检查不会通过。

开发验证命令为 `npm test` 和 `npm run test:backup`。后者使用虚构账号和模拟 API，不访问真实聊天。

## 停用与撤销

先在扩展设置关闭自动备份，或从 Edge 扩展页移除扩展。若要移除本机组件注册，可在命令行执行 `reg delete "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\org.chatliberate.backup" /f`。历史备份不受影响。修改后的代码、安装脚本和 manifest 都位于项目目录，未把凭据写入源码；本机注册只允许固定 ID 的此扩展调用。
