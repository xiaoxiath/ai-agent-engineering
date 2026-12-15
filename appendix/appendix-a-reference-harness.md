# 附录 A：配套 TypeScript 参考工程指南

本书第 2 版摒弃了"正文写伪代码、仓库放空壳 README"的做法，在 [code-examples/](../code-examples/README.md) 中构建了一套完整、可编译、通过 **51 项自动化测试**（含文档级 ACL 预过滤与 IDF 隔离、整数皮美元预算守卫与缺失用量 Fail-Closed、真实本地回环 HTTP MCP 服务端、原生透传模型网关 SSE 提交点与空流/缺 `message_stop` 异常断流实测、双队列运行中引导、跨进程文件锁事件溯源与跨会话全局业务键幂等账本、SSE/Accept 互通、写前意图崩溃恢复、跨重启与真实子进程持久化及 `demo:live` CLI 子进程端到端测试）的**渐进式 TypeScript Agent Harness 参考实现**（以 MIT 协议开源，见 [code-examples/LICENSE](../code-examples/LICENSE)），并附带 55 行入门最小循环、0 代码本地 Markdown 助理模板与可选的 PostgreSQL 17 持久执行建表脚本。

你可以把它当作一份最小骨架：先离线跑通全部测试建立直觉，再将 `ScriptedModelProvider` 替换为同目录下的 `OpenAICompatibleProvider`（或任意官方 SDK），接入真实模型与云端沙箱。

---

## A.1 设计约束：为什么做到零第三方运行时依赖

在 AI 框架 API 半年一变的现实下，教学参考代码最容易在读者克隆仓库的当天就因依赖版本冲突而无法运行。因此本工程刻意遵守三项约束：

1. **纯 Node.js 标准库**：仅使用 Node.js `>= 22` 内置的 `node:fs/promises`、`node:crypto`、`node:child_process`、`node:test`、`node:assert/strict` 与原生 `fetch`，开发期仅依赖 `typescript` 与 `@types/node`。
2. **严格类型纪律**：`tsconfig.json` 开启 `strict: true`、`noUncheckedIndexedAccess: true` 与 `noFallthroughCasesInSwitch: true`，确保接口契约清晰无歧义。
3. **离线可复现 + 真模型可插拔**：所有核心逻辑均面向 `ModelProvider` 接口编程；测试与演示默认注入确定性的 `ScriptedModelProvider`，但第 6 章的受限子进程沙箱、第 4/14 章的真实文件编辑、第 7 章的真实 `git worktree` 隔离、第 12 章的真实 `node:http` 原生模型网关以及第 8/15 章的磁盘 JSONL 事件日志均为**真实系统调用实测**。

---

## A.2 工程目录与章节对照

