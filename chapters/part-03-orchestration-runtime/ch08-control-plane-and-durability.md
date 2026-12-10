# 第 8 章 Control Plane、事件溯源与持久执行

周五下午五点，企业级售后退款 Agent 接到一笔 180 美元的破损赔付工单。它老老实实查完订单、通过财务规则校验、调通支付网关打出了退款，正准备给客户发一封确认邮件时，所在 Kubernetes Pod 触发内存上限被 OOMKill 杀掉。三十秒后，消息队列把同一条未确认消费的工单重新投递到新启动的 Pod——新进程对刚才发生的一切毫无记忆，从头把对话重跑了一遍：不仅把之前十几轮上下文重新烧了一遍 Token，还向支付网关又发了一次 180 美元的退款请求。周一早上，财务拿着重复打款对账单直接推开了研发办公室的门。

这起事故里，大模型没有产生幻觉，提示词也没有写错。出错的是架构假设：**把一个必须跨越故障、超时和人工审批的长程分布式事务，硬塞进了一个易逝的内存 `while` 循环里。** 单次循环（Harness）只负责跑完内存里的一轮推理与工具调用；当 Agent 需要跨几小时甚至几天执行、扛住宿主机重启并保证资金与数据操作绝不重放时，你真正需要的是**控制面（Control Plane）与持久执行（Durable Execution）**。

---

## 8.1 为什么长程 Agent 本质上是分布式系统

本地写原型时，你把 `runAgentLoop` 跑在终端里，十秒钟返回结果，一切看起来像普通函数调用。可只要放进真实生产环境、把步数拉长、接上真实业务 API，三条冷酷的分布式系统物理定律会立刻找上门。

### 第一定律：乘性失败率（Multiplicative Failure Rate）

单看每一步的可靠性，95% 似乎挺体面——包括模型偶发的限流超时、JSON 参数格式轻微漂移、下游数据库抖动和第三方 API 502。但长程 Agent 是一条串联电路，任何一步断开，整个无保护循环就前功尽弃。

假设每一步独立成功的概率为 $p = 0.95$，连续跑 $n$ 步全部一次过关的概率服从指数衰减：

$$P(\text{连续 } n \text{ 步全成功}) = p^n$$

把具体数字代进去，反直觉的现实立刻显现：

- 连续 **6 步**：$0.95^6 \approx 0.7351$（成功率已跌至约 **73.5%**，平均每 4 次任务就有 1 次半路折戟）
- 连续 **12 步**：$0.95^{12} \approx 0.5404$（接近抛硬币）
- 连续 **20 步**：$0.95^{20} \approx 0.3585$（近三分之二的任务会在半途失败）

学术界在评估真实业务多轮工具交互时同样撞上了这堵墙。τ-bench 专门提出 `pass^k` 指标（连续 $k$ 次执行全部成功的概率），用同一套乘法规律量化多轮任务一致性的指数级衰减 [1]；Anthropic 的 Agent 评测方法论也反复强调，必须用 `pass@k` 与 `pass^k` 共同刻画 Agent 行为的固有随机性 [2]。没有**步骤级检查点与定向恢复**，把任务从 3 步拉长到 15 步，本质上是在制造一台故障放大器。

### 第二定律：崩溃重跑击穿 Token 预算与缓存

在传统 Web 服务里，一次 HTTP 请求失败重跑的代价往往是几毫秒 CPU。但在长程 Agent 里，第 15 步崩溃后如果因为没做状态持久化而从第 1 步重来，前面 14 步累计的数万 Token 推理轨迹、工具查询结果与多轮思考全都要重新花钱买一遍。

更隐蔽的损失发生在 KV Cache 上。Manus 团队在其生产复盘中指出，保持仅追加历史与高 KV Cache 命中率是长程 Agent 压低延迟和成本的命脉 [3]。以 Anthropic 官方 Prompt Caching 计费规则为例：缓存命中读取（Cache Read）仅需基准输入价的 **0.1×**，而 5 分钟 TTL 的缓存写入需要 **1.25×**、1 小时 TTL 写入需要 **2×** [4]。如果一次人工审批让会话休眠了几小时，恢复时跨过缓存有效期原本就需要重新预热前缀；若此时还因为缺少持久化检查点而重跑前面所有步骤，你付出的就是“全量重算 + 全量重建缓存”的双重惩罚。

### 第三定律：非幂等副作用在重试时变成灾难

重试只对**纯计算**或**只读查询**安全。查询一次订单状态（`lookup_order`）跑三遍无伤大雅，但调用支付退款（`issue_refund`）、发送客户邮件（`send_email`）、创建云主机或变更生产库表，一旦落子便不可逆转。

