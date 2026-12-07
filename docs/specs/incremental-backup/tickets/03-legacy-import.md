# 03: 已有 runs 与历史 ZIP 迁移

**Spec:** ../spec.md

**Phase:** P1

**What to build:** 利用现有备份初始化可对账仓库，不重新下载可信历史数据。

**Blocked by:** 02-safe-write-recovery.md

**Status:** ready-for-agent

**Traceability:** Q11,Q26,Q27; T02

## Acceptance criteria

- [ ] 导入完整及部分 runs/、支持的历史 ZIP；验证账号/工作区、完整 mapping、摘要和附件完整性；不明身份拒绝或明确映射，不形成 skip 依据。
- [ ] 冲突版本取最新可信有效数据，不以目录时间代替云端时间；不得覆盖更新的有效快照。
- [ ] 重复/中断导入可恢复且幂等；源文件 hash 不变，ZIP 路径穿越拒绝，孤立附件保留。
- [ ] 导入数据等待实际云端对账；未知 freshness 需刷新；P1 所有验收使用 fixture，生产默认仍不切换。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。
