# 配套 TypeScript 参考实现（Agent Harness v2.3.0）

本目录是《AI Agent 工程（第 2 版 / 2026）》的渐进式配套工程。全套代码**零第三方运行时依赖**（仅依赖 Node.js `>=22` 标准库与开发期 TypeScript 类型检查），包含 13 个测试文件、共 **85 项自动化测试**、一套可复用于自有 Harness 的 **12 项 Fail-Closed 合规测试套件**（`npm run test:conformance`）、一套 **20 题 × 5 次对照基准**（`npm run eval:offline`）、**4 个独立可运行失败案例**（[`cases/`](cases/README.md)）、**5 套离线端到端演示**（含 44 行核心入门循环与第 14 章多端交互竞态演示）、1 个一键接入真实模型的 `demo:live` 脚本、1 套开箱即用的本地优先 Markdown 助理模板，以及可选的 PostgreSQL 17 持久执行建表脚本。

## 快速开始

```bash
cd code-examples
npm install
npm run typecheck         # 严格 TypeScript 类型检查（strict + noUncheckedIndexedAccess）
npm test                  # 编译并运行全部 85 项自动化测试
npm run test:conformance  # 运行 12 项 Fail-Closed Harness 生产合规评分卡（12/12 PASS）
npm run eval:offline      # 运行 20 题 × 5 次对照基准（GuardedHarness 100% vs NaiveLoop 20%）
npm run demo:minimal      # 运行第 2 章 44 行核心零抽象最小入门 Agent 循环（完整脚本 107 行）
npm run demo:interaction  # 运行第 14 章多端审批竞态、浏览器共驾 epoch、SecretRef 与 Canvas 冲突演示
npm run demo:coding       # 运行第 15 章 Coding Agent（EventStore + PolicyHook + 3-trial Eval）
npm run demo:enterprise   # 运行第 16 章企业级退款 HITL 磁盘重载 + 跨实例幂等演示
npm run demo:mcp-lab      # 运行零 Mock 本地真实 HTTP MCP 服务端重启 + 安全暂存区审批实验
npm run mcp:server        # 启动本机 127.0.0.1:3877 HTTP MCP 服务端（默认只读；支持 --workspace / --port）

# 可选：连接真实 OpenAI 兼容接口体验只读工具闭环与成本核算
OPENAI_API_KEY="sk-..." npm run demo:live
# 若使用自定义模型，请同步传入对应费率避免按默认 gpt-4o-mini 参考价估算：
# OPENAI_API_KEY="sk-..." OPENAI_MODEL="deepseek-chat" \
#   OPENAI_INPUT_USD_PER_M=0.27 OPENAI_OUTPUT_USD_PER_M=1.10 OPENAI_CACHE_READ_MULT=0.1 \
#   npm run demo:live
```

### 实测演示输出（Node.js v24.12.0，85/85 测试通过）

- `npm run demo:minimal`：`steps: 2`、`finalOutput: "The payments service is healthy (p50 latency 18 ms)."`
- `npm run demo:interaction`：`mobileApprovalAccepted: true`、`desktopStaleApprovalReason: "already_answered"`、`irreversibleAlwaysBlocked: true`、`staleEpochAgentClickBlocked: true`、`secretLeakedInEvents: false`、`canvasConflictDetected: true`、`finalApprovalStatus: "executed"`

- `npm run demo:coding`：

```json
{
  "passed": true,
  "steps": 4,
  "spanCount": 9,
  "totalCostUsd": 0.011625,
  "persistedEvents": 26,
  "evalPassPower3": 1,
  "finalOutput": "Fixed discountPrice in math.mjs (changed + to -) and verified ALL_TESTS_PASSED."
}
```

- `npm run demo:enterprise`：

```json
{
  "firstStopReason": "interrupted_for_approval",
  "secondStopReason": "completed",
  "refundExecutions": 1,
  "storedEvents": 24,
  "agUiFrames": 17,
  "finalCheckpointStatus": "completed"
}
```

- `npm run demo:mcp-lab`（端口为系统动态分配的本地回环端口）：

```json
{
  "discoveredVersion": "2026-07-28",
  "skippedSymlinks": ["outside-link.tmp"],
  "protectedRefused": true,
  "firstStopReason": "interrupted_for_approval",
  "secondStopReason": "completed",
  "stagedFileExists": true,
  "originalStaleRemoved": true,
  "protectedFileIntact": true,
  "replayReturnedStaged": true,
  "storedEvents": 24
}
```

## 章节与源码映射