在分布式系统工程里有一句铁律：**没有幂等键（Idempotency Key）与持久化结果账本的重试，不是高可用，而是自动化事故制造机。**

---

## 8.2 Harness 与 Control Plane 的职责解耦

既然单次循环扛不住长程故障，解法不是把 `agent-loop.ts` 改写成几千行充斥着数据库连接和 MQ 消费者的怪物，而是做一次干脆的**关注点分离**。

打个比方：**Agent Harness 是飞机的发动机**，专注把单次会话内的推理、上下文组装、工具执行和 Hook 拦截高效、确定地转起来；**Control Plane 是机场塔台加黑匣子**，负责调度成千上万个并发会话的起降、把每一步事件写进持久日志、在人工审批时冻结并释放计算进程、等审批信号回来再从任意健康节点无缝续飞，同时把实时进度推送给多个前端界面。

| 职责维度 | Agent Harness（执行内核，第 1–4 章） | Control Plane（生产级控制面，本章） |
|---|---|---|
| 生命周期 | 单次运行（Run）或单段无中断执行窗口，随时可被安全销毁 | 跨小时、跨天甚至跨周的完整会话与业务事务生命周期 |
| 状态存放 | 内存中的当前 `messages`、临时步数与本次调用签名 | 持久化追加写事件日志、检查点快照、幂等副作用账本 |
| 故障处理 | 捕获单次工具异常转为模型可读错误信息、触发死循环熔断 | 宿主进程崩溃后从最近检查点自动拉起或重放，避免重烧 Token |
| 人工介入（HITL） | `preToolUse` Hook 返回 `ask_human`，优雅退出主循环 | 落盘挂起状态、释放 Worker 算力、路由审批卡片并接收回调信号 |
| 协议与前端流 | 向进程内 `EventBus` 发射结构化 `AgentEvent` | 通过 AG-UI（SSE/WebSocket）[5] 推送多端增量状态，对接无状态 MCP 异步任务 [12] |
| 水平扩展方式 | 无状态 Worker 池，按 CPU/并发请求随时扩缩容 | 统一调度层 + 持久化状态存储 + 会话级并发锁 |

这张分工图也解释了为什么 2026 年的开放协议标准不约而同地走向**无状态化与流式事件解耦**：MCP `2026-07-28` 规范移除了强绑定单机的有状态会话握手，推进无状态 Streamable HTTP 并新增异步任务扩展（`io.modelcontextprotocol/tasks`）[12]；前端交互层的 **AG-UI 协议** 把 Agent 执行过程标准化为可重连的增量事件流 [5]。只有当 Harness Worker 本身完全无状态、随时可以被杀掉并由另一台机器接手时，整套控制面才能真正弹性运转。

```mermaid
flowchart TD
    Client["用户前端 / 审批台 (AG-UI SSE/WS)"] <--> Gateway["Control Plane Gateway (调度与审批信号路由)"]
    Gateway <--> Worker["无状态 Harness Worker 池 (runAgentLoop)"]
    Worker -- "发射 AgentEvent" --> EventStore["Append-Only Event Store (事件溯源日志)"]
    Gateway <--> CPStore["Checkpoint & Idempotency Store (检查点与幂等账本)"]
    Worker -- "检查/写入幂等键" --> CPStore
    Worker -- "无状态 MCP Streamable HTTP / Async Tasks" --> Tools["外部业务系统与长耗时工具"]
    EventStore -- "增量流订阅" --> Client
```

---

## 8.3 事件溯源与幂等副作用日志：用真实代码看穿持久执行内核

很多工程师一听到“持久执行（Durable Execution）”“确定性重放（Deterministic Replay）”就觉得深不可测。其实拨开各种商业引擎的外壳，底层真正起决定作用的就两张账本：

1. **追加写事件日志（Append-Only Event Log）**：记录“这个会话每一步究竟发生了什么”，只追加不覆盖，成为审计、实时推送和故障复盘的单一事实源。
2. **检查点与幂等副作用账本（Checkpoint + Idempotent Effect Journal）**：在关键边界（尤其是人工审批挂起前和不可逆外部写操作前后）把已确认状态落盘，确保重放时**已经发生过的副作用直接读账本返回，绝不执行第二次**。

### 机制一：追加写事件溯源（`JsonlEventStore`）

