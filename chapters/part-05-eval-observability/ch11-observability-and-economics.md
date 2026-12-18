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

本书第 2 章确立的架构边界在这里派上了大用场：核心循环 `runAgentLoop`（[agent-loop.ts](../../code-examples/src/core/agent-loop.ts)）保持极薄，只负责把运行期事实源源不断地发射到只追加的 `EventBus`（[events.ts](../../code-examples/src/core/events.ts)）。可观测性追踪器 `GenAiTelemetryCollector`、缓存感知成本账本 `SessionCostTracker` 以及轨迹持久化器 `JsonlEventStore` 都作为独立订阅者挂载在 `EventBus` 上，彼此解耦，互不侵入业务逻辑（详见图 11-1 的追踪隔离拓扑与图 11-2 的成本熔断闭环）。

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

### 架构剖析：OTel GenAI 语义采集与并发隔离

本书配套代码库 [telemetry.ts](../../code-examples/src/observability/telemetry.ts) 中的 `GenAiTelemetryCollector`（L34–L211）订阅第 2 章的共享 `EventBus`，把内部 `AgentEvent` 翻译为严格对齐 OTel GenAI 语义规范的内存 Span 树，并将 `captureContent` 默认锁定为 `false`。图 11-1 完整展示了共享总线的多会话并发隔离、三层低基数 Span 树与生产 OTLP 导出架构：

![图 11-1：OpenTelemetry GenAI SemConv 追踪树与共享 EventBus 隔离架构](../../assets/diagrams/ch11-otel-trace-tree.svg)

`GenAiTelemetryCollector.onEvent()`（[telemetry.ts](../../code-examples/src/observability/telemetry.ts)，L51–L210）将核心内部事件映射为精确的 Span 生命周期与属性契约：

| 订阅事件 | 低基数 Span 名 | 标准 `gen_ai.*` 属性 | `agent.*` 扩展与错误语义 |
| :--- | :--- | :--- | :--- |
| `run_started`（L53–L75） | `invoke_agent` | `gen_ai.operation.name = "invoke_agent"`、`gen_ai.provider.name`、`gen_ai.request.model`；仅 `isRoot !== false` 时写入 `gen_ai.agent.invocation.root = true` | `agent.session.id`；以 `sessionId` 为键存入 `activeRoots` |
| `model_call_started` / `model_call_failed`（L77–L114） | `chat <model>`（失败 Span） | `gen_ai.operation.name = "chat"`、`gen_ai.request.model`、标准 HTTP 状态码 `http.response.status_code` 与 `error.type` | 记录真实推理起止与 `agent.chat.duration_ms`、`agent.channel`，精准归因单渠道 429/5xx 故障 |
| `model_responded`（L116–L157） | `chat <model>` | `gen_ai.operation.name = "chat"`、`gen_ai.request.model`、`gen_ai.usage.input_tokens` / `output_tokens`、`gen_ai.usage.cache_read.input_tokens` / `cache_write.input_tokens`、`gen_ai.response.finish_reasons: string[]` | 还原真实 `startTimeMs → endTimeMs`、`agent.chat.duration_ms`、`agent.channel` 与 `agent.step`；仅开启 `captureContent` 时写 `agent.output.preview`；异常 `finishReason` 标 `status = "error"` |
| `tool_call_started`（L159–L182） | `execute_tool <name>` | `gen_ai.operation.name = "execute_tool"`、`gen_ai.tool.name`、`gen_ai.tool.call.id` | 仅当 `captureContent` 为真时写 `agent.tool.call.arguments`；以 `${sessionId}::${toolCallId}` 存入 `inflightTools` |
| `tool_call_completed`（L184–L194） | 闭合对应工具 Span | — | 写入 `agent.tool.duration_ms`、按 `result.isError` 标记状态并从 `inflightTools` 清理 |
| `run_finished`（L196–L208） | 闭合根 `invoke_agent` Span | — | 写入 `agent.stop_reason` 与 `agent.steps`；`stopReason` 为 `error` 或 `doom_loop` 时将根 Span 标红为 `status = "error"` 并释放 `activeRoots` |

