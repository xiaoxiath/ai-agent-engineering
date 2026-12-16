# 第 12 章 生产基础设施平台：模型网关、Agent 上云与发布治理

> **故障现场（教学合成场景）**：一家二十人的研发团队为了省下月度大模型账单，周一一口气做了两件事：第一，把全员 Coding Agent 切到一个通用的“统一 OpenAI Chat Completions 轮询中转站”，打算把几家账号的额度打通；第二，把后台 PR 自动修复 Agent 搬上了云服务器，为省事让每台容器一直挂着等工程师审批。结果不到三天，三个意外同时爆发：Prompt Cache 命中率从 87% 掉到 3%，月账单不降反涨接近 5 倍；多轮深度思考任务隔三岔五报 `400` 签名校验失败，或者中途 70 秒长思考被负载均衡器 60 秒超时掐断后静默重试，把同一个补丁重复写了两次；更糟糕的是，周五下午挂起的 18 台沙箱虚拟机整整空转了一整个周末，周一云账单比 Token 账单还贵。

从第 1 章到第 11 章，我们把单会话 Harness、上下文与工具、沙箱隔离、事件溯源控制面、安全边界、评测与经济学逐块拼齐了。但真要把 Agent 从“个人电脑上的命令行工具”推成“团队日常依赖、账单可控、升级稳健”的生产基础设施，还会遇到“Harness 之外、业务之下”的三块关键拼图：**模型网关（中转代理）**、**Agent 上云调度**与**Harness 版本化发布治理**。

本章遵循一条务实原则：**先算中小团队的实账，再按规模分阶演进**。大多数团队并不需要第一天就上 Kubernetes 多活集群或分布式账本——先用最薄的正确设计把最容易白花掉的成本大头省下来（工程经验），等真实并发与合规压力长出来，再平滑升级到下一档。

---

## 12.1 Agent 平台为何既不同于传统微服务，也不同于通用 Chat 代理

把 Agent 当成普通 Web 微服务或无状态聊天机器人来运维，是生产事故的头号温床。两者在物理特性上有五条本质差异：

| 维度 | 传统 Web 微服务 / 通用 Chat 代理 | 生产级 Agent 运行时平台 |
|---|---|---|
| **单单元状态** | 无状态，请求毫秒级结束 | 几 GB 工作区（代码、依赖、构建缓存）+ 多轮对话与工具状态，会话跨分钟乃至数小时 |
| **时间分布** | 持续在做 CPU/IO 计算 | **绝大部分时间在等待**（等 LLM 首字、等长思考、等 CI、等人类审批） |
| **背后隐藏状态** | 任意实例均可轮询承接 | 每条会话背后挂着三份隐形状态：**上游 KV Cache 驻留槽位**、**推理签名态**与**限流/配额态** |
| **发布与重启** | 滚动更新，30 秒 `SIGTERM` 足够 | 会话里可能跑着 20 分钟的测试或半截副作用，强杀即断链或留孤儿资源 |
| **账单结构** | 按请求量线性增长 | **Token 账单 + 沙箱 VM 秒数**双账本，哪一头“空转”都会呈平方级（$O(T^2)$，第 11 章）或持续线性失控 |

### 中小团队见效最快的四个降本杠杆（先算实账，再谈高可用）

对于 3–50 人的中小团队和创业公司，省钱、少折腾、防死循环刷爆信用卡，往往比“千级并发多活”重要得多。把账算到**每成功完成一个任务的有效总成本（Cost per Successful Task）**上，在缓存长期失守的团队里，真正能省下大头的只有四个杠杆（工程经验）：

1. **守住 Prompt Cache（零副作用省大头）**：别用轮询把多轮会话打散到不同上游账号，别在系统提示里塞动态时间戳，也别在单条多轮会话中途反复横跳切换模型。套用第 3 章的 20 轮算例，仅守住缓存粘滞就能避免双池轮询白多花约 **44%**（`1.44×`），极端池数轮询每轮击穿重写更会飙升至 **6.8 倍**，且守住缓存不损失任何模型智力。
2. **按“任务边界”而非“轮次中途”做模型分层**：主循环与疑难根因排查用旗舰模型；只读代码检索 Subagent、日志摘要、单测补全、夜间批量回归评测在**任务或子会话边界**切到高性价比快模型，异步离线批量任务走厂商 **Batch API（通常直降 50%）**。
3. **用轻量单机网关管住多 Key、授权端点与预算上限**：中小团队不必一上来就搭 Redis + 集群网关——一台几十元每月的云主机跑单机 Go 网关（如单实例 **`New API`** [2]、单机 **`Bifrost`** [15]，或严格关闭订阅轮换与跨协议转换的可选轻量代理 **`yetone/magpie`** [1]），把官方企业 API Key、正规团队/企业计划与云厂商授权端点池化管理，配齐成员虚拟 Key 月度硬限额与同协议族 Failover，半天即可上线（注意：个人消费级订阅仅限本人设备自用，不应共享给多人团队）。
4. **云端沙箱“回合末即关机”，消灭空闲 VM 账单**：初期不必追求毫秒级复杂热池，只要把依赖预装进基础镜像，并在每轮交权等人类回复前自动落盘检查点、立刻释放虚拟机，就能把云端空转成本压到趋近于零。

下表给出贯穿本章的**三档团队规模演进参考**（工程经验），读者可按自己当前的真实规模对号入座，切忌超前堆叠复杂度：

| 能力模块 | 1–5 人小队 / 独立开发者 | 10–50 人创业 / 中小企业 | 中大型多租户对外生产 |
|---|---|---|---|
| **模型接入与中转** | 官方直连 + SDK 重试，或本机透明侧车代理（可选 `yetone/magpie`） | 单节点 Go 轻量网关（单实例 `New API` / `Bifrost` / 锁版本且关跨协议转换的 `magpie`）+ 成员虚拟 Key 限额 | 多副本无状态集群网关（外置 Redis 亲和 + 分布式限流 + 财务级账本） |
| **执行与上云** | 本地 Worktree + 受限沙箱（第 6、7 章） | 预装基础镜像 + 回合末落盘自动关机 + 硬超时兜底 | 三层快照 + 同质 Warm Pool + 三平面解耦 + Graceful Drain & Reaper |
| **发布与治理** | Git Tag + 本地回归评测 | Harness 配置定版 + 离线 `pass^k` 门禁 + 一键回滚 | 不可变 Bundle + 按会话钉住 + 金丝雀自动护栏回滚 |

---

## 12.2 模型网关（中转代理）：原生透传、缓存亲和与 SSE 提交点

全书在第 1 章确立了三层架构，进入生产后，在 Harness 与 Model 之间自然长出一层薄而关键的数据面：**Control Plane 管会话，Model Gateway 管调用**。它与第 6 章的 Egress Proxy 是同一套“出口咽喉”设计哲学——前者守模型出口（托管真实 API 密钥、路由、限流与计量），后者守工具出口。图 12-1 展示了生产级 Agent 模型网关的数据面流水线与四档演进阶梯：

![图 12-1：面向 Agent 的模型网关数据面与四档演进阶梯](../../assets/diagrams/ch12-model-gateway-architecture.svg)

### 1. 第一铁律：原生协议透传（“可以看、不能改”）

许多团队搭中转站的第一直觉是“把所有厂商统一翻译成 OpenAI Chat Completions 格式”，结果放在现代 Agent 上会触发三档不同烈度的事故：