回忆第 2 章我们在 `code-examples/src/core/events.ts` 里定义的统一事件流：`run_started`、`step_started`、`model_responded`、`tool_call_started`、`tool_call_blocked`、`tool_call_completed`、`context_compacted`、`run_finished`。Harness 只管把事件丢进 `EventBus`，完全不关心下游是谁。

控制面只需订阅同一个 `EventBus`，把每条事件按严格递增序号追加写进持久化日志。下面看 `code-examples/src/runtime/event-store.ts` 的真实代码：

```ts
// 来源: code-examples/src/runtime/event-store.ts
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { AgentEvent } from "../core/events.js";

export interface StoredEnvelope {
  readonly seq: number;
  readonly event: AgentEvent;
}

export class JsonlEventStore {
  private readonly baseDir: string;
  private readonly seqMap = new Map<string, number>();

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
  }

  private fileFor(sessionId: string): string {
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return path.join(this.baseDir, `${safe}.events.jsonl`);
  }

  async append(event: AgentEvent): Promise<StoredEnvelope> {
    await mkdir(this.baseDir, { recursive: true });
    const nextSeq = (this.seqMap.get(event.sessionId) ?? 0) + 1;
    this.seqMap.set(event.sessionId, nextSeq);
    const envelope: StoredEnvelope = { seq: nextSeq, event };
    await appendFile(this.fileFor(event.sessionId), JSON.stringify(envelope) + "\n", "utf8");
    return envelope;
  }

  async readAll(sessionId: string): Promise<StoredEnvelope[]> {
    try {
      const raw = await readFile(this.fileFor(sessionId), "utf8");
      return raw
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as StoredEnvelope);
    } catch {
      return [];
    }
  }
}
```

事件溯源带来三个立竿见影的工程收益：

- **前端断线重连零丢失**：浏览器刷新或移动端切后台重连时，带着本地最后收到的 `seq` 问控制面拉取增量事件即可补齐整条对话与工具进度，直接喂给 AG-UI 流适配器 [5]（参见第 14 章 `code-examples/src/examples/enterprise-agent-demo.ts` 中 `EventBus` 同时驱动 `JsonlEventStore` 与 `translateToAgUiEvent` 的完整联动）。
- **事后复盘与离线评测无缝衔接**：线上任何一条离奇的失败会话，都能把 `.events.jsonl` 整份导出来，在本地用 `ScriptedModelProvider` 精准重放排查，不必靠猜。
- **架构演进边界需诚实说明（架构推断）**：`JsonlEventStore` 用进程内 `seqMap` 加本地文件最清晰地演示了事件溯源契约；真正部署到多副本集群时，必须把它替换为支持原子自增序号或乐观锁的共享存储（例如 PostgreSQL `events(session_id, seq)` 唯一索引表、Kafka/NATS 日志流，或后文持久引擎自带的 History Store），同时在写入前校验 `sessionId` 级独占租约，防止双活 Worker 交错写入把事件顺序写乱。

---

### 机制二：检查点挂起与幂等键防重放（`durable-runner.ts`）

解决“重启不丢历史”还只走了一半，真正拦住开头那起“180 美元退两次”事故的，是**检查点快照与幂等副作用执行器**。下面直接看 `code-examples/src/runtime/durable-runner.ts` 的完整核心实现：

```ts
// 来源: code-examples/src/runtime/durable-runner.ts
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Message, ToolCall, ToolResult } from "../core/types.js";

export interface SessionCheckpoint {
  readonly sessionId: string;
  readonly status: "running" | "waiting_human_approval" | "completed" | "rejected";
  readonly messages: readonly Message[];
  readonly pendingToolCall?: ToolCall;
  readonly pendingReason?: string;
  readonly completedEffects: Record<string, ToolResult>;
  readonly updatedAt: string;
}

export class FileCheckpointStore {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = path.resolve(dir);
  }

  private pathFor(sessionId: string): string {
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return path.join(this.dir, `${safe}.checkpoint.json`);
  }

  async save(cp: SessionCheckpoint): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.pathFor(cp.sessionId), JSON.stringify(cp, null, 2), "utf8");
  }

  async load(sessionId: string): Promise<SessionCheckpoint | null> {
    try {
      const raw = await readFile(this.pathFor(sessionId), "utf8");
      return JSON.parse(raw) as SessionCheckpoint;
    } catch {
      return null;
    }
  }
}

/**
 * Executes a side-effecting operation at-most-once per idempotencyKey.
 * If a previous attempt already recorded its outcome in the checkpoint journal,
 * replay returns the cached result without re-executing the external API call.
 */
export async function executeIdempotentEffect(
  store: FileCheckpointStore,
  checkpoint: SessionCheckpoint,
  idempotencyKey: string,
  effectFn: () => Promise<ToolResult>
): Promise<{ readonly result: ToolResult; readonly replayed: boolean; readonly checkpoint: SessionCheckpoint }> {
  const cached = checkpoint.completedEffects[idempotencyKey];
  if (cached) {
    return { result: cached, replayed: true, checkpoint };
  }

  const freshResult = await effectFn();
  const updated: SessionCheckpoint = {
    ...checkpoint,
    completedEffects: {
      ...checkpoint.completedEffects,
      [idempotencyKey]: freshResult,
    },
    updatedAt: new Date().toISOString(),
  };
  await store.save(updated);
  return { result: freshResult, replayed: false, checkpoint: updated };
}
```

