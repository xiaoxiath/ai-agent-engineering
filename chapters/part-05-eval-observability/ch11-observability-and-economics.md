# 第 11 章 可观测性、运维与 Agent 经济学

周一早上九点，告警群静悄悄，传统监控面板一片绿灯：API 网关 HTTP 200 占比接近完美，服务 P99 延迟也在红线以内。十点整，财务部门把云厂商账单截图甩进了群里——周末上线的代码审查 Agent，两天烧掉了原定整个月的 Token 预算。更糟的是，业务方同时反馈：Agent 给十几个 PR 贴了看似专业、实则漏掉核心空指针缺陷的审批意见。

传统微服务监控假设“接口没报错、耗时没超时，系统就健康”。但 Agent 是概率性、多轮递归、自带工具副作用的执行循环：它可以全程返回 HTTP 200，一边在无效的工具重试里空转十几步，一边因为 System Prompt 里多拼了一个精确到秒的时间戳导致 KV Cache 命中率归零，把单次任务成本抬高数倍。想把 Agent 稳稳放进生产环境，必须把两件事拧成一股绳：**基于 OpenTelemetry GenAI 语义规范的全链路可观测性**，以及**以 KV Cache 命中率与硬预算熔断为核心的 Agent 经济学**。

---

## 11.1 为什么传统 APM 看不见 Agent 的病

给微服务用的 APM（应用性能监控）擅长回答“哪个 RPC 慢了”“哪台容器 OOM 了”，但面对 Agent Harness 时存在三处结构性盲区：

| 维度 | 传统 Web / 微服务 | 生产级 AI Agent | 传统 APM 的盲区 |
| :--- | :--- | :--- | :--- |
| **执行路径** | 确定性调用链（A → B → C） | 模型动态决定的多轮循环与条件分支 | 只能看到一次长 HTTP 请求，看不见内部的思考、重试与工具决策树 |
| **故障形态** | 5xx 异常、超时、进程崩溃 | HTTP 200 下的死循环、幻觉输出、静默越权 | 指标全绿但业务结果已错，缺乏语义级终止原因（如 `doom_loop`） |
| **资源瓶颈** | CPU、内存、数据库连接池 | Input/Output Token、KV Cache 命中率、工具耗时 | 不区分“全价输入”与“缓存读取”，无法归因账单飙升的根源 |

换个直觉类比：传统 APM 像给汽车装了水温表和车速表，却没有行车记录仪和瞬时油耗表。车子没抛锚、也没超速，但它可能正在原地绕着环岛兜了二十圈——直到油箱见底你才发现不对劲。

本书第 2 章确立的架构边界在这里派上了大用场：核心循环 `runAgentLoop`（`code-examples/src/core/agent-loop.ts`，L69–L428）保持极薄，只负责把运行期事实源源不断地发射到只追加的 `EventBus`（`code-examples/src/core/events.ts`，L78–L96）。可观测性追踪器、成本账本、轨迹持久化器都作为独立订阅者挂载在 `EventBus` 上，彼此解耦，互不侵入业务逻辑：

```mermaid
flowchart LR
    Loop["Agent Harness 主循环 (runAgentLoop)"] --> Bus["EventBus 结构化事件流"]
    Bus --> OTel["GenAiTelemetryCollector (内存 OTel Span 树)"]
    Bus --> Cost["SessionCostTracker (缓存感知成本账本)"]
    Bus --> Store["JsonlEventStore (追加式轨迹持久化)"]
    OTel -->|"生产接入 OTLP Exporter"| Backend["OTLP 观测后端 (Jaeger / Langfuse / Arize / Datadog)"]
    Cost --> Guard["beforeModelCall Hook (回合后预算熔断器)"]
    Guard -.->|"下一轮前中止 (budget_exceeded)"| Loop
```

这条单向事件总线带来两个直接收益：一是**观测零侵入**，本书配套的 `GenAiTelemetryCollector` 为了零依赖教学与单元测试，先在内存中构建符合规范的 Span 树，上线生产只需接入 OpenTelemetry SDK 并经 OTLP 导出至 Jaeger、Langfuse、Arize Phoenix 或 Datadog，全程无需改动 Agent 循环代码；二是**观测与控制闭环**，成本账本实时消费 `model_responded` 事件，同时向 `beforeModelCall` Hook 暴露预算熔断能力，在下一轮昂贵推理发出前直接踩下刹车。需要提前划清一条安全边界：下文 `GenAiTelemetryCollector` 的 `captureContent: false` 开关**仅管辖遥测 Span**，并不会自动替同在总线上的 `JsonlEventStore` 脱敏——轨迹持久层若要记录工具入参与输出，必须单独做脱敏或权限隔离。

---

## 11.2 OpenTelemetry GenAI 语义规范：厂商中立的追踪地基

早期的 Agent 团队习惯接入某家闭源 SaaS 的专有 SDK，在业务代码里到处打私有装饰器。一旦团队切换模型供应商、引入多语言微服务，或者因数据合规需要迁回私有化部署，整套埋点就得推倒重来。

