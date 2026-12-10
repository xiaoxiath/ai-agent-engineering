# 第 2 章 最小 Agent 循环与 Harness 内核

凌晨三点，一条间歇性 CI 告警唤醒了团队刚上线的自动排障 Agent。它读完日志后尝试执行一段数据库迁移脚本，遭遇了只读权限报错；紧接着它原封不动地把同一条命令再发了一遍，收到一模一样的报错，然后继续重试——没人给循环设步数上限，也没人检查重复调用。更糟的是，上游网关在等待超时后断开了 HTTP 连接，却没有向后端传递取消信号，这个「无头」Agent 在后台默默空转到天亮，把整张额度账单烧穿。事后复盘时，工程师打开一个 600 行的大文件，发现模型调用、鉴权判断、日志打印和业务逻辑全拧在同一个 `try/catch` 里，连当时的执行轨迹都还原不出来。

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

---

## 2.2 剖析最小 Agent 循环内核（`agent-loop.ts`）

先用一张控制流图建立单步循环的全局视图，再去逐段拆解 `code-examples/src/core/agent-loop.ts` 的真实代码：

```mermaid
flowchart TD
    START(["开始新一轮 step"]) --> ABORT{"AbortSignal 已触发?"}
    ABORT -->|"是"| END_ABORT(["StopReason: aborted"])
    ABORT -->|"否"| PRE_MODEL["执行 beforeModelCall Hook"]
    PRE_MODEL -->|"返回 abortReason"| END_HOOK(["StopReason: budget_exceeded / hook_aborted"])
    PRE_MODEL -->|"正常 / 返回压缩消息"| CALL_LLM["调用 provider.generate"]
    CALL_LLM -->|"调用期间信号取消"| END_ABORT
    CALL_LLM -->|"API 异常 / Hook 抛错"| END_ERR(["StopReason: error"])
    CALL_LLM -->|"返回 ModelResponse"| CHECK_TC{"toolCalls.length === 0?"}
    CHECK_TC -->|"是 + finishReason=stop"| END_OK(["StopReason: completed"])
    CHECK_TC -->|"是 + finishReason=length"| END_TRUNC(["StopReason: truncated"])
    CHECK_TC -->|"是 + content_filter / error"| END_ERR
    CHECK_TC -->|"否"| DOOM{"连续重复签名 >= maxRepeated?"}
    DOOM -->|"是"| END_DOOM(["StopReason: doom_loop"])
    DOOM -->|"否"| PHASE_A["Phase A：整批执行 preToolUse 预鉴权<br/>（多调用批次用 phase=precheck，不消耗一次性审批）"]
    PHASE_A -->|"任一调用 ask_human（零部分副作用）"| END_HITL(["StopReason: interrupted_for_approval"])
    PHASE_A -->|"整批无审批挂起"| BATCH_ABORT{"Phase B 逐项执行：AbortSignal 已触发?"}
    BATCH_ABORT -->|"是"| END_ABORT
    BATCH_ABORT -->|"否"| CHECK_GUARD{"Phase A denied / 多调用 phase=execute 实时复检 /<br/>rawArgumentsError / TOOL_NOT_FOUND / INVALID_ARGUMENTS?"}
    CHECK_GUARD -->|"实时复检 ask_human"| END_HITL
    CHECK_GUARD -->|"拒绝或校验失败（跳过 postToolUse）"| FEED_ERR["写入结构化错误 tool 消息"]
    CHECK_GUARD -->|"通过"| EXEC["执行工具并默认截断输出"]
    EXEC -->|"执行中信号取消"| END_ABORT
    EXEC -->|"返回或捕获异常"| POST_TOOL["执行 postToolUse Hook 并追加 tool 消息"]
    FEED_ERR --> MORE_BATCH{"当前批次还有待处理调用?"}
    POST_TOOL --> MORE_BATCH
    MORE_BATCH -->|"是"| BATCH_ABORT
    MORE_BATCH -->|"否"| NEXT{"已达 maxSteps?"}
    NEXT -->|"否"| START
    NEXT -->|"是"| END_MAX(["StopReason: max_steps"])
```

### 1. 去重校验、码点确定性排序与延迟工具过滤：为 KV Cache 埋下伏笔

进入循环之前，`runAgentLoop` 先做三件看似不起眼、却直接决定正确性与账单的准备工作（`code-examples/src/core/agent-loop.ts`）：

```typescript
// code-examples/src/core/agent-loop.ts (L79-L91)
  const toolMap = new Map<string, RegisteredTool>();
  for (const t of config.tools) {
    if (toolMap.has(t.definition.name)) {
      throw new Error(`Duplicate tool registration: "${t.definition.name}"`);
    }
    toolMap.set(t.definition.name, t);
  }
  // Code-point sorted definitions guarantee byte-identical prefix across locales/workers (Ch03).
  const activeDefinitions = [...config.tools]
    .filter((t) => !t.definition.deferred)
    .sort((a, b) => compareCodePoint(a.definition.name, b.definition.name))
    .map((t) => t.definition);
  const activeToolNames = activeDefinitions.map((d) => d.name);
```