盯紧这段代码如何把两个最棘手的生产难题一次解掉：

1. **零资源占用的跨进程 HITL 审批**：在 `code-examples/src/core/agent-loop.ts` 中，当策略 Hook 识别到不可逆工具（如 `issue_refund`）并返回 `ask_human` 时，主循环会立刻发出 `tool_call_blocked` 事件并以 `interrupted_for_approval` 干净终止。Control Plane 把 `status: "waiting_human_approval"`、完整 `messages` 与待审批的 `pendingToolCall` 写进 `SessionCheckpoint` 后，**当前 Worker 进程就可以彻底释放内存甚至原地缩容关机**。哪怕审批主管第二天早上才在飞书或后台点下“同意”，新拉起的 Worker 调用 `checkpointStore.load(sessionId)` 即可无损续接。
2. **业务幂等键守住资金红线**：在 `executeIdempotentEffect` 里，每次执行不可逆工具前先按业务语义构造确定性的 `idempotencyKey`（例如第 14 章 `code-examples/src/examples/enterprise-agent-demo.ts` 中使用的 `refund:${orderId}:${amountUsd}`，而不是每次随机生成的 UUID）。只要 `checkpoint.completedEffects` 里已经存过结果，重放时立刻返回 `{ result: cached, replayed: true }`，外部退款接口根本不会被触发第二次——这在 `code-examples/tests/sandbox-multiagent-runtime.test.ts` 与 `enterprise-agent-demo.ts` 中都通过了自动化断言验证（连续调用两次退款，真实 `refundExecutions` 严格为 `1`）。

下面节选 `code-examples/src/examples/enterprise-agent-demo.ts` 中的真实工具包装与断点续接片段，直观展示 `EventBus`、`FileCheckpointStore` 与 `executeIdempotentEffect` 如何咬合成完整闭环（第 14 章将端到端运行整个场景）：

```ts
// 来源: code-examples/src/examples/enterprise-agent-demo.ts
const issueRefundTool: RegisteredTool = {
  definition: {
    name: "issue_refund",
    description: "Issue an irreversible payment refund to customer.",
    parameters: {
      type: "object",
      properties: {
        orderId: { type: "string", description: "Order identifier" },
        amountUsd: { type: "number", description: "Refund amount in USD" },
      },
      required: ["orderId", "amountUsd"],
    },
    sideEffect: "irreversible",
  },
  async execute(args) {
    const key = `refund:${String(args.orderId)}:${String(args.amountUsd)}`;
    const execOut = await executeIdempotentEffect(checkpointStore, checkpoint, key, async () => {
      refundExecutions++;
      return { output: `Refunded $${args.amountUsd} for ${args.orderId} (tx=TX-8821)` };
    });
    checkpoint = execOut.checkpoint;
    return execOut.result;
  },
};
```

当第一阶段主循环触发 `interrupted_for_approval` 退出后，控制面将挂起快照落盘；审批通过后，新进程加载检查点并恢复执行（即便模拟重复投递触发两次 `issueRefundTool.execute`，真实退款回调依然只执行一次）：

```ts
// 来源: code-examples/src/examples/enterprise-agent-demo.ts
const loaded = await checkpointStore.load(sessionId);
if (!loaded?.pendingToolCall) throw new Error("Checkpoint missing pendingToolCall");

// Re-run approved tool once (and verify a simulated duplicate call replays idempotently)
const approvedResult = await issueRefundTool.execute(loaded.pendingToolCall.arguments, {
  sessionId,
  step: 3,
});
await issueRefundTool.execute(loaded.pendingToolCall.arguments, { sessionId, step: 3 });
```