```text
code-examples/
├── LICENSE                         # MIT 许可协议（独立于正文 CC BY-NC-SA 4.0）
├── package.json
├── tsconfig.json
├── src/
│   ├── core/
│   │   ├── types.ts                # 第 1-2 章：Message / ToolDefinition / OpaqueReasoningBlock / 5m+1h 缓存用量 / StopReason
│   │   ├── events.ts               # 第 2/8/13 章：结构化 AgentEvent 与 EventBus
│   │   ├── hooks.ts                # 第 2 章：PreToolUse / PostToolUse / BeforeModelCall / OnTurnEnd(Stop Hook) 组合管道
│   │   ├── steering-queue.ts       # 第 2/8 章：SteeringQueue 双队列（steer/followUp）与 Layer-1.5 错误分级器
│   │   ├── mock-provider.ts        # 第 1/10 章：ScriptedModelProvider 与 OpenAICompatibleProvider
│   │   └── agent-loop.ts           # 第 1-2 章：最小主循环、截断工具调用整批拦截、Steering/Stop Hook 与批中 Abort 配对
│   ├── context/
│   │   ├── context-manager.ts      # 第 3 章：KV Cache 稳定前缀构建、保守 CJK 估算与失效守卫
│   │   └── compactor.ts            # 第 3 章：Tier 1 工具输出裁剪 + Tier 2 保留污点结构化交接压缩
│   ├── tools/
│   │   ├── registry.ts             # 第 4 章：ACI 参数校验、输出截断、tool_search 与 tool_invoke 鉴权
│   │   ├── ptc-runner.ts           # 第 4 章：ProgrammaticToolBridge（allowedCallers + Hook/审计 + 旁路上下文）
│   │   └── workspace-tools.ts      # 第 4/14 章：realpath/lstat 防逃逸的 read_file / edit_file / 线性时间字面量 grep_files
│   ├── skills/
│   │   └── skill-loader.ts         # 第 4 章：SKILL.md YAML Frontmatter 三级渐进披露与 AGENTS.md 读取
│   ├── memory/
│   │   ├── memory-store.ts         # 第 5 章：文件系统优先记忆、并发写保护、防投毒写门禁与时效过期
│   │   └── hybrid-search.ts        # 第 5 章：BM25（排除零分项）+ 向量余弦相似度 + RRF 混合检索
│   ├── sandbox/
│   │   └── sandbox-runner.ts       # 第 6 章：SandboxProvider 抽象与进程组超时/取消受限本地执行器
│   ├── multi-agent/
│   │   ├── subagent-runner.ts      # 第 7 章：自动剥离写工具的只读上下文隔离 Subagent
│   │   └── worktree-coordinator.ts # 第 7/14 章：真实 git worktree 创建、锚定 baseSha 全量 Diff 与清理
│   ├── runtime/
│   │   ├── file-lock.ts            # 第 8 章：POSIX Lamport Bakery 跨进程锁（唯一 UUID 票据零 unlink 竞态 + PID 存活校验 + 进程内 FIFO）
│   │   ├── event-store.ts          # 第 8 章：跨进程锁保护追加写 JSONL 事件溯源（严格单调递增序号）
│   │   └── durable-runner.ts       # 第 8/15 章：hex 命名原子检查点落盘（Fail-Closed）与单射编码 `(tenantId, key)` 跨会话幂等账本 + Fail-Closed `reconcile`
│   ├── security/
│   │   ├── policy-engine.ts        # 第 9 章：Fail-Closed 策略引擎、单调 Lethal Trifecta 阻断与绑定参数摘要/时效/状态哈希的单次审批
│   │   └── tool-pinning.ts         # 第 9/13 章：MCP 工具定义 SHA-256 指纹固定防 Rug Pull
│   ├── eval/
│   │   ├── graders.ts              # 第 10 章：真实确定性 stateAssertionGrader、读未压缩事件流 trajectoryPolicyGrader 与 finalOutputContains
│   │   └── eval-runner.ts          # 第 10 章：防浮点溢出迭代组合数 pass@k / pass^k 与多试验评测器
│   ├── observability/
│   │   ├── telemetry.ts            # 第 11 章：OpenTelemetry GenAI (gen_ai.*) 追踪采集器（真实调用耗时、`channel` 与 `model_call_failed`）
│   │   └── cost-tracker.ts         # 第 11 章：Anthropic 用量归一化、5m(1.25x)/1h(2.0x) 缓存写账本与预算熔断
│   ├── gateway/
│   │   └── model-gateway.ts        # 第 12 章：零依赖 node:http 原生透传模型网关（HRW 缓存亲和、ZDR 过滤、SSE 提交点、缺 `message_stop` 断流识别与 Abort 透传）
│   ├── protocols/
│   │   ├── mcp-stateless-http.ts   # 第 13 章：MCP 2026-07-28 无状态 Streamable HTTP（含 `Mcp-Method`/`Mcp-Name` Base64 UTF-8 与 -32020/-32022 校验）
│   │   ├── mcp-http-server.ts      # 第 13 章：零 Mock 回环 node:http MCP 服务端（防 DNS 重绑定/体量限流）与 fetch 客户端
│   │   └── ag-ui-stream.ts         # 第 13 章：AG-UI 1.0 SSE 适配器（STATE_SNAPSHOT 驱逐守卫 + 审批/硬拒绝分离 + (seq,frameIndex) 重放缓冲）
│   └── examples/
│       ├── minimal-50-line-loop.ts # 第 2 章：零抽象 ~55 行最小可读入门循环（`npm run demo:minimal`）
│       ├── coding-agent-demo.ts    # 第 14 章：Coding Agent 离线闭环修复与循环外独立终态验证
│       ├── enterprise-agent-demo.ts# 第 15 章：企业退款 Agent 磁盘重载、强绑定审批恢复与跨实例幂等验证
│       ├── local-hygiene-mcp-demo.ts# 第 4/8/13/15 章：零 Mock 工作区安全体检 + 真实 HTTP MCP 重启 + 写前意图恢复与 _to-clean/ 暂存审批
│       ├── live-agent-demo.ts      # 附录 A：一键接入真实 OpenAI 兼容模型（OPENAI_API_KEY）的只读工具闭环与预算核算示例
│       └── mcp-server-cli.ts       # 第 13 章：可直连的独立本地 127.0.0.1 HTTP MCP 服务端 CLI（默认只读，写入需服务端绑定授权）
├── templates/
│   └── local-first-assistant/      # 第 3/5/9/11 章：0 代码本地优先 Markdown 个人工程助理开箱模板
├── infra/
│   ├── docker-compose.yml          # 第 8 章：可选本地回环 PostgreSQL 17 持久执行起步配置（强制外部口令）
│   ├── schema.sql                  # 第 8 章：Event Sourcing + Checkpoint + 跨会话 `(tenant_id, idempotency_key)` 幂等表 + lease_epoch 租约围栏参考建表
│   └── 02-init-app-role.sh         # 第 8 章：自动创建非超级用户运行时角色 `agent_app` 并授予最小表权限
└── tests/                          # 9 个测试文件，共 51 项单元、ACL、预算边界、真实 HTTP 网关/MCP、子进程重启、安全加固与端到端测试
```