这十三行代码同时守住了三条防线：

- **入口即拒绝重名工具**：遇到重复注册的 `t.definition.name` 直接抛出配置异常，避免后注册的同名工具静默覆盖前者造成隐蔽越权或行为漂移。
- **使用 Unicode 码点排序（`compareCodePoint`），而非受区域设置影响的 `localeCompare`**：Anthropic [3] 与 OpenAI [4] 的官方 Prompt Caching 机制，以及 Manus 团队公开的上下文工程实践 [5]，全都依赖**严格逐字节一致的静态前缀**。工具定义列表位于每轮请求的最前方；如果用 `localeCompare`，不同操作系统的 locale 规则（大小写、下划线、连字符排序差异）就可能让两台容器拼出不同顺序，导致整段前缀之后的 KV Cache 失效（如 Anthropic 缓存命中仅需基准输入价的 0.1× [3]）。基于码点大小比较的 `compareCodePoint` 保证跨宿主机、跨 Worker 逐字节一致。
- **隔离延迟工具并缓存活跃工具名单**：`.filter((t) => !t.definition.deferred)` 将标记为延迟加载的工具排除在常驻前缀之外，同时单独提取 `activeToolNames`，避免后续报错提示把几百个延迟工具名称一股脑泄漏进上下文（第 3 章将展开前缀稳定守卫，第 4 章将展开延迟工具发现）。

### 2. 主循环骨架、全链路协同取消与生命周期兜底

整个主循环（`L136–L476`）被包裹在一个外层 `try/catch` 之内，确保即使某个用户自定义 Hook（`beforeModelCall`、`preToolUse`、`postToolUse`）或监听器抛出意外异常，循环也会经由 `finish("error", ...)` 照常发射 `run_finished` 终态事件（`finish()` 内部 L114–L124 还对收尾事件派发加了二次 `try/catch` 保护），绝不会让会话在未闭合的状态下静默崩溃。看主循环的前半段（`code-examples/src/core/agent-loop.ts`）：

```typescript
// code-examples/src/core/agent-loop.ts (L145-L189)
    for (let step = 1; step <= maxSteps; step++) {
      if (config.signal?.aborted) {
        return finish("aborted", "", "Run aborted by caller signal");
      }
      steps = step;

      await safeEmit({
        type: "step_started",
        sessionId,
        step,
        timestamp: Date.now(),
      });

      if (config.hooks?.beforeModelCall) {
        const pre = await config.hooks.beforeModelCall({ sessionId, step, messages });
        if (pre.abortReason) {
          return finish(pre.stopReason ?? "hook_aborted", "", pre.abortReason);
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
        if (config.signal?.aborted) {
          return finish("aborted", "", "Model invocation aborted by caller signal");
        }
        const msg = err instanceof Error ? err.message : String(err);
        return finish("error", "", `Model invocation failed: ${msg}`);
      }

      if (config.signal?.aborted) {
        return finish("aborted", "", "Run aborted after model response");
      }
```

这里有三处必须养成的肌肉记忆：

- **显式上界 `for (let step = 1; step <= maxSteps; step++)`**：永远不要写裸 `while (true)`。代码中默认 `maxSteps = 12` 属于**工程经验**基线——简单客服查询可以收紧到 5–8 步，复杂多文件编码任务可放宽至 30–50 步，但无论如何必须存在硬天花板。
- **跨所有异步边界检查并透传 `AbortSignal`**：取消信号不仅在每轮入口（L146）、模型调用异常捕获分支内（L180，确保推理中途取消被准确归类为 `"aborted"` 而非误报 `"error"`）、模型返回后（L187）被检查，还在 Phase B 批次内每次工具调用前（L305）、工具执行异常捕获分支内（L424）以及外层 `catch`（L471）被检查，同时向下透传给 `provider.generate` 与工具适配器/沙箱的 `ctx.signal`（L177、L421），彻底根治开篇事故中的「无头僵尸 Agent」。
- **`beforeModelCall` 区分自定义中止原因**：预算检查、合规风控与上下文压缩无需侵入循环正文。`BeforeModelCallResult` 允许 Hook 在返回 `abortReason` 时显式声明 `stopReason`（`"budget_exceeded"` 或 `"hook_aborted"`，默认 `"hook_aborted"`），避免把非预算类的业务/策略中止全都错误归咎为预算耗尽。

### 3. 精准终态判定与 Doom-Loop 哈希签名守卫

收到模型响应并累加 `totalUsage`、将助手消息追加进 `messages` 后，循环紧接着做两道裁决（`code-examples/src/core/agent-loop.ts`）：

