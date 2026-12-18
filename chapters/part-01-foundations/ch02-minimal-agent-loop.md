# 第 2 章 最小 Agent 循环与 Harness 内核

凌晨三点，一条间歇性 CI 告警唤醒了团队刚上线的自动排障 Agent。它读完日志后尝试执行一段数据库迁移脚本，遭遇了只读权限报错；紧接着它原封不动地把同一条命令再发了一遍，收到一模一样的报错，然后继续重试——没人给循环设步数上限，也没人检查重复调用。更糟的是，上游网关在等待超时后断开了 HTTP 连接，却没有向后端传递取消信号，这个「无头」Agent 在后台持续空转到天亮，耗尽了整个月的调用额度。事后复盘时，工程师打开一个 600 行的大文件，发现模型调用、鉴权判断、日志打印和业务逻辑全拧在同一个 `try/catch` 里，连当时的执行轨迹都还原不出来。

生产级 Agent 的内核恰恰应该站在它的反面：**循环本身必须小到几分钟就能通读，终止状态必须显式穷举，错误处理必须清晰分层，而一切策略、审计与界面耦合统统外移到 Hook 与事件流。**

---

## 2.1 从 ReAct 文本交错到现代原生 Tool-Calling 循环

现代 Agent 执行循环的思想源头，可以追溯到 Shunyu Yao 等人在 2022 年提出的 **ReAct（Reasoning + Acting）** 范式 [1]。在 ReAct 之前，链式思考（Chain-of-Thought）擅长内部推理却容易脱离事实产生幻觉，纯行动代理能与环境交互却缺少长程规划。ReAct 将显式推理轨迹（Thought）、工具动作（Action）与环境返回（Observation）交错写入同一段上下文，让模型一边看真实世界反馈、一边修正下一步计划。

2022 年 ReAct 论文的实验实现采用纯文本 Thought/Action/Observation 协议格式，存在一道明显的工程痛点：工程师不得不依赖提示词约定 `Action: Search[query]` 文本语法，再用脆弱的正则表达式从自由文本里抠出工具名与参数。模型只要多加一个冒号或漏掉一对中括号，解析器就会当场崩溃。

今天的主流推理模型已经把 ReAct 范式原生内化到了协议与训练层，演化为**原生结构化 Tool-Calling 循环**：

- 模型不再靠自由文本「假装」调工具，而是通过厂商原生的结构化工具调用接口返回动作请求——在本书统一的 `ModelResponse` 契约中，这些请求被归一化为结构化的 `toolCalls` 数组，每一项自带唯一 `id`、确定工具名 `name` 与 JSON 参数对象 `arguments`。
- 外部运行时按顺序执行工具，再把观测结果封装为 `role: "tool"` 且携带对应 `toolCallId` 的消息，严格追加到 `messages` 历史尾部，发起下一轮推理。

可以借助一个直觉模型来理解这套内核：**把 Agent 循环看作一台经典 CPU 的取指—译码—执行回路（Fetch → Decode → Execute → Writeback）**——只是把确定性的算术逻辑单元换成了概率推理模型，把寄存器与内存总线换成了不断追加的 `messages` 列表。

Anthropic 在 *Building effective AI agents* 中将自主 Agent 的核心架构浓缩为一句话：模型在循环中使用工具，并依据环境反馈持续调整 [2]。真正拉开原型与生产差距的，从来不是把 `for` 循环写得有多花哨，而是围绕这个极简循环建立的四道工程护栏：**稳定前缀、防失控熔断、错误分层与可组合扩展点**。

> **入门先读极简核心骨架，再掀完整生产引擎盖**：如果你第一次亲手写 Agent 循环，建议先打开配套入门文件 [minimal-50-line-loop.ts](../../code-examples/src/examples/minimal-50-line-loop.ts)（核心函数 `runMinimalLoop` 仅 44 行，整文件含示例 107 行；在 `code-examples/` 下运行 `npm run demo:minimal`）。它剥离了 Hook、压缩与审批，只保留最纯粹的 4 步闭环——**调模型 → 无工具则结束 → 拒执行异常终态批次 → 跑工具并追加 `role: "tool"` 观测**。读懂这 44 行核心骨架之后，再看下面约 850 行的生产级 [agent-loop.ts](../../code-examples/src/core/agent-loop.ts)，每一道新增护栏的来历都会一目了然。

---

## 2.2 剖析最小 Agent 循环内核（`agent-loop.ts`）

先用图 2-1 建立单步循环与九态终态的全局视图，再去逐段拆解 [agent-loop.ts](../../code-examples/src/core/agent-loop.ts) 的关键工程设计：

![图 2-1：最小有界 Agent 循环内核与九态 StopReason 契约](../../assets/diagrams/ch02-agent-loop-lifecycle.svg)

### 1. 去重校验、码点确定性排序与延迟工具过滤：为 KV Cache 埋下伏笔

进入循环之前，`runAgentLoop` 先在初始化阶段（[agent-loop.ts](../../code-examples/src/core/agent-loop.ts)，`L82–L94`）完成三项看似不起眼、却直接决定正确性与账单的准备工作：

- **入口即拒绝重名工具**：将注册表写入 `toolMap` 时，遇到重复的 `t.definition.name` 直接抛出配置异常，避免后注册的同名工具静默覆盖前者造成隐蔽越权或行为漂移。
- **使用 Unicode 码点排序（`compareCodePoint`），而非受区域设置影响的 `localeCompare`**：Anthropic [3] 与 OpenAI [4] 的官方 Prompt Caching 机制，以及 Manus 团队公开的上下文工程实践 [5]，全都依赖**严格逐字节一致的静态前缀**。工具定义列表位于每轮请求的最前方；如果用 `localeCompare`，不同操作系统的 locale 规则（大小写、下划线、连字符排序差异）就可能让两台容器拼出不同顺序，导致整段前缀之后的 KV Cache 失效（如 Anthropic 缓存命中仅需基准输入价的 0.1× [3]）。基于码点大小比较的 `compareCodePoint`（`L48–L50`）保证跨宿主机、跨 Worker 逐字节一致。
- **隔离延迟工具并缓存活跃工具名单**：通过 `.filter((t) => !t.definition.deferred)` 将标记为延迟加载的工具排除在常驻前缀 `activeDefinitions` 之外，同时单独提取 `activeToolNames`，避免后续报错提示把几百个延迟工具名称一股脑泄漏进上下文（第 3 章将展开前缀稳定守卫，第 4 章将展开延迟工具发现）。

### 2. 主循环骨架、全链路协同取消与生命周期兜底

整个主循环（[agent-loop.ts](../../code-examples/src/core/agent-loop.ts)）套在一层外围 `try/catch` 里。哪怕自定义 Hook（`beforeModelCall`、`preToolUse`、`postToolUse`、`onTurnEnd`）或者事件监听器当场抛错，循环也会走 `finish("error", ...)` 照常发出 `run_finished` 收尾事件（`finish()` 自己还带一层防崩 `try/catch`），绝不让会话死得不明不白。

每一步按固定流水线推进：「取消检查 → `step_started` → `beforeModelCall` → `model_call_started` → `provider.generate` → 结算用量与 `model_responded` → 取消检查」（完整行号索引见 [附录 A](../../appendix/appendix-a-reference-harness.md)），并刻下三条工程肌肉记忆：