```mermaid
stateDiagram-v2
    [*] --> Running: 启动会话
    Running --> WaitingHumanApproval: preToolUse 返回 ask_human，落盘释放进程
    Running --> Crashed: 进程 OOM / 网络中断
    Crashed --> ReplayingFromCheckpoint: 新 Worker 加载 Checkpoint
    ReplayingFromCheckpoint --> Running: 命中幂等账本跳过已执行副作用
    WaitingHumanApproval --> ResumingApproved: 收到审批通过信号
    WaitingHumanApproval --> Rejected: 收到审批拒绝或超时
    ResumingApproved --> Running: 执行已批工具并记入 completedEffects
    Running --> Completed: 正常产出最终回复
    Completed --> [*]
    Rejected --> [*]
```

不过，老练的分布式系统工程师看到第 68–77 行一定会追问一个尖锐问题：**如果 `effectFn()` 刚刚把钱退给了支付网关，还没来得及执行第 77 行 `await store.save(updated)`，机器就在这 5 毫秒之间断电了怎么办？**

问得好——这正是经典的 **Dual-Write（双写）崩溃窗口**。靠本地账本自己永远无法 100% 消灭这 5 毫秒的不确定性，所以生产级资金与发信工具必须遵守一条双保险规矩（**工程经验**）：**控制面本地记幂等账本，同时把同一个业务 `idempotencyKey` 原封不动透传给下游支付/邮件/工单 API 的 `Idempotency-Key` 请求头。** 这样即便在双写窗口内宕机，重启后重试到达下游网关时，下游依然凭同一个键返回上次成功的交易回执，做到真正的端到端最多一次（At-Most-Once）语义。

---

## 8.4 2026 持久执行引擎全景与选型矩阵

理解了事件溯源与幂等账本的原理，你就看穿了 2026 年主流持久执行引擎各自在解决什么问题——它们不是玄学，只是把上面这套“日志 + 账本 + 崩溃拉起 + 定时休眠”做成了不同运维重量的工业级基础设施。

### 1. LangGraph Checkpointers：图级状态快照，但不管“拉起死进程”

LangGraph 通过 Checkpointer（如 PostgresSaver）在每个状态图节点执行完毕后自动落盘快照，并用 `interrupt()` 原语把人工审批挂起写得极其优雅 [6]。但很多团队上线后才踩到一个经典认知坑：**LangGraph Checkpointer 默认只是一个状态持久化层，而不是分布式进程调度器。**

如果运行 LangGraph 的 Python/Node 宿主进程在执行某个耗时工具节点时突然 OOM 崩掉，数据库里确实躺着上一个节点的快照，但 Checkpointer 自己**不会主动把挂掉的进程拉起来、也不会自动调度另一台机器接着跑完剩下的边**——你还得自己配外部任务队列、心跳检测与死信重投。这正是 Temporal 与 LangGraph 官方联手推出集成插件的直接动因 [8]。

### 2. Temporal：事件溯源与确定性重放的工业级标杆

Temporal（`temporalio/temporal` 及 `temporalio/sdk-typescript` 等多语言 SDK）是目前企业级持久执行事实上的重型标杆 [7]。它把代码严格拆成两层：

- **Workflow（编排逻辑）**：必须完全**确定性**——崩溃后新 Worker 通过拉取服务端持久化的事件历史（Event History）从头重放（Deterministic Replay），瞬间把内存变量和调用栈恢复到断点，跳过已经记录结果的步骤。
- **Activity（外部交互与副作用）**：所有大模型 API 调用、工具执行、数据库写入都放进 Activity，享有独立的超时配置、心跳上报与指数退避自动重试。

更重要的是，Temporal 官方文档（2026 年 11 月持续更新）已提供独立的 `temporalio-langgraph` 插件 [8]，同时支持 LangGraph 的 Graph API（`StateGraph`）与 Functional API（`@entrypoint` / `@task`），允许逐个节点声明 `"execute_in": "activity"` 并配置超时与重试策略 [8]。这意味着你可以用 LangGraph 写清晰的业务图编排，把跨进程崩溃恢复、长周期等待和自动重试交给 Temporal 兜底。

代价也很直白：你需要运维或采购 Temporal 集群/云服务，而且团队必须严守 Workflow 确定性纪律（绝不能在 Workflow 函数里直接调 `Date.now()`、`Math.random()` 或裸发 HTTP 请求，否则重放必报非确定性错误）。

### 3. Restate：单二进制 Rust 引擎 + Virtual Objects

