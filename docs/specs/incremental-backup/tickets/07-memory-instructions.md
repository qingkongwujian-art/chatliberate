# 07: Memory 与 Custom Instructions 备份

**Spec:** ../spec.md

**Phase:** P2

**What to build:** 每次增量运行检查辅助数据，只将实际变化持久化。

**Blocked by:** 03-legacy-import.md

**Status:** ready-for-agent

**Traceability:** Q17; T12

## Acceptance criteria

- [ ] 受控入口获取 Memory 和 Custom Instructions，验证实际身份及可靠 scope，使用安全写入。
- [ ] unchanged 不改文件，变化更新，接口失败/不支持/未知格式保留旧内容并报告，不伪造成功。
- [ ] fixture 覆盖成功、无变化、变化、错误/权限不足；记录真实 endpoint/scope 检查的证据或未验证状态，由 08/12 汇总。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。
