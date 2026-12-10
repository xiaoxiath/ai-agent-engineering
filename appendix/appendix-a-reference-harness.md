# 附录 A：配套 TypeScript 参考工程指南

本书第 2 版摒弃了"正文写伪代码、仓库放空壳 README"的做法，在 [code-examples/](../code-examples/README.md) 中构建了一套完整、可编译、通过自动化测试的**渐进式 TypeScript Agent Harness 参考实现**。

你可以把它当作一份最小骨架：先离线跑通全部测试建立直觉，再将 `ScriptedModelProvider` 替换为同目录下的 `OpenAICompatibleProvider`（或任意官方 SDK），接入真实模型与云端沙箱。

---

## A.1 设计约束：为什么做到零第三方运行时依赖

在 AI 框架 API 半年一变的现实下，教学参考代码最容易在读者克隆仓库的当天就因依赖版本冲突而无法运行。因此本工程刻意遵守三项约束：

1. **纯 Node.js 标准库**：仅使用 Node.js `>= 22` 内置的 `node:fs/promises`、`node:crypto`、`node:child_process`、`node:test`、`node:assert/strict` 与原生 `fetch`，开发期仅依赖 `typescript` 与 `@types/node`。
2. **严格类型纪律**：`tsconfig.json` 开启 `strict: true`、`noUncheckedIndexedAccess: true` 与 `noFallthroughCasesInSwitch: true`，确保接口契约清晰无歧义。
3. **离线可复现 + 真模型可插拔**：所有核心逻辑均面向 `ModelProvider` 接口编程；测试与演示默认注入确定性的 `ScriptedModelProvider`，但第 6 章的受限子进程沙箱、第 4/13 章的真实文件编辑、第 7 章的真实 `git worktree` 隔离以及第 8/14 章的磁盘 JSONL 事件日志均为**真实系统调用实测**。

---

## A.2 工程目录与章节对照

```text
code-examples/
├── package.json
├── tsconfig.json
├── src/
│   ├── core/
│   │   ├── types.ts                # 第 1-2 章：Message / ToolDefinition / ModelProvider / StopReason
│   │   ├── events.ts               # 第 2/8/12 章：结构化 AgentEvent 与 EventBus
│   │   ├── hooks.ts                # 第 2 章：PreToolUse / PostToolUse / BeforeModelCall 组合管道
│   │   ├── mock-provider.ts        # 第 1/10 章：ScriptedModelProvider 与 OpenAICompatibleProvider
│   │   └── agent-loop.ts           # 第 1-2 章：最小 Agent 主循环、死循环签名检测与错误分层
│   ├── context/
│   │   ├── context-manager.ts      # 第 3 章：KV Cache 稳定前缀构建与失效检测守卫
│   │   └── compactor.ts            # 第 3 章：Tier 1 工具输出裁剪 + Tier 2 结构化交接压缩
│   ├── tools/
│   │   ├── registry.ts             # 第 4 章：ACI 参数校验、输出截断、tool_search 延迟发现
│   │   ├── ptc-runner.ts           # 第 4 章：PTC（Programmatic Tool Calling）allowedCallers 闸门与旁路上下文
│   │   └── workspace-tools.ts      # 第 4/13 章：路径防逃逸的 read_file / edit_file / grep_files
│   ├── skills/
│   │   └── skill-loader.ts         # 第 4 章：SKILL.md YAML Frontmatter 三级渐进披露与 AGENTS.md 读取
│   ├── memory/
│   │   ├── memory-store.ts         # 第 5 章：文件系统优先记忆、防投毒写门禁与 validUntil 过期
│   │   └── hybrid-search.ts        # 第 5 章：BM25 + 向量余弦相似度 + RRF 混合检索
│   ├── sandbox/
│   │   └── sandbox-runner.ts       # 第 6 章：SandboxProvider 抽象与本地受限子进程沙箱
│   ├── multi-agent/
│   │   ├── subagent-runner.ts      # 第 7 章：自动剥离写工具的只读上下文隔离 Subagent
│   │   └── worktree-coordinator.ts # 第 7/13 章：真实 git worktree 创建、Diff 检查与清理
│   ├── runtime/
│   │   ├── event-store.ts          # 第 8 章：追加写 JSONL 事件溯源存储
│   │   └── durable-runner.ts       # 第 8/14 章：检查点持久化与幂等副作用日志
│   ├── security/
│   │   ├── policy-engine.ts        # 第 9 章：最小代理权策略引擎与 Lethal Trifecta 阻断
│   │   └── tool-pinning.ts         # 第 9/12 章：MCP 工具定义 SHA-256 指纹固定防 Rug Pull
│   ├── eval/
│   │   ├── graders.ts              # 第 10 章：终态输出断言与轨迹约束 Grader
│   │   └── eval-runner.ts          # 第 10 章：多次采样评测器与无偏 pass@k / pass^k 计算
│   ├── observability/
│   │   ├── telemetry.ts            # 第 11 章：OpenTelemetry GenAI (gen_ai.*) 追踪采集器
│   │   └── cost-tracker.ts         # 第 11 章：Prompt Cache 0.1x/1.25x 成本账本与预算熔断 Hook
│   ├── protocols/
│   │   ├── mcp-stateless-http.ts   # 第 12 章：MCP 2026-07-28 无状态 Streamable HTTP Handler
│   │   └── ag-ui-stream.ts         # 第 12 章：AG-UI SSE 事件编码与 STATE_DELTA 适配
│   └── examples/
│       ├── coding-agent-demo.ts    # 第 13 章：Coding Agent 端到端自动修复与测试闭环
│       └── enterprise-agent-demo.ts# 第 14 章：企业退款 Agent HITL 审批中断与幂等恢复
└── tests/                          # 5 个测试文件，共 21 项单元与集成测试
```