- **显式步数天花板 `for (let step = 1; step <= maxSteps; step++)`**：千万别写裸 `while (true)`。默认 `maxSteps = 12` 只是**工程经验**起点——轻量客服压到 5–8 步，复杂跨文件重构放到 30–50 步，但天花板必须写死，不然一个死循环一夜就能刷掉你一个月的云预算。
- **全链路透传 `AbortSignal`，并且绝不留下「孤儿工具调用」**：取消信号必须在每一处异步挂起点检查（循环入口、模型推理中及返回后、Phase A 预鉴权前后、Phase B 每次工具执行前后与收尾阶段），并透传给 `provider.generate` 与沙箱 `ctx.signal`（详见 [agent-loop.ts](../../code-examples/src/core/agent-loop.ts)）。只要多工具批次在执行中途被 `AbortSignal` 中断，主循环就会立刻为所有尚未配对的 `tool_call_id` 补齐 `[ABORTED]` 错误 `tool` 消息——因为主流模型 API 对「有调用无结果」零容忍，少配一对，下一轮续聊就会直接返回 `400`。
- **`beforeModelCall` 区分中止原因**：预算、风控和上下文压缩都挂在钩子里，不污染主循环。`BeforeModelCallResult` 允许 Hook 明确标出 `stopReason`（`"budget_exceeded"` 或 `"hook_aborted"`，默认后者），避免把所有风控拦截都归咎于「预算超标」；如果钩子完成了压缩，主循环直接接过压缩后的 `messages` 继续推进。

### 3. 截断与异常终态工具防线、精准终态判定与 Doom-Loop 哈希守卫

拿到模型响应后，主循环先按 5 分钟 / 1 小时缓存写入 TTL 分开记账 `totalUsage`，并把助手消息写入 `messages`（即便同时触发取消，已消耗的 Token 也须如实入账）。在真正调用任何工具前，主循环必须用一张明确的规则表挡住两类危险的异常响应：

| 模型异常终态（伴随 `toolCalls`） | 朴素循环为何出事故 | `agent-loop.ts` 零执行防线 |
| :--- | :--- | :--- |
| **`finishReason === "length"`**（触及 `maxTokens` 截断） | 流式 JSON 兜底解析器可能自动补全闭合括号——语法与 Schema 都合法，但参数写了一半，拿去写文件或发命令直接损坏数据 | 整批零执行，回填配对 `[TRUNCATED_TOOL_CALL]` 错误结果，引导模型重新输出完整参数（复现见 [cases/truncated-write-tool/](../../code-examples/cases/truncated-write-tool/README.md)） |
| **`finishReason === "content_filter"` 或 `"error"`** | 兼容网关可能原样返回缓冲里的半成品 `tool_calls`，朴素循环会继续执行已过审核红线的调用 | 整批零执行，回填配对 `[ABNORMAL_MODEL_FINISH]` 保持历史结构合法，并立即以 `"error"` 熔断 |

[mock-provider.ts](../../code-examples/src/core/mock-provider.ts) 中的 `OpenAICompatibleProvider` 严禁在存在 `tool_calls` 时篡改异常 `finish_reason`；下面摘录 [agent-loop.ts](../../code-examples/src/core/agent-loop.ts)（`L372–L394`）中不可恢复异常终态的 23 行核心守卫（完整的 `length` 分支见同文件 `L344–L370`）：

```ts
// code-examples/src/core/agent-loop.ts (L372-L394)
      // Abnormal non-recoverable finish guard (Ch01/Ch02): NEVER execute tool calls
      // emitted alongside `content_filter` or `error`. Append paired error tool results
      // so the message transcript remains structurally valid, then fail closed.
      if (
        (response.finishReason === "content_filter" || response.finishReason === "error") &&
        toolCalls.length > 0
      ) {
        for (const call of toolCalls) {
          messages.push({
            role: "tool",
            toolCallId: call.id,
            toolName: call.name,
            content: `[ABNORMAL_MODEL_FINISH] Tool call "${call.name}" was NOT executed because model terminated abnormally (finishReason=${response.finishReason}).`,
            isError: true,
            provenance: "tool_output",
          });
        }
        return finish(
          "error",
          response.message.content,
          `Model terminated abnormally with tool calls (finishReason=${response.finishReason})`
        );
      }
```

当 `toolCalls.length === 0` 时，同样绝不能闭着眼睛一律返回 `completed`——如果触及 `maxTokens` 上限被硬截断（`finishReason === "length"`），返回专属终态 **`"truncated"`**；如果触发内容安全拦截、上游异常或声称 `finishReason === "tool_calls"` 却返回空调用数组，返回 **`"error"`**；只有正常收口且经过 §2.5 的运行中引导队列与 `onTurnEnd` 检查后，才返回 `"completed"`，彻底告别解析脆弱的 `"FINAL ANSWER:"` 魔术字符串。

如果模型继续发起工具调用，主循环先为每条调用发射 `tool_call_requested` 事件（确保轨迹评测无论读取 `events` 还是 `messages` 都能完整观测到模型尝试），再经过 **Doom-Loop（死循环）守卫**（[agent-loop.ts](../../code-examples/src/core/agent-loop.ts)）。由于 JSON 对象在语义上无序，`signatureOf` 先以确定性的 `compareCodePoint` 对嵌套参数键递归码点排序并计算 SHA-256 指纹；一旦相同签名连续命中 `maxRepeated`（默认 3 次，工程经验），主循环为当前批次补齐配对的 `[DOOM_LOOP_ABORTED]` 工具错误结果后立即以 `"doom_loop"` 熔断，保证历史记录零孤儿 `tool_call_id`。

**Doom-Loop 哈希守卫的失效边界**：精准签名检测几乎零开销，但它只能抓住「连续完全相同」的卡死。如果模型陷入**周期振荡**（第 1 轮查 `page=1`、第 2 轮查 `page=2`、第 3 轮又查 `page=1`），或者每次在参数里微调一个无关空格，相邻两轮签名就不相等。因此哈希守卫只是第一道快速保险丝，生产环境必须把它与 `maxSteps` 上限、Token 预算钩子（第 11 章）以及更宽窗口的历史重复检测组合使用。

### 4. 两阶段批处理：Phase A 整批预鉴权与 Phase B 实时复检执行

现代模型常在一轮回复中同时发出多个工具调用（例如同时请求 `write_file` 与 `send_email`，或在已接触外部不可信内容的会话里同轮打包 `[read_crm, http_post]`）。这里藏着两个互相拉扯的安全需求：

1. **零部分副作用**：如果按「鉴权一个、执行一个」的朴素写法逐个处理，第一个 `write_file` 已经改写磁盘，紧接着第二个 `send_email` 触发人工审批（`ask_human`）导致循环中断，整批操作只执行了一半，既难回滚又难重放。
2. **批内实时污点拦截**：如果只在整批执行前检查一次策略、执行期间不再复检，那么在 Phase A 预检 `[read_crm, http_post]` 时，`read_crm` 尚未运行，`messages` 里还没有私密数据读取痕迹，`http_post` 就会绕过策略检查；等 Phase B 依次执行完 `read_crm` 并紧接着跑 `http_post` 时，同一轮助手消息内就已经发生了典型的「致命三要素（Lethal Trifecta）」数据外泄！

为此，[hooks.ts](../../code-examples/src/core/hooks.ts) 中 `preToolUse` 的上下文参数引入可选字段 `phase?: "precheck" | "execute"`，而 [agent-loop.ts](../../code-examples/src/core/agent-loop.ts) 把批次处理拆成**两阶段协同鉴权**（完整实现见 `L549–L817`）：

