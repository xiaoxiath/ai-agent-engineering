# 第 2 章 最小 Agent 循环与 Harness 内核

凌晨三点，一条间歇性 CI 告警唤醒了团队刚上线的自动排障 Agent。它读完日志后尝试执行一段数据库迁移脚本，遭遇了只读权限报错；紧接着它原封不动地把同一条命令再发了一遍，收到一模一样的报错，然后继续重试——没人给循环设步数上限，也没人检查重复调用。更糟的是，上游网关在等待超时后断开了 HTTP 连接，却没有向后端传递取消信号，这个「无头」Agent 在后台默默空转到天亮，把整张额度账单烧穿。事后复盘时，工程师打开一个 600 行的大文件，发现模型调用、鉴权判断、日志打印和业务逻辑全拧在同一个 `try/catch` 里，连当时的执行轨迹都还原不出来。

生产级 Agent 的内核恰恰应该站在它的反面：**循环本身必须小到几分钟就能通读，终止状态必须显式穷举，错误处理必须清晰分层，而一切策略、审计与界面耦合统统外移到 Hook 与事件流。**

---

## 2.1 从 ReAct 文本交错到现代原生 Tool-Calling 循环

现代 Agent 执行循环的思想源头，可以追溯到 Shunyu Yao 等人在 2022 年提出的 **ReAct（Reasoning + Acting）** 范式 [1]。在 ReAct 之前，链式思考（Chain-of-Thought）擅长内部推理却容易脱离事实产生幻觉，纯行动代理能与环境交互却缺少长程规划。ReAct 将显式推理轨迹（Thought）、工具动作（Action）与环境返回（Observation）交错写入同一段上下文，让模型一边看真实世界反馈、一边修正下一步计划。

2022 年实现 ReAct 有一道明显的工程痛点：当时的模型只能输出纯文本，工程师不得不依赖提示词约定 `Action: Search[query]` 格式，再用脆弱的正则表达式从自由文本里抠出工具名与参数。模型只要多加一个冒号或漏掉一对中括号，解析器就会当场崩溃。

今天的主流推理模型已经把 ReAct 范式原生内化到了协议与训练层，演化为**原生结构化 Tool-Calling 循环**：

- 模型不再靠自由文本「假装」调工具，而是在响应体中直接返回结构化的 `toolCalls` 数组，每一项自带唯一 `id`、确定工具名 `name` 与 JSON 参数对象 `arguments`。
- 外部运行时按顺序执行工具，再把观测结果封装为 `role: "tool"` 且携带对应 `toolCallId` 的消息，严格追加到 `messages` 历史尾部，发起下一轮推理。

可以借助一个直觉模型来理解这套内核：**把 Agent 循环看作一台经典 CPU 的取指—译码—执行回路（Fetch → Decode → Execute → Writeback）**——只是把确定性的算术逻辑单元换成了概率推理模型，把寄存器与内存总线换成了不断追加的 `messages` 列表。

Anthropic 在 *Building effective AI agents* 中将自主 Agent 的核心架构浓缩为一句话：模型在循环中使用工具，并依据环境反馈持续调整 [2]。真正拉开原型与生产差距的，从来不是把 `for` 循环写得有多花哨，而是围绕这个极简循环建立的四道工程护栏：**稳定前缀、防失控熔断、错误分层与可组合扩展点**。

---

## 2.2 剖析最小 Agent 循环内核（`agent-loop.ts`）

先用一张控制流图建立单步循环的全局视图，再去逐段拆解 `code-examples/src/core/agent-loop.ts` 的真实代码：