到 2026 年，行业已经收敛到 CNCF 旗下的厂商中立标准——**OpenTelemetry GenAI 语义规范（`semantic-conventions-genai`）** [1]。它把一次 Agent 会话映射为标准的分布式追踪（Trace）树与聚合指标（Metrics），任何兼容 OTLP（OpenTelemetry Protocol）的开源或商业后端——例如 **Langfuse** [2] 与 **Arize Phoenix** [3]——都能直接摄取、检索并渲染整条推理与工具调用轨迹，彻底摆脱厂商锁定。

### 核心 Span 树与关键语义属性

一次典型的 Agent 执行会被拆成三层语义清晰、父子关联且**低基数命名**的 Span [1]：

1. **会话根 Span（名称 `invoke_agent`，`gen_ai.operation.name = "invoke_agent"`）**：包裹整次 Agent 运行。按 OTel 命名规范，Span 名称保持低基数，高基数的会话标识下沉为自定义属性 `agent.session.id`。在根会话上写入 `gen_ai.agent.invocation.root = true`（**仅在根调用上发射该属性，嵌套子 Agent 不写入而非设为 `false`**；该属性已于 2026 年 12 月合入 OTel GenAI 语义规范，目前处于 **development** 稳定度 [1]），用于防止多 Agent 统计口径里重复计算顶层成功率。
2. **模型推理 Span（名称 `chat <model>`，`gen_ai.operation.name = "chat"`）**：对应循环中每一次模型调用。记录 `gen_ai.provider.name`、`gen_ai.request.model`、`gen_ai.usage.input_tokens`、`gen_ai.usage.output_tokens`，以及严格按规范编码为字符串数组（`string[]`）的结束原因 **`gen_ai.response.finish_reasons`**。在支持 Prompt Caching 的供应商场景下，使用 OTel 规范精确拼写的 **`gen_ai.usage.cache_read.input_tokens`** 与 **`gen_ai.usage.cache_write.input_tokens`** 记录缓存读写 Token 数，供后续成本归因。
3. **工具执行 Span（名称 `execute_tool <name>`，`gen_ai.operation.name = "execute_tool"`）**：对应每一次确定性工具调用。挂载 `gen_ai.tool.name`、`gen_ai.tool.call.id` 与执行状态，而 Harness 自身的扩展字段（如 `agent.tool.duration_ms`、`agent.step`、`agent.stop_reason`、`agent.output.preview`）统一收口在 **`agent.*`** 命名空间下，绝不污染受保留的 `gen_ai.*` 命名空间。

除了明细 Trace，OpenTelemetry GenAI 规范还定义了两项核心聚合指标，专门用于高并发下的大盘监控与告警 [1]：
- `gen_ai.client.token.usage`：按操作名、模型名、Token 类型（输入 / 输出）切分的直方图，用来观察 Token 消耗分布与长尾漂移。
- `gen_ai.client.operation.duration`：按操作与模型切分的**整轮操作耗时**直方图，用来区分模型整轮推理耗时与外部工具耗时；注意整轮耗时不同于流式首字延迟（TTFT），若要监控用户体感的流式响应速度，需在首个流式 Chunk 到达时另行采集专门的 TTFT 指标（如 `gen_ai.server.time_to_first_token`）。

### 默认隐私（Privacy by Default）与显式 Opt-in

初次接入观测系统的工程师常犯一个致命错误：顺手把完整的 `messages`、用户原始输入和工具返回的 JSON 全塞进 Span 属性里。结果一周后，客户身份证号、内部数据库查询结果甚至 `.env` 里的 API 密钥全部明文躺在了全公司研发可读的监控看板里。

OpenTelemetry GenAI 语义规范刻意反其道而行之：**默认绝不在标准 Span 属性中记录原始 Prompt、模型回复正文或工具调用参数** [1]。默认采集的只是结构化骨架——谁调了哪个模型、走了几步、花了多少 Token、调了哪个工具、耗时多久、是否出错。只有当团队在受控环境中显式开启 **Opt-in**（例如开发调试环境，或经过脱敏管道的专项排障采样），才按需记录事件正文或参数载荷。同时务必牢记：`captureContent: false` 只保护遥测 Span 不泄密，第 8 章的 `JsonlEventStore` 若同步订阅了 `EventBus`，仍会落盘完整工具事件载荷，必须单独配置脱敏与访问控制。

### 代码剖析：构建 OTel GenAI 语义采集器

下面直接看本书配套代码库 `code-examples/src/observability/telemetry.ts`（L34–L162）中的 `GenAiTelemetryCollector` 完整实现。它订阅第 2 章的 `EventBus`，把内部 `AgentEvent` 翻译为对齐 OTel GenAI 语义规范的内存 Span 树，并将 `captureContent` 默认锁定为 `false`：