落地这套追踪器时，务必守住五个生产级对齐细节（完整源码见 [telemetry.ts](../../code-examples/src/observability/telemetry.ts)）：
- **严格对齐 OTel GenAI 语义规范（L53–L156）**：缓存读写属性采用规范要求的点分拼写 `gen_ai.usage.cache_read.input_tokens` 与 `gen_ai.usage.cache_write.input_tokens`（而非错误的全下划线拼写）；`gen_ai.response.finish_reasons` 编码为 `string[]` 数组；`chat` Span 显式记录 `gen_ai.request.model`；`gen_ai.agent.invocation.root: true` 仅在 `event.isRoot !== false` 时写入（L61–L63），嵌套子 Agent 绝不写入 `false`。
- **低基数 Span 命名与干净的命名空间隔离**：Span 名固定为 `invoke_agent`、`chat <model>`、`execute_tool <name>`，绝不把 `sessionId` 或 `step` 拼进 Span 名里炸毁观测后端基数；所有 Harness 扩展字段统一放入 `agent.*`（`agent.session.id`、`agent.step`、`agent.channel`、`agent.chat.duration_ms`、`agent.output.preview`、`agent.tool.call.arguments`、`agent.tool.duration_ms`），不污染保留的 `gen_ai.*`。
- **多会话并发隔离，杜绝 Span 串扰（L38–L40、L72、L179、L191、L205）**：用 `activeRoots`（按 `sessionId` 索引）、`inflightChats`（按 `${sessionId}::${step}` 索引）与 `inflightTools`（按 `${sessionId}::${toolCallId}` 索引）追踪活跃 Span 并在结束时清理。哪怕多个并发或嵌套子 Agent 会话共享同一条 `EventBus`，Span 树也绝不会互相覆盖。
- **真实推理耗时与渠道级 429 归因（L85–L156）**：[agent-loop.ts](../../code-examples/src/core/agent-loop.ts) 在每次 `provider.generate()` 前发射 `model_call_started`，结束后实测 `durationMs` 并携带 `channel: config.provider.name` 写入 `model_responded`；推理失败（如上游返回 HTTP 429）时发射 `model_call_failed`。`GenAiTelemetryCollector` 据此还原真实的 `startTimeMs → endTimeMs` 耗时窗口与带 `http.response.status_code`、`agent.channel` 的错误 `chat` Span（回归验证见 [hardening-regression.test.ts](../../code-examples/tests/hardening-regression.test.ts)）；默认 `captureContent: false` 持续保障敏感内容不进 Span。
- **教学简化与生产补全的诚实边界**：`GenAiTelemetryCollector` 是零外部依赖的**内存 Span 采集器**，用于本地验证与架构演示；生产部署应切换至标准 OpenTelemetry Tracer 并经 OTLP 导出至 Jaeger、Langfuse、Arize Phoenix 或 Datadog，若需监控流式首字体验还应在首个流式 Chunk 到达时另行采集专门的 TTFT 指标。最后再次提醒：`captureContent: false` 仅作用于遥测 Span，不会自动清洗 `JsonlEventStore` 中的持久化工具事件。

> **失效边界：什么时候 OTel 全量追踪会反噬系统？**
> 1. **在生产环境盲目全局开启 `captureContent: true`**：不仅触发 PII 与密钥合规事故，还会让包含大段代码文件或网页抓取结果的 Span 体积急剧膨胀，直接打爆 OTLP Collector 内存与存储账单。生产排障应采用“骨架全量采样 + 敏感内容默认关闭 + 异常轨迹脱敏后定点采样”（工程经验）。
> 2. **把 Trace 当成业务状态机存储**：Span 导出通常是异步批处理、允许在背压时丢弃的观测通道，绝不能替代第 8 章 `JsonlEventStore` 或 Durable Execution 引擎作为崩溃恢复的数据源。

---

## 11.3 Agent 经济学：拆解平方级账单陷阱

看清了 Agent 在干什么之后，下一个尖锐的问题立刻浮现：**为什么单次对话看起来只花几分钱，跑成 Agent 之后账单却迅速攀升？**

### 数学直觉：无缓存多轮循环的 $O(T^2)$ 账单陷阱

大语言模型推理接口本身是无状态的。Agent 每往前走一步，都必须把系统提示词、工具 Schema 以及此前所有轮次的对话和工具输出整包重新发给模型。

做一道简单的等差数列算术题：假设静态前缀（系统提示词 + 工具定义）占 $S$ 个 Token，每轮循环新增的模型回复与工具输出平均占 $\Delta$ 个 Token。在**无缓存且无上下文压缩**的情况下，第 $t$ 轮（$t = 1, 2, \dots, T$）的输入 Token 为 $S + (t - 1)\Delta$，整次 $T$ 轮任务的累计输入 Token 为：

$$\text{TotalInput}(T) = \sum_{t=1}^{T} \bigl(S + (t - 1)\Delta\bigr) = T \cdot S + \frac{T(T - 1)}{2}\Delta = O(T^2)$$

把具体数字代进去感受一下威力：假设 $S = 10{,}000$ tokens，每轮读写代码或检索返回新增 $\Delta = 2{,}000$ tokens：
- 跑 **10 轮**：累计输入 $= 10 \times 10{,}000 + 45 \times 2{,}000 = 190{,}000$ tokens。
- 跑 **50 轮**（任务长度只增加 5 倍）：累计输入 $= 50 \times 10{,}000 + 1{,}225 \times 2{,}000 = 2{,}950{,}000$ tokens——**步数翻 5 倍，输入量暴涨 15.5 倍！**

如果再叠加多 Agent 协作，账单还会被乘数进一步放大。Anthropic 在披露其多 Agent 研究系统实践时给出了极具警示性的实测数据：该系统虽然在内部研究评测中显著超越单 Agent 基线，但多 Agent 整体消耗的 Token 约为常规单次聊天的 **15×** [4]。如果不在架构层压住单轮输入单价并管住步数上限，高并发上线之日就是预算击穿之时。

### KV Cache 命中率：Agent 成本的第一杠杆