- **Phase A · 整批预鉴权（`L549–L616`）**：无论单调用还是多调用批次，循环在产生任何外部副作用与发射 `tool_call_started` 之前，都先对原始参数快照 `rawCallSnapshot` 以 `phase: "precheck"` 依次评估批内全部调用。只要**任意一个调用**返回 `ask_human`，立刻发射 `tool_call_blocked`（`requiresApproval: true`）并以 `interrupted_for_approval` 退出，确保该批次在外部世界留下**零部分副作用**；返回 `deny` 的调用先记入 `prepared` 留待 Phase B 回填错误；返回 `allow` 且带 `modifiedArgs` 的调用同时保留 `rawCall` 与生效参数。由于预检显式标记为 `"precheck"`，第 9 章策略引擎与第 14 章交互执行钩子都不会在此阶段提前核销一次性审批凭证（`ApprovalGrant`）。
- **Phase B · 事件后最终复核与原子核销（`L618–L817`）**：确认整批无挂起后，逐项处理 `prepared`（多调用批次先针对实时更新后的 `messages` 再跑一次 `precheck` 拦截批内新增污点），在 `tool_call_started` 异步事件监听结束后、**紧贴 `registered.execute()` 之前**，统一从原始参数快照 `item.rawCall` 重新执行 `preToolUse(..., phase: "execute")` 并无条件复检最终参数 Schema——既避免非幂等 `modifiedArgs` 钩子跨阶段重复叠加或漏检，又让同步策略/交互钩子在零微任务间隙内完成撤权/过期复核与单次 `ApprovalGrant` 原子占用。

需要特别注意一条面向真实模型 API 的恢复协议约束：由于 `L257` 已经把包含完整 `toolCalls` 数组的助手消息写入了 `messages`，后续对接 OpenAI / Anthropic 等真实接口恢复会话时，Control Plane（第 8 章）必须把审批通过后执行的结果（或拒绝原因）与该助手消息里的每一个 `toolCalls` ID 一一配对补齐 `role: "tool"` 消息，绝不能留出悬空未闭合的 `tool_call_id`。

### 5. 九态显式 `StopReason` 契约

无论从哪条出口离开 `runAgentLoop`，`finish()` 都会先发射 `run_finished` 事件，再返回带明确 `stopReason` 的 `AgentRunResult`（定义见 [types.ts](../../code-examples/src/core/types.ts)，`L140–L150`）：

| `StopReason` | 触发条件 | 历史上下文状态 | 上层 Control Plane 应如何处理 |
|---|---|---|---|
| `completed` | `toolCalls.length === 0` 且 `finishReason === "stop"` | 完整包含最终答复 | 向用户交付结果，归档会话 |
| `truncated` | `toolCalls.length === 0` 且 `finishReason === "length"` | 保留被 `maxTokens` 截断的半截回复 | 绝不判作成功；触发续写、放宽输出上限或告警人工复核 |
| `max_steps` | 跑完 `maxSteps` 仍未自然终止 | 保留已执行步骤的全部消息 | 提示任务未收敛，允许用户追加步数或人工接管 |
| `doom_loop` | 相同工具调用签名连续重复达阈值 | 保留卡死前的上下文与重复次数说明 | 熔断止损，记录异常样本用于优化工具描述或提示词 |
| `budget_exceeded` | `beforeModelCall` 返回 `abortReason` 且 `stopReason === "budget_exceeded"` | 停在本次推理发起之前 | 触发配额提示或降级路由，不产生超额 API 调用 |
| `hook_aborted` | `beforeModelCall` 返回 `abortReason`（默认或显式 `"hook_aborted"`） | 停在本次推理发起之前 | 按策略/业务自定义原因终止，与预算耗尽区分记账与告警 |
| `interrupted_for_approval` | Phase A 预鉴权或 Phase B 多调用实时复检中 `preToolUse` 返回 `ask_human` | Phase A 拦截时停在整批执行前（**零部分副作用**）；Phase B 拦截时停在触发该调用前 | 持久化检查点并推送审批单，恢复时按助手 `toolCalls` ID 完整配对结果（第 8、14、16 章） |
| `aborted` | 外部 `AbortSignal` 在步入口、推理中、批处理或工具执行期触发 | 停在当前取消检查点 | 清理临时资源，向前端确认已停止（永不误报为 `error`） |
| `error` | 模型 API 失败、`finishReason` 为 `content_filter`/`error`，或 Hook/监听器抛错 | 保留出错前的所有历史步并闭合 `run_finished` | 执行指数退避重试、切换备用供应商或触发值班告警 |

---

## 2.3 错误分层哲学：哪些错喂回模型，哪些错立刻熔断

写惯了传统后端微服务的工程师，第一次写 Agent 循环时最容易踩进一个直觉陷阱：**把工具报错当成系统异常直接 `throw` 出去，瞬间打死整个会话。**

传统程序里「遇错即崩（Fail Fast）」是对的，因为确定性代码自己修不好代码。但 Agent 的内核是一个**具备阅读报错并自主纠偏能力的推理者**。如果模型仅仅因为拼错了一个文件名、或漏填了一个可选参数，循环就把整次对话直接判死刑，Agent 就彻底退化成了一个脆弱的脚本。

反过来，如果把所有错误——包括 API 鉴权失效、余额耗尽或高危越权审批——全都吞掉塞回上下文，系统又会在失控和违规的边缘裸奔。

生产级 Harness 必须建立清晰的**两层错误分流**：

### 第一层：可恢复的局部/语义错误 → 默认防错校验与结构化喂回

进入 Phase B（[agent-loop.ts](../../code-examples/src/core/agent-loop.ts)，`L546–L734`）后，`runAgentLoop` 并不要求外层再额外包一层代理工具才能做防错——它在内核里**默认对每一次直接工具调用执行实时复检、Poka-Yoke 参数校验（`validateToolArgs`）与有界输出截断（`truncateToolOutput`）**。逐项执行管道按以下五个确定性关卡推进：

1. **取消检查（补齐孤儿调用）与 Phase A 拒绝回填（`L548–L574`）**：每项执行前先检查 `config.signal?.aborted`（若已取消，立刻为剩余未执行项合成 `[ABORTED]` 错误结果）；若 Phase A 已将某调用判为 `denied`，直接写入 `[POLICY_DENIED]`（`role: "tool"`, `isError: true`, `provenance: "tool_output"`）并 `continue`（**跳过 `postToolUse`**）。
2. **多调用批次 `phase: "execute"` 实时复检（`L576–L625`）**：当批次包含多个调用时，前一项工具的结果已经写入 `messages`，下一项执行前立刻以 `phase: "execute"` 对着**实时更新后的 `messages`** 重跑 `preToolUse`——若模型在含不可信外部输入的会话中于同一轮打包 `[read_crm, http_post]`，第二项会被当场识破为批内 Lethal Trifecta 并以 `[POLICY_DENIED]` 阻断（若返回 `ask_human` 则立即挂起退出）；同时，一次性审批凭证（`ApprovalGrant`）也只在 `"execute"` 这一刻才被真正核销。
3. **三道前置防错门禁（`L626–L662`，失败均写入 `isError: true` 且跳过 `postToolUse`）**：
   - **畸形 JSON 协议层容错（`rawArgumentsError`）**：上游模型吐出残缺 JSON 或非对象载荷时，`OpenAICompatibleProvider` 不抛异常炸毁会话，而是写入 `rawArgumentsError`，此处转换成 `[INVALID_ARGUMENTS]` 喂回模型重生成合法 JSON。
   - **仅暴露活跃工具的 `[TOOL_NOT_FOUND]`**：工具不存在或属于尚未经 `tool_search` 发现的 `deferred` 工具时，报错清单严格限定为 `activeToolNames`，绝不把几百个延迟工具名一次性泄进上下文。
   - **默认内建 Poka-Yoke 校验（`validateToolArgs`）**：缺失必填字段、夹带未知字段、类型错误或非法枚举值，在真正触达工具代码前就被拦截并返回可操作的修正提示（第 4 章详解 [registry.ts](../../code-examples/src/tools/registry.ts) 的校验实现）。