```ts
// 文件路径：code-examples/src/observability/telemetry.ts（L34–L162）
export class GenAiTelemetryCollector {
  readonly spans: GenAiSpan[] = [];
  private readonly captureContent: boolean;
  private readonly providerName: string;
  private readonly activeRoots = new Map<string, GenAiSpan>();
  private readonly inflightTools = new Map<string, GenAiSpan>();

  constructor(opts: { readonly providerName: string; readonly captureContent?: boolean }) {
    this.providerName = opts.providerName;
    this.captureContent = opts.captureContent ?? false;
  }

  attach(bus: EventBus): () => void {
    return bus.subscribe((event) => this.onEvent(event));
  }

  private onEvent(event: AgentEvent): void {
    switch (event.type) {
      case "run_started": {
        const attrs: Record<string, TelemetryAttributeValue> = {
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.provider.name": this.providerName,
          "gen_ai.request.model": event.model,
          "agent.session.id": event.sessionId,
        };
        // Per OTel GenAI registry, emit `gen_ai.agent.invocation.root: true` ONLY for root invocations.
        if (event.isRoot !== false) {
          attrs["gen_ai.agent.invocation.root"] = true;
        }
        const root: GenAiSpan = {
          traceId: hexId(16),
          spanId: hexId(8),
          name: "invoke_agent",
          startTimeMs: event.timestamp,
          status: "ok",
          attributes: attrs,
        };
        this.activeRoots.set(event.sessionId, root);
        this.spans.push(root);
        break;
      }

      case "model_responded": {
        const root = this.activeRoots.get(event.sessionId);
        if (!root) return;
        const attrs: Record<string, TelemetryAttributeValue> = {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": this.providerName,
          "gen_ai.request.model": event.model,
          "gen_ai.usage.input_tokens": event.usage.inputTokens,
          "gen_ai.usage.output_tokens": event.usage.outputTokens,
          "gen_ai.response.finish_reasons": [event.finishReason],
          "agent.step": event.step,
        };
        if (event.usage.cacheReadTokens !== undefined) {
          attrs["gen_ai.usage.cache_read.input_tokens"] = event.usage.cacheReadTokens;
        }
        if (event.usage.cacheWriteTokens !== undefined) {
          attrs["gen_ai.usage.cache_write.input_tokens"] = event.usage.cacheWriteTokens;
        }
        if (this.captureContent) {
          attrs["agent.output.preview"] = event.contentPreview;
        }
        this.spans.push({
          traceId: root.traceId,
          spanId: hexId(8),
          parentSpanId: root.spanId,
          name: `chat ${event.model}`,
          startTimeMs: event.timestamp,
          endTimeMs: event.timestamp,
          status: event.finishReason === "error" ? "error" : "ok",
          attributes: attrs,
        });
        break;
      }

      case "tool_call_started": {
        const root = this.activeRoots.get(event.sessionId);
        if (!root) return;
        const attrs: Record<string, TelemetryAttributeValue> = {
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": event.toolCall.name,
          "gen_ai.tool.call.id": event.toolCall.id,
        };
        if (this.captureContent) {
          attrs["agent.tool.call.arguments"] = JSON.stringify(event.toolCall.arguments);
        }
        const span: GenAiSpan = {
          traceId: root.traceId,
          spanId: hexId(8),
          parentSpanId: root.spanId,
          name: `execute_tool ${event.toolCall.name}`,
          startTimeMs: event.timestamp,
          status: "ok",
          attributes: attrs,
        };
        this.inflightTools.set(`${event.sessionId}::${event.toolCall.id}`, span);
        this.spans.push(span);
        break;
      }

      case "tool_call_completed": {
        const key = `${event.sessionId}::${event.toolCall.id}`;
        const span = this.inflightTools.get(key);
        if (span) {
          span.endTimeMs = event.timestamp;
          span.status = event.result.isError ? "error" : "ok";
          span.attributes["agent.tool.duration_ms"] = event.durationMs;
          this.inflightTools.delete(key);
        }
        break;
      }

      case "run_finished": {
        const root = this.activeRoots.get(event.sessionId);
        if (root) {
          root.endTimeMs = event.timestamp;
          root.attributes["agent.stop_reason"] = event.stopReason;
          root.attributes["agent.steps"] = event.steps;
          if (event.stopReason === "error" || event.stopReason === "doom_loop") {
            root.status = "error";
          }
          this.activeRoots.delete(event.sessionId);
        }
        break;
      }
    }
  }
}
```