好消息是，虽然第 $t$ 轮要重传前 $t - 1$ 轮的全部历史，但其中绝大多数前缀字节与上一轮**完全一致**。现代推理引擎正是利用这一点提供了 **Prompt Caching（KV Cache 前缀复用）**。需要保持数学诚实：因为缓存读取依然有正单价（如 `0.1×`），在没有上下文压缩限制历史长度时，累计输入费用随轮次 $T$ 增长**本质上仍是平方级 $O(T^2)$**，但 Prompt Caching 把二次项前面的系数硬生生压低了约一个数量级——再配合第 3 章的上下文压缩（Compaction）[8] 给窗口封顶，才能真正把长程账单稳住：

- **Anthropic Prompt Caching 计费规则** [5]：以基准未命中输入价为 `1.0×` 计，缓存命中读取（Cache Read）仅需 **`0.1×`（直降 90%）**；5 分钟 TTL 缓存写入为 **`1.25×`**，1 小时 TTL 缓存写入为 **`2×`**。
- **OpenAI 自动前缀缓存** [6]：只要把静态提示词、工具定义与固定上下文放在请求最前端，命中前缀缓存即可自动享受输入折扣，并同步缩短首 Token 生成延迟（TTFT）。

让我们用一组与配套单元测试（[security-eval-obs-proto.test.ts](../../code-examples/tests/security-eval-obs-proto.test.ts)，L197–L234）完全一致的算术来算清这笔账。下面仅对**输入侧 Token** 建模（暂不计输出 Token 与首次写入溢价）：假设某模型输入基准单价为 `$3 / 1M tokens`，某次长会话累计输入 `1,000,000 tokens`：

| 场景 | 未命中输入（`1.0×`） | 缓存读取（`0.1×`） | 输入总成本 | 相对倍数 |
| :--- | :--- | :--- | :--- | :--- |
| **缓存全失效（0% 命中率）** | 1,000,000 tokens（`$3.00`） | 0 tokens（`$0.00`） | **`$3.00`** | `5.26×` |
| **健康前缀缓存（90% 命中率）** | 100,000 tokens（`$0.30`） | 900,000 tokens（`$0.27`） | **`$0.57`** | `1.00×` |

完全相同的模型、完全相同的上下文内容，仅仅因为 KV Cache 命中率从 90% 掉到 0%，输入侧账单就从 **`$0.57` 暴涨到 `$3.00`**，凭空贵了五倍多。这也是为什么 Manus 团队在总结生产级上下文工程教训时，把 **KV Cache 命中率列为第一优化指标** [7]：
1. **静态前缀铁板一块**：绝不要在 System Prompt 头部拼入 `Current time: 2026-12-10 10:03:42` 这类每轮变化的字符串；时间信息应放在最后一条用户消息或工具返回里。
2. **工具定义稳定排序**：正如本书第 2 章 `runAgentLoop` 在组装 `activeDefinitions` 时按工具名做 UTF-16 码点确定性排序（`compareCodePoint`，`agent-loop.ts` L90–L93）一样，确保每轮发送给模型的工具 JSON Schema 在跨容器、跨区域 locale 下字节序完全确定，避免字典遍历顺序抖动击穿缓存。
3. **历史消息严格只追加（Append-Only）**：不要在对话中途修改或删除早期消息的字段——改掉第 2 轮的一个字符，第 3 轮到第 40 轮的缓存全部失效。

顺带算一下 Anthropic 两种缓存写入 TTL 的盈亏平衡点 [5]：
- **5 分钟 TTL（写入 `1.25×`）**：首次写入比普通输入多花 `0.25×`，而每次缓存读取比普通输入省 `0.90×`。只要同一前缀在 5 分钟内再命中 **1 次**，净收益即为 `0.90× - 0.25× = +0.65×`，立刻回本并省钱。
- **1 小时 TTL（写入 `2.0×`）**：首次写入多花 `1.0×`，只要 1 小时内再命中 **2 次**（省下 `1.80×`），即开始净赚。对于包含人工审批暂停（HITL）或长耗时构建工具、轮间间隔常超过 5 分钟的会话，1 小时 TTL 往往比 5 分钟频繁重建缓存划算得多。

### 模型分层路由与预算熔断

除了保住缓存命中率，生产系统还需要两道主动成本防线：

**第一道防线：模型选型经济学与任务分层路由——别盯 `$/MTok` 标价，盯「每成功任务总成本（Cost per Solved Task）」**。

控制 Agent 成本时，团队最容易犯的第一个错误，是按**每百万 Token 牌面单价（`$/MTok`）**选模型——看到某轻量模型输入便宜 5 倍就直接全量替换，结果上线后账单没降反升、任务成功率腰斩。原因在于 Agent 是多轮反馈循环，真正决定支出的公式是：

$$\text{Cost per Solved Task} = \frac{\text{单次尝试平均总成本（含未命中输入 + 缓存读写 + 隐藏思考与输出）}}{\text{任务真实通过率（}pass@1\text{ 或 }pass^k\text{）}}$$

一个标价便宜 5 倍的模型，只要因为工具参数填错、忽略约束或修改引入新 Bug 而多跑 8 轮重试（每多一轮都把整段上下文重付一遍），或者连续失败 3 次才勉强跑通，它的 **Cost per Solved Task** 往往反而高于旗舰模型 3–4 轮一把收敛（架构推断）。

真正成熟的生产系统不会拿一把锤子敲所有钉子，而是把**模型选型与推理预算（Reasoning Effort）**按任务边界切成四档（工程经验）：