如果你认可 Temporal 的持久执行理念，却对运维整套多组件分布式编排集群望而却步，**Restate**（`restatedev/restate`）是 2026 年极具吸引力的现代替代方案 [9]。它以单个 Rust 二进制运行，将所有执行步骤写入内置日志实现精确重放；它最契合 Agent 场景的杀手锏是 **Virtual Objects（虚拟对象 / Actor 隔离）**——把每个 `sessionId` 映射为一个带键值的 Virtual Object，同一个会话并发涌入的用户追问、工具回调与人工审批信号会自动按单键串行排队，天然消灭了并发修改会话状态的竞态条件 [9]。

### 4. DBOS：零额外集群，直接长在现有 Postgres/SQLite 上

许多中小型团队的真实痛点是：“我们已经有高可用 PostgreSQL 了，千万别让我再多维护一套消息队列和调度集群！” **DBOS**（如 `dbos-inc/dbos-transact-ts`）精准切中了这个需求 [10]：它以轻量库形式嵌入你的应用进程，直接利用现有 PostgreSQL 或 SQLite 的数据库事务日志持久化每一步的输入输出与检查点。进程重启后自动扫表续跑未完成的工作流，几乎零新增基础设施心智负担 [10]。代价是高并发吞吐上限与多区域全局调度能力受制于底层关系型数据库本身。

### 5. Cloudflare Workflows：边缘无服务器长休眠工作流

如果你的 Agent 本身就跑在 Serverless / 边缘架构上，且充斥着“跑两秒、等人类审批 24 小时、再跑三秒”的稀疏长尾任务，**Cloudflare Workflows**（运行于 Cloudflare Workers 之上）提供了极为清爽的云原生原语 [11]：用 `step.do()` 声明自带自动重试的持久步骤，用 `step.waitForEvent()` 原生休眠等待外部审批或 Webhook 回调（支持持续数分钟、数小时乃至数周的持久化休眠，休眠期无需常驻容器）[11]。它的边界同样明显：受限于 Cloudflare Workers 边缘运行时（非完整 Linux 容器、不宜直接塞重型本地沙箱），且存在较强的云平台绑定。

---

### 横向选型矩阵

| 引擎 / 方案 | 核心持久机制 | 宿主崩溃自动拉起 | 额外基础设施负担 | 最契合的 Agent 场景 | 明显短板与避坑点 |
|---|---|---|---|---|---|
| **自建事件日志 + 幂等表**（如 `event-store.ts` + `durable-runner.ts` 接 Postgres） | 业务数据库状态表 + 幂等账本 + 外部任务队列 | 需配合队列重试自行实现 | 极低（复用现有 DB） | 步数少、审批分支简单的内部业务 Agent | 随着定时超时、子工作流嵌套增多，会不知不觉重写半个 Temporal |
| **LangGraph Checkpointers** [6] | 图节点边界状态快照 + `interrupt()` | **默认不自动拉起**（需配合外部调度或 Temporal 插件 [8]） | 低（Postgres/SQLite） | 已有 LangGraph 状态图、以人工中断交互为主的应用 | 别把“存了快照”误当成“进程崩了会自动续跑” |
| **Temporal**（含 LangGraph 插件）[7][8] | 事件溯源历史 + 确定性重放 + Activity 隔离 | **原生强保证** | 高（独立集群或 Temporal Cloud） | 金融交易、跨天多步骤企业流程、大规模多语言调度 | 团队必须守住 Workflow 确定性规范，且初期运维门槛较高 |
| **Restate** [9] | 日志化步骤重放 + Virtual Objects 单键串行 | **原生强保证** | 中低（单二进制 Rust 引擎） | 高并发多会话、频繁遭遇用户连发追问与审批竞态的在线 Agent | 社区体量较 Temporal 更年轻，需评估团队对新运行时的接受度 |
| **DBOS** [10] | 复用现有 Postgres/SQLite 事务日志记录步骤 | **原生支持**（应用重启自动恢复） | 极低（嵌入式库，零新集群） | 已有成熟 Postgres 运维体系、拒绝新增中间件的后端团队 | 超高并发写入时易与主业务库争抢数据库 IOPS |
| **Cloudflare Workflows** [11] | 边缘持久 `step.do()` + 长周期 `step.waitForEvent()` | **原生托管** | 极低（全托管 Serverless） | 事件驱动、超长审批休眠、零服务器运维的边缘 AI 应用 | 强绑定 Cloudflare 生态，重型本地工具仍需外接独立沙箱 |

---

### 什么时候**不需要**引入 Temporal（或任何重型持久引擎）

架构评审会上最容易犯的错，是把“以后可能遇到长程任务”当成“第一周就必须搭高可用 Temporal 集群”的理由。守住下面三条务实边界，能省下团队大半年的无效基建折腾（**工程经验**）：