| 章节 | 对应源码模块 | 验证内容 |
|---|---|---|
| 第 1–2 章 | `src/core/types.ts`, `src/core/events.ts`, `src/core/hooks.ts`, `src/core/steering-queue.ts`, `src/core/agent-loop.ts`, `src/core/mock-provider.ts`, `src/examples/minimal-50-line-loop.ts` | 44 行核心入门循环、生产主循环、事件流（含 `model_call_started` / `model_call_failed` / `tool_call_requested`）、Hook 组合（含 `onTurnEnd` Stop Hook）、双队列运行中引导与 Layer-1.5 错误分级、批前预鉴权、批中 `AbortSignal` 先结算用量再配对、异常 `finishReason` 与空 `tool_calls` 拦截、死循环配对熔断、OpenAI 兼容 HTTP Provider（支持 `reasoning_content` 透传） |
| 第 3 章 | `src/context/context-manager.ts`, `src/context/compactor.ts` | KV Cache 稳定前缀校验、保守 CJK Token 估算、两级上下文压缩（保留工具配对、污点元数据与多轮结构化交接合并） |
| 第 4 章 | `src/tools/registry.ts`, `src/tools/ptc-runner.ts`, `src/tools/workspace-tools.ts`, `src/tools/task-quota-guard.ts`, `src/skills/skill-loader.ts` | ACI 防错参数校验、延迟工具发现（`tool_search` + `tool_invoke` 目标策略鉴权）、`ProgrammaticToolBridge`（`allowedCallers` + 宿主机 Hook/审计 + 旁路上下文）、`realpath` 防逃逸工作区工具、任务级共享配额守卫（零 `await` 同步预占、软拒绝与未知结果对账）、`SKILL.md` / `AGENTS.md` |
| 第 5 章 | `src/memory/memory-store.ts`, `src/memory/hybrid-search.ts` | 文件系统优先记忆、并发写入序列化、防投毒写门禁、时效窗口、单次文档级 ACL 预过滤与 BM25 IDF 隔离、参数与唯一 ID 校验、BM25（剔除零分项）+ 向量余弦 + RRF 混合检索 |
| 第 6 章 | `src/sandbox/sandbox-runner.ts` | `SandboxProvider` 隔离抽象、白名单命令、`realpath` cwd 校验、脱敏环境变量（默认省略 `HOME`）、进程组超时/取消 `SIGKILL` 与输出截断 |
| 第 7 章 | `src/multi-agent/subagent-runner.ts`, `src/multi-agent/worktree-coordinator.ts` | 上下文隔离只读 Subagent 并发派发与错误隔离、真实 `git worktree` 创建、锚定 `baseSha`（含已提交改动与未跟踪新文件）Diff 与两步清理 |
| 第 8 章 | `src/runtime/file-lock.ts`, `src/runtime/event-store.ts`, `src/runtime/durable-runner.ts`, `src/runtime/immutable-callback.ts` | POSIX Lamport Bakery 跨进程锁（唯一 UUID 票据零 `unlink` 竞态 + PID 存活校验）、追加写 JSONL 事件溯源（严格单调递增序号）、原子检查点（`temp + fsync + rename`，损坏文件 Fail-Closed）、单射编码 `(tenantId, key)` 跨会话幂等账本（兼容旧 `v2.effect` 迁移 + Fail-Closed `reconcile` + `A→B→A` 修订漂移决策），以及写一次不可变回调（严格 RFC 8259 JSON 校验、并发单胜者与推拉同源摘要） |
| 第 9 章 | `src/security/policy-engine.ts`, `src/security/tool-pinning.ts` | Fail-Closed 最小代理权策略引擎、单调 Lethal Trifecta 外发阻断、参数摘要/时效/状态哈希绑定单次消费 `ApprovalGrant`、MCP 工具 SHA-256 指纹固定防 Rug Pull |
| 第 10 章 | `src/eval/graders.ts`, `src/eval/eval-runner.ts`, `src/eval/benchmark-suite.ts` | 确定性外部状态断言 `stateAssertionGrader`、覆盖 `tool_call_requested` 的轨迹策略评测器、`grader_error` 异常隔离、防浮点溢出 `pass@k`/`pass^k`，以及 20 题 × 5 次对照基准 |
| 第 11 章 | `src/observability/telemetry.ts`, `src/observability/cost-tracker.ts` | OpenTelemetry GenAI (`gen_ai.*`) 追踪采集、Anthropic 用量归一化与 5m/1h 拆分一致性校验、整数皮美元（`BigInt`）防漂移成本账本、非法/缺失用量 Fail-Closed 与轮后预算熔断 |
| 第 12 章 | `src/gateway/model-gateway.ts`, `src/gateway/bounded-request-body.ts` | 零依赖 `node:http` 原生透传模型网关：`StickyAffinityRouter`（HRW 缓存亲和 + 租约 TTL + 严格 ZDR 过滤）、`PRE_COMMIT`/`COMMITTED` SSE 提交点状态机、按实际传输字节限流（本地 413 零上游调用、上游 413 禁止切换重放）、空流/缺用量 `"missing"` 账本标记、客户端断开上游 `Abort` 透传 |
| 第 13 章 | `src/protocols/mcp-stateless-http.ts`, `src/protocols/mcp-http-server.ts`, `src/protocols/ag-ui-stream.ts` | MCP `2026-07-28` 无状态 Streamable HTTP Handler（`Mcp-Method`/`Mcp-Name` Base64 UTF-8 与 `-32020`/`-32022`）、零 Mock 回环 `node:http` MCP 服务端（防 DNS 重绑定 + 1 MiB 体积上限）与 `fetch` 客户端、AG-UI 1.0 SSE 事件适配器与 `${seq}:${frameIndex}` 帧级重放缓冲 |
| 第 14 章 | `src/interaction/{contracts,interaction-controller,resource-control,ui-intent,attention-and-artifact,ui-projection}.ts`, `src/examples/interaction-agent-demo.ts` | 五大交互对象模型（IOM）、幂等命令队列、原子单胜者审批四态生命周期（含 `delivery_failed` 分支）与执行前 `createInteractionExecutionHook`、独立 `SecretRef` 旁路、`SharedResourceControl` 共驾 `epoch`/`draining`、`UiIntentPort` 无头 Fail-Closed、注意力收件箱、版本化 Canvas 防 ABA 冲突检测与 §14.6 四级可见性/审批卡/交付证据卡/收件箱徽章纯函数投影（`H01`–`H26` 共 26 项不变量验证） |
| 第 15 章 | `src/examples/coding-agent-demo.ts` | Coding Agent 离线闭环演示：串联 `JsonlEventStore` + `PolicyHook` + `runEvalSuite`（3 次 `pass^3 = 1`）+ 循环外独立终态验证 |
| 第 16 章 | `src/examples/enterprise-agent-demo.ts`, `src/examples/local-hygiene-mcp-demo.ts`, `src/examples/mcp-server-cli.ts` | 企业退款 HITL + 跨实例幂等演示；零 Mock 本地工作区安全体检与 `_to-clean/` 暂存区审批（真实 HTTP 服务端重启 + 工具指纹复核 + 幂等重放）及独立 CLI 服务端 |
| 合规与案例 | `src/conformance/harness-conformance.ts`, `cases/*` | 12 项可复用 Fail-Closed 合规不变量测试套件（`INV-01`..`INV-12`）与 4 个独立可复现失败案例目录 |
| 附录 A | `src/examples/live-agent-demo.ts` | 一键连接真实 OpenAI 兼容模型（`OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL` + 自定义费率环境变量）的只读章节检索闭环、`PolicyEngine` 门禁与 `SessionCostTracker` 实时核算 |
| 模板与基础设施 | `templates/local-first-assistant/`, `infra/docker-compose.yml`, `infra/schema.sql`, `infra/02-init-app-role.sh` | 0 代码本地优先 Markdown 个人工程助理模板（`AGENTS.md` / `@AGENTS.md` / `🔒` 隐私分层）；可选 PostgreSQL 17 持久执行、非超级用户运行时角色 `agent_app` 与 `lease_epoch` 租约围栏参考建表 |