4. **受控执行与默认有界截断（`L664–L694`）**：发射 `tool_call_started` 后受控调用 `registered.execute(..., { sessionId, step, workspaceRoot, signal })`。`catch` 块**优先检查 `config.signal?.aborted`**（并补齐剩余调用的 `[ABORTED]` 配对消息），防止用户主动取消被误装成 `[TOOL_EXECUTION_ERROR]`；随后统一执行 `truncateToolOutput(result.output, maxOutputChars)`（默认 8,000 字符），防止一条失控日志撑爆上下文窗口。
5. **`postToolUse` 管道与落盘指针透传（`L695–L724`）**：依次运行 `postToolUse` 钩子、发射 `tool_call_completed` 事件，并在 `messages.push` 中显式保留 `offloadedPath: result.offloadedPath` 与 `provenance: result.provenance ?? "tool_output"`，确保大输出卸载落盘后，第 3 章压缩器仍能沿磁盘指针回溯原始工件。

这组结构化错误通道正是 ReAct [1] 与 SWE-agent ACI [6] 闭环运转的传感燃料。正如 Anthropic 在 *Writing effective tools for AI agents* 中强调的，工具错误信息本身就是面向模型的接口契约——必须简洁、可读、指明可操作的修正线索（例如 `[TOOL_NOT_FOUND]` 仅附带合法的活跃工具清单、`[INVALID_ARGUMENTS]` 写明允许的字段名与类型），而不是甩出几千行无关堆栈污染注意力 [7]。

### 第 1.5 层：基础设施可恢复错误——上下文溢出自救 vs 429 限流退避

在“语义错喂回模型”与“系统错立刻熔断”之间，生产环境还卡着一层极易混淆的**基础设施可恢复错误**（配套分类器见 [steering-queue.ts](../../code-examples/src/core/steering-queue.ts) `L92–L239` `classifyModelError`）：
- **严格区分「上下文窗口溢出（`context_overflow`）」与「请求体字节超限（`payload_too_large`）」**：
  - 真正的 Token 窗口溢出（如 `prompt is too long`、`context_length_exceeded`）绝不能当成 429 盲目退避，正确处置是将失败响应排除出模型投影、触发一次第 3 章的上下文压缩后**最多重试 1 次**——仍超限则立刻报错退出，绝不无限压缩；
  - HTTP `413` 与代理/网关报出的请求体字节上限（`request_too_large` / `payload_too_large`）则往往由多张高分辨率图片 Base64 等多模态载荷撑爆传输上限引发，此时模型 Token 窗口可能还远未见底。压缩纯文本或原样重试只会连续撞墙（工程经验），必须归类为不可原样重试的 `payload_too_large`：先在入口按传输字节封顶拦截（见第 12 章 [bounded-request-body.ts](../../code-examples/src/gateway/bounded-request-body.ts)），并由上层缩减或抽帧附件重建更小请求后再受限重试。
- **反过来，带 `"tokens"` 字样的限流也绝不能误判为溢出**：例如 AWS Bedrock 限流常见文案 `"Too many tokens, please wait before trying again"`，若用粗糙的正则匹配 `"too many tokens"`，就会把普通 429 误送进压缩器白白丢掉对话细节（开源 `pi` 的 `overflow.ts` 专门维护了反向排除规则）；同样，月度预算耗尽型的 `429 enforced_spend_limit_reached` 不带 `retry-after`，必须立刻停试而不是无限退避（详见第 12 章模型网关错误分级表）。

### 第二层：不可恢复的系统/边界错误 → 立刻熔断退出

把分流规则浓缩成一张对照表，写代码时按表归类即可：

| 错误类型 | 正确处置方式 | 工程原因 |
|---|---|---|
| 工具名拼错或误调延迟工具（`TOOL_NOT_FOUND`） | **喂回模型**（仅附活跃工具列表，跳过 `postToolUse`） | 模型能凭活跃列表立刻纠错，同时不泄漏数百个延迟工具 |
| 畸形 JSON / Schema 参数校验失败（`INVALID_ARGUMENTS`） | **喂回模型**（返回精确字段/类型线索，跳过 `postToolUse`） | 属于可恢复语义错，Poka-Yoke 反馈可引导模型下一轮修正 |
| 输出截断且含工具调用（`finishReason === "length"` + `toolCalls > 0`） | **整批拒执行并回填 `[TRUNCATED_TOOL_CALL]`** | 防止半截参数被 JSON 兜底解析后执行残缺写操作，同时维持 `tool_call_id` 配对 |
| 异常终态且含工具调用（`content_filter`/`error` + `toolCalls > 0`） | **整批拒执行、补齐 `[ABNORMAL_MODEL_FINISH]` 并以 `error` 熔断** | 严防安全截停或上游异常响应里夹带的残缺/恶意工具调用被静默执行 |
| 文件不存在、命令/单测红灯（`TOOL_EXECUTION_ERROR`） | **喂回模型**（截断后返回可读摘要与修复线索） | 属于环境传感反馈，是模型自主纠偏的核心依据 |
| 确定性策略拒绝（`POLICY_DENIED`） | **喂回模型**（附权限边界说明，跳过 `postToolUse`） | 告知红线，允许模型改走合规替代方案而不直接崩盘 |
| 限流 429 / 过载 529 / 上下文溢出 / 请求体 413 | **第 1.5 层分类自救**（429 退避/切换；Token 溢出压缩且限重试 1 次；413 禁原样重试需先缩体；额度耗尽停试） | 区分瞬时流控、Token 窗口上限与传输字节上限，避免无限重试或误压缩 |
| 高危动作需人工审批（`ask_human`） | **立刻熔断**（`interrupted_for_approval`，Phase A 预鉴权优先截停，多调用 Phase B 实时复检兜底） | 优先在整批执行前原地冻结实现零部分副作用，把放行权移交人类 |
| 纯文本输出超长截断（`finishReason === "length"` + 0 tools） | **立刻熔断**（`truncated`） | 防止半截回复被误当正常完成交付给下游 |
| 模型 API 不可恢复错误 / 内容过滤 / Hook 抛错 | **立刻熔断**（`error`） | 推理引擎或控制基础设施异常，需由外层告警 |
| 预算超限 / Hook 自定义中止 / 死循环 / 步数打满 / 外部取消 | **立刻熔断**（对应专属 `StopReason`；批中取消补齐 `[ABORTED]`） | 属于硬资源与失控边界，只能由外层控制面决策止损或介入 |

记住一条分水岭：**凡是模型看懂之后能通过「换一种合法做法」解决的错，喂回去；凡是触碰资源红线、审批红线或基础设施故障的错，立刻熔断。**

---

## 2.4 Lifecycle Hooks 与结构化事件流：把复杂性移出主循环