---

## A.3 本地验证命令

```bash
cd code-examples
npm install

# 1. 仅做严格类型检查
npm run typecheck

# 2. 编译并执行全部 51 项自动化测试
npm test

# 3. 单独运行四个离线端到端演示（含 55 行入门循环与零 Mock 本地真实 HTTP MCP 重启实验）
npm run demo:minimal
npm run demo:coding
npm run demo:enterprise
npm run demo:mcp-lab

# 4. 启动独立本机 HTTP MCP 服务端（默认只读 `audit_workspace`，可用 curl 或任意兼容客户端直连）
npm run mcp:server -- --workspace . --port 3877

# 5. 可选：接入任意真实 OpenAI 兼容模型（OpenAI / OpenRouter / DeepSeek / 本地 vLLM）
OPENAI_API_KEY="sk-..." OPENAI_MODEL="gpt-4o-mini" npm run demo:live
```

在 Node.js `v24.12.0` 下实测 **51/51 项测试全部通过**；四个离线演示分别输出：

- `npm run demo:minimal`：`steps: 2`、`finalOutput: "The payments service is healthy (p50 latency 18 ms)."`（初学者 55 行直读循环）
- `npm run demo:coding`：`passed: true`、`steps: 4`、`spanCount: 9`、`totalCostUsd: 0.011625`
- `npm run demo:enterprise`：`firstStopReason: "interrupted_for_approval"`、`secondStopReason: "completed"`、`refundExecutions: 1`、`storedEvents: 17`、`agUiFrames: 17`、`finalCheckpointStatus: "completed"`
- `npm run demo:mcp-lab`：`discoveredVersion: "2026-07-28"`、`skippedSymlinks: ["outside-link.tmp"]`、`protectedRefused: true`、`firstStopReason: "interrupted_for_approval"`、`secondStopReason: "completed"`、`stagedFileExists: true`、`protectedFileIntact: true`、`replayReturnedStaged: true`、`storedEvents: 17`