| 选型档位 | 适用角色与任务特征 | 成本杠杆与核心指标 | 严禁错配的反例 |
| :--- | :--- | :--- | :--- |
| **0 档：零 LLM（确定性代码）** | 格式校验、正则/AST 扫描、心跳变更检测、明确规则路由 | 零 Token、毫秒延迟、100% 确定性 | 把本可 10 行脚本过滤的定时巡检交给大模型 5 分钟轮询一次 |
| **1 档：轻量 / 经济模型** | 离线语境头生成、单轮摘要提取、工单意图初筛、简单结构化转换；亦可用于**零思考预算的结构化前置分流**（在分配重型沙箱前把纯问答请求挡在轻量路径） | 吞吐高、单价极低，适合高并发批处理与无状态算子 | 让弱模型承担跨多文件代码重构或复杂多步工具规划 |
| **2 档：均衡主力模型（Workhorse）** | 并行只读 Subagent 检索、常规代码读写、文档问答与中等复杂度工具调用 | 速度、工具忠实度与缓存命中率最均衡（如 Anthropic 多 Agent 研究系统以 Opus 主编排 + Sonnet 子 Agent 取得 **90.2%** 相对提升 [4]） | 在长思考复杂排障或安全审计盲审中强省预算导致漏判 |
| **3 档：旗舰推理模型（按需调 `reasoning_effort`）** | 顶层规划、跨文件疑难排障、高风险决策、安全/并发盲审 | **一次收敛步数少**，叠加上下文前缀缓存 `0.1×` 读折扣后，复杂任务 TCO 反而最低；且同模型按步骤难度动态切换 `low / medium / high` 思考预算 | 对简单查文件步骤也全程启用最高思考深度（隐藏 Thinking Token 按昂贵输出价全额计费） |

把模型选型真正落到生产账单上，还要守住四条最容易被忽略的**隐性成本红线**（工程经验）：
1. **算全周期缓存账，不算裸单价**：模型 A 标价高 30% 但支持 `0.1×` 显式前缀缓存，模型 B 标价低却无稳定前缀缓存；在 20 轮编码会话里，A 的总输入花费反而更低。
2. **严控隐藏思考 Token 与输出倍率**：前沿推理模型的输出单价通常是输入的 3×–5×，且不可见的内部思考 Token 全部按输出价结算；必须给不同阶段配置差异化 `reasoning_effort` / `thinking.budget_tokens` 与 `max_tokens` 硬上限。
3. **工具调用忠实度就是钱**：模型只要在 JSON 参数、工具名或 `AGENTS.md` 约束上多犯一次低级错误，就要多付整轮输入 + 输出 + 工具等待延迟。上线前务必在自己的真实工具集上跑多轮评测（第 10 章），用 **Cost per Solved Task** 与 **`pass^k`** 联合定型。
4. **分层切模只发生在「会话边界」或「主/子 Agent 隔离边界」**：严禁在同一个长程多轮会话中途频繁把主循环在两个模型间来回热切——正如第 12 章所述，中途切模会瞬间打碎 Prompt Cache 前缀并丢失同厂推理态，把省下来的单价全赔回冷启动重算里。

**第二道防线：Harness 层预算熔断器。** 绝不能把“省钱”寄托在提示词里写一句“请尽量少调用工具”——一旦模型陷入幻觉死循环，提示词约束形同虚设。必须在 Harness 的确定性控制流（`beforeModelCall` Hook）里挂上不可绕过的预算闸门。

图 11-2 将 20 轮会话的 KV Cache 成本曲线（`$3.00` vs `$0.57`）、计费口径对齐以及预算熔断从“事后结算”到“呼叫前预留”的演进全景收束在一张图里：

![图 11-2：20 轮对话 KV Cache 成本经济学与预算熔断演进](../../assets/diagrams/ch11-cache-cost-economics.svg)

### 计费口径对账反例与预算熔断 Hook

完整的缓存感知成本账本 `SessionCostTracker` 实现在 [cost-tracker.ts](../../code-examples/src/observability/cost-tracker.ts)（含整数皮美元 `BigInt` 定点累计、5m/1h 分档缓存倍率计费、非法/冲突用量 Fail-Closed 保护、`attach()` 共享总线过滤与 `summary()` 命中率汇总；TTL 冲突低估反例见 [cases/cache-ttl-underbilling/](../../code-examples/cases/cache-ttl-underbilling/README.md)）。其中 `normalizeAnthropicUsage()`（`L81–L135`）处理四类最常见的缓存计费对账场景，一眼就能看懂为何必须 Fail-Closed：

| 上游返回的用量形态 | 常见朴素算账的错法 | `normalizeAnthropicUsage()` 的确定性裁决 |
| :--- | :--- | :--- |
| 常规响应：`input=200, read=1,000, write5m=400` | 直接拿 `input=200` 当总输入，命中率与费用严重失真 | 汇总为归一化总输入 `1,600`（对齐 OTel / OpenAI 口径） |
| 仅给声明总量与单一分档：`declaredTotal=1,000, write5m=300` | 忽略剩余 `700`，全部按廉价 5m 倍率少算账 | 精确反推出 `write1h = 700`，分别按 `1.25×` 与 `2.0×` 计价 |
| 分档之和与总量矛盾：`write5m=600, write1h=500, declaredTotal=1,000` | 静默取其一或覆盖，埋下账单漂移隐患 | 立刻返回 `{ missing: true }`，触发预算门禁 Fail-Closed 拦截 |
| 含负数、`NaN` 或超出安全整数上限 | 浮点数累加静默变成 `NaN`，预算熔断永久失效 | 标记 `missing: true` 记入 `unknownUsageTurns`，下轮前直接停机 |