```typescript
// code-examples/src/core/agent-loop.ts (L211-L244)
      // Terminal non-tool outcomes: distinguish normal stop from truncation/error
      if (toolCalls.length === 0) {
        if (response.finishReason === "length") {
          return finish(
            "truncated",
            response.message.content,
            "Model output was truncated by maxTokens limit (finishReason=length)"
          );
        }
        if (response.finishReason === "content_filter" || response.finishReason === "error") {
          return finish(
            "error",
            response.message.content,
            `Model terminated abnormally (finishReason=${response.finishReason})`
          );
        }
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

这里修复了一个生产中极易被忽视的「假成功」隐患：当 `toolCalls.length === 0` 时，不能闭着眼睛一律返回 `completed`——如果模型是因为触及 `maxTokens` 上限被硬截断（`finishReason === "length"`），必须返回专属终态 **`"truncated"`**；如果触发内容安全拦截或上游异常（`finishReason === "content_filter"` 或 `"error"`），必须返回 **`"error"`**；只有正常收口才返回 `"completed"`，彻底告别解析脆弱的 `"FINAL ANSWER:"` 魔术字符串，也绝不把半截废话当成成功结果交付给下游。

而如果模型持续发起工具调用，就必须经过 **Doom-Loop（死循环）守卫**。现实里模型经常卡在同一个报错上：连续三轮用完全相同的参数调用同一个工具，期望出现不同结果。为了精准捕获这种空转，`signatureOf` 先用确定性的 `compareCodePoint` 对嵌套参数键做递归码点归一化，再计算 SHA-256 指纹（`code-examples/src/core/agent-loop.ts`）：

```typescript
// code-examples/src/core/agent-loop.ts (L45-L67)
function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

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
    for (const key of Object.keys(value as Record<string, unknown>).sort(compareCodePoint)) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}
```

为什么要先 `sortKeys` 再哈希？因为 JSON 对象在语义上无序，模型第 1 轮输出 `{"path":"a.ts","line":10}`、第 2 轮输出 `{"line":10,"path":"a.ts"}` 时，直接 `JSON.stringify` 会得到两个不同字符串从而漏检；递归按码点排序后两者生成完全一致的 16 位十六进制签名，连续命中 `maxRepeated`（默认 3 次，属**工程经验**值）即立刻熔断。

**Doom-Loop 哈希守卫的失效边界**：精准签名检测几乎零开销，但它只能抓住「连续完全相同」的卡死。如果模型陷入**周期振荡**（第 1 轮查 `page=1`、第 2 轮查 `page=2`、第 3 轮又查 `page=1`），或者每次在参数里微调一个无关空格，相邻两轮签名就不相等。因此哈希守卫只是第一道快速保险丝，生产环境必须把它与 `maxSteps` 上限、Token 预算钩子（第 11 章）以及更宽窗口的历史重复检测组合使用。

### 4. 两阶段批处理：Phase A 整批预鉴权与 Phase B 实时复检执行

现代模型常在一轮回复中同时发出多个工具调用（例如同时请求 `write_file` 与 `send_email`，或在已接触外部不可信内容的会话里同轮打包 `[read_crm, http_post]`）。这里藏着两个互相拉扯的安全需求：

1. **零部分副作用**：如果按「鉴权一个、执行一个」的朴素写法逐个处理，第一个 `write_file` 已经改写磁盘，紧接着第二个 `send_email` 触发人工审批（`ask_human`）导致循环中断，整批操作只执行了一半，既难回滚又难重放。
2. **批内实时污点拦截**：如果只在整批执行前检查一次策略、执行期间不再复检，那么在 Phase A 预检 `[read_crm, http_post]` 时，`read_crm` 尚未运行，`messages` 里还没有私密数据读取痕迹，`http_post` 就会绕过策略检查；等 Phase B 依次执行完 `read_crm` 并紧接着跑 `http_post` 时，同一轮助手消息内就已经发生了典型的「致命三要素（Lethal Trifecta）」数据外泄！

为此，`hooks.ts` 中 `preToolUse` 的上下文参数新增了可选字段 `phase?: "precheck" | "execute"`，而 `runAgentLoop` 把批次处理升级为真正的**两阶段协同鉴权**——对多调用批次（`toolCalls.length > 1`），**Phase A 先以 `phase: "precheck"` 对整批调用跑完预鉴权（不产生任何外部副作用，且策略钩子不得在此阶段消耗一次性 `ApprovalGrant`）**；确认整批无需人工挂起后，**Phase B 在每次工具执行前再以 `phase: "execute"` 针对实时更新后的 `messages` 重跑 `preToolUse`**（单调用批次只评估一次，在 Phase A 直接使用 `phase: "execute"`）：

```typescript
// code-examples/src/core/agent-loop.ts (L246-L301)
      // Phase A: Pre-authorize all tool calls in this batch BEFORE running any side effects
      // so `interrupted_for_approval` leaves zero partial side effects within the batch.
      // For multi-call batches, Phase A runs in `phase: "precheck"` (does not consume single-use
      // approval grants), and Phase B re-evaluates `phase: "execute"` right before each call
      // against live updated `messages` so intra-batch taint (e.g. read_crm -> send_email) is caught.
      const isMultiCallBatch = toolCalls.length > 1;
      const prepared: Array<
        | { readonly kind: "execute"; readonly call: ToolCall }
        | { readonly kind: "denied"; readonly call: ToolCall; readonly reason: string }
      > = [];

      for (const call of toolCalls) {
        if (config.hooks?.preToolUse) {
          const decision = await config.hooks.preToolUse({
            sessionId,
            step,
            toolCall: call,
            messages,
            phase: isMultiCallBatch ? "precheck" : "execute",
          });

          if (decision.action === "ask_human") {
            await safeEmit({
              type: "tool_call_blocked",
              sessionId,
              step,
              timestamp: Date.now(),
              toolCall: call,
              reason: decision.reason,
              requiresApproval: true,
            });
            return finish("interrupted_for_approval", "", decision.reason);
          }

          if (decision.action === "deny") {
            await safeEmit({
              type: "tool_call_blocked",
              sessionId,
              step,
              timestamp: Date.now(),
              toolCall: call,
              reason: decision.reason,
              requiresApproval: false,
            });
            prepared.push({ kind: "denied", call, reason: decision.reason });
            continue;
          }

          const effectiveCall = decision.modifiedArgs
            ? { ...call, arguments: decision.modifiedArgs }
            : call;
          prepared.push({ kind: "execute", call: effectiveCall });
        } else {
          prepared.push({ kind: "execute", call });
        }
      }
