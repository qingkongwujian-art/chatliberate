# 01: 持久化备份仓库与身份隔离

**Spec:** ../spec.md

**Phase:** P1

**What to build:** 建立可通过 Native Host 写入并重新打开的独立 Backup Repository；生产默认仍保持现状。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Traceability:** Q1,Q2,Q9,Q10,Q16; T01,T05

## Acceptance criteria

- [ ] 配置根可选择，默认保留现有根；新的版本化数据区与旧 runs 分离。
- [ ] 使用 fixture 经 native 协议写入完整 raw mapping 与必要 freshness/引用元数据，重启后能读取；不同账号/实际工作区相同 ID 隔离，身份不明拒绝。
- [ ] 通过已有账号绑定、fresh workspace 验证、操作 allowlist 和路径校验；阻止非法 ID、越界路径和非授权操作，不落盘凭据。
- [ ] inventory/planning 分批交换；测试超过单次消息容量的索引、96 KiB chunk 兼容、输入 1 MiB/响应约 900 KiB 限制。
- [ ] 原有全量导出和调度仍可用；临时测试根验证。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。