再看挂载到主循环 `beforeModelCall` 阶段、采用整数皮美元定点数消除累计漂移并在缺失/异常用量时 Fail-Closed 止损的预算熔断 Hook `asBudgetGuardHook`（[cost-tracker.ts](../../code-examples/src/observability/cost-tracker.ts)，`L270–L293`）：

```ts
// 源码路径：code-examples/src/observability/cost-tracker.ts (L270–L293)
  /**
   * Post-turn budget guard hook: stops the loop before issuing a NEW turn once cumulative
   * settled spend reaches `maxBudgetUsd`, OR fail-closes if upstream omitted usage telemetry.
   */
  asBudgetGuardHook(): HarnessHooks {
    return {
      beforeModelCall: () => {
        if (this.unknownUsageTurns > 0) {
          return {
            stopReason: "budget_exceeded",
            abortReason: `Upstream omitted usage telemetry on ${this.unknownUsageTurns} turn(s); halting fail-closed under active budget cap $${this.maxBudgetUsd.toFixed(4)}`,
          };
        }
        if (this.totalCostPicodollars >= this.maxBudgetPicodollars) {
          const settledUsd = Number(this.totalCostPicodollars) / PICODOLLARS_PER_USD;
          return {
            stopReason: "budget_exceeded",
            abortReason: `Session cost $${settledUsd.toFixed(4)} reached budget cap $${this.maxBudgetUsd.toFixed(4)}`,
          };
        }
        return {};
      },
    };
  }
```

看看这套设计怎样严丝合缝地咬合进主循环，以及上线时必须清楚的边界（完整实现见 [cost-tracker.ts](../../code-examples/src/observability/cost-tracker.ts)）：
1. **`TokenUsage.inputTokens` 归一化契约、定点数累计与 5m / 1h 分档校验**：本书约定 `TokenUsage.inputTokens` 必须是**包含缓存读与缓存写在内的总输入 Token 数**（与 OpenTelemetry 和 OpenAI 口径一致），因此 `record()` 用 `totalInput - readTokens - totalWriteTokens` 还原未命中输入量，并分别按 `cacheWriteMultiplier`（5m，`1.25×`）与 `cacheWrite1hMultiplier`（1h，`2.0×`）以整数皮美元（`1e-12 USD`）定点数累计，在规定费率精度与安全整数范围内消除累计漂移；一旦遇到负数、`NaN`、或 5m/1h 分档之和与声明总量冲突，立即计入 `unknownUsageTurns` 触发 Fail-Closed 拦截。**Anthropic 原生响应里的 `usage.input_tokens` 不包含缓存读写**——必须先经 `normalizeAnthropicUsage()` 汇总归一化；多模型路由场景下应下沉至网关按 `attempt_id` 查分模型定价表（见第 12 章 §12.2）。
2. **回合后预算熔断、缺失用量 Fail-Closed 与呼叫前预留（L270–L293）**：`asBudgetGuardHook()` 挂载到 `beforeModelCall`，一旦累计已结算费用触及 `maxBudgetUsd` 或上游漏返回/返回异常 `usage`（`unknownUsageTurns > 0`），立即 Fail-Closed 返回 `stopReason: "budget_exceeded"` 阻止发出**下一轮**推理。注意它属于**回合后已结算熔断**：单次输入/输出极大的回合本身仍可能越过预算线。若业务要求“绝不允许单轮越界”的绝对硬顶，必须在发请求前按“预估输入成本 + `max_tokens` 最坏输出成本”做**预扣（Pre-flight Reservation）**，收到响应后再按真实 `usage` 多退少补。
3. **共享总线的多会话隔离**：构造函数提供可选参数 `sessionFilter`，当多条并发或嵌套会话共享同一条 `EventBus` 时，按 `sessionId` 过滤可防止不同任务的成本账本互相串账。
4. **与安全策略自由组合**：借助 [hooks.ts](../../code-examples/src/core/hooks.ts) 里的 `composeHooks()`，你可以把预算熔断 Hook、上下文压缩 Hook、第 9 章的安全策略 Hook 与 `onTurnEnd` 自检钩子串成一条管线，互不干扰。