留意这段代码里的五个生产级对齐细节：
- **严格对齐 OTel GenAI 语义规范（L53–L106）**：缓存读写属性采用规范要求的点分拼写 `gen_ai.usage.cache_read.input_tokens` 与 `gen_ai.usage.cache_write.input_tokens`（而非错误的全下划线拼写）；`gen_ai.response.finish_reasons` 编码为 `string[]` 数组；`chat` Span 显式记录 `gen_ai.request.model`；`gen_ai.agent.invocation.root: true` 仅在 `event.isRoot !== false` 时写入（L60–L62），嵌套子 Agent 绝不写入 `false`。
- **低基数 Span 命名与干净的命名空间隔离（L57、L66、L86、L95、L101、L119、L125、L141）**：Span 名固定为 `invoke_agent`、`chat <model>`、`execute_tool <name>`，绝不把 `sessionId` 或 `step` 拼进 Span 名里炸毁观测后端基数；所有 Harness 扩展字段统一放入 `agent.*`（`agent.session.id`、`agent.step`、`agent.output.preview`、`agent.tool.call.arguments`、`agent.tool.duration_ms`），不污染保留的 `gen_ai.*`。
- **多会话并发隔离，杜绝 Span 串扰（L38–L39、L71、L130、L136、L156）**：用 `activeRoots`（按 `sessionId` 索引）和 `inflightTools`（按 `${sessionId}::${toolCallId}` 复合键索引）追踪活跃 Span，并在 `tool_call_completed` / `run_finished` 时清理。哪怕多个并发或嵌套子 Agent 会话共享同一条 `EventBus`，Span 树也绝不会互相覆盖。
- **默认脱敏与语义级错误归因（L94–L96、L118–L120、L153–L155）**：在配套测试 `code-examples/tests/security-eval-obs-proto.test.ts`（L174–L211）中，即使 `model_responded` 传入了 `contentPreview: "secret text must not be stored"`，只要 `captureContent: false`，`chat` Span 上的 `agent.output.preview` 严格为 `undefined`（工具参数同理）。同时 `run_finished` 把 Harness 捕获的 `doom_loop` 也标为 `status = "error"`——即便 HTTP 200 占满 100%，监控大盘依然会立刻标红。
- **教学简化与生产补全的诚实边界**：`GenAiTelemetryCollector` 是零外部依赖的**内存 Span 采集器**，用于本地验证与架构演示；生产部署应切换至标准 OpenTelemetry Tracer 并经 OTLP 导出至 Jaeger、Langfuse、Arize Phoenix 或 Datadog。另外，`model_responded` 分支里 `startTimeMs` 与 `endTimeMs` 暂取同一时间戳（L102–L103），是因为最小化 `EventBus` 省略了 `model_call_started` 事件——上线时在 `provider.generate()` 前补发该事件即可精确计算整轮推理耗时（`durationMs`），若需流式首字体验还应单独采集 TTFT。最后再次提醒：`captureContent: false` 仅作用于遥测 Span，不会自动清洗 `JsonlEventStore` 中的持久化工具事件。

> **失效边界：什么时候 OTel 全量追踪会反噬系统？**
> 1. **在生产环境盲目全局开启 `captureContent: true`**：不仅触发 PII 与密钥合规事故，还会让包含大段代码文件或网页抓取结果的 Span 体积急剧膨胀，直接打爆 OTLP Collector 内存与存储账单。生产排障应采用“骨架全量采样 + 敏感内容默认关闭 + 异常轨迹脱敏后定点采样”（工程经验）。
> 2. **把 Trace 当成业务状态机存储**：Span 导出通常是异步批处理、允许在背压时丢弃的观测通道，绝不能替代第 8 章 `JsonlEventStore` 或 Durable Execution 引擎作为崩溃恢复的数据源。

---

## 11.3 Agent 经济学：拆解平方级账单陷阱

看清了 Agent 在干什么之后，下一个扎心的问题立刻浮现：**为什么单次对话看起来只花几分钱，跑成 Agent 之后账单却像坐了火箭？**

### 数学直觉：无缓存多轮循环的 $O(T^2)$ 账单陷阱

大语言模型推理接口本身是无状态的。Agent 每往前走一步，都必须把系统提示词、工具 Schema 以及此前所有轮次的对话和工具输出整包重新发给模型。

做一道简单的等差数列算术题：假设静态前缀（系统提示词 + 工具定义）占 $S$ 个 Token，每轮循环新增的模型回复与工具输出平均占 $\Delta$ 个 Token。在**无缓存且无上下文压缩**的情况下，第 $t$ 轮（$t = 1, 2, \dots, T$）的输入 Token 为 $S + (t - 1)\Delta$，整次 $T$ 轮任务的累计输入 Token 为：

$$\text{TotalInput}(T) = \sum_{t=1}^{T} \bigl(S + (t - 1)\Delta\bigr) = T \cdot S + \frac{T(T - 1)}{2}\Delta = O(T^2)$$

把具体数字代进去感受一下威力：假设 $S = 10{,}000$ tokens，每轮读写代码或检索返回新增 $\Delta = 2{,}000$ tokens：
- 跑 **10 轮**：累计输入 $= 10 \times 10{,}000 + 45 \times 2{,}000 = 190{,}000$ tokens。
- 跑 **50 轮**（任务长度只增加 5 倍）：累计输入 $= 50 \times 10{,}000 + 1{,}225 \times 2{,}000 = 2{,}950{,}000$ tokens——**步数翻 5 倍，输入量暴涨 15.5 倍！**

如果再叠加多 Agent 协作，账单还会被乘数进一步放大。Anthropic 在披露其多 Agent 研究系统实践时给出了极具警示性的实测数据：该系统虽然在内部研究评测中显著超越单 Agent 基线，但多 Agent 整体消耗的 Token 约为常规单次聊天的 **15×** [4]。如果不在架构层压住单轮输入单价并管住步数上限，高并发上线之日就是预算击穿之时。

### KV Cache 命中率：Agent 成本的第一杠杆

