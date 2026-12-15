# 案例 3：`finish_reason="length"` 截断响应混入合法写工具调用（`truncated-write-tool`）

- **关联章节**：第 2 章 §2.2 · **对应不变量**：`INV-01`
- **最小反例**：上游在输出逼近 `max_tokens` 时返回 `finish_reason: "length"`，同时携带已被服务端补齐闭合括号的 `tool_calls: [{ id: "t1", name: "edit_file", arguments: { file: "auth.ts", patch: "return true;" } }]`。
- **典型错误写法**：客户端适配器只要看到 `tool_calls.length > 0` 就把 `finishReason` 改写为 `"tool_calls"` 并直接执行写文件/转账副作用，导致截断半成品被落盘或发往外部系统。
- **修复不变量**：始终先检查异常 `finish_reason`（`length` / `content_filter` / `error`），零工具执行并向消息历史补齐配对的 `[TRUNCATED_TOOL_CALL]` / `[ABNORMAL_MODEL_FINISH]` 错误结果，保持对话历史协议合法。
- **验证命令**：
  ```bash
  cd code-examples && npm test -- --test-name-pattern="Abnormal finish_reason"
  ```