```mermaid
flowchart TD
    START(["开始新一轮 step"]) --> ABORT{"AbortSignal 已触发?"}
    ABORT -->|"是"| END_ABORT(["StopReason: aborted"])
    ABORT -->|"否"| PRE_MODEL["执行 beforeModelCall Hook"]
    PRE_MODEL -->|"返回 abortReason"| END_BUDGET(["StopReason: budget_exceeded"])
    PRE_MODEL -->|"正常 / 返回压缩消息"| CALL_LLM["调用 provider.generate"]
    CALL_LLM -->|"抛出致命异常"| END_ERR(["StopReason: error"])
    CALL_LLM -->|"返回 ModelResponse"| CHECK_TC{"toolCalls.length === 0?"}
    CHECK_TC -->|"是（自然收口）"| END_OK(["StopReason: completed"])
    CHECK_TC -->|"否"| DOOM{"连续重复签名 >= maxRepeated?"}
    DOOM -->|"是"| END_DOOM(["StopReason: doom_loop"])
    DOOM -->|"否"| PRE_TOOL["逐个执行 preToolUse Hook"]
    PRE_TOOL -->|"ask_human"| END_HITL(["StopReason: interrupted_for_approval"])
    PRE_TOOL -->|"deny"| FEED_DENY["写入 POLICY_DENIED 工具消息"]
    PRE_TOOL -->|"allow / modifiedArgs"| EXEC["查表执行工具并捕获异常"]
    EXEC --> POST_TOOL["执行 postToolUse Hook 并追加观测"]
    FEED_DENY --> NEXT{"已达 maxSteps?"}
    POST_TOOL --> NEXT
    NEXT -->|"否"| START
    NEXT -->|"是"| END_MAX(["StopReason: max_steps"])
```

### 1. 稳定工具排序与延迟工具过滤：为 KV Cache 埋下伏笔

进入循环之前，`runAgentLoop` 只做了两件看似不起眼、却直接影响账单与延迟的准备工作（`code-examples/src/core/agent-loop.ts`）：

```typescript
// code-examples/src/core/agent-loop.ts (L66-L74)
  const toolMap = new Map<string, RegisteredTool>();
  for (const t of config.tools) {
    toolMap.set(t.definition.name, t);
  }
  // Stable sorted definitions preserve KV Cache prefix across turns (Ch03).
  const activeDefinitions = [...config.tools]
    .filter((t) => !t.definition.deferred)
    .sort((a, b) => a.definition.name.localeCompare(b.definition.name))
    .map((t) => t.definition);
```

为什么要多此一举做一次字典序排序？Anthropic [3] 与 OpenAI [4] 的官方 Prompt Caching 机制，以及 Manus 团队公开的上下文工程实践 [5]，全都依赖**严格逐字节一致的静态前缀**。工具定义列表位于每轮请求的最前方；如果外部插件或 MCP 服务的加载顺序存在非确定性抖动，只要交换了两个工具的声明位置，整段前缀之后的 KV Cache 就会彻底失效，原本享受低价缓存读取（如 Anthropic 缓存命中仅需基准输入价的 0.1× [3]）的长上下文会被迫全价重算。

同时，`.filter((t) => !t.definition.deferred)` 将标记为延迟加载的工具排除在常驻前缀之外，避免把几十上百个低频工具 Schema 一次性塞进每轮请求（第 3 章将展开前缀稳定守卫，第 4 章将展开延迟工具发现）。

### 2. 主循环骨架、协同取消与自然终止

看主循环的前半段（`code-examples/src/core/agent-loop.ts`）：

```typescript
// code-examples/src/core/agent-loop.ts (L118-L155)
  for (let step = 1; step <= maxSteps; step++) {
    if (config.signal?.aborted) {
      return finish("aborted", "", "Run aborted by caller signal");
    }
    steps = step;

    await bus.emit({
      type: "step_started",
      sessionId,
      step,
      timestamp: Date.now(),
    });

    if (config.hooks?.beforeModelCall) {
      const pre = await config.hooks.beforeModelCall({ sessionId, step, messages });
      if (pre.abortReason) {
        return finish("budget_exceeded", "", pre.abortReason);
      }
      if (pre.messages) {
        messages = [...pre.messages];
      }
    }

    let response;
    try {
      response = await config.provider.generate(
        {
          model: config.model,
          systemPrompt: config.systemPrompt,
          messages,
          tools: activeDefinitions,
        },
        config.signal
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return finish("error", "", `Model invocation failed: ${msg}`);
    }
```

这里有三处必须养成的肌肉记忆：

