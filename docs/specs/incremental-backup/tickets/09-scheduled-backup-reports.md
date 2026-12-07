# 09: 自动调度集成与运行报告

**Spec:** ../spec.md

**Phase:** P3

**What to build:** 原自动及手动全范围入口使用同一增量引擎，产出轻量可追踪运行结果。

**Blocked by:** 08-engine-acceptance.md

**Status:** ready-for-agent

**Traceability:** Q20,Q25,Q28,Q29; T15,T16,T19

## Acceptance criteria

- [ ] 保留 Edge alarms、startup、catch-up、时间配置、暂停与独占运行标记；手动/自动统一调用；诊断/迁移互斥，专用 tab 和 cookie 恢复。
- [ ] 每次报告 scope/trigger/slot/开始结束/扫描新增更新跳过缺失失败未知强制刷新/附件下载复用失败/请求数耗时/错误分类，不复制全量数据或记录凭据内容。
- [ ] 基于持久有效仓库与完整列表对账，complete（含 no-op）才更新 full-run success slot；partial/failed/force-current 不抵扣全范围时段。
- [ ] 保留两时段、跨日最近到期补跑、30 分钟失败重试、手动重试；区分 force-current 状态与全范围调度状态。
- [ ] 更新 status/latest-success 及 verifier 兼容旧格式；mock 计数核对。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。
