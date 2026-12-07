# 10: 备份管理界面与强制刷新

**Spec:** ../spec.md

**Phase:** P3

**What to build:** 用户在现有管理页操作增量备份、查看进度及强制刷新。

**Blocked by:** 09-scheduled-backup-reports.md

**Status:** ready-for-agent

**Traceability:** Q19,Q21,Q22,Q25; T16,T17,T19

## Acceptance criteria

- [ ] 现有绑定、配置根、时间/暂停、手动、补跑、诊断功能保留，显示当前进度、最近完整成功、详细报告与计数。
- [ ] 关闭管理页任务继续，重新打开从实际状态读取；运行中互斥操作正确提示。
- [ ] force current 验证当前会话及 scope，无有效选择明确提示；force all 绕过 freshness，不默认重新获取健康附件；只全范围完整成功可抵扣 slot。
- [ ] 原有单会话导出仍工作；fixture 验证 UI 操作及请求行为。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。
