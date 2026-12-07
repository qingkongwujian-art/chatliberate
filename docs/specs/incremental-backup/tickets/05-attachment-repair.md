# 05: 附件去重、完整性检查与补齐

**Spec:** ../spec.md

**Phase:** P2

**What to build:** 复用已验证附件并独立补齐缺损，在 unchanged 运行中不重复下载。

**Blocked by:** 04-incremental-conversations.md

**Status:** ready-for-agent

**Traceability:** Q12,Q13,Q15; T06,T10,T11

## Acceptance criteria

- [ ] 按 scope/file ID 保存及复用 size/hash 有效文件；跨 scope 隔离，支持生成文件、普通附件和图片。
- [ ] 从本地快照引用清单补齐缺少/损坏附件，不重复正文；若确需新上下文则报告原因并刷新。
- [ ] 附件不可用或失败标为独立缺漏，正文有效不被降格为损坏；下次仅补失败/变化项，孤立附件不删除。
- [ ] 两次健康 unchanged fixture 第二次详情及附件请求均为 0，单附件损坏仅执行必要请求。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。