1. **同步短会话直接跳过持久引擎**：单轮对话在几秒到一两分钟内结束、全部工具都是只读查询、用户正盯着屏幕等流式输出——这种场景遇到超时，让前端点一次重试的成本远低于引入确定性重放框架。
2. **先治“幂等病”，再买“引擎药”**：哪怕上了 Temporal，如果你的退款工具没有透传业务 `Idempotency-Key`，在 Activity 超时边缘依然可能重复扣款。**先把高危工具改造成端到端幂等，再用 DBOS 或一张 Postgres 状态表跑通前 100 个真实生产工单**；等你亲眼看到跨天定时休眠、海量并发重试或跨团队编排成了瓶颈，再平滑迁向 Temporal 或 Restate。
3. **别把持久执行与上下文压缩混为一谈**：持久引擎只保证“崩溃后状态不丢、副作用不重放”，它不会替你缩减膨胀到 20 万 Token 的消息列表。把第 3 章的上下文压缩放进确定性边界（保存压缩后的快照，而非每次重放重做摘要），控制面才能真正又稳又省钱（架构推断）。

---

## 8.5 开源源码级对照：单会话 DAG 家谱树 × 多会话事件溯源控制面

纸上谈兵容易显得抽象，把两类 2026 年极具代表性的开源实现摆在一起对比——**Pi**（`earendil-works/pi`，极简单会话 Agent Harness）[13] 与 **T3 Code**（`pingdotgg/t3code`，多 Provider 并发 Agent Control Plane）[14]——能把本章所有原则瞬间具象成可复用的架构蓝图：

1. **单会话持久化用「树形 JSONL」，多会话控制面用「事件溯源 + Outbox」**
   - 在单会话 Harness（Pi）里，整段会话被存成只追加、不原地修改的 **DAG 树形 JSONL**（每条记录带 `id` 与 `parentId`）：用户分叉重试、做上下文压缩、甚至隐藏出错的一轮，都只需向文件尾追加新节点，发给模型前再按当前叶节点动态投影出干净消息流 [13]。
   - 在多会话 Control Plane（T3 Code）里，核心采用经典的 **Event Sourcing + Transactional Outbox** 劈开“记账”与“干脏活”：纯内存决策器完成裁决后，在单个 SQLite 事务内原子写入幂等回执、事件、投影与 Outbox 任务；同时将副作用清晰分为两类——崩溃后即失效的**进程绑定副作用**（如活跃子进程流）与崩溃后可安全重排的**可重放副作用**，避免重启时产生幽灵操作 [14]。
2. **回滚铁律：Provider-First（先回滚对话记忆，再还原磁盘快照）**
   - 如果用户要把一次跑歪的 Coding Agent 会话回退到 3 步之前，顺序千万不能反。先还原磁盘文件再回滚 Agent 会话时，一旦第二步失败，就会酿成“磁盘已经退回旧代码、模型脑子里还记着新修改”的时空错乱。T3 Code 采用 **Provider-First 回滚顺序**（先回滚 Provider 线程记忆，再恢复借助独立 `GIT_INDEX_FILE` 写入隐藏 Git Ref、不污染用户暂存区的快照），并配合路径包含级读写锁防止重叠工作区并发踩踏 [14]。
3. **高频流式输出与远程控制的工程底线**
   - **子进程 JSONL 分帧避坑**：控制面通过 stdio 管道驱动 Harness 子进程时，切忌直接套用 Node 原生 `readline`——它默认把合法的 Unicode 行分隔符 `U+2028` / `U+2029` 当成换行切碎一条完整 JSON 帧；Pi 与 T3 Code 均刻意手写严格按 `\n` 切分的 LF-JSONL 分帧器 [13][14]。
   - **旁路数据库 + 背压熔断**：当多个并发 Agent 疯狂吐出构建日志与 Markdown Token 时，实时终端输出流应**彻底旁路关系型数据库**，在内存里做短窗口合并（Coalescing）并对慢客户端设置硬字节上限熔断，防止单个卡顿的前端把整个控制面拖到 OOM [14]。
   - **控制面与数据面分离**：若提供手机/Web 远程控制本地开发机上的 Agent，应把控制发现面与加密数据通道（如 WireGuard / Tailscale 或按需隧道）解耦，避免让中心转发服务器替所有用户中转海量终端输出与代码 Diff 流量 [14]。