好消息是，虽然第 $t$ 轮要重传前 $t - 1$ 轮的全部历史，但其中绝大多数前缀字节与上一轮**完全一致**。现代推理引擎正是利用这一点提供了 **Prompt Caching（KV Cache 前缀复用）**。需要保持数学诚实：因为缓存读取依然有正单价（如 `0.1×`），在没有上下文压缩限制历史长度时，累计输入费用随轮次 $T$ 增长**本质上仍是平方级 $O(T^2)$**，但 Prompt Caching 把二次项前面的系数硬生生压低了约一个数量级——再配合第 3 章的上下文压缩（Compaction）给窗口封顶，才能真正把长程账单稳住：

- **Anthropic Prompt Caching 计费规则** [5]：以基准未命中输入价为 `1.0×` 计，缓存命中读取（Cache Read）仅需 **`0.1×`（直降 90%）**；5 分钟 TTL 缓存写入为 **`1.25×`**，1 小时 TTL 缓存写入为 **`2×`**。
- **OpenAI 自动前缀缓存** [6]：只要把静态提示词、工具定义与固定上下文放在请求最前端，命中前缀缓存即可自动享受输入折扣，并同步缩短首 Token 生成延迟（TTFT）。

让我们用一组与配套单元测试（`code-examples/tests/security-eval-obs-proto.test.ts`，L181–L203）完全一致的算术来算清这笔账。下面仅对**输入侧 Token** 建模（暂不计输出 Token 与首次写入溢价）：假设某模型输入基准单价为 `$3 / 1M tokens`，某次长会话累计输入 `1,000,000 tokens`：

| 场景 | 未命中输入（`1.0×`） | 缓存读取（`0.1×`） | 输入总成本 | 相对倍数 |
| :--- | :--- | :--- | :--- | :--- |
| **缓存全失效（0% 命中率）** | 1,000,000 tokens（`$3.00`） | 0 tokens（`$0.00`） | **`$3.00`** | `5.26×` |
| **健康前缀缓存（90% 命中率）** | 100,000 tokens（`$0.30`） | 900,000 tokens（`$0.27`） | **`$0.57`** | `1.00×` |

完全相同的模型、完全相同的上下文内容，仅仅因为 KV Cache 命中率从 90% 掉到 0%，输入侧账单就从 **`$0.57` 暴涨到 `$3.00`**，凭空贵了五倍多。这也是为什么 Manus 团队在总结生产级上下文工程教训时，把 **KV Cache 命中率列为第一优化指标** [7]：
1. **静态前缀铁板一块**：绝不要在 System Prompt 头部拼入 `Current time: 2026-12-10 10:03:42` 这类每轮变化的字符串；时间信息应放在最后一条用户消息或工具返回里。
2. **工具定义稳定排序**：正如本书第 2 章 `runAgentLoop` 在组装 `activeDefinitions` 时按工具名做 UTF-16 码点确定性排序（`compareCodePoint`，`agent-loop.ts` L87–L90）一样，确保每轮发送给模型的工具 JSON Schema 在跨容器、跨区域 locale 下字节序完全确定，避免字典遍历顺序抖动击穿缓存。
3. **历史消息严格只追加（Append-Only）**：不要在对话中途修改或删除早期消息的字段——改掉第 2 轮的一个字符，第 3 轮到第 40 轮的缓存全部失效。

顺带算一下 Anthropic 两种缓存写入 TTL 的盈亏平衡点 [5]：
- **5 分钟 TTL（写入 `1.25×`）**：首次写入比普通输入多花 `0.25×`，而每次缓存读取比普通输入省 `0.90×`。只要同一前缀在 5 分钟内再命中 **1 次**，净收益即为 `0.90× - 0.25× = +0.65×`，立刻回本并省钱。
- **1 小时 TTL（写入 `2.0×`）**：首次写入多花 `1.0×`，只要 1 小时内再命中 **2 次**（省下 `1.80×`），即开始净赚。对于包含人工审批暂停（HITL）或长耗时构建工具、轮间间隔常超过 5 分钟的会话，1 小时 TTL 往往比 5 分钟频繁重建缓存划算得多。

### 模型分层路由与预算熔断

除了保住缓存命中率，生产系统还需要两道主动成本防线：

**第一道防线：按任务难度做模型分层路由。** 并不是循环里的每一步都需要最贵的旗舰推理模型。Anthropic 公开的多 Agent 研究系统采用的就是典型的分层架构——由强推理模型（Claude Opus）担任主编排器负责分解计划与最终综合，把并行的信息检索与探索交给更经济的模型（Claude Sonnet）作为子 Agent 执行；在 Anthropic 内部研究评测中，该架构相比单 Agent 基线取得了 **90.2%** 的相对提升，且在其 **BrowseComp** 评测方差分析中，约 **80%** 的性能方差可由 Token 用量解释 [4]。把“规划/高风险决策”与“只读搜索/摘要提取/格式转换”路由到不同价位梯队的模型，同时配合第 3 章的上下文压缩（Compaction）与按需工具加载 [8]，才能在质量与预算之间找到最优前沿。

**第二道防线：Harness 层预算熔断器。** 绝不能把“省钱”寄托在提示词里写一句“请尽量少调用工具”——一旦模型陷入幻觉死循环，提示词约束形同虚设。必须在 Harness 的确定性控制流（`beforeModelCall` Hook）里挂上不可绕过的预算闸门。

### 代码剖析：缓存感知成本账本与预算熔断 Hook

