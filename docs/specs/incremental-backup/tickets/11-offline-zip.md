# 11: 离线 ZIP 导出与兼容性

**Spec:** ../spec.md

**Phase:** P3

**What to build:** 从已校验本地仓库按需生成兼容 ZIP，无网络请求。

**Blocked by:** 08-engine-acceptance.md

**Status:** ready-for-agent

**Traceability:** Q3,Q23; T18,T17

## Acceptance criteria

- [ ] 离线生成旧格式兼容导出，包含 raw/JSON、完整分支、附件、Markdown 分类及相对链接；按 scope 隔离。
- [ ] 记录导出范围、cloud-missing 保留状态和缺漏，不将 partial 宣称 complete。
- [ ] 断网 fixture 下可解压并核对数据与链接，网络请求为 0；原有单会话及全量导出回归通过。
- [ ] 普通日常备份不生成 ZIP 或全量聚合文件。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。