| 被丢弃或改写的协议字段 | 强转 Chat Completions 后的真实后果 | 事故分档 |
|---|---|---|
| Anthropic `thinking` / `redacted_thinking` 块与 `signature` [3] | 续接中的工具循环里，最后一条 assistant 消息缺少 `thinking` 块，或签名/块顺序被改动，都会直接报 `400`；更早的历史轮次是否需要保留随 Claude 模型代际有所差异，整段漏传轻则丢失前置推理链、重则影响多轮一致性 | **硬故障 / 静默降智** |
| Gemini `thoughtSignature`（含带签名的空文本 Part）[4] | 依具体模型与 API 路径（如 Gemini 3 函数调用多轮续接与 Interactions API）严格度不同：必传路径一旦缺失会直接返回 `400`，合并 Part 或重排调用即破坏推理续接 | **硬故障 / 断链** |
| OpenAI Responses `reasoning.encrypted_content` 与 `previous_response_id` [5] | 无状态（`store=false` / ZDR）多轮推理链断裂；加密内容绑定具体 Project/Azure 实例，跨实例轮询解密失败 | **硬故障 / 断链** |
| Anthropic `cache_control` 断点、1h TTL 与 `anthropic-beta` 请求头 [6][7] | 网关按白名单丢弃头或剥离断点，命中率归零、长上下文或新特性无报错静默失效 | **静默涨价 / 特性丢失** |

因此，面向 Agent 的网关第一原则是 **Native Passthrough（原生透传）** [7][8]：
- **按 `(协议族, 模型, 能力)` 路由，而不是只按模型名路由**：Claude Code 官方网关契约已明确要求实现 `/v1/messages` 并原样转发 `anthropic-beta` 与 `anthropic-version` [7]；跨平台（如 Anthropic 直连到 Bedrock / Vertex）只做最小方言映射，不经 Chat Completions 中转。
- **旁路观测、不动原字节**：计量与审计在旁路解析 SSE，转发给客户端的原始事件帧（含 `signature_delta` 与 `thoughtSignature`）必须逐字节保真。
- **Harness 内部消息表示保留不透明块**：正如本书配套 [types.ts](../../code-examples/src/core/types.ts)（L35–L45 `OpaqueReasoningBlock`）所示，Harness 的消息契约必须允许挂载供应商原生的不透明推理块，并**仅在同一供应商族内原样回放**；跨供应商切换模型时则主动剥离旧推理块并成对重映射工具调用 ID（可对照 `pi` 源码 `transform-messages.ts` 的显式降级策略）。
- **透传铁律的显式例外边界**：默认严守逐字节透明转发；仅当确需治理上游供应商或中转层协议异常（例如第 11 章 §11.4 事故表所述，某中转代理将循环诊断伪装成正常文本流下发）时，才允许在明确限定的协议适配层做增量 UTF-8 与 SSE 事件级拦截，且依然必须原样保留全部未知字段、签名与加密推理块（工程经验）。

### 2. 缓存亲和与推理亲和路由：为什么轮询等于主动加价

主流云厂商的 Prompt Cache 严格绑定账号/组织（甚至部署区域），OpenAI 还会按前缀哈希路由到具体后端槽位 [6][9]。如果你图省事，用 $N$ 路轮询把同一条 20 轮会话打散到 $N$ 个账号上，每多切到一个冷槽位就要重新交一次 `1.25×` 的冷写学费（池子越大，每轮命中率越低）。

套用第 3 章的 20 轮算例看实账：单池粘滞只要 **75,500** 计费单位；哪怕只是最常见的 **2 池交替轮询**（5 分钟 TTL 内两池各热起一次，但每轮增量仍要冷读），账单也会涨到 **108,850** 单位（**1.44×**）；大池轮询或前缀被改写导致逐轮击穿的最坏情况，更会飙到 **512,500** 单位（整整贵出 **6.8 倍**）。顺带还有一个反直觉的白捡红利：Anthropic 的每分钟输入限流（ITPM）**不计缓存命中的输入 Token** [10]——把缓存亲和做好，不只省钱，还等于**免费给限流配额扩容**。

工程落地要点如下：
- **三级亲和键优先级**：优先取显式会话标识（如 `x-session-id`、`x-claude-code-session-id`、`prompt_cache_key` [9]），其次取稳定前缀指纹 `sha256(system + tools + 首条 user)`，最后退回租户 ID。
- **算法与 TTL 对齐**：采用 Rendezvous（HRW）一致性哈希（池子扩缩容时迁移量最小），Pin 表 TTL 必须对齐真实缓存 TTL（5 分钟或 1 小时，切忌写死 300 秒导致 1 小时缓存提前飘走）；同会话高并发 Subagent 扇出时按 `session:sub-{i}` 分桶，避免单槽位超过厂商并发上限触发溢出（OpenAI 文档提示同组 `prompt_cache_key` 超过约 15 RPM 时可能溢出至额外机器 [9]）。
- **区分软亲和、硬亲和与合规硬边界**：KV Cache 是**软亲和**（切走只是变贵）；加密推理态与 `previous_response_id` 是**硬亲和**（跨账号/实例无法解密或续接）；而 **ZDR（零数据留存）与地域驻留是硬过滤条件**——合规过滤必须在路由打分之前执行，故障切换宁可返回 `503` 也绝不越界降级到非合规上游。
- **有损漂移（Graceful Failover）与滞回**：遇到携带短 `retry-after` 的 429 时，交互请求应权衡“原地等待几秒”与“切去冷节点重付 1.25× 写入费 + 冷启动延迟”；529 属于供应商全局过载信号，应按供应商粒度熔断而非只摘单个 Key；一旦漂移成功，立即把会话**重 Pin（re-pin）**到新部署并施加滞回，防止下一轮立刻弹回抖动节点。

### 3. 长推理 SSE 代理的「提交点（Commit Point）」状态机

开启深度思考（Extended Thinking / Reasoning）后，模型可能在吐出第一个正文 Token 前静默推理 30–120 秒。AWS ALB 默认空闲超时（idle timeout）与 Nginx `proxy_read_timeout` 均为 60 秒，Cloudflare 代理读超时为 **125 秒** [11]（注意纠正网上流传的 100 秒旧值）。流式代理必须同时守住保活、提交边界、背压与取消止损四件事（如图 12-2 所示）：

![图 12-2：长推理 SSE 代理的提交点状态机与断流止损](../../assets/diagrams/ch12-sse-commit-point-state-machine.svg)

1. **防空闲断连与零缓冲**：关闭下游代理缓冲（`X-Accel-Buffering: no`、`Cache-Control: no-cache, no-transform`）并禁用 gzip；在已提交的静默期间每隔约 15 秒向下游发送一行标准 SSE 注释 `: keepalive\n\n` 保活。
2. **以「提交点」划清能不能静默切上游**：在向客户端写出第一口语义正文之前（`PRE_COMMIT`），网关先在有界缓冲区（如 64 KiB 上限）里暂存 `message_start` 和 `ping`。只要还没提交、且上游吐出的是可重试错误（`503`/`529`、建连失败或首包前的 `overloaded_error`），网关就能干脆掐掉旧请求、无缝切去健康上游。
   这里有两条硬例外：① 撞上 `invalid_request_error` 这种参数错，换十家上游也还是错，直接原样透传绝不盲目切换；② 首包前的注释/`ping` 堆满 64 KiB 必须提前冲刷防爆内存。**而一旦跨过提交点进入 `COMMITTED` 态，严禁静默重试**——把两个模型的半截回答硬缝在一起，轻则拼出前后矛盾的撕裂文本，重则触发两次 `tool_use` 造成重复计费；此时只能如实透传结构化 `event: error`，交给第 8 章的检查点恢复接手。
