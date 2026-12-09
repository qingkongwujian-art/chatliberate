# 07: Memory 与 Custom Instructions 备份

**Spec:** ../spec.md

**Phase:** P2

**What to build:** 每次增量运行检查辅助数据，只将实际变化持久化。

**Blocked by:** 03-legacy-import.md

**Status:** resolved

**Traceability:** Q17; T12

## Acceptance criteria

- [x] 受控入口获取 Memory 和 Custom Instructions，验证实际身份及可靠 scope，使用安全写入。
- [x] unchanged 不改文件，变化更新，接口失败/不支持/未知格式保留旧内容并报告，不伪造成功。
- [x] fixture 覆盖成功、无变化、变化、错误/权限不足；记录真实 endpoint/scope 检查的证据或未验证状态，由 08/12 汇总。

## Validation

使用规格约定的真实 Host 临时目录、mock fetch、VM extension 和 Node 测试 seam（按适用范围）。记录测试命令、结果及未执行项；不得将模拟结果冒充实机验证。完成实现和验收后才更新状态。遵循 ../spec.md 的阶段约束及范围限制。

## Result

实现：

- `scripts/backup-repository.mjs`：新增并导出 `stableStringify(value)`（对象键递归排序、数组保持顺序）与 `canonicalHash(value)`；新增 `writeAuxiliary({email,workspaceId,kind,status,data,sha256,error})`。
  - `kind` 仅 `memory` / `customInstructions`；scope 通过现有 `scope(email, workspaceId)` 打开，workspace.json 身份不符直接拒绝。
  - 状态文件 `auxiliary/state.json`：`{schemaVersion:1, memory:{status,hash,bytes,at,error?}, customInstructions:{...}}`，不含原始 Memory/Instructions 内容；两个 kind 均初始化为 `not-run`。
  - `updated`：必须提供 data（memory 为数组，customInstructions 为对象），以 `stableStringify` 规范 JSON 计算 sha256；若提供 `sha256` 字符串不匹配则抛出 `Auxiliary hash mismatch`，校验失败发生在任何写入之前。已有 state hash 相同且两个文件存在时返回 `unchanged`，不写任何文件/状态（mtime 与 bytes 稳定）。否则安全写入 `memory.json` / `custom-instructions.json`（规范 JSON 原文）与 `memory.md` / `custom-instructions.md`（`memoriesToMarkdown` / `customInstructionsToMarkdown`），回读 JSON 可解析且 Markdown 非空后才更新 state `{status:'updated',hash,bytes,at}`（bytes 即规范 JSON UTF-8 字节数，与 state hash 一致）。
  - `unchanged`：无任何写入；支持 state hash 或给定 data/sha256 匹配；无既有 hash 且无 data 时报错，不伪造成功。
  - `unsupported` / `failed`：只更新 state 的 status、at 与去敏 error（URL、Bearer、token/jwt、长凭据替换为占位，空白折叠，最多 400 字符），保留旧 hash/bytes，绝不修改 JSON/Markdown；下一次 `updated` 仍可正常写入。
  - 非法 kind/status、缺失 data、非法 data 类型、非字符串 sha256 均抛出可读错误且无写入。state/report 不存原始内容。
- `scripts/backup-host.mjs`：repository run 模式新增 `aux` 操作：要求活动 run、workspace 属于本次 run 且未 finish、config `expectedEmail` 与 run email 一致；调用 `repository.writeAuxiliary({email:run.email,...})`（内部再次校验 workspace 身份）；更新 `workspaceStats.auxiliary[kind]=status`，仅 `updated` 时 `requests.auxiliary += 1`；`run-finish` 报告 scopes 增加 `auxiliary` 与 `requests`。原有 ops、legacy 流程与报告字段保持兼容（32 个 backup 测试全绿）。无网络调用。
- `apps/backup-extension/background.js`：`aux` 已在 ticket 01 的 allowlist 中，无需修改。
- `scripts/test/auxiliary.test.mjs`：7 个 fixture 测试，覆盖 updated、data/sha 重复不变（断言 JSON/MD/state bytes 与 mtimeMs 不变）、变化更新、customInstructions 更新与重复不变、failed/unsupported 保旧并恢复、错误 workspace/kind/status/sha 拒绝且无写入、state/Markdown/report 不含 token/URL/内容、报告 auxiliary 状态与 requests 计数。

验收命令与结果（均在 `D:/Code/chatliberate-worktrees/07`，测试使用 OS 临时目录）：

- `node --test scripts/test/auxiliary.test.mjs` → 7 pass, 0 fail。
- `npm test` → 30 pass, 0 fail（core 套件，构建 dist 后）。
- `npm run test:backup` → 32 pass, 0 fail（原有 25 + 新增 7）。

未执行项：真实 ChatGPT Memory / Custom Instructions endpoint 与账号/scope 权限未实机验证（真实行为由 08/12 汇总，失败按 `unsupported`/`failed` 保守降级）；content-script 获取与 enqueue 接线由 08/09 完成；生产默认备份流程未切换（本票仅实现 seam）；未在真实 Edge 中运行。