当系统从纯文本 Coding Agent 扩展到**多模态生成与混合币种供应商**时，仅靠监听主循环 `model_responded` 还会漏掉一大块真实账单，须额外补齐**三条多模态成本归因口径**（工程经验）：
- **工具内直调模型 SDK 必须挂子 Span 防漏报**：图像/视频生成、音频合成、媒体理解与向量检索工具往往在工具函数内部直调外部 SDK，完全不经过主循环模型事件流。每次付费调用须在对应工具 Span 下挂载子 `generation` 或 `embedding` 观测；哪怕先生成了向量而后续检索失败，已产生的向量费用仍须保留；缺失真实用量时明确标为未知或估算，严禁填 `0`。
- **视觉透传工具归主模型，禁止重复计费**：仅负责读图、缩放后把图像内容透传给主 LLM 的工具本身没有独立推理费用，其视觉 Token 账单由后续主模型 `llm-call` 承担，切忌在工具层再计一次造成双算。
- **跨币种先按原值换汇再统一舍入，并拆清三套口径**：同时接入美元按 Token 计价与按非 Token 单位、以非美元币种计价的供应商时，**不要先把原币种金额做小数截断再乘汇率**（小额单价会放大累计舍入误差），应留存原币种 `nativeAmount`/`nativeCurrency`、汇率与 `priceVersion`，按 $\text{USD}_{\text{total}} = \operatorname{round}_p\left(\sum_i \text{amount}_i \times \text{rate}_i\right)$ 汇总后再舍入（若用于财务级精确结算，须像 [cost-tracker.ts](../../code-examples/src/observability/cost-tracker.ts) 一样采用定点整数或十进制定量算术）；同时，**供应商成本、面向用户的收费与第 4 章的任务调用次数配额**必须维持为三套独立口径，不混为一谈。

> **失效边界：成本优化最容易踩的四个反效果**
> 1. **过于激进的滑动窗口压缩反噬缓存**：每跑几轮就把最早的消息裁掉重写，看似省下了一小截上下文长度，实际上每次裁剪都把 KV Cache 前缀彻底打碎，结果从 `0.1×` 缓存读退化为 `1.0×` 全价重算，总账单反而暴涨。工程上宁可攒到高水位线再做一次结构化 Compaction，也不要每轮微调历史前缀（架构推断）。
> 2. **静态降级路由得不偿失**：把需要复杂跨文件推理的步骤硬塞给弱模型，弱模型往往要反复重试多轮才勉强收敛甚至彻底失败，不仅拉低端到端 `pass^k` 稳定性 [10]，累计花费反而高过旗舰模型一把做对。
> 3. **单会话静态预算误杀长程异步任务**：给交互式问答设小额单会话上限很合理，但若给跨小时运行的代码重构或批量研究 Agent 设过紧的硬上限，往往在距离终点差一步时被强制中止、前功尽弃。对长程任务，更合适的做法是“阶段软告警 + 人工/上游额度追加审批 + 绝对止损上限”三档分级（工程经验）。
> 4. **常驻高频“心跳巡检”制造隐性账单黑洞**：很多个人助理或后台监控 Agent 喜欢配一条“每 5 分钟唤醒一次模型检查有没有新邮件/告警”的定时轮询。算一笔简单算术：每 5 分钟执行一次，30 天就是 $12 \times 24 \times 30 = 8,640$ 次空转推理，既推高费用又耗尽套餐速率限额。正确做法是**确定性前置过滤 + 干净新会话（Fresh Session）异常唤醒**：先用零 Token 成本的普通脚本或 Webhook 检测是否真的出现变更/逾期，仅在命中条件时才拉起一次干净的 Agent 会话，且一切正常时彻底静默（工程经验）。

---

## 11.4 生产运维 SLO 与故障排查清单

有了 OTel Trace 和缓存感知账本，生产值班手册就不再靠猜。下面是一份面向生产级 Agent 控制面的运维信号清单（表中触发方向与排查阈值标注为**工程经验**，落地时应按具体业务会话长度与定价模型校准基线）：

| 运维信号 | 核心观测来源 | 异常形态 | 第一排查动作 |
| :--- | :--- | :--- | :--- |
| **死循环 / 失控率** | `agent.stop_reason`（`doom_loop`、`max_steps`、`budget_exceeded` 占比） | 非正常终止占比突发攀升（工程经验：偏离 7 日基线即告警） | 按 `traceId` 拉取工具调用序列，定位是哪个工具报错文案模糊导致模型反复重试同一参数 |
| **KV Cache 命中率** | `SessionCostTracker.summary().cacheHitRatio` 与 `gen_ai.usage.cache_read.input_tokens` | 多轮会话命中率断崖式跌落（工程经验：长程会话偏离历史常态） | Diff 连续两轮发往模型的原始前缀：检查系统提示词动态变量、工具排序漂移、中间件改写历史消息或超过缓存 TTL |
| **单任务有效成本（Token + VM）** | `totalCostUsd` + 云端沙箱 `vm_seconds` / 任务成功数（结合 `pass^k` [10]） | 单次成功任务总成本走高但模型单价未变 | 检查大体积工具输出、过多子 Agent 扇出，以及审批等待期未及时关机导致的**空闲 VM 空转**（见第 12 章） |
| **推理 vs 工具耗时比** | `gen_ai.client.operation.duration` vs `agent.tool.duration_ms` | 端到端 P95 变慢但模型推理耗时正常 | 在 Trace 瀑布图里下钻慢工具 Span，排查外部 API 限流、沙箱冷启动或缺少并发调用 |
| **策略拦截频次** | `tool_call_blocked` 事件速率（`requiresApproval` / `deny`） | 短时间内同一会话或租户密集触发策略拒绝 | 优先排查是否遭遇间接 Prompt 注入试探，或工具描述与安全策略规则存在冲突 |

