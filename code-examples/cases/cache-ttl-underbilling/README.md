# 案例 2：缓存写入 TTL 分档冲突导致预算守卫低估成本（`cache-ttl-underbilling`）

- **关联章节**：第 11 章 §11.3 · **对应不变量**：`INV-05`
- **最小反例**：`{ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 10 } }`。
- **典型错误写法**：归一化保留 `cacheWriteTokens = 100`，但结算层看到 `5m` 和 `1h` 都有值就直接按 `30 + 10 = 40` 计费，剩余 60 个缓存写入 Token 被算成了 1.0× 普通输入而非 1.25×/2.0×，导致成本被低估并放穿预算上限；同理，若上游返回负数 `prompt_tokens`、`NaN` 或省略 `usage`，把无效值静默当成 0 会让硬预算守卫彻底失效。
- **修复不变量**：在 `normalizeAnthropicUsage`、`OpenAICompatibleProvider`、`SessionCostTracker` 与 `NativeModelGateway` 统一执行非负安全整数校验与 TTL 总量一致性校验；任何缺失、非法或分档冲突都置为 `missing: true`（或 `usageSource: "missing"`）并触发 Fail-Closed 熔断。
- **验证命令**：
  ```bash
  cd code-examples && npm test -- --test-name-pattern="Metering contract"
  ```