- **显式上界 `for (let step = 1; step <= maxSteps; step++)`**：永远不要写裸 `while (true)`。代码中默认 `maxSteps = 12` 属于**工程经验**基线——简单客服查询可以收紧到 5–8 步，复杂多文件编码任务可放宽至 30–50 步，但无论如何必须存在硬天花板。
- **全链路透传 `AbortSignal`**：取消信号不仅在每轮开头被检查，还会向下透传给 `provider.generate`（取消进行中的 HTTP 流）和 `registered.execute`（终止运行中的子进程或沙箱命令），彻底根治开篇事故中的「无头僵尸 Agent」。
- **`beforeModelCall` 站在推理前哨**：预算检查与上下文压缩无需侵入循环正文，只要在这里返回 `abortReason`（立刻以 `budget_exceeded` 停机）或返回压缩后的 `messages` 数组即可生效。

### 3. 自然终止与 Doom-Loop 哈希签名守卫

收到模型响应并累加 `totalUsage`、将助手消息追加进 `messages` 后，循环紧接着做两道裁决（`code-examples/src/core/agent-loop.ts`）：

```typescript
// code-examples/src/core/agent-loop.ts (L176-L195)
    // Natural completion: no tool calls requested
    if (toolCalls.length === 0) {
      return finish("completed", response.message.content);
    }

    // Doom-loop guard: identical consecutive tool calls indicate a stuck model
    const sig = signatureOf(toolCalls);
    if (sig === lastSignature) {
      repeatCount++;
      if (repeatCount >= maxRepeated) {
        return finish(
          "doom_loop",
          response.message.content,
          `Detected identical tool call sequence repeated ${repeatCount} times`
        );
      }
    } else {
      lastSignature = sig;
      repeatCount = 1;
    }
```

自然终止的判据非常干净：**当 `toolCalls.length === 0` 时，说明模型选择直接向用户输出结论而非继续探索，循环以 `completed` 正常收口**——不再需要解析脆弱的 `"FINAL ANSWER:"` 魔术字符串。

而如果模型持续发起工具调用，就必须经过 **Doom-Loop（死循环）守卫**。现实里模型经常卡在同一个报错上：连续三轮用完全相同的参数调用同一个工具，期望出现不同结果。为了精准捕获这种空转，`signatureOf` 先对嵌套参数键做递归字典序归一化，再计算 SHA-256 指纹（`code-examples/src/core/agent-loop.ts`）：

```typescript
// code-examples/src/core/agent-loop.ts (L37-L55)
function signatureOf(toolCalls: readonly ToolCall[]): string {
  const normalized = toolCalls.map((c) => ({
    name: c.name,
    args: sortKeys(c.arguments),
  }));
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex").slice(0, 16);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}
```

为什么要先 `sortKeys` 再哈希？因为 JSON 对象在语义上无序，模型第 1 轮输出 `{"path":"a.ts","line":10}`、第 2 轮输出 `{"line":10,"path":"a.ts"}` 时，直接 `JSON.stringify` 会得到两个不同字符串从而漏检；递归排序后两者生成完全一致的 16 位十六进制签名，连续命中 `maxRepeated`（默认 3 次，属**工程经验**值）即立刻熔断。

**Doom-Loop 哈希守卫的失效边界**：精准签名检测几乎零开销，但它只能抓住「连续完全相同」的卡死。如果模型陷入**周期振荡**（第 1 轮查 `page=1`、第 2 轮查 `page=2`、第 3 轮又查 `page=1`），或者每次在参数里微调一个无关空格，相邻两轮签名就不相等。因此哈希守卫只是第一道快速保险丝，生产环境必须把它与 `maxSteps` 上限、Token 预算钩子（第 11 章）以及更宽窗口的历史重复检测组合使用。

### 4. 七态显式 `StopReason` 契约

无论从哪条出口离开 `runAgentLoop`，`finish()` 都会先发射 `run_finished` 事件，再返回带明确 `stopReason` 的 `AgentRunResult`（定义见 `code-examples/src/core/types.ts`）：

| `StopReason` | 触发条件 | 历史上下文状态 | 上层 Control Plane 应如何处理 |
|---|---|---|---|
| `completed` | 模型返回 `toolCalls.length === 0` | 完整包含最终答复 | 向用户交付结果，归档会话 |
| `max_steps` | 跑完 `maxSteps` 仍未自然终止 | 保留已执行步骤的全部消息 | 提示任务未收敛，允许用户追加步数或人工接管 |
| `doom_loop` | 相同工具调用签名连续重复达阈值 | 保留卡死前的上下文与重复次数说明 | 熔断止损，记录异常样本用于优化工具描述或提示词 |
| `budget_exceeded` | `beforeModelCall` 返回 `abortReason` | 停在本次推理发起之前 | 触发配额提示或降级路由，不产生超额 API 调用 |
| `interrupted_for_approval` | `preToolUse` 返回 `ask_human` | 停在待审批工具执行之前，**未产生副作用** | 持久化检查点并推送审批单，获批后再恢复（第 8、14 章） |
| `aborted` | 外部 `AbortSignal` 触发 | 停在当前步边界或取消点 | 清理临时资源，向前端确认已停止 |
| `error` | `provider.generate` 抛出致命异常 | 保留出错前的所有历史步 | 执行指数退避重试、切换备用供应商或触发值班告警 |