3. **HTTP 状态码会撒谎**：Anthropic 等厂商可能在返回 `HTTP 200` 建立 SSE 后，在流中途推送 `overloaded_error` 事件 [12]；熔断器必须把流中途错误计入失败率，不能只盯 HTTP 状态码。
4. **客户端断开立即向上游发 `Abort` + 下游背压**：浏览器关闭或用户点击停止时，必须立刻沿 `AbortController` 链切断上游连接止损（Anthropic 计费说明指出中途断连仍可能产生费用 [13]）；下游消费慢时严格遵循 `res.write()` 返回 `false` 后等待 `drain` 的背压纪律，防止单条慢连接把网关内存打爆。

本书配套实现 [model-gateway.ts](../../code-examples/src/gateway/model-gateway.ts) 把这套状态机落成了零外部依赖的本地 HTTP 网关（含 `StickyAffinityRouter` 与 `NativeModelGateway`，封死 `redirect: "manual"` 防 ZDR 重定向逃逸、RFC 9110 逐跳头剥离、异常断流识别与缺失用量打标 `usageSource: "missing"`；回归测试见 [hardening-regression.test.ts](../../code-examples/tests/hardening-regression.test.ts) 与 [v21-contracts.test.ts](../../code-examples/tests/v21-contracts.test.ts)）。四种流式边界处置规则收口如下：

| 网关当前状态 | 上游事件 / 条件 | 确定性动作 | 目的 |
| :--- | :--- | :--- | :--- |
| **`PRE_COMMIT`** | `503`/`529` 或首包前 `overloaded_error` | 取消当前上游连接并抛出可切换标记，无缝切至备用上游 | 用户零感知完成容灾 |
| **`PRE_COMMIT`** | `invalid_request_error`（不可重试 4xx） | 提前提交响应头并原样透传错误帧，绝不切换 | 避免无意义的重复报错 |
| **`PRE_COMMIT`** | 首包前注释/`ping` 缓冲超过 `64 KiB` | 提前冲刷并进入已提交态，后续不再缓冲 | 防止恶意或异常长注释撑爆内存 |
| **`COMMITTED`** | 流中途任意错误事件 | 严格禁止静默换上游重放，原样透传错误交给第 8 章检查点恢复 | 杜绝文本撕裂与工具双写扣费 |

核心的错误分流判断（[model-gateway.ts](../../code-examples/src/gateway/model-gateway.ts)，`L834–L852`）只有 19 行（完整的有界缓冲冲刷见同文件 `L854–L869`）：

```ts
// code-examples/src/gateway/model-gateway.ts (L834–L852)
      const processBlock = async (rawBlock: string, wireBlock: string): Promise<void> => {
        const obs = observeSseBlock(rawBlock, usageState);
        if (obs.isErrorEvent) {
          streamErrorCode = obs.errorCode ?? "upstream_stream_error";
          if (!committed && obs.isRetryableError) {
            // PRE_COMMIT retryable stream error -> abort this attempt and failover cleanly!
            await reader.cancel().catch(() => {});
            throw Object.assign(new Error(streamErrorCode), { preCommitRetryable: true });
          }
          // Non-retryable PRE_COMMIT error (e.g. invalid_request_error) or COMMITTED mid-stream
          // error -> commit/forward native error verbatim; NEVER silently failover.
          if (!committed) {
            await commitHeaders(false);
          }
          if (!clientClosed && !res.writableEnded) {
            await writeWithBackpressure(res, wireBlock);
          }
          return;
        }
```

### 4. 多上游池化、错误分级与三段式精确账本

网关把错误分为可路由故障与不可路由故障（配套分类函数见 [steering-queue.ts](../../code-examples/src/core/steering-queue.ts) `classifyModelError`）：
- **`400 invalid_request`**：绝不重试；若是签名或 `thought_signature` 报错，立刻告警排查网关自身是否误改了请求体。
- **`413 payload_too_large`（请求体字节封顶）**：在选路和发往上游前按真实传输字节拦截（参考实现 [bounded-request-body.ts](../../code-examples/src/gateway/bounded-request-body.ts) 已接入 `NativeModelGateway`，超限返回 `413` + `Connection: close` 且上游调用为 `0`）；上游返回的 `413` 同样原样透传、绝不切换备用部署重放同一超限载荷。
- **`401 / 403 / 404`**：摘除对应 `(Key, 模型)` 组合，不在同一把 Key 上重试。
- **硬预算/额度耗尽（可能是 HTTP `400` 或 `429`，别光看状态码）**：余额不足或撞上月度消费上限时，有的厂商直接返 `400`（如 Anthropic 文档中的余额类 `invalid_request_error`），有的返不带 `retry-after` 的 `429 enforced_spend_limit_reached` / `insufficient_quota`。网关必须**先读错误体 `code` 和 `message`，再看 `retry-after`**——确认额度已耗尽，立刻摘除这把 Key 直到周期重置，避免 SDK 陷入无效的指数退避重试；普通的速率型 `429` 才按 `retry-after` 和余量头（`anthropic-ratelimit-*-remaining` [10] / `x-ratelimit-remaining-tokens`）动态调度。
- **模型拒答 / 内容过滤**：属于安全策略结果而非网络故障，**禁止借容灾自动切去别家模型绕过安全边界**。
- **负载隔离与优先级准入**：将交互主会话（P0）、Subagent（P1）、后台任务（P2）与批量评测（P3）隔离开——尤其是评测流量突发极易触发厂商的 Ramp Limit 限流，绝不能与线上主业务共用同一个 Key 池。

在流式账本侧，坚持**“调用前预留 → 流上旁路计量 → 完成后结算 + 每日账单对账”**三段式：
- **累计计数覆盖，绝不相加**：Anthropic 流式 `message_delta` 中的 `output_tokens` 是累计总数 [12]，重复累加是最常见的账单翻倍 Bug；OpenAI 需注入 `stream_options: { include_usage: true }` [14]（若客户端未要求，向下游剥离末尾空 `choices` 帧）。
- **按 TTL 拆算缓存写入价**：5 分钟缓存写入为 `1.25×`，1 小时缓存写入为 `2.0×` [6]（已同步更新至 [cost-tracker.ts](../../code-examples/src/observability/cost-tracker.ts)）；中途断流拿不到尾帧时标记 `usageSource: "estimated_truncated"`，次日用厂商 Usage API 核销，**切忌用本地分词器数可见文本估算费用**（开启摘要或隐藏 Thinking 时，隐藏思考 Token 照常计费，可见文本会严重低估）。

### 5. 2026 四档选型实话实说：从 `yetone/magpie` 到集群网关与“伪省钱”红线

结合前面的团队规模阶梯，2026 年主流中转代理可分为四档：

