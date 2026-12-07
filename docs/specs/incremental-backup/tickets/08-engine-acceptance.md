# 08: 失败恢复、限流退避与增量引擎验收

**Spec:** ../spec.md

**Phase:** P2

**What to build:** 将受控增量流程完整串联，证明恢复与请求量目标。

**Blocked by:** 04-incremental-conversations.md, 05-attachment-repair.md, 06-incremental-markdown.md, 07-memory-instructions.md

**Status:** ready-for-agent

**Traceability:** Q5,Q14,Q15,Q24; T06,T08,T09,T11,T13,T21

## Acceptance criteria

- [ ] 保守限速默认至少保持现有 1500ms，合理配置；429 尊重 Retry-After、有界退避；身份异常停止相关 scope，日志去敏。
- [ ] 全扫描、正文/附件独立完整性、辅助数据及派生状态一致对账；部分结果不阻止独立保存；重启由 rescan 恢复。
- [ ] 证明健康 unchanged 详情/附件请求为 0，例外有原因；测试部分工作区及缺漏重试，不减少扫描范围。
- [ ] 实际 Edge 受控验证新增、继续、编辑、重命名、分支、归档、项目迁移摘要可靠性；未知保守刷新并明确未验证。未经授权不执行真实数据写入；未满足阶段验收不得标 resolved。
- [ ] 运行 npm test / npm run test:backup / npm run build:backup 于隔离根；记录结果及未执行项，P2 exit。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。