打开 `code-examples/src/observability/cost-tracker.ts`（L36–L130），可以看到这套实现如何显式处理供应商计费口径差异、支持多会话过滤，并以不到百行代码同时充当“实时账本”与“回合后熔断开关”：

```ts
// 文件路径：code-examples/src/observability/cost-tracker.ts（L36–L130）
/** Converts Anthropic's native usage fields into the normalized `TokenUsage` contract. */
export function normalizeAnthropicUsage(raw: {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_input_tokens?: number;
  readonly cache_creation_input_tokens?: number;
}): TokenUsage {
  const cacheRead = raw.cache_read_input_tokens ?? 0;
  const cacheWrite = raw.cache_creation_input_tokens ?? 0;
  return {
    inputTokens: raw.input_tokens + cacheRead + cacheWrite,
    outputTokens: raw.output_tokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  };
}

export class SessionCostTracker {
  private readonly pricing: ModelPricingPerMillion;
  private readonly maxBudgetUsd: number;
  private readonly sessionFilter?: string;
  private uncachedInput = 0;
  private cacheRead = 0;
  private cacheWrite = 0;
  private output = 0;
  private totalCostUsd = 0;

  constructor(pricing: ModelPricingPerMillion, maxBudgetUsd: number, sessionFilter?: string) {
    this.pricing = pricing;
    this.maxBudgetUsd = maxBudgetUsd;
    this.sessionFilter = sessionFilter;
  }

  record(usage: TokenUsage): number {
    const readTokens = usage.cacheReadTokens ?? 0;
    const writeTokens = usage.cacheWriteTokens ?? 0;
    const uncached = Math.max(0, usage.inputTokens - readTokens - writeTokens);

    const readMult = this.pricing.cacheReadMultiplier ?? 0.1;
    const writeMult = this.pricing.cacheWriteMultiplier ?? 1.25;

    const turnCost =
      (uncached / 1_000_000) * this.pricing.inputUsd +
      (readTokens / 1_000_000) * this.pricing.inputUsd * readMult +
      (writeTokens / 1_000_000) * this.pricing.inputUsd * writeMult +
      (usage.outputTokens / 1_000_000) * this.pricing.outputUsd;

    this.uncachedInput += uncached;
    this.cacheRead += readTokens;
    this.cacheWrite += writeTokens;
    this.output += usage.outputTokens;
    this.totalCostUsd += turnCost;
    return turnCost;
  }

  attach(bus: EventBus): () => void {
    return bus.subscribe((event) => {
      if (event.type === "model_responded") {
        if (this.sessionFilter && event.sessionId !== this.sessionFilter) return;
        this.record(event.usage);
      }
    });
  }

  /**
   * Post-turn budget guard hook: stops the loop before issuing a NEW turn once cumulative
   * settled spend reaches `maxBudgetUsd`. (To cap single-turn worst-case spend pre-flight,
   * add a pre-reservation estimate based on `maxTokens` + prompt tokens.)
   */
  asBudgetGuardHook(): HarnessHooks {
    return {
      beforeModelCall: () => {
        if (this.totalCostUsd >= this.maxBudgetUsd) {
          return {
            stopReason: "budget_exceeded",
            abortReason: `Session cost $${this.totalCostUsd.toFixed(4)} reached budget cap $${this.maxBudgetUsd.toFixed(4)}`,
          };
        }
        return {};
      },
    };
  }

  summary(): CostSummary {
    const totalIn = this.uncachedInput + this.cacheRead + this.cacheWrite;
    return {
      totalCostUsd: Number(this.totalCostUsd.toFixed(6)),
      uncachedInputTokens: this.uncachedInput,
      cacheReadTokens: this.cacheRead,
      cacheWriteTokens: this.cacheWrite,
      outputTokens: this.output,
      cacheHitRatio: totalIn > 0 ? this.cacheRead / totalIn : 0,
    };
  }
}
```

看看这套设计怎样严丝合缝地咬合进主循环，以及上线时必须清楚的边界：
1. **`TokenUsage.inputTokens` 归一化契约与 `normalizeAnthropicUsage()`（L37–L51、L69–L89）**：本书约定 `TokenUsage.inputTokens` 必须是**包含缓存读与缓存写在内的总输入 Token 数**（与 OpenTelemetry 和 OpenAI 口径一致），因此 `record()` 用 `usage.inputTokens - readTokens - writeTokens` 还原未命中输入量。但 **Anthropic 原生响应里的 `usage.input_tokens` 不包含 `cache_read_input_tokens` 与 `cache_creation_input_tokens`**——若直接透传会算错甚至归零未命中输入，因此必须先经 `normalizeAnthropicUsage()` 汇总归一化。还需注意两条简化边界：Anthropic 同时区分 5 分钟（`1.25×`）与 1 小时（`2.0×`）缓存写倍率，而最小化账本仅建模单一 `cacheWriteMultiplier` 与单一会话定价 `ModelPricingPerMillion`；一旦同一会话启用多模型分层路由，生产账本必须按 `event.model` 查**分模型定价表**。
2. **回合后预算熔断 vs 呼叫前预留（L105–L117）**：`asBudgetGuardHook()` 挂载到 `beforeModelCall`，一旦累计已结算费用触及 `maxBudgetUsd`，立即返回 `stopReason: "budget_exceeded"` 阻止发出**下一轮**推理。注意它属于**回合后已结算熔断**：单次输入/输出极大的回合本身仍可能越过预算线。若业务要求“绝不允许单轮越界”的绝对硬顶，必须在发请求前按“预估输入成本 + `max_tokens` 最坏输出成本”做**预扣（Pre-flight Reservation）**，收到响应后再按真实 `usage` 多退少补。
3. **共享总线的多会话隔离（L56、L63、L94）**：构造函数提供可选参数 `sessionFilter`，当多条并发或嵌套会话共享同一条 `EventBus` 时，按 `sessionId` 过滤可防止不同任务的成本账本互相串账。
4. **与安全策略自由组合**：借助 `code-examples/src/core/hooks.ts`（L49–L89）里的 `composeHooks()`，你可以把预算熔断 Hook、上下文压缩 Hook 和第 9 章的安全策略 Hook 串成一条管线，互不干扰。