| 档位 | 代表开源 / 托管方案 | 适用场景与核心优势 | 必须看清的工程与合规边界 |
|---|---|---|---|
| **1 档：单厂商直连** | 官方 SDK 自带重试 | 1–5 人小队、单一主力供应商 | 零额外跳数与协议损耗，没必要提前造网关 |
| **2 档：单机轻量代理（中小团队主力）** | 单实例 **`New API`** [2]（Go）、单机 **`Bifrost`** [15]（Go）、**`yetone/magpie`** [1]（Go，MIT，按具体版本如 `v0.1.1285` 锁定，支持 `ghcr.io/yetone/magpie` 无头 Docker + `gateway-key` 虚拟 Key 限额） | 10–50 人内部研发团队或重度个人开发者：一台小机即可完成多把官方 Key/端点池化、Sticky Session、按人 `gateway-key` 限额与出网前隐私脱敏，零 Redis/K8s 运维税 | ① **凭证合规与软件能力必须切开**：团队共用**只能接官方 API Key、企业/团队计划或云厂商授权端点**；`magpie` 的多号/Pace 节奏平滑仅限个人自用合规配额管理，严禁将个人消费级订阅共享给多人团队或商业多租户（违反 ToS 且无 ZDR/SLA）；② **严格按同协议族透传**：接入编码 Agent 时关闭跨协议强转（如 Claude Code 直通 `/v1/messages`），保住原生 `thinking` 签名与 `cache_control`；③ 单节点本地文件态需钉住发布版本并做好配置备份；④ 慎在多轮 Coding 会话中途开启 Intent 意图切模型，以免打碎缓存与推理态 |
| **3 档：高可用集群网关** | **LiteLLM** [8]（Python）、**Bifrost** [15]（Go）、**New API**（集群模式）、**Portkey** [16]（TS）、**Agent Router**（原 Envoy AI Gateway，AAIF）[17]、**agentgateway**（Rust，AAIF）[18] | 对外多租户高并发生产：外置 Redis 共享亲和与限流、多副本无状态扩缩、财务级幂等账本与 OTel 追踪 | 按真实多轮 Agent 流量做同机压测，逐项校验原生透传保真度（例如核对亲和 TTL 是否对齐 1h 缓存、非标准头是否透传） |
| **4 档：云边托管网关** | **Cloudflare AI Gateway** [19]、**OpenRouter** [20]、**Amazon Bedrock Gateway**（2026-12 受限预览）[21] | 零运维快速接入、边缘聚合与多厂商统一采购 | 核查第三方数据链路与 ZDR 严格度（如 OpenRouter 需在账号层设为 ZDR-only [20]），并留意部分动态路由仅支持 Chat Completions 导致原生 Messages 报错 [19] |

> **稀缺一线视角：为什么 `yetone/magpie` 这类轻量单机代理值得中小团队拆解**
>
> 市面上的架构书大多两极分化：要么教你「直接 `npm install` 官方 SDK」，要么一上来就画「Envoy + Redis + K8s + Kafka」大型云厂商的重型网关栈，偏偏漏掉了九成中小团队和重度开发者每天身处的中间地带。`yetone/magpie` [1] 的巧思，是把四件很接地气的痛点压进了单个 Go 二进制 / 无头容器里：
>
> - **零外置数据库的 `gateway-key` 限额**：5–30 人的小团队不用先搭一套计费微服务，直接按人封顶月度预算；
> - **配置自动接管与出网前 PII 脱敏**：请求离开内网前，先把内网 IP、邮箱和密钥模式洗一遍；
> - **Pace 流量平滑**：在个人自用或官方 API 限流池下把尖峰并发拉平，少吃无谓的 `429` 抖动；
> - **Intent 轻量意图分流的双面镜**：单轮问答/摘要用它降本很香，但在长程 Coding 会话半路切模型会直接击穿前缀缓存和推理态。
>
> 把「软件层的轻量代理设计」和「凭证层的官方 Key / 团队计划合规红线」切清楚，中小团队就能把巧思拿走、把风险挡在门外。

> **给中小团队算一笔“伪省钱”实账（供应链红线）**：市面上不少非官方超低价“黑盒中转站”或灰色拼车号池牌面单价看似打五折，但实战中常因强转格式丢掉 `cache_control`、暗中偷换弱模型导致 Agent 返工多跑数轮、或半夜封号触发 403 打断任务——按**每成功任务总成本（TCO）**算下来往往更贵，同时把全部企业源码与密钥明文交给不可信第三方（呼应第 9 章供应链威胁模型）。本书所有网关方案均严格建立在**官方 API、云厂商授权端点（Bedrock / Vertex / Azure）与自托管合规推理**之上。

---

## 12.3 Agent 上云：冷启动预热、回合末检查点与跨机无损接管

第 6 章解决了**单个沙箱**怎么安全隔离，第 8 章解决了**单次任务**怎么靠事件溯源和检查点扛过崩溃；但当你把 Coding Agent 或后台研究 Agent 搬上云端、同时服务几十到几千个会话时，会瞬间撞上四个传统微服务里没见过的分布式难题（图 12-3）：

![图 12-3：Agent 上云三平面架构、预热池与回合末检查点](../../assets/diagrams/ch12-cloud-agent-three-planes.svg)

### 1. 三层状态与跨机恢复点：为什么共享 NFS/PVC 救不了你

一台云端执行机随时可能被扩缩容、发布或 Spot 抢占终止。要让另一台机器无缝接管，必须把会话状态拆成三层耐久层 + 一层可弃层：
1. **耐久事件日志与检查点**：事件流按租约序号落盘（如第 8 章），检查点不仅记录待审批动作与幂等账本，还必须**显式绑定精确的 `baseSha`、工作区快照引用与格式版本号**。
2. **私有工作区增量快照**：覆盖未提交修改、未跟踪新文件及任务必需的非 Git 产物；必须**先让快照对象在对象存储上可读，再在数据库事务中提交检查点指针**，防止出现“检查点指向不存在快照”的悬空恢复。
3. **进程内存默认按“随时会消失”来设计**：尽管 E2B、Modal、Fly Machines 等平台提供内存休眠/快照能力，但文档也明确给出边界——恢复后既有 TCP 连接、时钟与租约均已失效，Fly Machines 跨宿主迁移会退回冷启动，E2B 亦存在只能从磁盘重启的恢复分支 [22][23]，且从同一份内存快照克隆多个实例存在随机数与令牌重复风险。即便是 2026 年主打“持久化有状态沙箱 + 约 1 秒级文件系统快照回滚”的 **Fly.io Sprites** [36]（详见第 6 章 §6.3），其底层依然把持久边界锚定在按块写入的对象存储快照而非易逝内存。因此，业务架构必须始终保底支持“仅凭检查点 + 工作区快照在新机器冷恢复、重建终端与短期凭证”。

许多团队图省事，给所有 Agent Pod 挂一块共享 NFS/PVC 试图解决跨机续跑——但文件系统挂载权限既不提供**任务所有权围栏**（两个旧/新 Worker 并发覆盖同一目录），也不提供**事件定序与检查点原子提交**。把一线多模态与编码 Agent 平台的真实存储演进对照铺开，为什么最终都会放弃共享网盘就一目了然（工程经验）：

| 演进阶段与方案 | 典型工作区与依赖形态 | 优势 | 生产暴露的瓶颈与边界 |
| :--- | :--- | :--- | :--- |
| **阶段一：共享网络文件系统热盘 + 对象存储快照** | 同项目复用共享网盘目录，命中热标记跳过对象下载 | 续聊冷启动较快，改造初期直观 | 共享卷带来跨任务状态耦合、历史中间产物堆积与并发踩踏风险，难以做到租户/运行彻底隔离 |
| **阶段二：镜像离线依赖缓存 + 本地临时盘 + 对象存储唯一源码** | 构建期预热离线依赖仓（用 `--network=none` 校验指定构建步骤可离线完成）；每轮挂本地临时盘、对象存储只保任务级唯一源码与原生会话检查点 | 一运行一独占、用完即毁，零共享卷污染；彻底消除多份源码副本 | 排除 `node_modules` 后每轮仍需离线链接依赖与恢复检查点；注意 `--network=none` 只证明该构建步骤可离线，不等于整个运行期无网络需求 |
| **可选阶段三：短时保留执行环境 + 摘要核验回退** | 在阶段二不变量不变前提下，回合末仍持久化恢复点，但短窗保留已热沙箱并校验镜像版本与检查点哈希，失效即回退冷恢复 | 兼顾续聊热命中速度与阶段二的强恢复兜底 | 需权衡空闲窗口占用的内存/CPU 与并发池容量，以及与预热池滚动更新的协同 |