看完 `agent-loop.ts`，你可能会问：上下文压缩、敏感参数脱敏、输出截断落盘、最小权限策略、费用统计、OpenTelemetry 追踪、前端实时流式渲染——这些生产必需的能力全都不在主循环里，它们藏在哪？

答案是两套正交的解耦管道：**控制流插槽（Lifecycle Hooks）**与**只读观察流（EventBus）**。

用机场安检来建立心智模型：

- **Lifecycle Hooks 是安检口与海关闸机**：它们串联在主循环的必经之路上，同步介入控制流——有权放行、改写携带的参数、当场拦截退回，甚至拉下急停杆等待上级人工审批。
- **EventBus 是机场塔台的黑匣子广播**：它是单向、只读、追加的结构化事件流。主循环在每个关键节点播报一条不可变事实，却完全不关心外面到底挂了终端进度条、磁盘事件库、追踪探针还是前端 SSE 推送器。

![图 2-2：Lifecycle Hooks 拦截链与 EventBus 只读广播管道](../../assets/diagrams/ch02-hooks-eventbus-pipeline.svg)

### 1. 可组合的 Lifecycle Hooks（`hooks.ts`）

[hooks.ts](../../code-examples/src/core/hooks.ts)（`L10–L74`）用四个钩子卡住单步循环的四个咽喉位置：

| 生命周期钩子 | 触发时机与上下文入参 | 返回控制权 | 典型生产挂载能力 |
|---|---|---|---|
| `beforeModelCall` | 模型推理前（`sessionId`, `step`, `messages`） | `BeforeModelCallResult`：可返回 `abortReason` 并区分 `stopReason`（`"budget_exceeded"` / `"hook_aborted"`），或返回新 `messages` | 预算门禁、业务风控中止、两级上下文压缩（第 3 章） |
| `preToolUse` | 工具执行边界（含 `toolCall`, `messages`, `phase?: "precheck" \| "execute"`） | `PreToolDecision`：`allow`（可带 `modifiedArgs`）/ `deny` / `ask_human` | 参数规范化、最小权限与批内污点拦截、Plan Mode 只读门禁、HITL 审批挂起（第 9、14–16 章） |
| `postToolUse` | 工具执行完成后（`toolCall`, `result`, `durationMs`） | 返回变换后的 `ToolResult` | 大输出落盘回填 `offloadedPath`、凭据脱敏、写入 `provenance` 污点标签、自动附加测试诊断 |
| `onTurnEnd` | 助手给出无工具调用的 `stop` 回复时（含 `stopHookActive` 防环标志） | `TurnEndDecision`：`end` 或 `continue`（可附 `injectMessage`） | Stop Hook 自校验循环（防过早交差）、基于 `stopHookActive` 限制最大自检续跑次数 |

生产环境往往需要同时挂载多个独立职责的钩子（例如「路径规范化 + 最小权限策略 + 输出落盘脱敏 + 预算控制 + 自检 Stop Hook」）。[hooks.ts](../../code-examples/src/core/hooks.ts)（`L81–L155`）中的 `composeHooks` 按注册顺序将它们串联成管道（当所有钩子均为同步实现时保持零异步微任务开销，避免执行边界产生额外竞态窗口），其中最核心的 `preToolUse` 组合逻辑体现了一条至关重要的安全语义：

```ts
// code-examples/src/core/hooks.ts (L106-L124)
      for (let i = 0; i < hookList.length; i += 1) {
        const h = hookList[i]!;
        if (!h.preToolUse) continue;
        const result = h.preToolUse({
          ...ctx,
          toolCall: { ...ctx.toolCall, arguments: currentArgs },
        });
        if (isPromiseLike(result)) {
          return continueAsync(i, result);
        }
        if (result.action !== "allow") {
          return result;
        }
        if (result.modifiedArgs) {
          currentArgs = result.modifiedArgs;
        }
      }
      return { action: "allow", modifiedArgs: currentArgs };
    },
```

这就是**拒绝优先短路（Fail-Closed Short-Circuit）**：只要链路上任意一个钩子返回 `deny` 或 `ask_human`，组合器立刻中止并返回该拦截裁决，后续钩子没有任何机会将其覆盖为放行。同一文件里紧随其后的 `postToolUse`（`L126–L133`）会按注册顺序串联转换 `ToolResult`（用于落盘、脱敏与污点标注），`beforeModelCall`（`L135–L144`）遵循短路原则，而 `onTurnEnd`（`L146–L153`）则只要任一钩子请求 `"continue"` 便阻止过早停机。

**`composeHooks` 的顺序陷阱与失效边界**：`preToolUse` 允许前一个钩子通过 `modifiedArgs` 改写参数并传给下一个钩子。**工程经验**：务必将**参数规范化/路径解析钩子**注册在**安全策略校验钩子**之前；如果反过来让安全钩子先检查、改写钩子后运行，就会制造出经典的 TOCTOU（检查时与使用时不一致）绕过漏洞——安全策略批准了旧参数，工具最终执行的却是被后续钩子改写过的新参数。

### 2. 结构化事件总线（`events.ts`）

把写操作留给 Hooks，把只读观测全部交给 `EventBus`（[events.ts](../../code-examples/src/core/events.ts)，`L100–L118`）。它的实现极简：`subscribe(listener)` 注册回调并返回取消订阅函数，`emit(event)`（`L111–L117`）会先执行 `const snapshot = structuredClone(event)` 生成隔离快照，再按注册顺序逐个 `await listener(snapshot)` 派发。这一行深拷贝至关重要——它从根本上防止某个下游观察者在收到 `tool_call_started` 事件后原地篡改 `effectiveCall.arguments`，绕过 Phase A 已经完成的策略校验。

真正撑起三层解耦的，是同一文件（`L9–L96`）定义的 10 种强类型判别联合事件——每一条都自带 `sessionId` 与 `timestamp`，精准对应后续章节的控制面消费者：

| 事件类型（`AgentEvent.type`） | 关键载荷字段 | 主要下游消费者 |
|---|---|---|
| `run_started` | `model`, `isRoot` | 事件库初始化、区分根会话/子 Agent、OTel `invoke_agent` 根 Span 创建（第 11 章 [8]） |
| `step_started` | `step` | CLI/前端进度指示器、单步超时监控 |
| `model_call_started` / `model_call_failed` | `model`, `channel?`, `durationMs`, `statusCode?`, `errorCode` | 记录真实推理起止与 HTTP 429/5xx 通道级错误 Span，定位故障渠道（第 11–12 章） |
| `model_responded` | `finishReason`, `usage`, `channel?`, `durationMs?`, `contentPreview`, `toolCallCount` | 成本账本计量（含 5m/1h 缓存统计）、真实推理耗时 Span 与文本预览 |
| `tool_call_started` | `toolCall` | 前端工具执行状态卡片（AG-UI [9]）、OTel `execute_tool` Span 开始 |
| `tool_call_blocked` | `toolCall`, `reason`, `requiresApproval` | 安全审计告警、人工审批单创建触发器（第 9、14、16 章） |
| `tool_call_completed` | `toolCall`, `result`, `durationMs` | 工具耗时分布监控、事件溯源持久化（第 8 章） |
| `context_compacted` | `beforeTokens`, `afterTokens`, `strategy` | 上下文压缩效果追踪与质量回归排查（第 3 章） |
| `run_finished` | `stopReason`, `steps` | 会话终态落库、评测结果归档与 OTel 根 Span 结束 |

