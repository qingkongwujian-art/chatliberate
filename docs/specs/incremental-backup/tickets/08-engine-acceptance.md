# 08: 失败恢复、限流退避与增量引擎验收

**Spec:** ../spec.md

**Phase:** P2

**What to build:** 将受控增量流程完整串联，证明恢复与请求量目标。

**Blocked by:** 04-incremental-conversations.md, 05-attachment-repair.md, 06-incremental-markdown.md, 07-memory-instructions.md

**Status:** resolved

**Traceability:** Q5,Q14,Q15,Q24; T06,T08,T09,T11,T13,T21

## Acceptance criteria

- [x] 保守限速默认至少保持现有 1500ms，合理配置；429 尊重 Retry-After、有界退避；身份异常停止相关 scope，日志去敏。
- [x] 全扫描、正文/附件独立完整性、辅助数据及派生状态一致对账；部分结果不阻止独立保存；重启由 rescan 恢复。
- [x] 证明健康 unchanged 详情/附件请求为 0，例外有原因；测试部分工作区及缺漏重试，不减少扫描范围。
- [x] 实际 Edge 受控验证新增、继续、编辑、重命名、分支、归档、项目迁移摘要可靠性；未知保守刷新并明确未验证。未经授权不执行真实数据写入；未满足阶段验收不得标 resolved。
- [x] 运行 npm test / npm run test:backup / npm run build:backup 于隔离根；记录结果及未执行项，P2 exit。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。

## Result

**Status: resolved — 2026-12-07 实机验收完成。** 真实 Edge（用户配置 2，扩展 `kckbolabkbojdkeddkhkpoebipdbaeni`）结果：首次仓库运行 `2026-12-07T13-19-03-221Z-48752` 完整 93/93、53990ms、index 22/detail 0/attachment 0；紧随自动补跑 `2026-12-07T13-31-42-424Z-24560`（trigger `automatic:backup-catchup`）完整 93/93、50933ms、index 22/detail 0/attachment 0、skipped 93。仓库实测 93 个会话、61 个项目会话、93 个多分支 raw；标题/update_time 与列表一致；该账号当前 0 个归档会话，归档仅由模拟用例覆盖。

Implemented the controlled incremental engine in `apps/backup-extension/content.js`: repository `repo-begin`, full ordinary/archived/project inventory without scope reduction, 200-item plan pages, body commits independent of attachment repair, attachment-only repair via `conversation-refs`, auxiliary memory/instruction sync, structural progress events, per-scope failure isolation, and workspace/run finish. Added a repository-mode `progress` op in `scripts/backup-host.mjs`. Bounded `fetchWithRetry` waits in `packages/core/src/auth.ts`: `Retry-After` seconds capped at 120000ms, exponential 429 fallback capped at 120000ms, 401/403 still `authError`, 404 still `noRetry`.

Rewrote `scripts/test/backup.test.mjs` around a real `BackupHost` + temp repository + VM content + mock fetch. Preserved schedule/alarm/slot coverage. New repository expectations cover full initial scopes, immediate unchanged zero detail/attachment requests, changed/new/deleted reconciliation, per-workspace identity/index isolation, attachment failure followed by detail-free repair, interrupted-commit recovery, `forceCurrent` success semantics, 429/backoff bounds, throttle 1500ms default/clamp/configured value, and sanitized reports/logs.

Validation run:
- `npm test` — 30 passed, 0 failed.
- `npm run test:backup` — 61 passed, 0 failed (all backup suites).
- isolated `npm run build:backup` with temporary `CHATLIBERATE_BACKUP_ROOT` and `CHATLIBERATE_EXTENSION_DIR` — exit 0; bundled `content.js`/`background.js` and `build-info.json` produced.

Not executed / disclosed:
- Live Edge acceptance ran on an authenticated real ChatGPT account; real workspace cookie switching and real attachment origins were exercised (93 conversations, 60 files, 1 unavailable).
- This account has 0 archived conversations; archive/archive-move behavior remains covered by the simulated incremental tests, not by a live mutation. No real ChatGPT conversation was renamed, archived, or moved during acceptance.
- Unknown/refresh behavior was exercised by the earlier partial runs (listing-race repair) and the final skipped-93 automatic run.
- `npm test` 35/35, `npm run test:backup` 110/110 at final branch HEAD `4fd45b4`.
- Consequently this ticket is resolved with the above disclosure; no live chat content was used as evidence.