---

## 2.3 错误分层哲学：哪些错喂回模型，哪些错立刻熔断

写惯了传统后端微服务的工程师，第一次写 Agent 循环时最容易踩进一个直觉陷阱：**把工具报错当成系统异常直接 `throw` 出去，瞬间打死整个会话。**

传统程序里「遇错即崩（Fail Fast）」是对的，因为确定性代码自己修不好代码。但 Agent 的内核是一个**具备阅读报错并自主纠偏能力的推理者**。如果模型仅仅因为拼错了一个文件名、或漏填了一个可选参数，循环就把整次对话直接判死刑，Agent 就彻底退化成了一个脆弱的脚本。

反过来，如果把所有错误——包括 API 鉴权失效、余额耗尽或高危越权审批——全都吞掉塞回上下文，系统又会在失控和违规的边缘裸奔。

生产级 Harness 必须建立清晰的**两层错误分流**：

### 第一层：可恢复的局部/语义错误 → 结构化喂回上下文

观察 `code-examples/src/core/agent-loop.ts` 如何把策略拒绝（`deny`）、工具不存在与工具执行异常封装为 `role: "tool"` 且 `isError: true` 的消息回传模型（与紧邻其上的 L209–L220 形成鲜明对照——一旦 `preToolUse` 返回 `ask_human`，循环立刻调用 `finish("interrupted_for_approval", ...)` 冻结执行）：

```typescript
// code-examples/src/core/agent-loop.ts (L222-L242)
        if (decision.action === "deny") {
          await bus.emit({
            type: "tool_call_blocked",
            sessionId,
            step,
            timestamp: Date.now(),
            toolCall: call,
            reason: decision.reason,
            requiresApproval: false,
          });
          // Feed deterministic denial back to the model so it can adapt safely
          messages.push({
            role: "tool",
            toolCallId: call.id,
            toolName: call.name,
            content: `[POLICY_DENIED] ${decision.reason}`,
            isError: true,
            provenance: "tool_output",
          });
          continue;
        }
```

当调用放行后，循环先查表再受控执行，任何缺失工具名或工具内部抛出的异常都会被转成模型可读的结构化反馈（`code-examples/src/core/agent-loop.ts`）：

```typescript
// code-examples/src/core/agent-loop.ts (L249-L262)
      const registered = toolMap.get(effectiveCall.name);
      if (!registered) {
        messages.push({
          role: "tool",
          toolCallId: effectiveCall.id,
          toolName: effectiveCall.name,
          content: `[TOOL_NOT_FOUND] Unknown tool "${effectiveCall.name}". Available: ${[
            ...toolMap.keys(),
          ].join(", ")}`,
          isError: true,
          provenance: "tool_output",
        });
        continue;
      }
```

```typescript
// code-examples/src/core/agent-loop.ts (L273-L287)
      let result;
      try {
        result = await registered.execute(effectiveCall.arguments, {
          sessionId,
          step,
          workspaceRoot: config.workspaceRoot,
          signal: config.signal,
        });
      } catch (err) {
        result = {
          output: `[TOOL_EXECUTION_ERROR] ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
          provenance: "tool_output" as const,
        };
      }