**`EventBus` 当前实现的失效边界**：上面的 `emit` 顺序 `await` 每一个订阅者，优点是严格保序、离线单测无需处理并发竞态；虽然外层 `try/catch`（[agent-loop.ts](../../code-examples/src/core/agent-loop.ts)）已确保监听器抛错时仍会闭合发射 `run_finished`（`stopReason: "error"`），但放在高并发生产服务里，如果一个非核心监听器（例如发往外部平台的遥测上报或 Webhook 通知）发生网络抖动甚至抛错，依然会拖慢或中断本次执行。**架构推断**：生产化演进时应将订阅者拆为两类——**关键同步通道**（如本地事件日志落盘，失败需感知）与**异步容错通道**（内部 `try/catch` 隔离异常并配合有界内存队列，绝不反噬执行主干）。

### 3. 对照 2026 主流框架的架构取舍

把本书这套极简内核放回 2026 年的开源生态坐标中，你会发现它并非闭门造车，而是与主流框架的设计演进形成清晰对照：

| 方案 / 框架 | 核心抽象模型 | 策略与人工介入机制 | 优势场景 | 失效边界 / 代价 |
|---|---|---|---|---|
| **Claude Agent SDK** [10] | 封装 Claude Code 同源执行 Harness（极简循环 + MCP 工具生态） | 原生提供 `PreToolUse` / `PostToolUse` 等生命周期 Hook | 快速复用成熟编码与工具执行 Harness，Hook 扩展心智极轻 | 深度绑定 Claude 生态与默认执行范式，高度定制底层调度时受限 |
| **OpenAI Agents SDK** [11] | 轻量级 Agent、显式 `Handoff` 移交与内置循环 | 独立输入/输出 `Guardrails` 护栏（支持并行前置校验） [12]；支持工具审批中断与序列化 `RunState` 恢复 [13] | 多角色轻路由、清晰护栏与审批暂停/恢复、上手门槛极低 | SDK 内置的是单会话审批态的暂停与序列化恢复，跨机长时持久工作流调度与复杂有向图编排仍需外接工作流引擎 |
| **LangGraph** [14] | 显式有向状态图（节点 + 条件边 + 状态归约器） | 内置 `Checkpointer` 状态快照与 `interrupt()` 原生挂起恢复 | 确定性业务步骤与自主探索深度混排、需要跨天挂起审批的企业流 | 简单单 Agent 场景引入图状态机样板偏重，调试需理解图执行生命周期 |
| **自建薄 Harness**（本书 `runAgentLoop`） | 约 850 行显式循环 + `HarnessHooks` + `EventBus` | `beforeModelCall` / `preToolUse`（Phase A 预鉴权 + Phase B 多调用实时复检）/ `postToolUse` / `onTurnEnd` 组合管道 | 需要 100% 掌控前缀缓存、运行中引导、错误格式、安全门禁与零厂商锁定的核心产品 | 持久化、队列调度、协议网关需按需逐层拼装（第 7–13 章覆盖） |

> **一线手记（Keith）：底层工具像乐高一样中立，上层按模型强弱分层供给**
>
> 做 Agent 工具层时，最容易陷入一种两头不讨好的拉扯：同一项工程任务，如果底层只给几个通用原语，弱一点的模型很容易在多步拼接里填错参数、绕远路；反过来，如果你把业务流程全焊死成一个“大而全”的复合工具，等下个月换上更强的前沿模型，这套硬封装反而会捆住它的手脚，连灵活变通的缝隙都没了。
>
> 我现在的拆法非常干脆：**底层原子工具层必须像乐高底板一样稳定、中立、极简，把业务聚合留给按模型强弱可插拔的上层 Skill，把权限与风控留在外层的阻塞式 Hook。** 具体来说，底层只维护少数正交、不会随业务天天变的原子能力（比如编码场景里的 `read` / `write` / `edit` / `bash`）；面向较弱模型或高合规重复流程，再按需挂载语义聚拢、确定性高的封装 Skill 或工作流模板（详见 [第 4 章](../part-02-context-tools-execution/ch04-tools-aci-and-skills.md)），让强模型既可以直接自由组合原子工具，也能在需要标准流程时按需加载技能。
>
> 同理，千万别急着把权限弹窗、审批单或租户白名单写死进核心循环。像开源极简 Harness `earendil-works/pi@cb45898` 就刻意**完全不内置权限弹窗**，而是只留出阻塞式工具拦截钩子，让外层 Control Plane（例如 `pingdotgg/t3code@42444929`）用扩展 Hook 干净接管审批交互（见 [第 9 章](../part-04-security-trust/ch09-security-and-least-agency.md) 与 [附录 B](../../appendix/appendix-b-references.md)）。核心循环越中立、Hook 缝隙越清晰，同一套内核就越容易在个人终端、CI 后台和企业审批流之间零改写复用。

---

## 2.5 运行中引导内核：双队列、安全注入时机与 Stop Hook

真实交互式 Agent 很少“发完一句就撒手不管”——用户在看到 Agent 正在翻代码、跑测试时，经常想立刻插一句“先别动数据库，把输出改成 JSON”（**实时纠偏 / Steering**），或者顺手把下一步待办排进队里“修完之后顺便补个总结”（**排队追问 / Follow-Up**）。如果粗暴地直接把用户新消息塞进正在执行的 `messages`，大概率会撞上一条经典的 `400` 协议错误：把一条 `user` 消息插在了 `assistant(toolCalls)` 与其配对的 `tool` 结果之间，直接破坏了工具配对不变量！

参考开源内核 `earendil-works/pi@cb45898` 的双队列双循环设计，本书在 [steering-queue.ts](../../code-examples/src/core/steering-queue.ts)（`L20–L72` `SteeringQueue`，拒绝注入孤立的 `tool`/`assistant` 角色消息）与 [agent-loop.ts](../../code-examples/src/core/agent-loop.ts)（`L363–L435`、`L735–L744`）中立住了运行中引导的最小内核契约（图 2-3）：

![图 2-3：运行中双队列引导（Steering / Follow-Up）、onTurnEnd 与截断防线](../../assets/diagrams/ch02-steering-dual-queue.svg)

1. **`steering` vs `followUp` 的本质边界**：两者都支持 `"one-at-a-time"`（默认，每条插话单独换一次模型回应）与 `"all"`（合并交付）两种出队模式。核心区别在**注入时机与是否打断收尾**：
   - **`steering`（插队纠偏）**：在**整批工具调用全部执行完毕并配齐所有 `tool` 结果之后**（`agent-loop.ts` `L735–L744`）立刻注入——注意，与早期传闻不同，`pi@cb45898` 和本书实现都会等**当前工具批次完整闭合**后再注入 `steering`，绝不在批中硬切，也不允许破坏 `assistant(toolCalls) → tool_result` 的 1:1 配对；此外若在助手纯文本回复期间或异步 `onTurnEnd` 等待期间收到 `steering`（`L363–L403`），循环不会自然结束，而是立刻接续下一轮响应纠偏。
   - **`followUp`（排队追问）**：只在助手准备自然收尾、且 `steering` 与 `onTurnEnd` 全部放行且剩余步数预算允许继续推理时（`L429–L434`）才取出续跑，绝不干扰正在推进的当前思路，也不会在最后一步（`step >= maxSteps`）或已取消状态下白白消费并丢弃排队任务。