### 2. 冷启动治理：把“机器启动”和“任务能开工”分开计时

大仓库每次 `git clone && pnpm install` 动辄 2–5 分钟，用户不可能干等。2026 年头部云端 Coding Agent（Stripe Minions [24]、Ramp Inspect [25][26]、OpenAI Codex Cloud [27] 与 Kubernetes SIGs `agent-sandbox` [28]）不约而同收敛到**「三层快照 + 预热池」**：

- **L1 基础镜像层**：OS、语言运行时与常用工具链，按周重建。
- **L2 仓库定时增量快照层**：后台定期拉取主干、安装依赖、预热构建缓存并打包为相对基础镜像的增量 diff 快照。Ramp 每 **30 分钟**为每个仓库重建一次 Modal 快照，使新会话几秒内即可开工 [25][26]；Stripe 为 Minions 预热整台 devbox（含大仓 clone、Bazel 与类型检查缓存），约 **10 秒**即可投入编码 [24]。这里最容易漏掉的工程细节是**快照失效判定键**：
  $$\text{SnapshotInvalidationKey} = \text{hash}(\text{BaseImage} + \text{Lockfile} + \text{SetupScript} + \text{EnvVersion})$$
  少算任何一项，都会出现“代码是新的、依赖却是上周的”诡异编译失败。
- **L3 会话启动增量层**：认领沙箱后仅执行轻量的 `git fetch` 补齐最新提交；Ramp 甚至用前置工具钩子在同步完成前**允许只读查代码、暂时拦住写文件**，把等待时间折叠进模型的首轮探索里 [25]。
- **同质预热池（Warm Pool）与第 6 章的深层串联**：Kubernetes SIGs `agent-sandbox` 用 `SandboxTemplate → SandboxWarmPool → SandboxClaim` 将热池标准化，其文档专门提醒——**如果 Claim 注入了租户专属的 `env` 或卷模板，就会被迫跳过热池退回冷启动** [28]。这恰恰印证了第 6 章的架构伏笔：**零密钥 Egress Proxy 正是 Warm Pool 成立的前提**——只有当凭证留在沙箱外侧代理、池内所有沙箱完全同质且与租户无关时，任意请求才能秒级认领；且认领过的沙箱**用完即焚、永不回池**，彻底杜绝跨租户工作区污染。

> **中小团队起步版（别过度设计）**：日活任务少于几十次时，维护常驻 Warm Pool 的闲置机器反而增加固定成本浪费。最划算的切入方式是只做 **L1 + 轻量 L2 基础镜像**，配合下面这条“回合末自动关机”纪律，省掉 90% 基础设施复杂度。

### 3. 「回合末检查点」与三平面解耦：把云端休眠按“可能重建”来设防

检视 2026 年主流托管沙箱文档，各家都在用白纸黑字提醒持久化边界：
- AWS Bedrock AgentCore Runtime：默认 MicroVM 运行时每会话独占隔离，默认空闲 **15 分钟**停止、`maxLifetime` 最长 **8 小时且不可重置**（注：其长生命周期的 AgentCore `Instances` 模式支持更长驻留，但默认 MicroVM 沙箱续调同 `sessionId` 仍可能落在全新计算节点）[29]；
- Cloudflare Sandbox SDK：默认空闲 **10 分钟**自动休眠，休眠后容器先前内存与临时文件系统状态丢失 [30]；
- Modal / E2B 暂停快照与 Fly.io Sprites [36] 的休眠唤醒各有显式保留期、跨宿主机降级约束或对象存储快照语义 [22][23]。

结论非常明确：**无论平台是否提供休眠快照，都应把云端沙箱的休眠按“随时可能冷重建”来设防——应用级持久化永远是 Harness 控制面自己的责任。** 由此推导出上云最核心的一条运行不变量——**回合末检查点（Turn-End Checkpoint）**：每当 Agent 结束当前回合、交权等人类回复或挂起等审批时，控制面立刻把工作区未提交改动打成隐藏 Git ref / 增量快照并刷盘检查点，**随后直接允许空闲计时器销毁或挂起虚拟机**——彻底消灭“等人类吃顿午饭，VM 空烧 2 小时”的云端空转账单！

同时必须将**连接平面、编排平面、执行平面彻底拆开**：
- **连接平面（无状态网关 / Edge / Cloudflare Durable Objects [31]）**：承接 Web、IDE、手机等多端长连接。因为一个内部事件可能翻译成多个前端帧（如 `TOOL_CALL_END` + `TOOL_CALL_RESULT`），断线重连游标必须精确到**帧级 `(seq, frameIndex)`**（见配套 [ag-ui-stream.ts](../../code-examples/src/protocols/ag-ui-stream.ts) `AgUiReplayBuffer`）；客户端断线绝不应取消后台任务。
- **执行平面（沙箱 VM）**：随时可弃、**永远不直接持有客户端 WebSocket/SSE 连接**。

### 4. 发布优雅排水、Spot 抢占、Reaper 对账与 Local ↔ Cloud Handoff

- **Graceful Drain（别用默认 30 秒 SIGTERM 强杀长任务）**：新版本上线后，新会话路由到新版本，老 Worker 停止接单，收到 `SIGTERM` 后跑完当前正在执行的工具调用、落一次检查点并交出租约退出，由新节点无缝接管。
- **用业务指标与到达率驱动扩缩容（别拿 CPU HPA 衡量 I/O 阻塞型 Agent，工程经验）**：Agent 大部分耗时阻塞在模型推理等待与外部工具 I/O 上，CPU 利用率很低时任务队列往往早已爆满，单看 CPU 触发 HPA 会严重滞后。多 Worker 共享 Pod 形态应以**未完成任务数（排队 + 运行中）**通过事件型扩缩容控制器（如 KEDA 托管 HPA）驱动副本数；而一运行一独占的同质预热池（WarmPool）则适合按**领取到达率**动态调节空闲预热目标：
  $$D = \max(W_{\min}, \lceil R \times L \rceil), \quad H = \max(D_{t-\Delta}, \ldots, D_t), \quad W = \max\!\left(W_{\min}, \min(W_{\max}, H, C - A - T)\right)$$
  其中 $R$ 为成功创建 Claim 的每秒速率，$L$ 为目标补给时间窗口（如 120 秒），$H$ 为近期需求高水位（如 15 分钟防抖），$C$ 为规划总槽位，$A$ 为未释放执行占位，$T$ 为未计入 $A$ 的额外终止/占用 Pod（按 UID 去重）。工程上必须盯住两条边界：**① 裁剪顺序反例**：当 $C - A - T < W_{\min}$ 时，外层 $\max(W_{\min}, \ldots)$ 会优先保住最低预热目标，因此该公式本身**不保证总容量绝对不超上限**，硬上限须配合准入控制或调整裁剪顺序；**② 饱和低估**：容量打满时成功领取速率 $R$ 会被人为压低，必须同时观测等待队列深度与 Claim 等待时间。
