# 案例 4：跨租户旧检查点与幂等键污染（`tainted-checkpoint-replay`）

- **关联章节**：第 8 章 §8.3 · **对应不变量**：`INV-09`
- **最小反例**：旧版本检查点中同一 `idempotencyKey` 未绑定 `tenantId`，或者仅按非单射文件名编码保存事件日志（如 `base64url("wO4") === hex("Ѐ") === "d080"`），导致不同租户/会话重放时读到对方的审批上下文或已执行回执。
- **典型错误写法**：只校验事件日志第一条的 `sessionId`，或在对账回退分支直接把未清洗的旧检查点返回给调用方。
- **修复不变量**：使用带版本前缀的单射编码文件名（`v2.` / `v3.effect`）、跨进程 POSIX 票据目录锁（`src/runtime/file-lock.ts`）以及按 `(tenantId, idempotencyKey)` 强隔离的幂等账本与失败前清洗检查点（`src/runtime/durable-runner.ts`）。
- **验证命令**：
  ```bash
  cd code-examples && npm test -- --test-name-pattern="executeIdempotentEffect deduplicates"
  ```