> **失效边界：成本优化最容易踩的三个反效果**
> 1. **过于激进的滑动窗口压缩反噬缓存**：每跑几轮就把最早的消息裁掉重写，看似省下了一小截上下文长度，实际上每次裁剪都把 KV Cache 前缀彻底打碎，结果从 `0.1×` 缓存读退化为 `1.0×` 全价重算，总账单反而暴涨。工程上宁可攒到高水位线再做一次结构化 Compaction，也不要每轮微调历史前缀（架构推断）。
> 2. **静态降级路由得不偿失**：把需要复杂跨文件推理的步骤硬塞给弱模型，弱模型往往要反复重试多轮才勉强收敛甚至彻底失败，不仅拉低端到端 `pass^k` 稳定性 [10]，累计花费反而高过旗舰模型一把做对。
> 3. **单会话静态预算误杀长程异步任务**：给交互式问答设小额单会话上限很合理，但若给跨小时运行的代码重构或批量研究 Agent 设过紧的硬上限，往往在距离终点差一步时被一刀切死、前功尽弃。对长程任务，更合适的做法是“阶段软告警 + 人工/上游额度追加审批 + 绝对止损天花板”三档分级（工程经验）。
> 4. **常驻高频“心跳巡检”制造隐性账单黑洞**：很多个人助理或后台监控 Agent 喜欢配一条“每 5 分钟唤醒一次模型检查有没有新邮件/告警”的定时轮询。算一笔简单算术：每 5 分钟执行一次，30 天就是 $12 \times 24 \times 30 = 8,640$ 次空转推理，既烧穿预算又耗尽套餐速率限额。正确做法是**确定性前置过滤 + 干净新会话（Fresh Session）异常唤醒**：先用零 Token 成本的普通脚本或 Webhook 检测是否真的出现变更/逾期，仅在命中条件时才拉起一次干净的 Agent 会话，且一切正常时彻底静默（工程经验）。

---

## 11.4 生产运维 SLO 与故障排查清单

有了 OTel Trace 和缓存感知账本，生产值班手册就不再靠猜。下面是一份面向生产级 Agent 控制面的运维信号清单（表中触发方向与排查阈值标注为**工程经验**，落地时应按具体业务会话长度与定价模型校准基线）：

| 运维信号 | 核心观测来源 | 异常形态 | 第一排查动作 |
| :--- | :--- | :--- | :--- |
| **死循环 / 失控率** | `agent.stop_reason`（`doom_loop`、`max_steps`、`budget_exceeded` 占比） | 非正常终止占比突发攀升（工程经验：偏离 7 日基线即告警） | 按 `traceId` 拉取工具调用序列，定位是哪个工具报错文案模糊导致模型反复重试同一参数 |
| **KV Cache 命中率** | `SessionCostTracker.summary().cacheHitRatio` 与 `gen_ai.usage.cache_read.input_tokens` | 多轮会话命中率断崖式跌落（工程经验：长程会话偏离历史常态） | Diff 连续两轮发往模型的原始前缀：检查系统提示词动态变量、工具排序漂移、中间件改写历史消息或超过缓存 TTL |
| **单任务有效成本** | `totalCostUsd` / 任务成功数（结合 `pass^k` 验收口径 [10]） | 单次成功任务成本持续走高但模型单价未变 | 检查上下文是否出现未截断的大体积工具输出，或触发了过多嵌套子 Agent 扇出 |
| **推理 vs 工具耗时比** | `gen_ai.client.operation.duration` vs `agent.tool.duration_ms` | 端到端 P95 变慢但模型推理耗时正常 | 在 Trace 瀑布图里下钻慢工具 Span，排查外部 API 限流、沙箱冷启动或缺少并发调用 |
| **策略拦截频次** | `tool_call_blocked` 事件速率（`requiresApproval` / `deny`） | 短时间内同一会话或租户密集触发策略拒绝 | 优先排查是否遭遇间接 Prompt 注入试探，或工具描述与安全策略规则存在冲突 |

### 排障闭环：从线上事故到离线回归评测

