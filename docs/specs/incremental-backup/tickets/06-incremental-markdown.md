# 06: 增量 Markdown 与派生路径更新

**Spec:** ../spec.md

**Phase:** P2

**What to build:** 从权威 raw 生成可读 Markdown，在标题、分类或附件变化时只改相关派生文件。

**Blocked by:** 05-attachment-repair.md

**Status:** ready-for-agent

**Traceability:** Q9,Q18; T07,T14

## Acceptance criteria

- [ ] 完整分支、项目、归档与本地附件链接正确；只重建 raw/布局/链接变化或缺损项。
- [ ] 新路径写入并校验后才清理旧派生路径；不触及 raw、历史 runs、其他会话。
- [ ] 未变化会话 Markdown 不重写，必要 INDEX 更新；日常不产生全量 conversations.json 或 ZIP。
- [ ] fixture 验证 rename、archive、project move、链接变化、派生文件修复及无变化文件 hash/mtime。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。