2. **Stop Hook 自校验循环（`onTurnEnd` + `stopHookActive`）vs 外层干净上下文循环（Ralph Wiggum Loop）**：借鉴 Claude Code `Stop` Hook 与 `pi` `finishTurn` 决策钩子，当助手试图以无工具调用结束时，控制面可在 `onTurnEnd` 中核验“单测真的跑过了吗？关键文件改全了吗？”，不达标则返回 `{ action: "continue", injectMessage }` 要求续跑一轮自检；内核同时透传并在续跑期间**跨工具调用持续保持**布尔标志 `stopHookActive`（仅在新用户纠偏或 `onTurnEnd` 放行时重置），防止模型每次自检都调工具从而绕过防重入上限陷入死循环。与之形成鲜明工程对照的，是 2026 年在工程社区广泛流传的 **Ralph Wiggum Loop（外层干净上下文循环，Geoffrey Huntley [15]）**：与其在同一个越来越脏的会话里不断压缩续跑，不如在外层用极简循环（如 `while :; do ...`）**每轮重开一个全新空白上下文窗口**，强制 Agent 只从磁盘上的规约文件、Git 历史与失败测试输出接力状态，直到确定性验收全部通过。两者选型界线很清晰：**需要保留微妙推理心智与即时人工插话时，用会话内 Stop Hook + 压缩；需要跑通数十步确定性测试/迁移且已有完备磁盘状态与外部验收门禁时，外层重开干净上下文反而能彻底绕开 Context Rot（第 3 章）**。
   - **外部命令型 Stop Hook 的三项生产防坑要点**：把 Stop Hook 落成外部 Shell 脚本（例如 Claude Code 2026 年 12 月实践指南中的 `.claude/hooks/on-stop.sh` [16]）时，有三处极易踩坑的机制与实践建议必须分清：① **退出码语义翻译（宿主契约）**：常规测试框架失败默认返回 `exit 1`，但 Claude Code 会将 `exit 1`（及除 `0`/`2` 外的其余退出码）判定为「Hook 脚本自身损坏」而非「验收未通过」，向用户展示报错通知后直接放任会话结束；脚本必须将测试失败显式转为 **`exit 2`** 并把诊断重定向至 `stderr` 供模型修复，同时在 `stdout` 保留非空提示（如 `echo "Checks failed"`，防止空 `stdout` 叠加 `stderr` 中的 `"no such file"` 被误判为脚本缺失）[16]；② **执行域门控**：由于本地命令 Hook 运行在本地命令沙箱**之外**，直接在本机 Hook 中执行全量测试会重新把宿主机文件和凭证暴露给测试依赖，因此推荐仅在隔离云端会话中开启（如 `[ "$CLAUDE_CODE_REMOTE" = "true" ] || exit 0`）[16]；③ **重试次数建议与默认超时机制**：官方团队建议在示例脚本中为失败检查加上重试预算（示例脚本采用 `-gt 3`，即最多阻止停机 3 次、第 4 次连续失败时放行结束），防止不可通过的检查无限空转；同时需留意 Claude Code 默认会在 **10 分钟**后取消超时 Hook 并允许会话直接停止（若检查耗时长，可在配置项 `args` 旁显式设置 `timeout` 秒数，或将慢检查移至 CI）。也正因重试放行与默认超时都可能让未通过代码越过 Stop Hook，**合入前的 PR CI 始终是不可替代的终态门禁** [16]。
3. **从单循环向上延展到多 Provider 控制面与人机交互工程**：本节解决的是**单会话内核层的消息注入时机**（注意：自然语言 `steer` 影响下一轮推理，不等同于立刻禁止新写操作的策略撤权）；当外层控制面同时调度 Codex、Claude Code、Pi 与 OpenCode 等异构运行时，如何区分 `active_steering` 与 `interrupt_restart`、如何在 `/compact` 压缩期间禁插队、如何构建五大交互对象模型与多端并发审批，以及如何在编码工作台落地四轴引导，将在[第 8 章](../part-03-orchestration-runtime/ch08-control-plane-and-durability.md)、[第 14 章](../part-06-protocols-cases/ch14-agent-interaction-engineering.md)与[第 15 章](../part-06-protocols-cases/ch15-case-coding-agent.md)完整展开。

---

## 2.6 生产常见失效模式与反模式

在把一个最小循环推上线之前，对照下面四条高频反模式逐一自查，往往能提前避开大部分凌晨告警：

1. **吞掉工具错误或返回无信息量的 `"failed"`**：工具 `catch` 后只回传笼统的 `"error"`，会让模型失去修复线索迅速撞上 Doom-Loop；反过来把 2,000 行原始堆栈原样倒回去，又会瞬间污染注意力并推高账单。应当返回简洁、结构化、带修正方向的消息（如 `[TOOL_NOT_FOUND]` 附带合法工具清单）。
2. **在主循环里硬编码业务与安全特判**：一旦在 `agent-loop.ts` 里塞进 `if (call.name === "refund" && Number(call.arguments.amount) > 500) ...`，三个月后主循环就会膨胀成没人敢改、也无法独立单测的泥球。所有业务规则、权限校验、输出脱敏与预算门禁都应封装成独立 `HarnessHooks`，通过 `composeHooks` 注入。
3. **无上限重试与缺失协同取消**：用裸 `while (true)` 跑循环，没有 `maxSteps`、没有 Doom-Loop 签名检测，也不向模型请求和工具进程透传 `AbortSignal`。下游偶发抖动或用户提前关掉页面时，后台 Agent 就会变成无人看管的 Token 碎纸机。
4. **每次请求动态打乱工具顺序或原地篡改历史消息**：把实时时间戳拼进系统提示词头部，或用无序集合动态生成 `tools` 列表，会静默击穿模型服务商的 Prompt Caching，让缓存命中率跌向零、首 Token 延迟与输入费用同步飙升。

最后一条反模式正好把我们带到了下一章的核心战场：**如何把上下文当成最稀缺的工程资源来管理——守住 KV Cache 稳定前缀，并在长程对话爆窗前优雅完成两级压缩。**

> **2026 生态版本快照**
>
> - **跨代不变的内核定律**：显式步数上界与协同取消（`AbortSignal`）、精准区分截断/异常/正常完成的多态 `StopReason`、可恢复语义错喂回 vs 边界/系统错熔断的两层分流、多调用批次 Phase A 预鉴权 + Phase B 实时复检、拒绝优先短路的 Hook 管道，以及只读深拷贝快照的 `EventBus`——这些都是控制循环的底层工程不变量。
> - **2026 生态工具与接口快照**：2.4 节对比表中的 Claude Agent SDK、OpenAI Agents SDK（含 `Guardrails` 与可序列化 `RunState` 审批恢复）、LangGraph（`Checkpointer` + `interrupt()`）、OpenTelemetry GenAI 语义约定、AG-UI 协议、Pi 阻塞式 `tool_call` 扩展机制，以及 Claude Code 2026 年底 `Stop` Hook 的宿主契约（`exit 2`、`CLAUDE_CODE_REMOTE`、10 分钟默认取消）与团队建议的 3 次重试预算 [16]，均反映 2026 年底主流运行时的能力版图（完整索引见 [附录 B](../../appendix/appendix-b-references.md)）；各框架 API 与钩子协议演进极快，选型时请重点核对控制权边界而非背诵具体方法名。

---

## 动手练习

以下练习均可在 `code-examples/` 目录下零 API 费用离线完成，每完成一项请运行 `npm test` 核对验收结果：