到这里，我们已经把 Agent 的“大脑循环（第 1–4 章）”“记忆与沙箱（第 5–6 章）”以及“多 Agent 隔离与持久控制面（第 7–8 章）”彻底组装成形。但如果放任这样一个具备持久化执行力和外部写权限的 Agent 直接面对真实互联网数据，一封夹带恶意指令的客户邮件就可能让它悄悄把内部机密发往黑客服务器。接下来进入第四篇，我们直面生产落地的底线命题——安全、最小代理权与信任边界。

---

## 本章参考与出处

[1] Shunyu Yao et al. (2024-06-17). *τ-bench: A Benchmark for Tool-Agent-User Interaction in Real-World Domains*. https://arxiv.org/abs/2406.12045 — 提出衡量连续多次工具交互一致性的 `pass^k` 指标，揭示多步任务中可靠性呈乘性衰减的本质。

[2] Anthropic (2026). *Demystifying evals for AI agents*. https://www.anthropic.com/research/demystifying-evals-for-ai-agents — 总结 Agent 评测方法论，指出需结合 `pass@k` 与 `pass^k` 刻画随机性与连续执行稳定性。

[3] Yichao "Peak" Ji / Manus (2025-07). *Context Engineering for AI Agents: Lessons from Building Manus*. https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus — 强调维持仅追加历史与高 KV Cache 命中率对长程 Agent 成本与延迟的核心影响。

[4] Anthropic. *Prompt caching — Claude Platform Docs*. https://platform.claude.com/docs/en/build-with-claude/prompt-caching — 明确官方缓存计费规则（缓存读取 0.1×、5 分钟 TTL 写入 1.25×、1 小时 TTL 写入 2×），支撑长休眠审批与崩溃重跑的成本分析。

[5] Agent-User Interaction (AG-UI) Protocol. https://docs.ag-ui.com/introduction — 标准化 Agent Control Plane 与前端 UI 间的实时双向事件流（SSE/WebSocket）、工具进度与状态增量同步。

[6] LangChain. *LangGraph*. https://github.com/langchain-ai/langgraph — 提供图级状态持久化 Checkpointer 与 `interrupt()` 人机协同挂起/恢复原语。

[7] Temporal. *Durable Execution Engine & TypeScript SDK*. https://github.com/temporalio/temporal & https://github.com/temporalio/sdk-typescript — 基于事件溯源历史、确定性重放与 Activity 隔离的企业级持久执行引擎。

[8] Temporal (updated 2026-11-23). *LangGraph integration — Temporal Python SDK Documentation*. https://docs.temporal.io/develop/python/integrations/langgraph — 官方 `temporalio-langgraph` 插件文档，支持将 LangGraph `StateGraph` 与 Functional API 节点包装为具备自动重试、超时与崩溃恢复能力的 Temporal Activity。

[9] Restate. *Durable Execution with Virtual Objects*. https://github.com/restatedev/restate — 基于单二进制 Rust 引擎与 Virtual Objects Actor 模型实现单键串行并发控制与日志化持久执行。

[10] DBOS. *Transactional Durable Execution on Postgres/SQLite*. https://github.com/dbos-inc/dbos-transact-ts — 直接依托现有 PostgreSQL/SQLite 事务日志记录检查点，无需额外部署独立编排集群即可获得崩溃恢复。

[11] Cloudflare (updated 2026-11-30). *Cloudflare Workflows Documentation*. https://developers.cloudflare.com/workflows/ — 运行于 Cloudflare Workers 的边缘持久工作流文档，提供 `step.do()` 自动重试步骤与跨小时/跨周休眠的 `step.waitForEvent()` 原语。

[12] Model Context Protocol Specification (`2026-07-28`). https://modelcontextprotocol.io/specification/2026-07-28 — 2026-07-28 版推进无状态 Streamable HTTP 与异步任务扩展（`io.modelcontextprotocol/tasks`），天然契合无状态 Harness Worker 与 Control Plane 的水平解耦。

[13] Mario Zechner / Earendil Works. *Pi Coding Agent (`earendil-works/pi`)*. https://github.com/earendil-works/pi — 开源极简 Agent Harness，支撑第 8.5 节关于单会话 DAG 树形 JSONL 持久化与纯 LF-JSONL 管道分帧的源码级对照。

[14] Ping Labs. *T3 Code (`pingdotgg/t3code`)*. https://github.com/pingdotgg/t3code — 开源多 Provider Agent Control Plane，支撑第 8.5 节关于 SQLite 事件溯源、Transactional Outbox、隐藏 Git Ref 快照、Provider-First 回滚及流式背压熔断的源码级对照。