### 可选：启动本地 PostgreSQL 17 持久执行参考库

如果你希望把第 8 章的本地 JSONL / 检查点文件迁移到关系型数据库体验事务级事件溯源与 `lease_epoch` 租约围栏，需先在当前 Shell 显式设置管理员与应用口令，再启动回环容器：

```bash
cd code-examples/infra
# 首次初始化全新空卷时生成并妥善保存口令：
export AGENT_PG_ADMIN_PASSWORD="$(openssl rand -base64 24)"
export AGENT_APP_PASSWORD="$(openssl rand -base64 24)"
docker compose up -d
docker compose wait postgres-migrate
docker compose exec postgres psql -U agent_app -d agent_runtime -c "\dt"
```

> 安全与旧卷升级说明：
> 1. `docker-compose.yml` 刻意将端口绑定为 `127.0.0.1:5432:5432`（仅限本机回环）并拒绝无口令启动；每次 `docker compose up` 会通过 `postgres-migrate` 幂等执行 `02-init-app-role.sh`，自动补齐 `rejected` 状态约束与跨会话 `(tenant_id, idempotency_key)` 幂等账本权限，创建非超级用户角色 `agent_app`（`NOSUPERUSER`），对只追加事件日志表 `agent_events` 严格仅授予 `SELECT / INSERT`（禁止改写历史），对需经历 `pending -> succeeded / failed_terminal` 状态迁移的 `idempotent_effects` 与 `agent_checkpoints` 授予 `SELECT / INSERT / UPDATE`。
> 2. **存量 PostgreSQL 幂等表升级与冲突处置**：若旧卷 `idempotent_effects`（旧主键 `(session_id, idempotency_key)`）中已存在跨会话同键重复行：`02-init-app-role.sh` 在切主键前会先做冲突预检——对于 `request_hash` 与 `result_payload` 完全一致的同义重复回执，脚本将其无损归档至 `idempotent_effects_migration_archive` 后保留最早规范行完成收敛；若检测到同键但摘要/回执不同的**分歧冲突行**，则立刻 Fail-Closed 中止并输出精准核查 SQL，要求人工核销后再重跑迁移，绝不静默丢弃业务回执。
> 3. **本地文件态 `FileCheckpointStore` 升级前置条件**：从旧版（`v1` / `v2.effect`）升级至 `v3.effect` + Lamport Bakery 锁时，**不支持新旧版本进程同时挂载并并发写入同一本地 `stateDir`**——必须先停机排空旧版 Worker（stop-the-world quiesce）再启动新版进程执行兼容迁移（新版若探测到存活旧版 `v2.effect.*.lock` 会主动 Fail-Closed 拒绝混跑）；多版本零停机滚动升级请使用本节 PostgreSQL 方案或 Temporal / Restate。
> 4. **复用已有数据卷做原地升级时**：遵循官方 `postgres` Docker 镜像行为，`POSTGRES_PASSWORD` **仅在数据卷为空的首次初始化时生效**。因此原地升级已有旧卷时，**切勿**重新随机生成 `AGENT_PG_ADMIN_PASSWORD`，而应填入该旧卷初始化时设定的原管理员口令（若原管理员用户名不是默认的 `agent`，同步指定 `AGENT_PG_ADMIN_USER`），`AGENT_APP_PASSWORD` 则可正常设置或轮换；否则 `postgres-migrate` 会因管理员认证失败返回退出码 `2`。

### 接入真实 LLM 供应商（注意原生协议边界）

`src/core/mock-provider.ts` 内置了零依赖的 `OpenAICompatibleProvider`，适合**教学验证与快速原型**对接 `/v1/chat/completions` 兼容端点（如 OpenAI、OpenRouter、vLLM、LiteLLM Proxy），并挂载真实的工作区工具供模型检视源码与测试文件。**但面向生产环境务必牢记第 12 章 §12.2 的硬教训**：跨厂商强转成统一 Chat Completions 会丢弃 Anthropic `thinking` 签名、Gemini `thoughtSignature`、显式 `cache_control` 断点与 OpenAI Responses API 推理项；生产接入请直接使用官方原生 SDK 或走**原生协议透传网关**（参考 [model-gateway.ts](../code-examples/src/gateway/model-gateway.ts)）：