```

这三个报错通道正是 ReAct [1] 与 SWE-agent ACI [6] 闭环运转的传感燃料。正如 Anthropic 在 *Writing effective tools for AI agents* 中强调的，工具错误信息本身就是面向模型的接口契约——必须简洁、可读、指明可操作的修正线索（例如 `[TOOL_NOT_FOUND]` 直接附带合法工具清单），而不是甩出几千行无关堆栈污染注意力 [7]。

### 第二层：不可恢复的系统/边界错误 → 立刻熔断退出

把两层分流规则浓缩成一张对照表，写代码时按表归类即可：

| 错误类型 | 正确处置方式 | 工程原因 |
|---|---|---|
| 工具名拼错（`TOOL_NOT_FOUND`） | **喂回模型**（附可用工具列表） | 模型能凭列表在下一轮立刻换用正确工具 |
| 参数校验失败、文件不存在、命令/单测红灯（`TOOL_EXECUTION_ERROR`） | **喂回模型**（返回可读摘要与修复线索） | 属于环境传感反馈，是模型自主纠偏的核心依据 |
| 确定性策略拒绝（`POLICY_DENIED`） | **喂回模型**（附权限边界说明） | 告知红线，允许模型改走合规替代方案而不直接崩盘 |
| 高危动作需人工审批（`ask_human`） | **立刻熔断**（`interrupted_for_approval`） | 必须原地冻结副作用，将放行权移交人类而非让模型绕道 |
| 模型 API 致命失败（网络断连、鉴权错误、限流耗尽） | **立刻熔断**（`error`） | 推理引擎本身不可用，不存在「让模型自己修」的可能 |
| 预算超限 / 死循环 / 步数打满 / 外部取消 | **立刻熔断**（对应专属 `StopReason`） | 属于硬资源与失控边界，只能由外层控制面决策止损或介入 |

记住一条分水岭：**凡是模型看懂之后能通过「换一种合法做法」解决的错，喂回去；凡是触碰资源红线、审批红线或基础设施故障的错，立刻熔断。**

---

## 2.4 Lifecycle Hooks 与结构化事件流：把复杂性移出主循环

看完 `agent-loop.ts`，你可能会问：上下文压缩、敏感参数脱敏、输出截断落盘、最小权限策略、费用统计、OpenTelemetry 追踪、前端实时流式渲染——这些生产必需的能力全都不在主循环里，它们藏在哪？

答案是两套正交的解耦管道：**控制流插槽（Lifecycle Hooks）**与**只读观察流（EventBus）**。

用机场安检来建立心智模型：

- **Lifecycle Hooks 是安检口与海关闸机**：它们串联在主循环的必经之路上，同步介入控制流——有权放行、改写携带的参数、当场拦截退回，甚至拉下急停杆等待上级人工审批。
- **EventBus 是机场塔台的黑匣子广播**：它是单向、只读、追加的结构化事件流。主循环在每个关键节点播报一条不可变事实，却完全不关心外面到底挂了终端进度条、磁盘事件库、追踪探针还是前端 SSE 推送器。

### 1. 可组合的 Lifecycle Hooks（`hooks.ts`）

来看 `code-examples/src/core/hooks.ts` 的完整契约与组合器实现：

```typescript
// code-examples/src/core/hooks.ts (L10-L42)
export type PreToolDecision =
  | { readonly action: "allow"; readonly modifiedArgs?: Record<string, unknown> }
  | { readonly action: "deny"; readonly reason: string }
  | { readonly action: "ask_human"; readonly reason: string };

export interface HarnessHooks {
  /** Called before invoking a tool. Can inspect, mutate args, deny, or pause for HITL. */
  preToolUse?(ctx: {
    sessionId: string;
    step: number;
    toolCall: ToolCall;
    messages: readonly Message[];
  }): Promise<PreToolDecision> | PreToolDecision;

  /** Called after a tool executes. Can sanitize, truncate, or annotate the result. */
  postToolUse?(ctx: {
    sessionId: string;
    step: number;
    toolCall: ToolCall;
    result: ToolResult;
    durationMs: number;
  }): Promise<ToolResult> | ToolResult;