### 排障闭环：从线上事故到离线回归评测

当线上真的触发告警，最忌讳的做法是“对着模糊的用户投诉凭直觉改两句 System Prompt 再重新上线”。依托第 8 章的只追加事件存储（[event-store.ts](../../code-examples/src/runtime/event-store.ts)）与本章的 OTel `traceId`，标准排障流程可以收敛为四步闭环：

1. **按 Trace 定位坏步骤**：通过 OTLP 后端（Langfuse [2] 或 Arize Phoenix [3]）检索 `status = error` 或成本 Top-N 的 `invoke_agent` 根 Span，一眼锁定是哪一步模型推理开始跑偏，还是哪一次 `execute_tool` 返回了有毒或截断失真的内容。
2. **凭 `sessionId` 拉取完整事件日志**：从受控权限的 `JsonlEventStore` 读取该会话的确定性事件序列，在本地沙箱里零 Token 成本重放工具返回值与状态转移，无需在线上复现生产副作用。
3. **验证根因与最小修复**：确认属于工具报错信息缺乏可操作指引、上下文前缀被破坏，还是预算/步数护栏缺失后，在 Harness 代码或工具契约层完成最小化修复。
4. **回灌回归评测集**：按照 Anthropic 评测方法论 [9]，将这次真实生产失败轨迹脱敏后沉淀为一条永久的回归评测用例（Regression Eval），纳入 CI 门禁——确保同类昂贵故障在全团队只发生一次。

下表浓缩了四起来自云端生产实战的典型事故复盘（已脱敏，工程经验），把它们直接转成可证伪的回归断言，能帮团队绕开最耗时的排障弯路：

| 生产事故现象 | 酿成故障的错误假设 | 核心修复与守住的不变量 | 回归验证与衔接章节 |
| :--- | :--- | :--- | :--- |
| **多图请求连续 413 重试失败** | “上下文 Token 窗口还有余量，请求一定能发出去；报 413 压缩重试就行” | 序列化后按真实传输字节封顶，把 HTTP `413` 独立归类为 `payload_too_large`（禁原样重试、禁切换部署重放）；超大附件先在无网沙箱抽帧缩放后再重建请求 | [bounded-request-body.ts](../../code-examples/src/gateway/bounded-request-body.ts) 与第 2 章 §2.3：本地 413 上游调用为 `0`，上游 413 零切换 |
| **事件流中途静默，管理层三次查态超时判失败** | “事件流没收到完成事件，或查询接口超时，就代表模型没跑完；或反过来凭子工具成功直接放行” | 先在线补查终态；必要时确证旧执行进程彻底停止，再离线读取同一轮持久化的原生会话终态核对（仍须过产物校验，禁止凭单次子工具回执绕过终态验真） | 衔接第 8 章 §8.3：停止未确证、身份冲突或证据损坏均不得转成功 |
| **版本回退出现 `A → B(失败) → A` 假就绪/403 漂移** | “按内容缓存住曾经成功的回执，就代表远端此刻仍处于该健康版本” | 禁止永久缓存失败 Promise；把“历史曾成功”与“远端当前健康运行目标版本”解耦，跨版本回退先核对远端版本并恢复本地就绪态 | [durable-runner.ts](../../code-examples/src/runtime/durable-runner.ts) `decideRevisionAction` 与第 8 章 §8.5：历史 A 成功不能覆盖当前异常或回退态 |
| **某上游兼容端点 / 第三方转发层把循环诊断伪装成正常回复流透出** | “只要 HTTP 200 且收到 assistant 文本增量，就是模型正常输出” | 在协议入口用增量 UTF-8 解码 + SSE 事件级解析，仅针对 assistant 文本起始前缀精准识别已知诊断模板（失配即完整释放暂存文本，同步覆盖快照与非流式），命中即判任务失败且不推进成功检查点 | 衔接第 12 章 §12.2「原生协议透传」：跨分片命中，正文引用与工具参数零误伤，真实错误留存结构化诊断 |

> **一线手记（Keith）：高频心跳账单陷阱、异常静默哨兵，以及“429 排障先于改 Prompt”**
>
> 生产跑久了你会发现，导致预算超支和成功率下滑的元凶，很多时候根本不是模型不够聪明，而是两个最容易被忽略的运维习惯：
>
> - **拆掉高频常驻心跳，改用异常静默哨兵**：很多后台助理默认配一个“每 5 分钟巡检一次”的常驻心跳，听着轻巧，按 30 天一算就是 **8,640 次**空转调用——既白烧按量账单，又悄悄把包月额度吃干抹净，结果白天真要干活时先撞上限额墙。我现在一律改成**事件驱动触发**，或者用 **`freshSession: true` 定时哨兵**（每次起干净上下文，不滚雪球）：**一切正常时彻底静默，绝不发“目前无异常”的废话刷屏**；更进一步，如果某条哨兵连续 **5 次**推送都无人互动，系统会主动问我“要不要降频或直接关掉”，把无效成本和注意力噪音一起掐死在源头。
> - **线上指标波动，先查 429 与路由，最后才碰全局 Prompt**：一旦成本飙升或成功率骤降，最危险的膝跳反射就是立刻去改全局 System Prompt。真实排障顺序必须反过来——**先查队列与配额（尤其是 TPM `429` 限流）、模型路由和重试降级链，最后才动 Prompt**。我在真实观测里多次见过这种假象：全局失败率突然飙高，大伙差点把好好的提示词推倒重写，结果按渠道一拆才发现，纯粹是**某单一外部渠道触发了 `429` 限流**把整体均值拖下了水；此时盲目改 Prompt 只会越改越乱。同样地，复盘缓存命中率和 Token 账单时，千万别拿一个全局平均值糊弄自己——必须把**首轮（冷启动 / 写缓存）与续轮（缓存读复用）**拆开，再把 **P75 / P80 / P95** 分位摊在桌面上，异常藏在哪里一眼就能看穿。