```

这套两阶段协作同时守住了三条不变量：第一，只要批次中**任意一个调用**在 Phase A 触发 `ask_human`，循环立刻以 `interrupted_for_approval` 退出，保证该批次在外部世界留下**零部分副作用**；第二，由于多调用批次的 Phase A 传入 `phase: "precheck"`，第 9 章策略引擎不会提前核销绑定单次执行的一次性审批凭证（`ApprovalGrant`），避免批次后半段因其他调用拦截而白白浪费已审批的凭证，也确保 Phase B 真正执行时凭证仍可被原子核销；第三，Phase B 执行前针对最新 `messages` 重跑 `phase: "execute"`（见 2.3 节 `L322–L365`），能够当场捕获批内前序工具新引入的污点（例如同轮先 `read_crm` 再 `http_post` 构成的批内 Lethal Trifecta）。需要特别注意一条面向真实模型 API 的恢复协议约束：由于 L196 已经把包含完整 `toolCalls` 数组的助手消息写入了 `messages`，后续对接 OpenAI / Anthropic 等真实接口恢复会话时，Control Plane（第 8 章）必须把审批通过后执行的结果（或拒绝原因）与该助手消息里的每一个 `toolCalls` ID 一一配对补齐 `role: "tool"` 消息，绝不能留出悬空未闭合的 `tool_call_id`。

### 5. 九态显式 `StopReason` 契约

无论从哪条出口离开 `runAgentLoop`，`finish()` 都会先发射 `run_finished` 事件，再返回带明确 `stopReason` 的 `AgentRunResult`（定义见 `code-examples/src/core/types.ts` L112–L121）：

| `StopReason` | 触发条件 | 历史上下文状态 | 上层 Control Plane 应如何处理 |
|---|---|---|---|
| `completed` | `toolCalls.length === 0` 且 `finishReason === "stop"` | 完整包含最终答复 | 向用户交付结果，归档会话 |
| `truncated` | `toolCalls.length === 0` 且 `finishReason === "length"` | 保留被 `maxTokens` 截断的半截回复 | 绝不判作成功；触发续写、放宽输出上限或告警人工复核 |
| `max_steps` | 跑完 `maxSteps` 仍未自然终止 | 保留已执行步骤的全部消息 | 提示任务未收敛，允许用户追加步数或人工接管 |
| `doom_loop` | 相同工具调用签名连续重复达阈值 | 保留卡死前的上下文与重复次数说明 | 熔断止损，记录异常样本用于优化工具描述或提示词 |
| `budget_exceeded` | `beforeModelCall` 返回 `abortReason` 且 `stopReason === "budget_exceeded"` | 停在本次推理发起之前 | 触发配额提示或降级路由，不产生超额 API 调用 |
| `hook_aborted` | `beforeModelCall` 返回 `abortReason`（默认或显式 `"hook_aborted"`） | 停在本次推理发起之前 | 按策略/业务自定义原因终止，与预算耗尽区分记账与告警 |
| `interrupted_for_approval` | Phase A 预鉴权或 Phase B 多调用实时复检中 `preToolUse` 返回 `ask_human` | Phase A 拦截时停在整批执行前（**零部分副作用**）；Phase B 拦截时停在触发该调用前 | 持久化检查点并推送审批单，恢复时按助手 `toolCalls` ID 完整配对结果（第 8、14 章） |
| `aborted` | 外部 `AbortSignal` 在步入口、推理中、批处理或工具执行期触发 | 停在当前取消检查点 | 清理临时资源，向前端确认已停止（永不误报为 `error`） |
| `error` | 模型 API 失败、`finishReason` 为 `content_filter`/`error`，或 Hook/监听器抛错 | 保留出错前的所有历史步并闭合 `run_finished` | 执行指数退避重试、切换备用供应商或触发值班告警 |

---

## 2.3 错误分层哲学：哪些错喂回模型，哪些错立刻熔断

写惯了传统后端微服务的工程师，第一次写 Agent 循环时最容易踩进一个直觉陷阱：**把工具报错当成系统异常直接 `throw` 出去，瞬间打死整个会话。**

传统程序里「遇错即崩（Fail Fast）」是对的，因为确定性代码自己修不好代码。但 Agent 的内核是一个**具备阅读报错并自主纠偏能力的推理者**。如果模型仅仅因为拼错了一个文件名、或漏填了一个可选参数，循环就把整次对话直接判死刑，Agent 就彻底退化成了一个脆弱的脚本。

反过来，如果把所有错误——包括 API 鉴权失效、余额耗尽或高危越权审批——全都吞掉塞回上下文，系统又会在失控和违规的边缘裸奔。

生产级 Harness 必须建立清晰的**两层错误分流**：

### 第一层：可恢复的局部/语义错误 → 默认防错校验与结构化喂回

进入 Phase B 后，`runAgentLoop` 并不要求外层再额外包一层代理工具才能做防错——它在内核里**默认对每一次直接工具调用执行 Poka-Yoke 参数校验（`validateToolArgs`）与有界输出截断（`truncateToolOutput`）**，并在多调用批次中为每一项调用重跑 `phase: "execute"` 实时复检。观察 `code-examples/src/core/agent-loop.ts` 如何把 Phase A 策略拒绝、Phase B 实时复检拦截（含批内 Lethal Trifecta）、畸形 JSON 参数（`rawArgumentsError`）、工具不存在（含误直接调用延迟工具）与 Schema 参数校验失败统统转为 `role: "tool"` 且 `isError: true` 的结构化消息回传模型（注意这些前置失败分支均直接 `continue`，**跳过 `postToolUse`**）：

```typescript
// code-examples/src/core/agent-loop.ts (L303-L404)
      // Phase B: Execute pre-authorized tool calls sequentially, checking cancellation & live taint between each
      for (const item of prepared) {
        if (config.signal?.aborted) {
          return finish("aborted", "", "Run aborted during tool execution batch");
        }

        if (item.kind === "denied") {
          messages.push({
            role: "tool",
            toolCallId: item.call.id,
            toolName: item.call.name,
            content: `[POLICY_DENIED] ${item.reason}`,
            isError: true,
            provenance: "tool_output",
          });
          continue;
        }

        let effectiveCall = item.call;
        if (isMultiCallBatch && config.hooks?.preToolUse) {
          const liveDecision = await config.hooks.preToolUse({
            sessionId,
            step,
            toolCall: effectiveCall,
            messages,
            phase: "execute",
          });
          if (liveDecision.action === "ask_human") {
            await safeEmit({
              type: "tool_call_blocked",
              sessionId,
              step,
              timestamp: Date.now(),
              toolCall: effectiveCall,
              reason: liveDecision.reason,
              requiresApproval: true,
            });
            return finish("interrupted_for_approval", "", liveDecision.reason);
          }
          if (liveDecision.action === "deny") {
            await safeEmit({
              type: "tool_call_blocked",
              sessionId,
              step,
              timestamp: Date.now(),
              toolCall: effectiveCall,
              reason: liveDecision.reason,
              requiresApproval: false,
            });
            messages.push({
              role: "tool",
              toolCallId: effectiveCall.id,
              toolName: effectiveCall.name,
              content: `[POLICY_DENIED] ${liveDecision.reason}`,
              isError: true,
              provenance: "tool_output",
            });
            continue;
          }
          if (liveDecision.modifiedArgs) {
            effectiveCall = { ...effectiveCall, arguments: liveDecision.modifiedArgs };
          }
        }
        if (effectiveCall.rawArgumentsError) {
          messages.push({
            role: "tool",
            toolCallId: effectiveCall.id,
            toolName: effectiveCall.name,
            content: `[INVALID_ARGUMENTS] ${effectiveCall.rawArgumentsError}`,
            isError: true,
            provenance: "tool_output",
          });
          continue;
        }

        const registered = toolMap.get(effectiveCall.name);
        if (!registered || registered.definition.deferred) {
          messages.push({
            role: "tool",
            toolCallId: effectiveCall.id,
            toolName: effectiveCall.name,
            content: `[TOOL_NOT_FOUND] Unknown tool "${effectiveCall.name}". Available: ${activeToolNames.join(
              ", "
            )}`,
            isError: true,
            provenance: "tool_output",
          });
          continue;
        }

        const validationError = validateToolArgs(registered.definition, effectiveCall.arguments);
        if (validationError) {
          messages.push({
            role: "tool",
            toolCallId: effectiveCall.id,
            toolName: effectiveCall.name,
            content: `[INVALID_ARGUMENTS] ${validationError}`,
            isError: true,
            provenance: "tool_output",
          });
          continue;
        }
```

请留意其中四处精妙的工程细节：

- **多调用批次 `phase: "execute"` 实时复检（`L322–L365`）**：当批次包含多个调用时，前一项工具的结果已经写入 `messages`，下一项执行前立刻以 `phase: "execute"` 对着**实时更新后的 `messages`** 重跑 `preToolUse`——若模型在含不可信外部输入的会话中于同一轮打包 `[read_crm, http_post]`，第二项会被当场识破为批内 Lethal Trifecta 并以 `[POLICY_DENIED]` 阻断；同时，一次性审批凭证（`ApprovalGrant`）也只在 `"execute"` 这一刻才被真正核销。
- **畸形 JSON 协议层容错（`rawArgumentsError`）**：上游模型偶尔吐出残缺 JSON 或非对象载荷时，`OpenAICompatibleProvider` 不会抛异常炸掉整次会话，而是把解析错误写进 `rawArgumentsError`，在这里转换成 `[INVALID_ARGUMENTS]` 喂回模型让它重新生成合法 JSON。
- **仅暴露活跃工具的 `[TOOL_NOT_FOUND]`**：当工具不存在或属于尚未通过 `tool_search` 发现的 `deferred` 工具时，提示列表严格限定为 `activeToolNames`，绝不把几百个延迟工具名一次性泄进报错信息里撑爆上下文。
- **默认内建 Poka-Yoke 校验（`validateToolArgs`）**：缺失必填字段、夹带未知字段、类型错误或非法枚举值，在真正触达工具代码之前就会被拦截并返回可操作的修正提示（第 4 章详解 `src/tools/registry.ts` 中的校验实现）。

通过全部前置校验后，循环受控执行工具，并在返回前统一执行默认截断、`postToolUse` 钩子以及 `offloadedPath` 落盘指针透传（`code-examples/src/core/agent-loop.ts`）：

```typescript
// code-examples/src/core/agent-loop.ts (L414-L465)
        const startedAt = Date.now();
        let result;
        try {
          result = await registered.execute(effectiveCall.arguments, {
            sessionId,
            step,
            workspaceRoot: config.workspaceRoot,
            signal: config.signal,
          });
        } catch (err) {
          if (config.signal?.aborted) {
            return finish("aborted", "", "Tool execution aborted by caller signal");
          }
          result = {
            output: `[TOOL_EXECUTION_ERROR] ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
            provenance: "tool_output" as const,
          };
        }
        const durationMs = Date.now() - startedAt;

        result = { ...result, output: truncateToolOutput(result.output, maxOutputChars) };

        if (config.hooks?.postToolUse) {
          result = await config.hooks.postToolUse({
            sessionId,
            step,
            toolCall: effectiveCall,
            result,
            durationMs,
          });
        }

        await safeEmit({
          type: "tool_call_completed",
          sessionId,
          step,
          timestamp: Date.now(),
          toolCall: effectiveCall,
          result,
          durationMs,
        });

        messages.push({
          role: "tool",
          toolCallId: effectiveCall.id,
          toolName: effectiveCall.name,
          content: result.output,
          isError: result.isError,
          offloadedPath: result.offloadedPath,
          provenance: result.provenance ?? "tool_output",
        });
```

这里同样藏着三道兜底：第一，若工具在执行期间因外部取消而抛出 `AbortError`，`catch` 块优先检查 `config.signal?.aborted` 并立刻返回 `"aborted"`，不会把用户主动中止误装成 `[TOOL_EXECUTION_ERROR]`；第二，`truncateToolOutput(result.output, maxOutputChars)` 默认把每次直接工具输出硬锁在字符上限内（默认 8,000 字符），防止一条失控日志直接撑爆上下文窗口；第三，`messages.push` 显式保留 `offloadedPath: result.offloadedPath`，确保大输出被卸载到磁盘后，第 3 章压缩器仍能沿该指针回溯原始工件。

这组结构化错误通道正是 ReAct [1] 与 SWE-agent ACI [6] 闭环运转的传感燃料。正如 Anthropic 在 *Writing effective tools for AI agents* 中强调的，工具错误信息本身就是面向模型的接口契约——必须简洁、可读、指明可操作的修正线索（例如 `[TOOL_NOT_FOUND]` 仅附带合法的活跃工具清单、`[INVALID_ARGUMENTS]` 写明允许的字段名与类型），而不是甩出几千行无关堆栈污染注意力 [7]。

### 第二层：不可恢复的系统/边界错误 → 立刻熔断退出

把两层分流规则浓缩成一张对照表，写代码时按表归类即可：

| 错误类型 | 正确处置方式 | 工程原因 |
|---|---|---|
| 工具名拼错或误调延迟工具（`TOOL_NOT_FOUND`） | **喂回模型**（仅附活跃工具列表，跳过 `postToolUse`） | 模型能凭活跃列表立刻纠错，同时不泄漏数百个延迟工具 |
| 畸形 JSON / Schema 参数校验失败（`INVALID_ARGUMENTS`） | **喂回模型**（返回精确字段/类型线索，跳过 `postToolUse`） | 属于可恢复语义错，Poka-Yoke 反馈可引导模型下一轮修正 |
| 文件不存在、命令/单测红灯（`TOOL_EXECUTION_ERROR`） | **喂回模型**（截断后返回可读摘要与修复线索） | 属于环境传感反馈，是模型自主纠偏的核心依据 |
| 确定性策略拒绝（`POLICY_DENIED`） | **喂回模型**（附权限边界说明，跳过 `postToolUse`） | 告知红线，允许模型改走合规替代方案而不直接崩盘 |
| 高危动作需人工审批（`ask_human`） | **立刻熔断**（`interrupted_for_approval`，Phase A 预鉴权优先截停，多调用 Phase B 实时复检兜底） | 优先在整批执行前原地冻结实现零部分副作用，把放行权移交人类 |
| 模型输出超长截断（`finishReason === "length"`） | **立刻熔断**（`truncated`） | 防止半截回复被误当正常完成交付给下游 |
| 模型 API 失败 / 内容过滤 / Hook 抛错 | **立刻熔断**（`error`） | 推理引擎或控制基础设施异常，需由外层重试或告警 |
| 预算超限 / Hook 自定义中止 / 死循环 / 步数打满 / 外部取消 | **立刻熔断**（对应专属 `StopReason`） | 属于硬资源与失控边界，只能由外层控制面决策止损或介入 |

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
// code-examples/src/core/hooks.ts (L10-L52)
export type PreToolDecision =
  | { readonly action: "allow"; readonly modifiedArgs?: Record<string, unknown> }
  | { readonly action: "deny"; readonly reason: string }
  | { readonly action: "ask_human"; readonly reason: string };

export interface BeforeModelCallResult {
  readonly abortReason?: string;
  /** Optional explicit stop reason (defaults to "hook_aborted", e.g. "budget_exceeded"). */
  readonly stopReason?: Extract<StopReason, "budget_exceeded" | "hook_aborted">;
  readonly messages?: readonly Message[];
}

export interface HarnessHooks {
  /** Called before invoking a tool. Can inspect, mutate args, deny, or pause for HITL. */
  preToolUse?(ctx: {
    sessionId: string;
    step: number;
    toolCall: ToolCall;
    messages: readonly Message[];
    /**
     * `"precheck"` runs across a multi-call batch before any side effect (hooks MUST NOT
     * consume single-use approval grants during precheck); `"execute"` (default) runs
     * right at the execution boundary against live updated messages.
     */
    phase?: "precheck" | "execute";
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
  }): Promise<BeforeModelCallResult> | BeforeModelCallResult;
}
```

三个钩子恰好卡在单步循环的三个咽喉位置：`beforeModelCall`（推理前做预算门禁、业务风控中止与上下文压缩，并通过 `BeforeModelCallResult.stopReason` 明确区分 `"budget_exceeded"` 与 `"hook_aborted"`）、`preToolUse`（上下文参数新增可选字段 `phase?: "precheck" | "execute"`，支撑两阶段批处理——多调用批次先在 Phase A 以 `"precheck"` 做整批预鉴权且不消耗一次性 `ApprovalGrant`，再在 Phase B 每次执行前以 `"execute"` 针对实时更新的 `messages` 复检，即时捕获批内 Lethal Trifecta；单调用批次直接以 `"execute"` 评估）、`postToolUse`（工具执行后做大输出落盘、凭据脱敏与数据污点标注）。

生产环境往往需要同时挂载多个独立职责的钩子（例如「路径规范化 + 最小权限策略 + 输出落盘脱敏 + 预算控制」）。`composeHooks` 按注册顺序将它们串联成管道，其中最核心的 `preToolUse` 组合逻辑体现了一条至关重要的安全语义（`code-examples/src/core/hooks.ts`）：

```typescript
// code-examples/src/core/hooks.ts (L57-L73)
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

这就是**拒绝优先短路（Fail-Closed Short-Circuit）**：只要链路上任意一个钩子返回 `deny` 或 `ask_human`，组合器立刻中止并返回该拦截裁决，后续钩子没有任何机会将其覆盖为放行。同一文件里紧随其后的 `postToolUse`（L75–L82）会按注册顺序串联转换 `ToolResult`（用于落盘、脱敏与污点标注），而 `beforeModelCall`（L84–L93）同样遵循短路原则——一旦某个钩子返回 `abortReason`，立即停止执行后续压缩钩子并按其声明的 `stopReason`（`"budget_exceeded"` 或默认 `"hook_aborted"`）退出。

**`composeHooks` 的顺序陷阱与失效边界**：`preToolUse` 允许前一个钩子通过 `modifiedArgs` 改写参数并传给下一个钩子。**工程经验**：务必将**参数规范化/路径解析钩子**注册在**安全策略校验钩子**之前；如果反过来让安全钩子先检查、改写钩子后运行，就会制造出经典的 TOCTOU（检查时与使用时不一致）绕过漏洞——安全策略批准了旧参数，工具最终执行的却是被后续钩子改写过的新参数。

### 2. 结构化事件总线（`events.ts`）

把写操作留给 Hooks，把只读观测全部交给 `EventBus`（`code-examples/src/core/events.ts` L78–L96）。它的实现极简：`subscribe(listener)` 注册回调并返回取消订阅函数，`emit(event)`（L89–L95）会先执行 `const snapshot = structuredClone(event)` 生成隔离快照，再按注册顺序逐个 `await listener(snapshot)` 派发。这一行深拷贝至关重要——它从根本上防止某个下游观察者在收到 `tool_call_started` 事件后原地篡改 `effectiveCall.arguments`，绕过 Phase A 已经完成的策略校验。

真正撑起三层解耦的，是同一文件（L9–L74）定义的 8 种强类型判别联合事件——每一条都自带 `sessionId` 与 `timestamp`，精准对应后续章节的控制面消费者：

| 事件类型（`AgentEvent.type`） | 关键载荷字段 | 主要下游消费者 |
|---|---|---|
| `run_started` | `model`, `isRoot` | 事件库初始化、区分根会话/子 Agent、OTel `invoke_agent` 根 Span 创建（第 11 章 [8]） |
| `step_started` | `step` | CLI/前端进度指示器、单步超时监控 |
| `model_responded` | `finishReason`, `usage`, `contentPreview`, `toolCallCount` | 成本账本计量（含缓存命中统计）、流式文本预览 |
| `tool_call_started` | `toolCall` | 前端工具执行状态卡片（AG-UI [9]）、OTel `execute_tool` Span 开始 |
| `tool_call_blocked` | `toolCall`, `reason`, `requiresApproval` | 安全审计告警、人工审批单创建触发器（第 9、14 章） |
| `tool_call_completed` | `toolCall`, `result`, `durationMs` | 工具耗时分布监控、事件溯源持久化（第 8 章） |
| `context_compacted` | `beforeTokens`, `afterTokens`, `strategy` | 上下文压缩效果追踪与质量回归排查（第 3 章） |
| `run_finished` | `stopReason`, `steps` | 会话终态落库、评测结果归档与 OTel 根 Span 结束 |

**`EventBus` 当前实现的失效边界**：上面的 `emit` 顺序 `await` 每一个订阅者，优点是严格保序、离线单测无需处理并发竞态；虽然外层 `try/catch`（`agent-loop.ts` L136–L476）已确保监听器抛错时仍会闭合发射 `run_finished`（`stopReason: "error"`），但放在高并发生产服务里，如果一个非核心监听器（例如发往外部平台的遥测上报或 Webhook 通知）发生网络抖动甚至抛错，依然会拖慢或中断本次执行。**架构推断**：生产化演进时应将订阅者拆为两类——**关键同步通道**（如本地事件日志落盘，失败需感知）与**异步容错通道**（内部 `try/catch` 隔离异常并配合有界内存队列，绝不反噬执行主干）。

### 3. 对照 2026 主流框架的架构取舍

把本书这套极简内核放回 2026 年的开源生态坐标中，你会发现它并非闭门造车，而是与主流框架的设计演进形成清晰对照：

| 方案 / 框架 | 核心抽象模型 | 策略与人工介入机制 | 优势场景 | 失效边界 / 代价 |
|---|---|---|---|---|
| **Claude Agent SDK** [10] | 封装 Claude Code 同源执行 Harness（极简循环 + MCP 工具生态） | 原生提供 `PreToolUse` / `PostToolUse` 等生命周期 Hook | 快速复用成熟编码与工具执行 Harness，Hook 扩展心智极轻 | 深度绑定 Claude 生态与默认执行范式，高度定制底层调度时受限 |
| **OpenAI Agents SDK** [11] | 轻量级 Agent、显式 `Handoff` 移交与内置循环 | 独立输入/输出 `Guardrails` 护栏（支持并行前置校验） [12]；支持工具审批中断与序列化 `RunState` 恢复 [13] | 多角色轻路由、清晰护栏与审批暂停/恢复、上手门槛极低 | SDK 内置的是单会话审批态的暂停与序列化恢复，跨机长时持久工作流调度与复杂有向图编排仍需外接工作流引擎 |
| **LangGraph** [14] | 显式有向状态图（节点 + 条件边 + 状态归约器） | 内置 `Checkpointer` 状态快照与 `interrupt()` 原生挂起恢复 | 确定性业务步骤与自主探索深度混排、需要跨天挂起审批的企业流 | 简单单 Agent 场景引入图状态机样板偏重，调试需理解图执行生命周期 |
| **自建薄 Harness**（本书 `runAgentLoop`） | ~480 行显式循环 + `HarnessHooks` + `EventBus` | `beforeModelCall` / `preToolUse`（Phase A 预鉴权 + Phase B 多调用实时复检）/ `postToolUse` 组合管道 | 需要 100% 掌控前缀缓存、错误格式、安全门禁与零厂商锁定的核心产品 | 持久化、队列调度、协议网关需按需逐层拼装（第 7–12 章覆盖） |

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

[13] OpenAI. *Human-in-the-loop — OpenAI Agents SDK (JS/TS) Docs*. https://openai.github.io/openai-agents-js/guides/human-in-the-loop/ — 支撑第 2.4 节框架对比中关于 OpenAI Agents SDK 内置工具审批中断与序列化 `RunState` 恢复机制的说明。

[14] LangChain. *LangGraph*. https://github.com/langchain-ai/langgraph — 支撑第 2.4 节框架对比中关于显式有向状态图、Checkpointer 与 `interrupt()` 挂起恢复机制的架构特点。
