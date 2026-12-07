# 12: Edge 原地升级与实机性能验收

**Spec:** ../spec.md

**Phase:** P3

**What to build:** 在授权的 Windows/Edge 环境完成受控升级与真实请求量对照。

**Blocked by:** 10-management-force-refresh.md, 11-offline-zip.md

**Status:** ready-for-agent

**Traceability:** Q5,Q27,Q30; T20,T21,T22

## Acceptance criteria

- [ ] 先用隔离根验证并备份配置；生产根部署前明确确认。保留扩展 ID、安装路径、native 注册、账号绑定、当前定时配置和旧 runs。
- [ ] 更新运维指南、升级/回退步骤及 verifier；回退不删除新仓库或覆盖历史。
- [ ] 真实手动和至少一次真实自动/补跑可复查；验证中断恢复、no-op、变化、缺损及部分失败、离线 ZIP、历史文件未变。
- [ ] 实际检查各类 freshness 变化与 Memory/Custom Instructions 支持；保守降级并披露未验证/不可用，不能伪称完整成功。
- [ ] 同 scope/选项及可比数据量对照旧全量与新增量实际耗时、index/detail/attachment/aux 请求数、变化及失败；健康 unchanged 详情和附件零请求，不事先承诺百分比。
- [ ] 记录测试命令、环境、结果与未执行项，证据不含原始聊天/凭据；真实验收未完成不得 resolved。P3 exit 及全部 T01–T22 追踪。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。