```ts
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { OpenAICompatibleProvider } from "./src/core/mock-provider.js";
import { runAgentLoop } from "./src/core/agent-loop.js";
import { createWorkspaceTools } from "./src/tools/workspace-tools.js";

// 自包含初始化临时演示工作区（与 coding-agent-demo.ts 一致，开箱无 ENOENT）
const workspaceDir = mkdtempSync(path.join(os.tmpdir(), "agent-live-ws-"));
writeFileSync(
  path.join(workspaceDir, "math.mjs"),
  "export function discountPrice(price, pct) { return price + (price * pct) / 100; }\n"
);
writeFileSync(
  path.join(workspaceDir, "math.test.mjs"),
  "import assert from 'node:assert/strict';\nimport { discountPrice } from './math.mjs';\nassert.equal(discountPrice(100, 20), 80);\n"
);

const provider = new OpenAICompatibleProvider({
  apiKey: process.env.OPENAI_API_KEY!,
  baseUrl: process.env.OPENAI_BASE_URL, // 可选，默认 https://api.openai.com/v1
});

const result = await runAgentLoop(
  [{ role: "user", content: "Inspect math.mjs and math.test.mjs, then summarize the bug." }],
  {
    model: process.env.OPENAI_MODEL ?? "gpt-4o-mini",
    systemPrompt: "Be concise and verify every claim against tool outputs.",
    provider,
    tools: createWorkspaceTools(workspaceDir),
    workspaceRoot: workspaceDir,
  }
);

console.log(result.stopReason, result.finalOutput);
```

> **关于 `temperature` 与推理模型的说明**：上例刻意不传 `temperature`。`OpenAICompatibleProvider`（见 `src/core/mock-provider.ts`, lines 83-91）默认**省略 `temperature`**，仅在显式指定 `request.temperature` 时才写入请求体——因为 `gpt-5` 等推理模型会直接拒绝 `temperature: 0`。同时 `tools: createWorkspaceTools(workspaceDir)` 会干净挂载受 `realpath` / `lstat` 约束的真实工作区工具（`read_file`、`edit_file`、`grep_files`）。

---

## A.4 从参考骨架走向生产环境的五个替换点

本参考工程刻意保持轻薄，便于读者看清每一层职责；真正部署到多租户生产环境时，通常需要沿着相同接口替换五个基础设施实现（工程经验）：

| 层次 | 本书参考实现 | 生产环境典型替换 |
|---|---|---|
| **执行沙箱**（第 6 / 12 章） | `LocalRestrictedSandbox`（本机进程白名单封装） | Firecracker MicroVM（E2B）、gVisor（Modal）或 K8s `Agent Sandbox` / Daytona 预热池 |
| **模型流量与成本网关**（第 12 章） | `NativeModelGateway` + `StickyAffinityRouter` | 1 档直连 → 2 档单机 `New API` / `Bifrost`（或锁版本、关闭订阅轮换与跨协议转换的可选 `yetone/magpie`）→ 3 档 LiteLLM / Bifrost / Agent Router / agentgateway 集群 |
| **事件与检查点存储**（第 8 章） | `JsonlEventStore` + `FileCheckpointStore` | PostgreSQL + DBOS、Temporal 集群或 Restate Virtual Objects |
| **混合检索索引**（第 5 章） | 内存版 `hybridSearchRRF` | PostgreSQL `pgvector` + BM25（ParadeDB）、Elasticsearch 或专用时序记忆服务（Zep / Graphiti） |
| **遥测后端**（第 11 章） | 内存版 `GenAiTelemetryCollector` | 标准 OpenTelemetry SDK OTLP 导出至 Langfuse、Arize Phoenix、Datadog 或 Honeycomb |