- **预热池碎片化与空闲节点整理器（工程经验）**：节点自动供给器的空节点回收策略（如 `WhenEmpty`）只认“节点上无非系统工作负载”，**低 CPU 不会触发回收**。低峰期一旦 10 个空闲预热 Pod 散落在 9 台机器上，就会把 9 台节点全部钉死白交账单。稳健解法是部署独立的低频空闲节点整理器：筛选**仅含系统守护进程与未领取预热实例**的节点 → 按其他节点的完整调度约束（CPU/内存 requests、临时盘、Pod 数、污点与亲和性）核验搬迁余量 → 条件 `cordon` 并写入自有所有权标记 → 复核未领取后，携带 **`UID / resourceVersion` 前置条件**逐个替换空闲预热对象（碰上并发领取冲突立即停止、绝不触碰在跑任务；失败仅恢复自有 `cordon`，绝不解除人工维护封锁）→ 待替代实例就绪、旧节点彻底腾空后，交由节点自动供给器自然回收底层实例与根盘。
- **Spot vs 按需实例的选型分水岭与安全自检污点（工程经验）**：Spot / 抢占式节点仅适合**可中断、可重放且能承担丢弃最近进度的短任务**——须订阅云厂商抢占预告事件提前排水，但务必清楚两分钟中断通知属于**尽力提供**（休眠或突发性故障并无相同等待窗口），系统在无预告强杀下也必须能安全恢复；而平均运行十分钟以上、原生进程状态复杂的独占执行任务，更宜直接采用**按需实例（On-Demand）动态节点池**（不提前买峰值预留，有待调度 Pod 才按需拉起），并给新节点挂启动污点（`startup taint`），待安全自检组件核验 seccomp / user namespace / 沙箱隔离就绪后再放行调度（按需实例同样需要完整的崩溃恢复机制）；已发出的外部写动作靠第 8 章业务幂等键兜底。
- **主备控制器的监控采集避坑（工程经验）**：Kubernetes 控制器通常主备分离（仅主副本维护领取计数）。若 Prometheus 按 Service 地址采集，会交替撞到主副本与空值备副本，导致扩缩容信号反复抖动。必须改用 **`EndpointSlice` 逐 Pod 采集**、保留独立实例标签并校验采样新鲜度，区分“真实零流量”与“采集故障”——**严禁用 `or vector(0)` 把指标缺失静默补成 `0`**，多个副本暴露的同一全局 gauge 也绝不能直接相加。
- **TTL Reaper 双向对账（消灭孤儿 VM 账单）**：孤儿沙箱最常生于“云上已创建 VM、控制面进程尚未写库就崩溃”。正确做法是**先写意图（Outbox），再带幂等键向云 API 建机**，并在创建时打上 `sessionId` 与**不可被心跳续命的绝对截止时间**标签；Reaper 定期双向对账——云上活着但会话已死的直接清理，会话以为活着但云上已失联的标记失败。同时按租户设置并发沙箱数、每日 VM 秒数与队列上限，防止单个大仓库占满全池。
- **异步入口与无人值守边界**：Slack、GitHub Webhook、Linear、Cron 统一走「验签 → 按交付 ID 去重 → 耐久入队 → 立即回 202」。最关键的安全铁律：**执行权限必须映射为触发人的真实权限，绝不能套用 Bot 的组织超管权限**（防止混淆代理人提权）。无人值守任务（如 Stripe Minions [24]）须提前划死沙箱网络隔离边界并限制最大重试轮次（例如 CI 失败只再给一次自动修复机会），且**失败本身连同复现证据一起作为交付物回传原线程**。
- **本地 ↔ 云端 Handoff（Git 是同步协议，不是 rsync）**：从本机 IDE 一键把任务移交云端续跑（或把云端产物拉回本地，类似 Claude Code `--teleport` [32] 与 OpenHands 可移植 Workspace 接口 [33]），应按四条分层规则同步：**代码走分支或隐藏 WIP Git Ref**（绝不传 `node_modules`）、**环境靠声明式脚本重建**、**会话走检查点/事件日志**、**密钥绝不跨端搬运**，且任意时刻靠第 8 章的 `lease_epoch` 租约围栏保住唯一写者。

> **检验你的上云架构是否真的过关（贯穿式双阶段验收基准）**：构造复合故障——接单后立刻断开浏览器、强行抢占杀掉当前 Worker、新机器接管续跑且外部重投同一条 Webhook——并按检查点边界拆成两项严格验收：
> 1. **检查点提交后强杀**：已确认提交的工作区快照（含未跟踪新文件）、原生会话与终态完整找回，Web/IDE 看到一致终态，旧 Worker 迟到写入被 `lease_epoch` 拒掉，且 PR / 外部写副作用仅执行 1 次；
> 2. **检查点提交前强杀**：新机器恢复至最近一次已提交版本、如实向客户端报告可能丢失的在途进度（绝不伪装无损），并对已发出的外部副作用完成对账（若业务要求任意时刻零数据丢失，则必须额外实现持续写入日志或同步持久化并实测其延迟与成本代价）。

---

## 12.4 Harness 发布工程：不可变 Bundle、按会话钉住与秒级回滚

在完成第 10 章的离线评测和第 11 章的线上监控后，很多团队依然会栽在一个盲区里：**代码发布走严格的 CI/CD 金丝雀，改 System Prompt、调推理档位、换个 Skill 或压缩参数却直接改线上配置热生效。**

2026 年 4 月 23 日，Anthropic 公开了一份极具警示价值的 Claude Code 质量事故复盘 [34]：**底层模型权重一个字节都没动**，但用户持续数周反馈编码质量下滑与额度异常暴烧，最终查出根因全是三处 Harness 与产品配置改动叠加：
1. 默认推理强度从 `high` 下调为 `medium`；
2. 一个在引入“空闲超 1 小时后清空 Thinking 状态”改动时带入的触发条件 Bug——误在**每一轮**都清空历史 Thinking，**直接引发大规模 Prompt Cache 未命中**并加速耗尽用户配额；
3. 系统提示中新增了一句“工具调用之间回复不超过 25 词”的精简指令，Anthropic 内部评测消融实验显示，单这一条就在对应内部基准上带来了约 3% 的质量回退 [34]。

这起真实事故给出了一条必须写进研发纪律的铁律：**Prompt、Tool Schema、Skills、推理档位与压缩参数就是生产代码，必须走不可变制品发布流程**（图 12-4）：

![图 12-4：Harness 发布工程——不可变 Bundle、按会话钉住与金丝雀护栏](../../assets/diagrams/ch12-harness-release-canary.svg)

1. **打包不可变 Harness Bundle**：将「系统提示模板哈希 + 工具 Schema 清单与顺序 + Skills 版本 + 模型 ID + 默认推理档位（effort）+ 压缩策略参数 + 沙箱镜像版本」整体锁成一个不可变版本号（如 `bundle-2026.12.1`）。改动其中任意一项，必须生成新 Bundle 并过第 10 章的离线 `pass^k` 与单项消融门禁。
2. **按会话钉住版本（Session Version Pinning）与检查点 Schema 演进**：新版本上线后，**只有新创建的会话按金丝雀比例（1% → 10% → 100%）进入新 Bundle；所有在途老会话永远钉在启动时的旧 Bundle 上直至结束**。这一机制一石二鸟：既避免会话中途改提示词打碎 KV Cache 和引发行为漂移，又天然与 §12.3 的 Graceful Drain 合二为一。跨版本长挂起场景（例如“人工隔夜审批恢复前，恰巧改了某个工具的 JSON 参数名或新增必填字段”，类似 Temporal Worker Versioning 的治理思路 [35]）必须遵守三条实操纪律：① 检查点元数据显式写入 `schemaVersion` 与 `bundleId`，反序列化层对已支持旧版提供向后兼容升级器（Upcaster）；② 工具参数演进实行 **Expand-Contract**（先加新可选字段兼容旧字段，等全部旧 Bundle 会话自然排空后再移除旧字段）；③ 为每个旧 Bundle 设定清晰的退役窗口（如 7 天），到期仍有极少数长期僵尸挂起会话未审批的，显式标记过期中止并引导发起方按新版本重开，避免无限期背负历史代码包袱。
3. **复用第 11 章指标做自动金丝雀护栏**：盯紧四条分钟级信号——**Prompt Cache 命中率骤降**（上文 Thinking 清空 Bug 在几分钟内就会在缓存曲线上炸红）、**`stop_reason` 异常分布**（截断与死循环激增）、**单任务 Token / VM 秒数中位数跳涨**、**工具参数报错与拒审率飙升**。
4. **秒级翻指针回滚与安全穿透例外**：护栏告警时，把默认路由指针翻回旧 Bundle ID 即可秒级止血；唯独**紧急安全策略撤销**（如吊销遭投毒的 MCP 工具或收紧权限上限）必须穿透版本钉住，实时覆盖全部在途会话。