  /** Called right before each model request. Can trigger compaction or check budgets. */
  beforeModelCall?(ctx: {
    sessionId: string;
    step: number;
    messages: readonly Message[];
  }): Promise<{ readonly abortReason?: string; readonly messages?: readonly Message[] }> | {
    readonly abortReason?: string;
    readonly messages?: readonly Message[];
  };
}
```

三个钩子恰好卡在单步循环的三个咽喉位置：`beforeModelCall`（推理前做预算门禁与上下文压缩）、`preToolUse`（工具执行前做权限校验、参数清洗与人工审批中断）、`postToolUse`（工具执行后做大输出截断落盘、凭据脱敏与数据污点标注）。

生产环境往往需要同时挂载多个独立职责的钩子（例如「路径规范化 + 最小权限策略 + 输出截断 + 预算控制」）。`composeHooks` 按注册顺序将它们串联成管道，其中最核心的 `preToolUse` 组合逻辑体现了一条至关重要的安全语义（`code-examples/src/core/hooks.ts`）：

```typescript
// code-examples/src/core/hooks.ts (L47-L63)
    async preToolUse(ctx) {
      let currentArgs = ctx.toolCall.arguments;
      for (const h of hookList) {
        if (!h.preToolUse) continue;
        const decision = await h.preToolUse({
          ...ctx,
          toolCall: { ...ctx.toolCall, arguments: currentArgs },
        });
        if (decision.action !== "allow") {
          return decision;
        }
        if (decision.modifiedArgs) {
          currentArgs = decision.modifiedArgs;
        }
      }
      return { action: "allow", modifiedArgs: currentArgs };
    },