当线上真的触发告警，最忌讳的做法是“对着模糊的用户投诉拍脑袋改两句 System Prompt 再重新上线”。依托第 8 章的只追加事件存储（`code-examples/src/runtime/event-store.ts`）与本章的 OTel `traceId`，标准排障流程可以收敛为四步闭环：

1. **按 Trace 定位坏步骤**：通过 OTLP 后端（Langfuse [2] 或 Arize Phoenix [3]）检索 `status = error` 或成本 Top-N 的 `invoke_agent` 根 Span，一眼锁定是哪一步模型推理开始跑偏，还是哪一次 `execute_tool` 返回了有毒或截断失真的内容。
2. **凭 `sessionId` 拉取完整事件日志**：从受控权限的 `JsonlEventStore` 读取该会话的确定性事件序列，在本地沙箱里零 Token 成本重放工具返回值与状态转移，无需在线上复现生产副作用。
3. **验证根因与最小修复**：确认属于工具报错信息缺乏可操作指引、上下文前缀被破坏，还是预算/步数护栏缺失后，在 Harness 代码或工具契约层完成最小化修复。
4. **回灌回归评测集**：按照 Anthropic 评测方法论 [9]，将这次真实生产失败轨迹脱敏后沉淀为一条永久的回归评测用例（Regression Eval），纳入 CI 门禁——确保同一个昂贵的坑，全团队这辈子只踩一次。

把可观测性、成本核算和评测回归串成这条闭环之后，Agent 就不再是一个“上线后只能祈祷它别发疯”的黑盒，而是一套可计量、可追责、可预测单位经济效益的工程系统。下一章，我们将把视野从单个 Agent 控制面内部拉向外部生态，拆解 2026 年已经分明成型的四层开放协议栈。

---

## 本章参考与出处

[1] OpenTelemetry. *OpenTelemetry Semantic Conventions for GenAI (`semantic-conventions-genai`)*. https://github.com/open-telemetry/semantic-conventions-genai — 支撑本章厂商中立的低基数 `gen_ai.*` Span 命名（`invoke_agent`、`chat <model>`、`execute_tool <name>`）、核心属性（`gen_ai.agent.invocation.root` [development 稳定度]、`gen_ai.response.finish_reasons`、`gen_ai.usage.cache_read.input_tokens`、`gen_ai.usage.cache_write.input_tokens`）、聚合指标（`gen_ai.client.token.usage`、`gen_ai.client.operation.duration`）及默认脱敏/opt-in 内容采集规范。

[2] Langfuse. *Langfuse: Open-Source LLM Engineering & OTel Observability*. https://github.com/langfuse/langfuse — 支撑本章支持 OpenTelemetry OTLP 协议接入的开源 Agent 追踪与评测后端选型。

[3] Arize AI. *Arize Phoenix: Open-Source AI Observability & Evaluation*. https://github.com/Arize-ai/phoenix — 支撑本章基于 OpenTelemetry 的开源轨迹追踪与排障分析平台选型。

[4] Anthropic (2025). *How we built our multi-agent research system*. https://www.anthropic.com/research/multi-agent-research-system — 支撑本章多 Agent 系统 Token 消耗约为普通聊天 15×、Opus 主编排 + Sonnet 子 Agent 分层路由在内部研究评测中相比单 Agent 基线取得 90.2% 相对提升，以及在 BrowseComp 评测方差分析中约 80% 性能方差可由 Token 用量解释的实证数据。

[5] Anthropic. *Prompt caching — Claude Platform Docs*. https://platform.claude.com/docs/en/build-with-claude/prompt-caching — 支撑本章 Cache Read `0.1×`（省 90%）、5 分钟 TTL 写入 `1.25×` 与 1 小时 TTL 写入 `2×` 的官方计费倍率，以及 `$0.57` vs `$3.00` 和 TTL 回本点算术分析。

[6] OpenAI. *Prompt caching — OpenAI API Docs*. https://developers.openai.com/api/docs/guides/prompt-caching — 支撑本章自动前缀 Prompt Caching 机制、静态前缀置顶原则及其对首 Token 延迟与输入成本的优化作用。

[7] Yichao "Peak" Ji / Manus (2025-07). *Context Engineering for AI Agents: Lessons from Building Manus*. https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus — 支撑本章将 KV Cache 命中率作为第一上下文工程指标、保持前缀稳定与历史严格只追加的生产实践。

[8] Anthropic (2025). *Effective context engineering for AI agents*. https://www.anthropic.com/research/effective-context-engineering-for-ai-agents — 支撑本章上下文压缩（Compaction）、按需加载与子 Agent 隔离等配合成本治理的上下文策略。

[9] Anthropic (2026). *Demystifying evals for AI agents*. https://www.anthropic.com/research/demystifying-evals-for-ai-agents — 支撑本章将线上真实失败轨迹沉淀为回归评测用例（Regression Eval）的运维评测闭环。

[10] Shunyu Yao et al. (2024-06-17). *τ-bench: A Benchmark for Tool-Agent-User Interaction in Real-World Domains*. https://arxiv.org/abs/2406.12045 — 支撑本章以 `pass^k` 口径衡量多轮任务连续稳定成功率并结合成本评估路由策略。