1. **编写并挂载脱敏 `postToolUse` 钩子**：查阅 [hooks.ts](../../code-examples/src/core/hooks.ts)（`L46–L104`）与 [agent-loop.ts](../../code-examples/src/core/agent-loop.ts)（`L563–L574`、`L695–L724`），理解为何被 `preToolUse` 拒绝的调用会直接跳过 `postToolUse`。利用 `composeHooks` 编写一个自定义 `postToolUse` 钩子，将工具输出中匹配 `sk-[A-Za-z0-9]+` 或 `SSN=[0-9-]+` 的敏感片段替换为 `[REDACTED]`；在 [core-and-context.test.ts](../../code-examples/tests/core-and-context.test.ts) 中新增测试，分别验证：（a）工具正常返回敏感字符串时，落入 `messages` 的最终 `tool` 消息已完成脱敏；（b）工具调用在 Phase A 被 `preToolUse` 拒绝时，该 `postToolUse` 钩子的调用计数严格为 `0`。**验收目标**：执行 `npm test` 全绿。
2. **验证截断/异常终态工具拒执行、双队列引导与 Stop Hook**：打开 [steering-and-gateway.test.ts](../../code-examples/tests/steering-and-gateway.test.ts) 与 [hardening-regression.test.ts](../../code-examples/tests/hardening-regression.test.ts)，对照 [agent-loop.ts](../../code-examples/src/core/agent-loop.ts)（`L344–L394`），运行 `npm test` 亲自观察核心不变量：（a）`finishReason` 为 `"length"`、`"content_filter"` 或异常错误且带 `tool_calls` 时，工具执行次数严格为 `0` 且配对回填错误消息；（b）工具批次执行中入队的 `steer()` 在同批 `tool_a` / `tool_b` 全部闭合后才注入；（c）`onTurnEnd` 借助 `stopHookActive` 只触发一轮自检；（d）批中触发 `AbortSignal` 或 `doom_loop` 时剩余调用自动补齐错误工具消息零孤儿。
3. **追踪两阶段批处理预鉴权（`phase: "precheck"` vs `"execute"`）**：阅读 [agent-loop.ts](../../code-examples/src/core/agent-loop.ts)（`L476–L625`）与 [core-and-context.test.ts](../../code-examples/tests/core-and-context.test.ts)（`L132–L240`）。在测试中写一个包裹 `createPolicyHook` 的侦听型 `preToolUse` 钩子，把每次调用的 `(toolCall.name, phase)` 记入数组，并分别跑通两类 2-call 批次：（a）`[local_write, refund]` 触发挂起审批，断言 `stopReason === "interrupted_for_approval"`、`writeCount === 0`，且整个记录数组里从未出现过 `"execute"` 阶段（证明一次性审批凭证绝不会在预检阶段被白白消耗）；（b）在带 `untrusted_external` 来源的消息后运行 `[read_crm, http_post]`，断言 `http_post` 在 Phase B 的 `phase === "execute"` 实时复检中被阻断，外部请求执行计数为 `0`。**验收目标**：执行 `npm test` 全绿。

---

## 本章参考与出处

[1] Shunyu Yao et al. (2022-10-06). *ReAct: Synergizing Reasoning and Acting in Language Models*. https://arxiv.org/abs/2210.03629 — 支撑第 2.1 与 2.3 节关于推理与动作交错循环范式及环境观测驱动自我纠错的理论渊源。

[2] Anthropic (2024-12). *Building effective AI agents*. https://www.anthropic.com/research/building-effective-agents — 支撑第 2.1 节关于自主 Agent 本质为「模型在循环中使用工具并依据环境反馈调整」的极简内核观点。

[3] Anthropic. *Prompt caching — Claude Platform Docs*. https://platform.claude.com/docs/en/build-with-claude/prompt-caching — 支撑第 2.2 节关于稳定请求前缀与 Cache Read 0.1× 计费收益的机制说明。

[4] OpenAI. *Prompt caching — OpenAI API Docs*. https://developers.openai.com/api/docs/guides/prompt-caching — 支撑第 2.2 节关于自动前缀 Prompt Caching 及静态前缀置顶降低首 Token 延迟与输入成本的机制说明。

[5] Yichao "Peak" Ji / Manus (2025-07). *Context Engineering for AI Agents: Lessons from Building Manus*. https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus — 支撑第 2.2 与 2.5 节关于 KV Cache 命中率优先、保持前缀稳定与仅追加历史的工程实践。

[6] John Yang et al. (2024-05-06). *SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering*. https://arxiv.org/abs/2405.15793 — 支撑第 2.3 节关于清晰工具反馈格式构成 Agent-Computer Interface（ACI）关键传感信号的论点。

[7] Anthropic (2025). *Writing effective tools for AI agents*. https://www.anthropic.com/research/writing-tools-for-agents — 支撑第 2.3 节关于工具返回信息与错误描述应作为面向模型的简洁可操作软件契约的设计原则。

[8] OpenTelemetry GenAI Semantic Conventions (`semantic-conventions-genai`). https://github.com/open-telemetry/semantic-conventions-genai — 支撑第 2.4 节 `EventBus` 事件映射到 `invoke_agent` / `execute_tool` 等标准追踪 Span 的说明。

[9] Agent-User Interaction (AG-UI) Protocol. https://docs.ag-ui.com/introduction — 支撑第 2.4 节 `EventBus` 事件向下游前端实时流与工具进度同步协议适配的说明。

[10] Anthropic. *Claude Agent SDK (TypeScript)*. https://github.com/anthropics/claude-agent-sdk-typescript — 支撑第 2.4 节框架对比中关于封装 Claude Code 同源执行 Harness、Hook 与 MCP 支持的架构定位。

[11] OpenAI. *OpenAI Agents SDK (JS/TS & Python)*. https://github.com/openai/openai-agents-js 与 https://github.com/openai/openai-agents-python — 支撑第 2.4 节框架对比中关于轻量级 Agent、Handoff 移交与 Guardrails 编排的架构特点。

[12] OpenAI (2025). *A Practical Guide to Building Agents*. https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf — 支撑第 2.4 节中关于分层 Guardrails 护栏与人机介入触发条件的设计对照。

[13] OpenAI. *Human-in-the-loop — OpenAI Agents SDK (JS/TS) Docs*. https://openai.github.io/openai-agents-js/guides/human-in-the-loop/ — 支撑第 2.4 节框架对比中关于 OpenAI Agents SDK 内置工具审批中断与序列化 `RunState` 恢复机制的说明。

[14] LangChain. *LangGraph*. https://github.com/langchain-ai/langgraph — 支撑第 2.4 节框架对比中关于显式有向状态图、Checkpointer 与 `interrupt()` 挂起恢复机制的架构特点。

[15] Geoffrey Huntley (2025/2026). *Ralph Wiggum as a "software engineer"*. https://ghuntley.com/ralph/ — 支撑第 2.5 节关于外层干净上下文循环（每次重开空白窗口、靠磁盘规约与测试交接状态）与单会话 Stop Hook 的架构对照。

[16] Lydia Hallie / Anthropic (2026-12-16). *Rethinking Claude Code best practices*. https://claude.dev/blog/rethinking-claude-code-best-practices/ — 支撑第 2.5 节关于外部命令型 Stop Hook 退出码语义（`exit 2` + `stderr` 与非空 `stdout`、区别于 `exit 1` 报错并结束）、云端会话门控（`CLAUDE_CODE_REMOTE`）、10 分钟默认取消以及团队示例脚本中 3 次阻止停机建议的一手实践指南。