```

这就是**拒绝优先短路（Fail-Closed Short-Circuit）**：只要链路上任意一个钩子返回 `deny` 或 `ask_human`，组合器立刻中止并返回该拦截裁决，后续钩子没有任何机会将其覆盖为放行。同一文件里紧随其后的 `postToolUse`（L65–L72）会按注册顺序串联转换 `ToolResult`（用于截断、脱敏与污点标注），而 `beforeModelCall`（L74–L83）同样遵循短路原则——一旦某个预算钩子返回 `abortReason`，立即停止执行后续压缩钩子并触发 `budget_exceeded`。

**`composeHooks` 的顺序陷阱与失效边界**：`preToolUse` 允许前一个钩子通过 `modifiedArgs` 改写参数并传给下一个钩子。**工程经验**：务必将**参数规范化/路径解析钩子**注册在**安全策略校验钩子**之前；如果反过来让安全钩子先检查、改写钩子后运行，就会制造出经典的 TOCTOU（检查时与使用时不一致）绕过漏洞——安全策略批准了旧参数，工具最终执行的却是被后续钩子改写过的新参数。

### 2. 结构化事件总线（`events.ts`）

把写操作留给 Hooks，把只读观测全部交给 `EventBus`（`code-examples/src/core/events.ts` L74–L92）。它的实现极简：`subscribe(listener)` 注册回调并返回取消订阅函数，`emit(event)` 按注册顺序逐个 `await listener(event)` 派发不可变事件对象。

真正撑起三层解耦的，是同一文件（L9–L72）定义的 8 种强类型判别联合事件——每一条都自带 `sessionId` 与 `timestamp`，精准对应后续章节的控制面消费者：

| 事件类型（`AgentEvent.type`） | 关键载荷字段 | 主要下游消费者 |
|---|---|---|
| `run_started` | `model` | 事件库初始化、OTel `invoke_agent` 根 Span 创建（第 11 章 [8]） |
| `step_started` | `step` | CLI/前端进度指示器、单步超时监控 |
| `model_responded` | `finishReason`, `usage`, `contentPreview`, `toolCallCount` | 成本账本计量（含缓存命中统计）、流式文本预览 |
| `tool_call_started` | `toolCall` | 前端工具执行状态卡片（AG-UI [9]）、OTel `execute_tool` Span 开始 |
| `tool_call_blocked` | `toolCall`, `reason`, `requiresApproval` | 安全审计告警、人工审批单创建触发器（第 9、14 章） |
| `tool_call_completed` | `toolCall`, `result`, `durationMs` | 工具耗时分布监控、事件溯源持久化（第 8 章） |
| `context_compacted` | `beforeTokens`, `afterTokens`, `strategy` | 上下文压缩效果追踪与质量回归排查（第 3 章） |
| `run_finished` | `stopReason`, `steps` | 会话终态落库、评测结果归档与 OTel 根 Span 结束 |

**`EventBus` 当前实现的失效边界**：上面的 `emit` 顺序 `await` 每一个订阅者，优点是严格保序、离线单测无需处理并发竞态；但放在高并发生产服务里，如果一个非核心监听器（例如发往外部平台的遥测上报或 Webhook 通知）发生网络抖动甚至抛出未捕获异常，会直接阻塞甚至拖垮主循环。**架构推断**：生产化演进时应将订阅者拆为两类——**关键同步通道**（如本地事件日志落盘，失败需感知）与**异步容错通道**（内部 `try/catch` 隔离异常并配合有界内存队列，绝不反噬执行主干）。

### 3. 对照 2026 主流框架的架构取舍

把本书这套极简内核放回 2026 年的开源生态坐标中，你会发现它并非闭门造车，而是与主流框架的设计演进形成清晰对照：

| 方案 / 框架 | 核心抽象模型 | 策略与人工介入机制 | 优势场景 | 失效边界 / 代价 |
|---|---|---|---|---|
| **Claude Agent SDK** [10] | 封装 Claude Code 同源执行 Harness（极简循环 + MCP 工具生态） | 原生提供 `PreToolUse` / `PostToolUse` 等生命周期 Hook | 快速复用成熟编码与工具执行 Harness，Hook 扩展心智极轻 | 深度绑定 Claude 生态与默认执行范式，高度定制底层调度时受限 |
| **OpenAI Agents SDK** [11] | 轻量级 Agent、显式 `Handoff` 移交与内置循环 | 独立输入/输出 `Guardrails` 护栏（支持并行前置校验） [12] | 多角色轻路由、清晰护栏编排、上手门槛极低 | 复杂有向图状态持久化与长时断点恢复需外接工作流引擎 |
| **LangGraph** [13] | 显式有向状态图（节点 + 条件边 + 状态归约器） | 内置 `Checkpointer` 状态快照与 `interrupt()` 原生挂起恢复 | 确定性业务步骤与自主探索深度混排、需要跨天挂起审批的企业流 | 简单单 Agent 场景引入图状态机样板偏重，调试需理解图执行生命周期 |
| **自建薄 Harness**（本书 `runAgentLoop`） | ~300 行显式循环 + `HarnessHooks` + `EventBus` | `beforeModelCall` / `preToolUse` / `postToolUse` 组合管道 | 需要 100% 掌控前缀缓存、错误格式、安全门禁与零厂商锁定的核心产品 | 持久化、队列调度、协议网关需按需逐层拼装（第 7–12 章覆盖） |

---

## 2.5 生产常见失效模式与反模式

在把一个最小循环推上线之前，对照下面四条高频反模式逐一自查，往往能提前避开大部分凌晨告警：

1. **吞掉工具错误或返回无信息量的 `"failed"`**：工具 `catch` 后只回传笼统的 `"error"`，会让模型失去修复线索迅速撞上 Doom-Loop；反过来把 2,000 行原始堆栈原样倒回去，又会瞬间污染注意力并推高账单。应当返回简洁、结构化、带修正方向的消息（如 `[TOOL_NOT_FOUND]` 附带合法工具清单）。
2. **在主循环里硬编码业务与安全特判**：一旦在 `agent-loop.ts` 里塞进 `if (call.name === "refund" && Number(call.arguments.amount) > 500) ...`，三个月后主循环就会膨胀成没人敢改、也无法独立单测的泥球。所有业务规则、权限校验、输出脱敏与预算门禁都应封装成独立 `HarnessHooks`，通过 `composeHooks` 注入。
3. **无上限重试与缺失协同取消**：用裸 `while (true)` 跑循环，没有 `maxSteps`、没有 Doom-Loop 签名检测，也不向模型请求和工具进程透传 `AbortSignal`。下游偶发抖动或用户提前关掉页面时，后台 Agent 就会变成无人看管的 Token 碎纸机。
4. **每次请求动态打乱工具顺序或原地篡改历史消息**：把实时时间戳拼进系统提示词头部，或用无序集合动态生成 `tools` 列表，会静默击穿模型服务商的 Prompt Caching，让缓存命中率跌向零、首 Token 延迟与输入费用同步飙升。

最后一条反模式正好把我们带到了下一章的核心战场：**如何把上下文当成最稀缺的工程资源来管理——守住 KV Cache 稳定前缀，并在长程对话爆窗前优雅完成两级压缩。**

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

[13] LangChain. *LangGraph*. https://github.com/langchain-ai/langgraph — 支撑第 2.4 节框架对比中关于显式有向状态图、Checkpointer 与 `interrupt()` 挂起恢复机制的架构特点。