> **一线手记（Keith）：中小团队上模型网关的真实优先级——先算清四笔账，再决定要不要上集群（实践经验）**
>
> 跟不少中小研发团队交流模型中转站与上云落地时，最常见的一个误区是“需求刚过 Demo，就先照着大厂架构图搭一整套 K8s + 重型网关集群”，或者反过来贪便宜去买来路不明的“低价拼车中转 Key”。综合多支团队的真实工程经验，我给出的落地优先级非常朴素：
>
> 1. **第一周先止血，不折腾集群**：先把固定系统提示前缀和工具顺序钉死——在 Anthropic `0.1×` 缓存读折扣、且输入占绝对大头的长会话 Coding 场景下，把缓存命中率从约 20% 稳定拉到 80%+ 后，单输入侧账单即可下降 **50%–65%**（若用 `0.5×` 折扣或输出占比高的短问答，降幅会相应收窄，具体以团队账本实测为准）。接着把轻量分类、摘要、代码检索和深度架构推理按**任务边界**拆开模型，再在宿主机前挂一层极薄的透明单机代理（如单实例 `New API` / `Bifrost`，或锁版本且关闭跨协议转换与订阅轮换的原生透传代理），让每个 Key 的真实花费、429 重试风暴和缓存命中率全部摊在阳光下。
> 2. **绝不拿灰产拼车号赌生产稳定性**：按年算账，灰产共享个人订阅号只要在上线夜被上游封号一次，或者因为中间节点乱改请求头打碎 Prompt Cache、篡改 `thinking` 签名，一次故障排查和重跑烧掉的人力与延迟成本，就足够把之前省下的钱全吐回去。
> 3. **把改 Prompt 和改代码当成同一级别的变更**：只要线上开始跑多用户 Agent，就别再图省事去后台界面随手热改提示词或模型参数；打包不可变 Bundle、老会话钉住旧版、盯住缓存命中率和 `stop_reason` 曲线，哪怕团队只有五个人，也能享受到大厂级的回滚安全感。

---

> **2026 生态版本快照（时效信息隔离）**：
> 本章提炼的**原生协议透传、缓存与推理亲和路由、SSE 提交点状态机、零密钥代理支撑同质预热池、回合末检查点、不可变 Harness Bundle 与按会话钉住**属于长期有效的架构原则；而具体产品与数字——包括 Cloudflare 125 秒代理读超时 [11]、OpenAI ~15 RPM 槽位溢出经验阈值 [9]、Anthropic 5m (`1.25×`) / 1h (`2.0×`) 缓存定价与 ITPM 计费规则 [6][10]、`yetone/magpie` Docker/Gateway Keys 特性 [1]、Agent Router / agentgateway 纳入 AAIF [17][18]、Amazon Bedrock Gateway 2026-12 受限预览 [21]、Ramp 30 分钟快照 [25]、Stripe Minions 约 10 秒预热 devbox [24]、K8s `agent-sandbox` CRD [28]、AWS Bedrock AgentCore 默认 MicroVM 15m/8h 生命周期 [29]、Cloudflare Sandbox 10m 休眠策略 [30]、Fly.io Sprites 对象存储快照沙箱 [36] 及 Anthropic 2026-04-23 复盘 [34]——均为 2026 年底生态截面快照。完整链接索引见[附录 B](../../appendix/appendix-b-references.md)。

---

## 动手练习

1. **零 Mock 实测原生透传网关的提交点与粘滞漂移**：运行 `cd code-examples && npm test`，定位 [steering-and-gateway.test.ts](../../code-examples/tests/steering-and-gateway.test.ts) 中 `NativeModelGateway` 的端到端用例，亲自验证 5 条核心断言：① 同会话粘滞命中上游 A 且逐字节透传 `signature_delta` 与 `anthropic-beta`；② `COMMITTED` 后的流中 `overloaded_error` 绝不静默重试上游 B；③ `PRE_COMMIT` 503 自动切换至上游 B 并重 Pin；④ 客户端调用 `AbortController.abort()` 后上游流立即收到关闭信号停止生成；⑤ 两条累计 `message_delta`（`15` 与 `42`）在账本中精确记录为 `42` 而非 `57`。
2. **用 `StickyAffinityRouter` 压测合规硬边界**：修改上述测试，在所有 ZDR 上游均标记 `healthy = false`、但存在健康非 ZDR 上游时发送带 `x-require-zdr: true` 的请求，观察网关为何宁可返回 `503` 也拒绝越界降级；尝试补充一个 `retry-after` 短退避策略，权衡“等待 2 秒保缓存”与“冷切重构缓存”的临界点。
3. **给你当前团队画一张“省钱 + 上云”演进表**：统计你们过去 30 天的模型账单与沙箱/CI 机器费用，按 §12.1 四个杠杆测算：① 守住 Prompt Cache 后的预期降幅；② 哪些步骤可以在任务边界切至高性价比模型或 Batch API；③ 当前规模该停在 1 档直连、2 档单机代理（如 `magpie` / `New API`），还是确实需要 3 档集群网关。

---

## 本章参考与出处

[1] yetone. *magpie — Local AI Gateway & Multi-Account Proxy Manager (MIT)*. https://github.com/yetone/magpie — 支撑本章关于第 2 档开发者本机侧车与中小团队单机轻量代理（Docker 无头部署、`gateway-key` 限额、路由组与出网隐私脱敏）的架构分析。

[2] QuantumNous. *New API — Channel Affinity & Multi-Protocol AI Gateway*. https://github.com/QuantumNous/new-api — 支撑本章关于开源 Go 网关渠道亲和与中小团队自托管选型的对比分析。

[3] Anthropic. *Building with Extended Thinking*. https://platform.claude.com/docs/en/build-with-claude/extended-thinking — 支撑本章关于 `thinking` / `redacted_thinking` 块与 `signature` 校验在工具调用多轮续接中必须原样回传的协议规范。

[4] Google AI for Developers. *Gemini API — Thought Signatures*. https://ai.google.dev/gemini-api/docs/thought-signatures — 支撑本章关于 Gemini `thoughtSignature` 绑定原始 Part（含空文本 Part）及跨轮缺失触发 400 报错的说明。

[5] OpenAI. *Migrate to the Responses API*. https://developers.openai.com/api/docs/guides/migrate-to-responses — 支撑本章关于 Responses API Item 序列、`previous_response_id` 与加密推理项在强转 Chat Completions 时发生不可逆损失的分析。

[6] Anthropic. *Prompt Caching Documentation*. https://platform.claude.com/docs/en/build-with-claude/prompt-caching — 支撑本章关于 5m (`1.25×`) / 1h (`2.0×`) 缓存写入计费、显式 `cache_control` 断点及粘滞路由经济性的依据。

[7] Anthropic. *Claude Code — LLM Gateway Protocol*. https://code.claude.com/docs/en/llm-gateway-protocol — 支撑本章关于原生 `/v1/messages` 透传及无白名单转发 `anthropic-beta` / `anthropic-version` 的网关契约规范。

[8] LiteLLM. *Routing & Native Anthropic Passthrough Documentation*. https://docs.litellm.ai/docs/routing — 支撑本章关于多部署亲和路由、Responses 续接亲和与开源集群网关选型的说明。