把可观测性、成本核算和评测回归串成这条闭环之后，Agent 就不再是一个“上线后只能祈祷它别发疯”的黑盒，而是一套可计量、可追责、可预测单位经济效益的工程系统。下一章（第 12 章），我们将补齐“Harness 之外、业务之下”的三块生产基础设施拼图——**面向 Agent 的模型网关（中转代理）、Agent 上云调度与 Harness 发布工程**，从中小团队的务实省钱实账一路演进到多租户生产平台。

---

> **2026 生态版本快照**
>
> - **核心经济学与运维法则**：无缓存多轮对话的 $O(T^2)$ 输入膨胀、以静态前缀稳定性和只追加历史保住 KV Cache 命中率、EventBus 观测解耦、默认隐私（Privacy by Default）、预算熔断（回合后结算 vs 呼叫前预留），以及“先查限流路由再改 Prompt + 拆分首轮/续轮与 P75/P80/P95”的排障秩序，决定了 Agent 系统的长期单位成本。
> - **2026 年末生态锚点**：本章引用的缓存计费倍率与规范状态锚定于 2026 年末公开文档——包括 Anthropic Prompt Caching 计费倍率（读 `0.1×`、5 分钟写 `1.25×`、1 小时写 `2.0×`）、OpenAI 自动前缀缓存、OpenTelemetry GenAI 语义规范（当前仍处 `development` 稳定度，含 2026 年 12 月合入的 `gen_ai.agent.invocation.root`），以及 Langfuse / Arize Phoenix 的 OTLP 接入支持。具体单价、缓存 TTL 与 OTel 属性稳定度会随版本演进，上线核算前请核对当期官方价目表与规范，完整出处索引见 [附录 B](../../appendix/appendix-b-references.md)。

---

## 动手练习

1. **实测 OTel GenAI 语义对齐与多会话并发隔离**：进入 `code-examples/` 运行 `npm test`，细读 [security-eval-obs-proto.test.ts](../../code-examples/tests/security-eval-obs-proto.test.ts)（L197–L234）。接着基于 [telemetry.ts](../../code-examples/src/observability/telemetry.ts) 编写一条并发用例：在共享 `EventBus` 上交错发射根会话（`isRoot: true`）与嵌套子会话（`isRoot: false`）的事件，验证两者 `traceId` 与 `inflightTools` 互不串扰、子会话不写入 `gen_ai.agent.invocation.root`、`captureContent: false` 时 `agent.output.preview` 与工具参数严格为 `undefined`，且当会话以 `doom_loop` 结束时根 Span 自动标红为 `status: "error"`。
2. **量化缓存失效惩罚与扩展呼叫前预算预留**：使用 [cost-tracker.ts](../../code-examples/src/observability/cost-tracker.ts) 的 `SessionCostTracker` 模拟一段 20 轮会话，对比 90% 缓存命中与 0% 命中（模拟头部混入动态时间戳）下的 `summary()` 成本差距，并验证 5m（`1.25×`）与 1h（`2.0×`）写入档位拆算（参考 [steering-and-gateway.test.ts](../../code-examples/tests/steering-and-gateway.test.ts)）；最后动手把 `asBudgetGuardHook()`（L270–L293）改造成支持**分模型定价表**与**呼叫前预留（Pre-flight Reservation）**的绝对硬顶守卫。
3. **实测真实推理耗时与单渠道 HTTP 429 故障切片**：参考 [hardening-regression.test.ts](../../code-examples/tests/hardening-regression.test.ts) 与 [telemetry.ts](../../code-examples/src/observability/telemetry.ts)（L85–L156），使用两个命名不同的 `ModelProvider`（`channel-primary-us` 模拟 20 ms 正常响应，`channel-backup-eu` 抛出 `Provider returned HTTP 429: rate_limit_exceeded`）在共享 `EventBus` 上各跑 10 次会话（其中第 1 步记为首轮、第 2 步记为续轮），编写聚合脚本按 `agent.channel` 与 `agent.step === 1` / `> 1` 切分输出成功数、错误数及 `agent.chat.duration_ms` 的 **P75 / P80 / P95**。**期望验收结果**：`channel-primary-us` 错误率为 `0%` 且 `endTimeMs > startTimeMs`；`channel-backup-eu` 的 `chat` Span 精确带有 `status === "error"`、`http.response.status_code === 429` 与 `error.type === "http_429"`，一目了然地把单渠道限流与全局 Prompt 问题区分开来。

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
