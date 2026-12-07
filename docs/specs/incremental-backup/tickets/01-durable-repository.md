# 01: 持久化备份仓库与身份隔离

**Spec:** ../spec.md

**Phase:** P1

**What to build:** 建立可通过 Native Host 写入并重新打开的独立 Backup Repository；生产默认仍保持现状。

**Blocked by:** None (can start immediately)

**Status:** resolved

**Traceability:** Q1,Q2,Q9,Q10,Q16; T01,T05

## Acceptance criteria

- [ ] 配置根可选择，默认保留现有根；新的版本化数据区与旧 runs 分离。
- [ ] 使用 fixture 经 native 协议写入完整 raw mapping 与必要 freshness/引用元数据，重启后能读取；不同账号/实际工作区相同 ID 隔离，身份不明拒绝。
- [ ] 通过已有账号绑定、fresh workspace 验证、操作 allowlist 和路径校验；阻止非法 ID、越界路径和非授权操作，不落盘凭据。
- [ ] inventory/planning 分批交换；测试超过单次消息容量的索引、96 KiB chunk 兼容、输入 1 MiB/响应约 900 KiB 限制。
- [ ] 原有全量导出和调度仍可用；临时测试根验证。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。

## Result

Implemented the versioned `repository/` data area behind `repo-begin`, with durable
raw/meta/file commits, rebuildable catalog inventory paging, per-scope identity
isolation and the repo-mode native operations (`repo-begin`, `inventory`,
`chunk`, `conversation-commit`, `workspace-finish`, `run-finish`). The legacy
`begin`/`workspace`/`chunk`/`finish-workspace`/`finish` pipeline and the default
production root are unchanged; `begin` and `repo-begin` are mutually exclusive.

Files: `scripts/backup-repository.mjs` (new), `scripts/test/repository.test.mjs`
(new), `scripts/test/run-backup-tests.mjs` (new), `scripts/backup-host.mjs`,
`apps/backup-extension/background.js` (op allowlist only), `package.json`
(`test:backup`).

Commands and results (Windows, Node 22, temporary extension/backup roots):

- `npm test` — pass, 30/30 core tests.
- `npm run test:backup` — pass, 16/16 tests (12 existing + 4 new repository
  tests). The runner builds with `CHATLIBERATE_EXTENSION_DIR` and
  `CHATLIBERATE_BACKUP_ROOT` pointing into an OS temp directory and always
  deletes it, so no test writes `D:/ChatGPT-Backups`.

Not executed: real Edge/Windows acceptance and legacy `runs/` import (tickets
02/12); no production root was written.