---

## A.3 本地验证命令

```bash
cd code-examples
npm install

# 1. 仅做严格类型检查
npm run typecheck

# 2. 编译并执行全部 21 项自动化测试
npm test

# 3. 单独运行两个端到端生产案例演示
npm run demo:coding
npm run demo:enterprise
```

### 接入真实 LLM 供应商

`src/core/mock-provider.ts` 内置了零依赖的 `OpenAICompatibleProvider`，可直接对接 OpenAI API 或任何兼容 `/v1/chat/completions` 的网关（如 OpenRouter、vLLM、LiteLLM Proxy）：

```ts
import { OpenAICompatibleProvider } from "./src/core/mock-provider.js";
import { runAgentLoop } from "./src/core/agent-loop.js";

const provider = new OpenAICompatibleProvider({
  apiKey: process.env.OPENAI_API_KEY!,
  baseUrl: process.env.OPENAI_BASE_URL, // 可选，默认 https://api.openai.com/v1
});

const result = await runAgentLoop(
  [{ role: "user", content: "Summarize the failing test in math.mjs." }],
  {
    model: "gpt-5",
    systemPrompt: "Be concise and verify every claim against tool outputs.",
    provider,
    tools: [],
  }
);
```

---

## A.4 从参考骨架走向生产环境的四个替换点

本参考工程刻意保持轻薄，便于读者看清每一层职责；真正部署到多租户生产环境时，通常需要沿着相同接口替换四个基础设施实现（工程经验）：

| 层次 | 本书参考实现 | 生产环境典型替换 |
|---|---|---|
| **执行沙箱**（第 6 章） | `LocalRestrictedSandbox`（进程白名单） | Firecracker MicroVM（E2B）、gVisor（Modal）或持久化工作区（Daytona） |
| **事件与检查点存储**（第 8 章） | `JsonlEventStore` + `FileCheckpointStore` | PostgreSQL + DBOS、Temporal 集群或 Restate Virtual Objects |
| **混合检索索引**（第 5 章） | 内存版 `hybridSearchRRF` | PostgreSQL `pgvector` + BM25（ParadeDB）、Elasticsearch 或专用时序记忆服务（Zep / Graphiti） |
| **遥测后端**（第 11 章） | 内存版 `GenAiTelemetryCollector` | 标准 OpenTelemetry SDK OTLP 导出至 Langfuse、Arize Phoenix、Datadog 或 Honeycomb |