[9] OpenAI. *Prompt Caching Guide*. https://developers.openai.com/api/docs/guides/prompt-caching — 支撑本章关于前缀哈希 + `prompt_cache_key` 机器槽位路由及单组约 15 RPM 溢出的官方机制说明。

[10] Anthropic. *Rate Limits Documentation*. https://platform.claude.com/docs/en/api/rate-limits — 支撑本章关于 Anthropic ITPM 不计缓存命中输入 Token（粘滞路由同步扩容限流）及限流余量响应头的说明。

[11] Cloudflare. *Troubleshooting Cloudflare 5XX Errors — Error 524 (Proxy Read Timeout)*. https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-524/ — 支撑本章关于 Cloudflare 125 秒代理读超时与长推理 SSE 心跳保活设计的官方依据。

[12] Anthropic. *Streaming Messages Documentation*. https://platform.claude.com/docs/en/build-with-claude/streaming — 支撑本章关于流中途 `overloaded_error` 事件与 `message_delta` 累计用量必须覆盖而非相加的官方规范。

[13] Anthropic. *How do I pay for my Claude API usage? (Billing FAQ)*. https://support.claude.com/en/articles/8977456-how-do-i-pay-for-my-claude-api-usage — 支撑本章关于请求中途客户端断开或超时仍可能计费、须透传 Abort 止损的说明。

[14] OpenAI. *Chat Completions Streaming Events (`include_usage`)*. https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events — 支撑本章关于 OpenAI 流式计量需显式启用 `stream_options.include_usage` 及末尾用量帧处理的说明。

[15] Maxim AI. *Prompt Caching & Session Affinity in Bifrost*. https://www.getmaxim.ai/articles/prompt-caching-session-affinity/ — 支撑本章关于 Go 高性能网关 Provider / Key 两级亲和架构的对比参考。

[16] Portkey. *AI Gateway Load Balancing & Sticky Routing*. https://portkey.ai/docs/product/ai-gateway/load-balancing — 支撑本章关于 TypeScript 网关配置式路由与跨实例粘滞依赖 Redis 的选型分析。

[17] Agentic AI Foundation (AAIF). *Envoy AI Gateway is now Agent Router*. https://theagentrouter.ai/blog/envoy-ai-gateway-is-now-agent-router/ — 支撑本章关于原 Envoy AI Gateway 更名为 Agent Router 并纳入 AAIF 的生态选型依据。

[18] agentgateway. *Standalone LLM Traffic Management Documentation*. https://agentgateway.dev/docs/standalone/latest/documentation/configuration/traffic-management/llm/ — 支撑本章关于 Rust 数据面网关原生路径与 MCP/A2A/LLM 一体化代理的选型依据。

[19] Cloudflare. *AI Gateway — Dynamic Routing & Native Endpoints*. https://developers.cloudflare.com/ai-gateway/features/routing/dynamic-routing/ — 支撑本章关于托管边缘网关原生入口及动态路由在协议降级上的限制分析。

[20] OpenRouter. *Provider Selection & Zero Data Retention (ZDR) Routing*. https://openrouter.ai/docs/guides/routing/provider-selection — 支撑本章关于多厂商采购聚合、粘滞路由及 ZDR 严格过滤配置的说明。

[21] AWS. *Amazon Bedrock Gateway Smart Routing (Gated Preview, 2026-12-01)*. https://aws.amazon.com/about-aws/whats-new/2026/12/amazon-bedrock-gateway-smart-routing-gated-preview/ — 支撑本章关于云厂商组织级托管模型网关最新演进的生态快照。

[22] E2B. *Sandbox Persistence & Pause/Resume*. https://docs.e2b.dev/sandbox/persistence — 支撑本章关于内存快照恢复边界与磁盘降级重启分支的一手依据。

[23] Modal. *Sandbox Filesystem Snapshots Guide*. https://modal.com/docs/guide/sandbox-snapshots — 支撑本章关于云端沙箱增量文件系统快照与快速冷启动恢复的实践依据。

[24] Stripe Engineering. *Minions: Stripe's One-Shot End-to-End Coding Agents (Part 2)*. https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents-part-2 — 支撑本章关于预热 devbox（约 10 秒就绪）、仓库与 Bazel/类型检查缓存预热及无人值守 CI 重试上限的真实案例。

[25] Ramp Engineering. *Why We Built Our Background Agent (Inspect)*. https://builders.ramp.com/post/why-we-built-our-background-agent — 支撑本章关于每 30 分钟仓库快照、同步完成前禁写钩子与回合末打快照恢复的一线实践。

[26] Modal Blog. *How Ramp Built a Full-Context Background Coding Agent on Modal*. https://modal.com/blog/how-ramp-built-a-full-context-background-coding-agent-on-modal — 支撑本章关于基于基础镜像 diff 快照实现数秒级启动云端编码沙箱的补充佐证。

[27] OpenAI. *Codex Cloud Environments*. https://learn.chatgpt.com/docs/environments/cloud-environments — 支撑本章关于云端容器状态缓存、Install script / Start skill 与依赖失效键设计的实践参考。

[28] Kubernetes SIG Apps. *Agent Sandbox (`kubernetes-sigs/agent-sandbox`)*. https://github.com/kubernetes-sigs/agent-sandbox — 支撑本章关于 `SandboxTemplate`、`SandboxWarmPool`、`SandboxClaim` 以及注入租户 `env` 回退冷启动的 K8s 原生调度机制。

[29] AWS. *Amazon Bedrock AgentCore Runtime Lifecycle Settings*. https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-lifecycle-settings.html — 支撑本章关于托管 MicroVM 默认 15 分钟空闲停止、8 小时不可重置绝对寿命与跨节点重建的官方依据。

[30] Cloudflare. *Cloudflare Sandbox SDK — Configuration & Lifecycle*. https://developers.cloudflare.com/sandbox/sdk/configuration/sandbox-options/ — 支撑本章关于云端沙箱空闲休眠后状态清空、持久化须由应用兜底的官方依据。

[31] Cloudflare. *Durable Objects — WebSockets Best Practices (Hibernation)*. https://developers.cloudflare.com/durable-objects/best-practices/websockets/ — 支撑本章关于边缘连接平面与执行平面解耦、休眠期保活长连接且不按时长空烧的实践依据。

[32] Anthropic. *Claude Code on the Web (`--teleport` & Cloud Sessions)*. https://code.claude.com/docs/en/claude-code-on-the-web — 支撑本章关于本地与云端会话 Handoff（Git 分支前提与压缩摘要迁移边界）的一手文档。

[33] OpenHands. *OpenHands SDK Architecture Overview*. https://github.com/OpenHands/docs/blob/main/sdk/arch/overview.mdx — 支撑本章关于本地与远端可移植 Workspace 抽象接口的参考。

[34] Anthropic. *An Update on Claude Code Quality Reports (2026-04-23 Postmortem)*. https://www.anthropic.com/research/april-23-postmortem — 支撑本章 §12.4 关于模型权重零改动但三处 Harness 配置变更引发质量回退与缓存雪崩的真实复盘案例。

[35] Temporal. *Worker Versioning in Production Deployments*. https://docs.temporal.io/production-deployment/worker-deployments/worker-versioning — 支撑本章关于在途长任务按版本钉住与跨版本检查点兼容治理的工业参考。

[36] Fly.io. *Sprites: Design and Implementation*. https://fly.io/blog/design-and-implementation/ — 支撑本章关于有状态持久化 MicroVM 与按块对象存储检查点快照（及与易逝进程内存边界区分）的生态参考。
