# 配套 TypeScript 参考实现（Agent Harness）

本目录是《AI Agent 工程（第 2 版 / 2026）》的渐进式配套工程。全套代码**零第三方运行时依赖**（仅依赖 Node.js `>=22` 标准库与开发期 TypeScript 类型检查），确保书内所有核心架构概念都能直接编译、运行并通过自动化测试。

## 快速开始

```bash
cd code-examples
npm install
npm run typecheck   # 严格 TypeScript 类型检查（strict + noUncheckedIndexedAccess）
npm test            # 编译并运行全部 21 项单元与端到端测试
npm run demo:coding # 运行第 13 章 Coding Agent 端到端闭环示例
npm run demo:enterprise # 运行第 14 章企业级 HITL + 幂等持久执行示例
```

## 章节与源码映射

| 章节 | 对应源码模块 | 验证内容 |
|---|---|---|
| 第 1–2 章 | `src/core/types.ts`, `src/core/events.ts`, `src/core/hooks.ts`, `src/core/agent-loop.ts`, `src/core/mock-provider.ts` | 最小 Agent 主循环、事件流、Hook 组合、死循环熔断、OpenAI 兼容 HTTP Provider |
| 第 3 章 | `src/context/context-manager.ts`, `src/context/compactor.ts` | KV Cache 稳定前缀校验、两级上下文压缩（工具输出裁剪 + 结构化交接） |
| 第 4 章 | `src/tools/registry.ts`, `src/tools/ptc-runner.ts`, `src/tools/workspace-tools.ts`, `src/skills/skill-loader.ts` | ACI 防错参数校验、延迟工具发现（Tool Search）、PTC（`allowedCallers` + 旁路上下文）、工作区工具、`SKILL.md` / `AGENTS.md` |
| 第 5 章 | `src/memory/memory-store.ts`, `src/memory/hybrid-search.ts` | 文件系统优先记忆、防投毒写门禁、时效窗口、BM25 + 向量余弦 + RRF 混合检索 |
| 第 6 章 | `src/sandbox/sandbox-runner.ts` | `SandboxProvider` 隔离抽象、白名单命令执行、环境变量脱敏、超时与输出截断 |
| 第 7 章 | `src/multi-agent/subagent-runner.ts`, `src/multi-agent/worktree-coordinator.ts` | 上下文隔离只读 Subagent 派发、真实 `git worktree` 隔离创建/Diff/清理 |
| 第 8 章 | `src/runtime/event-store.ts`, `src/runtime/durable-runner.ts` | 追加写 JSONL 事件溯源、幂等键防重放副作用、检查点保存与恢复 |
| 第 9 章 | `src/security/policy-engine.ts`, `src/security/tool-pinning.ts` | 最小代理权策略引擎、Lethal Trifecta 数据污点外泄阻断、MCP 工具 SHA-256 指纹固定 |
| 第 10 章 | `src/eval/graders.ts`, `src/eval/eval-runner.ts` | 终态断言 Grader、轨迹约束 Grader、无偏 `pass@k` 与 `pass^k` 评测计算 |
| 第 11 章 | `src/observability/telemetry.ts`, `src/observability/cost-tracker.ts` | OpenTelemetry GenAI (`gen_ai.*`) 追踪采集、Prompt Caching 0.1×/1.25× 成本账本与预算熔断 |
| 第 12 章 | `src/protocols/mcp-stateless-http.ts`, `src/protocols/ag-ui-stream.ts` | MCP `2026-07-28` 无状态 Streamable HTTP Handler、AG-UI SSE 事件适配器 |
| 第 13 章 | `src/examples/coding-agent-demo.ts` | Coding Agent 读代码 → 修复 → 沙箱单测验证闭环 |
| 第 14 章 | `src/examples/enterprise-agent-demo.ts` | 企业级退款 Agent 的策略拦截 → HITL 审批中断 → 幂等恢复执行全链路 |
