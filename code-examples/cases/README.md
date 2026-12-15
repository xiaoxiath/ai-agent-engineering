# 可复现生产失败案例库（Failure Cases Kit）

本目录收集在生产级 Agent Harness 工程中**真实发生且极具迷惑性的边界故障**。每个案例都满足四个条件：
1. **最小复现输入**：不需要付费大模型或外部数据库，一条命令即可重现；
2. **反直觉根因**：解释为什么「单元测试全绿、看起来很合理」的代码仍会在生产翻车；
3. **对应不变量**：直接锚定书中的工程原则与 `npm run test:conformance` 条目；
4. **欢迎社区 PR**：你可以按相同目录结构提交新的生产故障案例，经回归测试验证后纳入主线。

## 已收录案例

| 案例目录 | 关联章节 | 故障症状 | 对应合规不变量 | 回归验证命令 |
|---|---|---|---|---|
| [`acl-double-filter/`](acl-double-filter/README.md) | 第 5 章 §5.5 | 带 ACL 的合法文档在混合检索中丢失全部 BM25 词法召回，且被同向稠密向量掩盖 | `INV-04` | `npm test -- --test-name-pattern="hybridSearchRRF enforces document-level ACL"` |
| [`cache-ttl-underbilling/`](cache-ttl-underbilling/README.md) | 第 11 章 §11.3 | Anthropic 缓存写入 5m/1h 分档之和小于声明总量时，差额被按 1× 低估，放穿预算红线 | `INV-05` | `npm test -- --test-name-pattern="Metering contract"` |
| [`truncated-write-tool/`](truncated-write-tool/README.md) | 第 2 章 §2.2 | `finish_reason="length"` 截断输出里混着“语法合法”的写文件调用，朴素循环照常执行造成半残写入 | `INV-01` | `npm test -- --test-name-pattern="Abnormal finish_reason"` |
| [`tainted-checkpoint-replay/`](tainted-checkpoint-replay/README.md) | 第 8 章 §8.3 | 跨租户复用未隔离的旧检查点或幂等键，导致租户 A 的审批上下文与回执泄露给租户 B | `INV-09` | `npm test -- --test-name-pattern="executeIdempotentEffect deduplicates"` |

## 如何贡献新案例（PR 模板）

新建 `code-examples/cases/<your-case-slug>/README.md`（说明适用条件、最小反例输入、错误行为、修复后的预期行为），并在 `code-examples/tests/` 中补齐一条可离线复现的自动化回归测试，确保 `npm run typecheck && npm test && npm run test:conformance` 全部通过。