## 边界声明（Scope Boundaries）

本目录定位为**零依赖本地教学与参考 Harness**：

- 全部 85 项测试、12 项合规套件、20 题离线对照基准与 5 套离线 Demo 默认使用确定性的 `ScriptedModelProvider` 保证离线 100% 可复现；文件系统、子进程、`git worktree`、磁盘 JSONL 事件日志（跨进程文件锁）、原子检查点、跨会话幂等账本、**真实 OS 子进程重启**、**真实 `node:http` 原生透传模型网关**以及 **`127.0.0.1` TCP/HTTP MCP 通信**均为真实本机系统调用；如需直连线上大模型，可运行 `OPENAI_API_KEY="sk-..." npm run demo:live` 或 `OPENAI_API_KEY="sk-..." npm run eval:live`。
- `LocalRestrictedSandbox` 仅为受信任仓库下的本机受限子进程封装，**并非操作系统/多租户安全隔离边界**；`ProgrammaticToolBridge` 为进程内桥接抽象。
- 面向多租户生产上线时，须沿相同接口替换为：**真实 LLM API**（可从内置 `OpenAICompatibleProvider` 或官方 SDK 起步）、**硬件/用户态内核沙箱**（Firecracker / E2B / gVisor）、**分布式持久执行后端**（PostgreSQL + DBOS / Temporal / Restate），以及**官方 MCP 与 OpenTelemetry SDK**。

## 许可协议

本目录（`code-examples/`）全部代码采用 **MIT 许可协议**发布，详见 [LICENSE](LICENSE)。书籍正文与图表许可协议见仓库根目录 `../LICENSE`（CC BY-NC-SA 4.0）。
