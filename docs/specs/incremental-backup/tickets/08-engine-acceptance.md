# 08: 失败恢复、限流退避与增量引擎验收

**Spec:** ../spec.md

**Phase:** P2

**What to build:** 将受控增量流程完整串联，证明恢复与请求量目标。

**Blocked by:** 04-incremental-conversations.md, 05-attachment-repair.md, 06-incremental-markdown.md, 07-memory-instructions.md

**Status:** claimed

**Traceability:** Q5,Q14,Q15,Q24; T06,T08,T09,T11,T13,T21

## Acceptance criteria

- [x] 保守限速默认至少保持现有 1500ms，合理配置；429 尊重 Retry-After、有界退避；身份异常停止相关 scope，日志去敏。
- [x] 全扫描、正文/附件独立完整性、辅助数据及派生状态一致对账；部分结果不阻止独立保存；重启由 rescan 恢复。
- [x] 证明健康 unchanged 详情/附件请求为 0，例外有原因；测试部分工作区及缺漏重试，不减少扫描范围。
- [ ] 实际 Edge 受控验证新增、继续、编辑、重命名、分支、归档、项目迁移摘要可靠性；未知保守刷新并明确未验证。未经授权不执行真实数据写入；未满足阶段验收不得标 resolved。
- [x] 运行 npm test / npm run test:backup / npm run build:backup 于隔离根；记录结果及未执行项，P2 exit。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。

## Result

**Status: claimed — implementation and automated validation complete; real Edge controlled acceptance not executed.**

Implemented the controlled incremental engine in `apps/backup-extension/content.js`: repository `repo-begin`, full ordinary/archived/project inventory without scope reduction, 200-item plan pages, body commits independent of attachment repair, attachment-only repair via `conversation-refs`, auxiliary memory/instruction sync, structural progress events, per-scope failure isolation, and workspace/run finish. Added a repository-mode `progress` op in `scripts/backup-host.mjs`. Bounded `fetchWithRetry` waits in `packages/core/src/auth.ts`: `Retry-After` seconds capped at 120000ms, exponential 429 fallback capped at 120000ms, 401/403 still `authError`, 404 still `noRetry`.

Rewrote `scripts/test/backup.test.mjs` around a real `BackupHost` + temp repository + VM content + mock fetch. Preserved schedule/alarm/slot coverage. New repository expectations cover full initial scopes, immediate unchanged zero detail/attachment requests, changed/new/deleted reconciliation, per-workspace identity/index isolation, attachment failure followed by detail-free repair, interrupted-commit recovery, `forceCurrent` success semantics, 429/backoff bounds, throttle 1500ms default/clamp/configured value, and sanitized reports/logs.

Validation run:
- `npm test` — 30 passed, 0 failed.
- `npm run test:backup` — 61 passed, 0 failed (all backup suites).
- isolated `npm run build:backup` with temporary `CHATLIBERATE_BACKUP_ROOT` and `CHATLIBERATE_EXTENSION_DIR` — exit 0; bundled `content.js`/`background.js` and `build-info.json` produced.

Not executed / not claimed:
- Real Edge controlled acceptance for new, continue, edit, rename, branch, archive, project move, and unknown-refresh behavior has **not** been run. It requires an authenticated real ChatGPT session; the authorized live attempt on 2026-12-07 stopped before `repo-begin` because `/api/auth/session` returned `{}` (`No access token in session. Refresh chatgpt.com and try again.`). No repository was created and no chat data was written by the new engine.
- No live ChatGPT account, real workspace cookie switching, or real attachment origin was exercised; all engine behavior above is mock/VM/Node-seam evidence only.
- Consequently this ticket is **not resolved**; the Edge acceptance criterion remains unchecked pending a logged-in real controlled run after the account is signed in again.
