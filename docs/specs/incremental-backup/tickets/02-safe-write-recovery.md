# 02: 安全写入、索引重建与中断恢复

**Spec:** ../spec.md

**Phase:** P1

**What to build:** 从 Native Host 写入会话和附件后，即使异常断开也能恢复可验证的有效数据。

**Blocked by:** 01-durable-repository.md

**Status:** ready-for-agent

**Traceability:** Q7,Q12,Q14,Q15,Q16; T03,T04,T05

## Acceptance criteria

- [ ] 正文/附件/metadata 独立安全提交，临时文件验证后替换，持久化才 ack；Windows 替换/中断不破坏旧有效数据。
- [ ] 模拟写入失败、断连、部分文件及重启；残留不计成功，旧快照可读。
- [ ] 删除或破坏 index 后从 raw 和 durable metadata 重建；缺失 freshness 不伪造，附件大小/hash 缺损可定位。
- [ ] 跨进程独占锁覆盖写入与迁移，测试并发及 stale lock；生产路径不切换。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。
