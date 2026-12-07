# 04: 会话索引扫描与增量下载

**Spec:** ../spec.md

**Phase:** P2

**What to build:** 在受控增量入口中完整列举工作区，再只获取需要更新的完整会话。

**Blocked by:** 03-legacy-import.md

**Status:** ready-for-agent

**Traceability:** Q4,Q6,Q7,Q8,Q10,Q14; T06,T07,T08,T09

## Acceptance criteria

- [ ] 复用 core 分离索引与选择性详情获取；原全量及单会话导出保持兼容。
- [ ] 普通、归档、项目完整分页并去重；检测重复/空页、总数/cursor/格式异常、工作区交叉重复；不完整扫描不得标记缺失或完成。
- [ ] 新增、修改、rename/archive/project move/new branch、本地缺损、未知或矛盾摘要刷新完整 mapping；可信一致的有效记录不请求详情；列表与详情竞争不伪造 freshness。
- [ ] 完整扫描缺失仅标记保留，再出现正确恢复状态；详情失败保留原有效快照并继续独立项。
- [ ] fixture 运行两次，第二次 unchanged 详情请求为零；单新增/变化仅请求相应会话。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。
