# 第 14 章 生产案例二：Computer-Use、Browser 与企业级业务 Agent

刚在代码仓库里尝到甜头的团队，往往会信心十足地把同一套 Agent 架构直接搬进网页采购或售后客服系统——结果第一周就撞上两堵南墙：一边是 Browser Agent 打开外部供应商页面时，被藏在商品评论区的一段隐蔽指令拐跑，顺手把公司内网草稿粘贴进了第三方表单；另一边是退款 Agent 遇到支付网关超时重试，因为缺少审批拦截与幂等保护，对着同一笔 `$180` 订单连退了两次款。

走出 IDE 之后，现实世界不再有 `tsc` 和单元测试替你兜底，也没有 `git revert` 能撤回已经划出的真金白银或已经泄出的客户隐私。浏览器页面充满异步动态 DOM、弹窗劫持与不可信第三方内容，企业交易系统面对的是严苛的业务合规与不可逆资金副作用。这一章把全书的工程组件——感知接地、安全策略引擎、持久执行检查点、幂等副作用日志与 AG-UI 流式协议——完整装配进这两类高风险生产战场，并给出可落地的渐进上线路线图。

---

## 14.1 第一战场：Computer-Use 与 Browser Agent 架构

相比读写本地代码文件，驱动浏览器与桌面操作系统面临两个天然难题：**环境观测噪声极高**（完整 HTML 动辄数万字符、屏幕像素充满与任务无关的视觉装饰），且**交互状态极易漂移**（异步加载、弹窗遮挡、列表重排、焦点丢失）。

### 两条感知与交互路径的正面对比

工程上，让 Agent 看懂并操作界面分化出两条核心技术路径，以及两者的混合形态：

1. **路径 A：结构化无障碍树 / DOM 快照**（代表方案：Microsoft `playwright-mcp` [1]）
   浏览器为了支持读屏软件，本身就维护着一棵语义清晰的**无障碍树（Accessibility Tree）**——它天然剔除了绝大多数装饰性样式和冗余 `<div>` 嵌套，只暴露交互元素的角色（如 `button`、`textbox`、`link`）、可访问名称、当前状态与稳定节点引用。`playwright-mcp` 正是通过暴露结构化无障碍树快照驱动浏览器操作，无需在每一步发送高清像素截屏，也不依赖容易随分辨率或缩放漂移的屏幕坐标 [1]。
2. **路径 B：纯像素视觉截屏 + 坐标操作（Computer-Use）**
   直接把当前桌面或窗口画面喂给多模态模型，由模型预测 `(x, y)` 点击坐标与键盘输入序列。它不挑底层技术栈，能跨浏览器、本地电子表格、老旧 ERP 桌面客户端与远程虚拟桌面完成端到端交互。但代价同样明显：多轮高分辨率图像迅速推高输入 Token 成本与推理延迟，密集表单或滚动页面上的坐标回归容易点偏，而且页面上伪装成系统弹窗的视觉文本也会直接污染模型判断。
3. **混合接地与结构化视觉增强（研究证据 + 架构推断）**
   生产级 Web 与桌面自动化不必二选一。Koh 等人（2024）在 **VisualWebArena** 中已证实，大量真实网页任务依赖图像与排版线索，纯文本代理会系统性遗漏关键视觉信息 [22]。但把裸像素截图直接扔给多模态模型又容易定位漂移，因此前沿 GUI 研究正在把视觉输入变成**结构化视觉 Grounding**：
   - **视觉解析层（OmniParser）**：Lu 等人（2024）通过检测模型将原始界面截图解析为带语义标签的可交互区域与边界框，大幅提升纯视觉 GUI Agent 的操作定位精度 [23]；
   - **空间标记层（Set-of-Mark, SoM）**：Yang 等人（2023）在截图上叠加可指代的数字/区域标记，让模型直接输出标记编号而非脆弱的像素坐标 [24]；
   - **应用内 Instrumentation（复杂前端 / Canvas / 游戏场景）**：面对完全没有 DOM 语义的 Canvas / WebGL 画面，仅靠外部截图远远不够——更可靠的做法是在测试环境中由应用主动暴露结构化状态树（`ui_tree` / `app_state`）、控制台与网络日志以及关键帧回放，让 Agent 用“结构化状态断言 + 关键帧视觉抽检”双信号闭环验收（架构推断）。

| 维度 | 结构化无障碍树（如 Playwright MCP [1]） | 纯像素视觉截屏 + 坐标 | 混合接地策略（架构推断） |
| :--- | :--- | :--- | :--- |
| 感知输入 | 语义化角色、名称与稳定引用 ID | 完整或裁剪后的屏幕位图 | 默认无障碍树，缺损区域按需补截图 |
| 定位稳定性 | 不受窗口尺寸与缩放影响，精准稳定 | 易受分辨率、滚动偏移与密集元素干扰 | 常规控件稳健，异构界面可兜底 |
| Token 与延迟开销 | 文本紧凑，开销低、首字延迟短 | 多轮高清图像输入占用大、延迟高 | 仅在必要步骤支付视觉推理成本 |
| 适用范围 | 现代标准 Web 应用与企业后台 | 任意桌面软件、Canvas、老旧私有客户端 | 跨 Web 与原生桌面的混合业务流 |
| **失效边界** | Canvas / WebGL / 未标注无障碍属性的定制控件与原生桌面软件 | 高频密集表单误点、长程图像上下文膨胀与高成本 | 编排逻辑更复杂，需维护两套状态对齐 |

### 真实评测揭示的能力边界：OSWorld 与 BrowseComp

别被几段精挑细选的“一键订机票”演示视频迷惑，两项权威基准清晰标出了这类 Agent 的真实难点：

- **OSWorld**（Xie et al., 2024）[2] 在真实桌面操作系统环境中评测多模态 Computer-Use Agent 的开放式跨应用任务，并以检查操作系统终态的确定性执行脚本打分。它暴露的核心瓶颈不只是“点错按钮”，而是跨软件窗口切换、文件系统与界面状态同步以及错误恢复的长程稳定性 [2]。
- **BrowseComp**（Wei et al., OpenAI, 2025）[3] 专门检验浏览型 Agent 在开放互联网中持续搜寻“难以定位、跨多源纠缠”信息并交叉验证的能力。真正拉开差距的不是单次搜索，而是持续追踪线索、识别网页误导信息并在陷入死胡同时主动换向的检索韧性 [3]。

> **失效边界：什么时候不该用 Browser / Computer-Use Agent？**
> 如果目标系统已经提供稳定、有权限管控的官方 REST/GraphQL API 或 MCP 接口，永远优先走 API/MCP，而不是让模型模拟鼠标去点前端按钮。UI 是为人类视觉演进的，前端一次不起眼的改版就能让界面自动化集体失灵；Computer-Use 应当留给**确实没有 API 的遗留系统**或**开放异构网页搜寻**场景。

### 浏览器安全红线：每打开一个网页都在逼近「致命三要素」

很多工程师没有意识到，Browser Agent 是最容易触发灾难级数据外泄的形态。Simon Willison（2025）提出了著名的**「致命三要素（The Lethal Trifecta）」**模型 [4]：一旦同一个 Agent 会话同时具备三项条件——①访问私有数据、②暴露于不可信外部内容、③拥有外部通信出口——藏在外部网页里的间接 Prompt 注入就能静默劫持 Agent 目标（对应 OWASP *Top 10 for Agentic Applications for 2026* 的 **ASI01：Agent Goal Hijack** [5]），把私有数据偷偷发往攻击者服务器。

AgentDojo（Debenedetti et al., 2024）通过 97 个真实工具交互任务与数百项安全攻防用例证实，仅靠在系统提示词里写安全警告根本挡不住自适应的间接 Prompt 注入 [6]。而谷歌研究团队的 **CaMeL**（Debenedetti, Carlini, Tramèr et al., 2025）给出了结构性破局思路：在架构层把控制流与不可信数据流解耦，用确定性的能力策略（Capability Policy）而非自然语言嘱咐来约束外发行为 [7]。

对照致命三要素，就能立刻明白为什么**严禁把员工日常主浏览器的登录 Profile 交给 Browser Agent**——员工浏览器里同时装着企业邮箱/内网后台的登录态（私有数据）、任意打开的外部网页（不可信内容），以及提交表单和发消息的能力（外部出口），三要素当场集齐。

生产级 Browser Agent 必须守住四条硬红线：
1. **独立临时沙箱浏览器**：每个任务拉起无登录态或最小作用域 Cookie 的独立容器 / Firecracker MicroVM [8] 浏览器实例，任务结束立即销毁。
2. **网络出口白名单隔离**：在沙箱网络层阻断对云元数据地址（如 `169.254.169.254`）、内网私网段及未授权外部域名的出站请求。
3. **认证、人机校验与支付强制交人**：凡涉及账号密码登录、二次验证（2FA）、人机验证码（CAPTCHA）或资金支付确认，一律暂停会话并将控制权移交人类在可见界面亲自完成，严禁把明文凭证塞进上下文或尝试绕过校验。
4. **控制面污点阻断**：在 Harness 策略引擎中对外部网页内容打上 `untrusted_external` 溯源标签，实施结构性外发阻断。

这正是 `code-examples/src/security/policy-engine.ts` 中的真实防线：

```ts
// 摘自 code-examples/src/security/policy-engine.ts (lines 67-86)
      // Structural Lethal Trifecta barrier:
      // Private data + Untrusted external content + External network exfiltration => BLOCK
      if (def?.sideEffect === "external_network") {
        const exposure = detectLethalTrifectaExposure(messages, privateReaders);
        if (exposure.hasPrivateData && exposure.hasUntrustedContent) {
          return {
            action: "deny",
            reason:
              `Lethal Trifecta guard blocked "${toolCall.name}": session contains both private data ` +
              `and untrusted external content; outbound communication is prohibited without isolation.`,
          };
        }
      }

      if (requireApproval.has(toolCall.name) || def?.sideEffect === "irreversible") {
        return {
          action: "ask_human",
          reason: `Tool "${toolCall.name}" performs an irreversible action and requires explicit human approval.`,
        };
      }
```

只要会话消息里同时记录过私有数据读取与 `untrusted_external` 外部来源，无论网页里的恶意 Prompt 写得多具迷惑性，所有标记为 `external_network` 的外发工具都会在进入执行前被确定性代码直接拦截。

---

## 14.2 第二战场：企业级交易型与合规业务 Agent

如果说 Browser Agent 的头号敌人是“外部网页投毒”，那么企业内部交易型 Agent（售后退款、机票改签、理赔核赔、供应链调单）的头号敌人则是**策略一致性失守**与**不可逆副作用重复执行**。

### `pass^k` 与双控协作：为什么“跑通一次 Demo”毫无意义

Shunyu Yao 等人（2024）在 **τ-bench** 中把 Agent 放进真实的零售与航空客服业务规则里测试——比如特定品类拆封后不可退、改签差价计算、必须先核验用户身份与订单状态才能调用写接口——并提出了极其刺痛工程现实的指标 **`pass^k`**（同一任务独立运行 $k$ 次且次次完全合规成功的概率）[9]。

它的数学含义非常残酷：在聊天问答里，人们习惯看 `pass@k`（试 $k$ 次只要有一次蒙对就算行）；但在企业交易里，客户不会允许你“十次退款里九次合规、一次违规多退两千块”。哪怕单次成功率达到看似体面的水平，连续运行多次后 `pass^k` 仍会按幂次衰减，把偶发失误放大成不可承受的合规事故 [9]。

Victor Barres 等人（2025）进一步在 **τ²-Bench** 中把评测推进到**双控环境（Dual-Control Environment）**：现实业务中往往不是 Agent 单方面调数据库，而是 Agent 与用户共同持有环境控制权（例如网络排障时，Agent 查后台工单状态，用户按指引在自己手机上切换设置）[10]。这要求 Agent 既要死守后台操作政策，又要在多轮人机协同中准确同步彼此的状态变化 [10]。

Anthropic 在 *Building effective AI agents*（2024）[11] 与 *Demystifying evals for AI agents*（2026）[12] 中反复强调同一条架构铁律：**把确定性的业务合规与权限检查留在代码里，不要指望用自然语言提示词“劝说”概率模型永不违规。** 模型负责理解客户诉求、归纳上下文与起草动作意图；至于“这笔 `$180` 退款要不要人工审批”“重复提交时能不能扣两次款”，必须由 Harness 与控制面的确定性代码铁面无私地裁决。

---

## 14.3 端到端代码实战拆解：`enterprise-agent-demo.ts` 全书支柱总装

我们通过 `code-examples/src/examples/enterprise-agent-demo.ts` 看一次完整的生产级总装。这个零外部依赖的真实演示把全书最核心的五根支柱拧成了一条端到端退款流水线：

1. **最小权限策略钩子（第 9 章）**：`createPolicyHook` 放行只读工具 `lookup_order`，遇到 `sideEffect: "irreversible"` 的 `issue_refund` 确定性拦截并触发 `interrupted_for_approval`。
2. **持久检查点与跨进程恢复（第 8 章）**：`FileCheckpointStore` 将完整消息历史与 `pendingToolCall` 落盘，当前工作进程可以彻底退出释放资源，等人工审核通过后再由新进程无缝恢复。
3. **幂等副作用日志（第 8 章）**：`executeIdempotentEffect` 用业务幂等键 `refund:ORD-9042:180` 包裹外部支付调用，保证即便网络超时或审批回调重复投递，也严格只执行一次真实退款。
4. **追加式事件溯源审计（第 8 章）**：`JsonlEventStore` 顺序持久化全部原始 `AgentEvent`，随时支持合规审计与故障回放。
5. **AG-UI 实时审批流（第 12 章）**：`translateToAgUiEvent` 与 `encodeSseFrame` 遵循 **AG-UI 协议** [13]，将内部拦截事件翻译为面向前端的 `STATE_DELTA` SSE 帧，即时渲染人工审批卡片。

先看最关键的两段真实实现——工具幂等封装与两阶段中断恢复（`code-examples/src/examples/enterprise-agent-demo.ts`）：

```ts
// 摘自 code-examples/src/examples/enterprise-agent-demo.ts (lines 66-98)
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

    const tools = [lookupOrderTool, issueRefundTool];
    const agUiFrames: string[] = [];
    const bus = new EventBus();
    bus.subscribe(async (ev) => {
      await eventStore.append(ev);
      const ag = translateToAgUiEvent(ev);
      if (ag) agUiFrames.push(encodeSseFrame(ag));
    });
```

接下来看 Phase 1 被策略钩子拦下并落盘检查点，以及 Phase 2 人工批准后恢复并刻意模拟重复调用的验证代码：

```ts
// 摘自 code-examples/src/examples/enterprise-agent-demo.ts (lines 134-168)
    // Persist paused checkpoint awaiting human approval
    checkpoint = {
      ...checkpoint,
      status: "waiting_human_approval",
      messages: run1.messages,
      pendingToolCall: {
        id: "tc-refund",
        name: "issue_refund",
        arguments: { orderId: "ORD-9042", amountUsd: 180 },
      },
      pendingReason: run1.errorMessage,
      updatedAt: new Date().toISOString(),
    };
    await checkpointStore.save(checkpoint);

    // Phase 2: Human clicks Approve -> process resumes from checkpoint with approvedCallIds
    const loaded = await checkpointStore.load(sessionId);
    if (!loaded?.pendingToolCall) throw new Error("Checkpoint missing pendingToolCall");

    // Re-run approved tool once (and verify a simulated duplicate call replays idempotently)
    const approvedResult = await issueRefundTool.execute(loaded.pendingToolCall.arguments, {
      sessionId,
      step: 3,
    });
    await issueRefundTool.execute(loaded.pendingToolCall.arguments, { sessionId, step: 3 });

    const resumedMessages = [
      ...loaded.messages,
      {
        role: "tool" as const,
        toolCallId: loaded.pendingToolCall.id,
        toolName: loaded.pendingToolCall.name,
        content: approvedResult.output,
      },
    ];
```

随后把带有 `approvedCallIds: new Set(["tc-refund"])` 的策略钩子注入恢复后的主循环，完成最终回复与审计计数：

```ts
// 摘自 code-examples/src/examples/enterprise-agent-demo.ts (lines 181-194)
    const run2 = await runAgentLoop(resumedMessages, {
      sessionId,
      model: "enterprise-sim-v1",
      systemPrompt: "Verify order records before initiating any refund.",
      provider: phase2Provider,
      tools,
      eventBus: bus,
      hooks: createPolicyHook({
        toolDefinitions: tools.map((t) => t.definition),
        approvedCallIds: new Set(["tc-refund"]),
      }),
    });

    const storedEvents = (await eventStore.readAll(sessionId)).length;
```

支撑上述两项关键保障的底层实现同样简洁透明。其一是 `code-examples/src/runtime/durable-runner.ts` 的幂等副作用包装器——首次执行成功后立刻将结果连同检查点落盘，后续任何重试命中 `completedEffects[idempotencyKey]` 直接返回缓存结果，彻底杜绝重复退款：

```ts
// 摘自 code-examples/src/runtime/durable-runner.ts (lines 57-79)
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

其二是 `code-examples/src/protocols/ag-ui-stream.ts` 将策略拦截事件翻译为 AG-UI 增量状态补丁的桥接逻辑——前端订阅同一条 SSE 流即可实时弹出审批卡片，无需轮询后端数据库：

```ts
// 摘自 code-examples/src/protocols/ag-ui-stream.ts (lines 55-71)
    case "tool_call_blocked":
      return {
        type: "STATE_DELTA",
        timestamp: event.timestamp,
        delta: [
          {
            op: "replace",
            path: "/pendingApproval",
            value: {
              toolCallId: event.toolCall.id,
              toolName: event.toolCall.name,
              reason: event.reason,
              requiresApproval: event.requiresApproval,
            },
          },
        ],
      };
```

整个两阶段交互与状态流转如下所示：

```mermaid
sequenceDiagram
    participant U as "客户 / 发起方"
    participant L as "Agent Harness Loop"
    participant P as "Policy Hook (策略引擎)"
    participant D as "Checkpoint & JSONL Store"
    participant UI as "前端审批台 (AG-UI SSE)"
    participant PAY as "支付接口 (幂等保护)"

    U->>L: "申请退单 ORD-9042 ($180)"
    L->>P: "preToolUse(lookup_order)"
    P-->>L: "allow (read_only)"
    L->>UI: "TOOL_CALL_START / TOOL_CALL_RESULT"
    L->>P: "preToolUse(issue_refund)"
    P-->>L: "ask_human (irreversible)"
    L->>UI: "STATE_DELTA (/pendingApproval) + RUN_FINISHED"
    L->>D: "持久化 Checkpoint (waiting_human_approval)"
    Note over L,D: "Worker 进程可完全退出释放算力"
    UI->>D: "人工审批通过 -> 恢复加载 Checkpoint"
    D->>PAY: "executeIdempotentEffect(refund:ORD-9042:180)"
    PAY-->>D: "执行退款 TX-8821 并写入 completedEffects"
    D->>PAY: "重复重试同一幂等键 -> 命中缓存直接重放"
    D->>L: "注入退款结果 + approvedCallIds 恢复执行"
    L->>UI: "RUN_STARTED -> 最终答复 -> RUN_FINISHED (completed)"
```

在 `code-examples/` 目录下执行 `npm run demo:enterprise`，拿到实测输出：

```json
{
  "firstStopReason": "interrupted_for_approval",
  "secondStopReason": "completed",
  "refundExecutions": 1,
  "storedEvents": 13,
  "agUiFrames": 10
}
```

逐项拆解这组实测数字背后的精确因果：
- **`firstStopReason: "interrupted_for_approval"` 与 `secondStopReason: "completed"`**：Phase 1 先完成只读查单，再精准卡死在不可逆退款前；Phase 2 在人工授权并拿到真实交易流水号 `TX-8821` 后自然收尾。
- **`refundExecutions: 1`**：尽管 Phase 2 代码中连续调用了两次 `issueRefundTool.execute`，由于业务幂等键 `refund:ORD-9042:180` 在首次成功后已写入 `completedEffects` 并持久化，第二次调用直接命中日志重放，绝不发生二次退款。
- **`storedEvents: 13` 与 `agUiFrames: 10`**：Phase 1 产生 9 条事件（`run_started`、`step_started`×2、`model_responded`×2、`tool_call_started`、`tool_call_completed`、`tool_call_blocked`、`run_finished`），Phase 2 产生 4 条事件（`run_started`、`step_started`、`model_responded`、`run_finished`），共 13 条完整写入 JSONL 审计日志；其中 3 条内部 `model_responded` 事件仅用于后台追踪与记账，不向前端推送，因此 AG-UI 适配器精确输出 10 帧 SSE。

在真实高并发企业环境里，可以把示例中的 `FileCheckpointStore` 无缝升级为成熟持久执行引擎：例如基于事件溯源与确定性重放的 **Temporal** [14]、基于单二进制引擎与 Virtual Objects 的 **Restate** [15]、直接依托现有 Postgres/SQLite 事务日志免独立集群的 **DBOS** [16]，或是内置状态图检查点与 `interrupt()` 原语的 **LangGraph** [17]。底层组件不同，但核心契约完全一致：**把易逝的进程内存状态，与持久化的事件日志和幂等副作用表彻底解耦。**

> **失效边界：什么时候不该上重型持久执行与审批状态机？**
> 持久检查点、事件溯源与 HITL 审批专为**长程异步任务**和**高风险外部副作用**而设。对于纯只读知识库问答、低延迟实时语音对话或本地一次性文案草稿，引入磁盘检查点落盘与跨进程状态恢复只会徒增延迟和运维负担，保持轻量的无状态单轮或短会话循环反而更干净。

---

## 14.4 生产上线渐进自主路线图（Progressive Autonomy Playbook）

即使架构图画得无懈可击，没有任何负责任的工程团队会把一个全新的交易型或浏览器 Agent 第一天就直接全自动放上生产核心链路。结合 OpenAI *A Practical Guide to Building Agents*（2025）中关于分层护栏与人机升级触发条件的实践 [18]，以及 Anthropic 的能力评测/回归评测方法论 [12]，工程经验总结出一套三阶段**渐进自主上线路线图（Progressive Autonomy Playbook）**：

```mermaid
stateDiagram-v2
    [*] --> S1: "上线只读影子流水线"
    S1: "阶段 1：Shadow Mode (只读影子比对)"
    S2: "阶段 2：Draft / Human-Gated (人机审批门禁)"
    S3: "阶段 3：Policy-Scoped Autonomy (策略定界自主)"

    S1 --> S2: "回归评测 pass^k 稳定达标 + 零高危策略违例"
    S2 --> S3: "人工拒审/改写率持续收敛 + 补齐边界规则"
    S3 --> S2: "Kill Switch 一键降级 (模型变更 / 异常熔断)"
    S2 --> S1: "发现严重误判或外部接口漂移"
```

| 上线阶段 | 权限边界与运行方式 | 核心观测指标 | 晋级门禁与回退机制（工程经验） |
| :--- | :--- | :--- | :--- |
| **阶段 1：Shadow Mode（只读影子比对）** | 接入真实生产流量，仅允许调用只读工具；所有写动作被 `preToolUse` 截留记入影子日志，不触达外部系统 | 影子决策与资深人工历史处理的一致率、策略拦截触发频次、单会话成本 | 在真实流量抽样构建的回归评测集上连续稳定达标，且零致命三要素或越权尝试；异常时直接关闭影子开关，对线上零影响 |
| **阶段 2：Draft / Human-Gated（人工审批门禁）** | Agent 完成耗时的多源查单、政策核对与表单起草；每一笔外部写动作都走 `ask_human` + AG-UI 卡片，由人类一键确认并带幂等键执行 | 人工审批通过率、人工修改/驳回原因分布、端到端处理耗时 | 高频驳回原因转化为确定性策略规则或工具改进；任何工具出现漂移可立即退回阶段 1 |
| **阶段 3：Policy-Scoped Autonomy（策略定界自主）** | 仅对**低风险、可逆或严格限额内**的动作解除人工阻断；高额资金、权限变更、批量外发永久保留 HITL，并叠加频率熔断与预算上限 | 实时 `pass^k` 抽检、异常退款/调用速率告警、OTel 追踪与成本账单 | 必须预埋按工具粒度的配置级 **Kill Switch**——一旦底层模型升级、促销规则突变或触发熔断阈值，秒级降级回阶段 2，无需发版 |

落地这套路线图时，可观测性基础设施不能事后补装。在第一天就把 `EventBus` 对接到遵循 **OpenTelemetry GenAI Semantic Conventions** [19] 的追踪链路中，并接入支持 OTLP 的开源可观测与评测平台（如 **Langfuse** [20] 或 **Arize Phoenix** [21]），把每一次模型调用、工具报错、策略拦截、人工审批结果与实际费用串成同一条 `traceId`。唯有如此，团队才能把线上真实被人工驳回的案例源源不断地沉淀回回归评测集，让系统越跑越稳。

---

## 14.5 全书终极架构心法：把不确定性关进确定性的笼子

横跨两大战场——从拥有密集测试传感器的软件工程（第 13 章），走到直面不可信网页与真金白银的浏览器与企业交易系统（第 14 章）——你会发现，表面业务千差万别，底层决定成败的工程法则却高度一致。把全书十四章浓缩成五条可以贴在架构评审室墙上的铁律：

1. **Model 负责模糊推理，Harness 负责确定性边界**。凡是能写成类型校验、单测断言、路径越狱检查、额度策略钩子或状态机约束的规则，永远用确定性代码强制执行，绝不靠在 Prompt 里写十遍“请务必遵守”来祈祷。
2. **把上下文当成稀缺且易腐的内存来经营**。固定静态前缀保住 KV Cache 经济性，用渐进披露与有界截断挡住上下文腐化，把长程事实与审计历史外移到文件系统与持久事件库。
3. **把工具做成面向模型的窄契约（ACI）**。宁可保留少数正交、参数精确、错误自带自愈指引的核心原语，也不要堆砌几十个重叠接口；所有工具按副作用显式分级，从只读到不可逆界限分明。
4. **把安全与容错下沉到生产级控制面**。用沙箱隔离不可信代码与外部网页，用污点策略拆断致命三要素，用检查点、幂等键与渐进自主路线图扛住进程崩溃、网络重试与业务变更。
5. **用终态评测、一致性（`pass^k`）与全链路追踪驱动演化**。永远以真实环境终态证据验收 Agent，用 OTel 追踪看清每一分延迟与 Token 成本，保持 Harness 薄而克制——让你的工程控制面成为底座，随着未来模型持续变强而水涨船高，而不是成为拖累演进的沉重包袱。

---

## 本章参考与出处

[1] Microsoft — *Playwright MCP*. https://github.com/microsoft/playwright-mcp — 支撑本章关于通过无障碍树（Accessibility Tree）结构化快照而非纯像素截屏驱动浏览器自动化的架构路径对比。

[2] Tianbao Xie et al. (2024-04-11). *OSWorld: Benchmarking Multimodal Agents for Open-Ended Tasks in Real Computer Environments*. https://arxiv.org/abs/2404.07972 — 支撑真实桌面操作系统环境下多模态 Computer-Use Agent 的终态执行评测与跨应用交互难点分析。

[3] Jason Wei et al. / OpenAI (2025-04-16). *BrowseComp: A Simple Yet Challenging Benchmark for Browsing Agents*. https://arxiv.org/abs/2504.12516 — 支撑浏览型 Agent 在开放网络中持续检索难以定位、跨源纠缠信息的能力边界评估（官方介绍见 https://openai.com/index/browsecomp/ ）。

[4] Simon Willison (2025-06-16). *The lethal trifecta for AI agents: private data, untrusted content, and external communication*. https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/ — 提出私有数据、不可信内容与外部通信出口同时具备时引发静默数据外泄的「致命三要素」模型，支撑浏览器沙箱红线与 `policy-engine.ts` 污点阻断设计。

[5] OWASP GenAI Security Project (2026). *OWASP Top 10 for Agentic Applications for 2026*. https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/ — 定义 ASI01（Agent Goal Hijack）至 ASI10（Rogue Agents）十大自主 Agent 风险分类，支撑网页间接 Prompt 注入威胁定级。

[6] Edoardo Debenedetti et al. (2024-06-19). *AgentDojo: A Dynamic Environment to Evaluate Prompt Injection Attacks and Defenses for LLM Agents*. https://arxiv.org/abs/2406.13352 — 基于 97 个真实工具交互任务与数百项攻防用例的动态评测框架，实证纯提示词防御面对间接 Prompt 注入的脆弱性。

[7] Edoardo Debenedetti, Ilia Shumailov, Nicholas Carlini, Florian Tramèr et al. (2025-03-24). *Defeating Prompt Injections by Design*. https://arxiv.org/abs/2503.18813 — 提出 CaMeL 架构，以控制流/数据流分离及能力策略防御间接 Prompt 注入，支撑结构化策略拦截设计（开源实现：https://github.com/google-research/camel-prompt-injection ）。

[8] Alexandru Agache et al. / AWS (USENIX NSDI 2020). *Firecracker: Lightweight Virtualization for Serverless Applications*. https://www.usenix.org/conference/nsdi20/presentation/agache — 支撑将高风险浏览器任务隔离在独立内核 KVM MicroVM 中的硬件级沙箱方案。

[9] Shunyu Yao et al. (2024-06-17). *τ-bench: A Benchmark for Tool-Agent-User Interaction in Real-World Domains*. https://arxiv.org/abs/2406.12045 — 评测零售与航空等强策略约束业务场景下的多轮工具调用一致性，并提出衡量连续多次成功概率的 `pass^k` 指标。

[10] Victor Barres et al. (2025-06-09). *τ²-Bench: Evaluating Conversational Agents in a Dual-Control Environment*. https://arxiv.org/abs/2506.07982 — 将策略一致性评测拓展至 Agent 与用户共享环境控制权的双控协作场景。

[11] Anthropic (2024-12). *Building effective AI agents*. https://www.anthropic.com/research/building-effective-agents — 区分确定性代码编排（Workflow）与模型自主循环（Agent），支撑将硬合规校验下沉至确定性代码的架构原则。

[12] Anthropic (2026). *Demystifying evals for AI agents*. https://www.anthropic.com/research/demystifying-evals-for-ai-agents — 支撑终态评测、确定性 Grader 与区分能力/回归评测及 `pass^k` 门禁的方法论。

[13] Agent-User Interaction (AG-UI) Protocol. https://docs.ag-ui.com/introduction — 标准化 Agent 后端与前端 UI 间的实时双向流、工具状态与增量状态同步，支撑 `ag-ui-stream.ts` 的 `STATE_DELTA` 审批推送实现。

[14] Temporal — *Durable Execution Engine & TypeScript SDK*. https://github.com/temporalio/temporal — 支撑生产级基于事件溯源与确定性重放的跨进程持久执行架构选型（TypeScript SDK：https://github.com/temporalio/sdk-typescript ）。

[15] Restate — *Durable Execution with Virtual Objects*. https://github.com/restatedev/restate — 支撑基于单二进制 Rust 引擎与 Virtual Objects 的日志化持久执行运行时选型。

[16] DBOS — *Transactional Durable Execution on Postgres/SQLite*. https://github.com/dbos-inc/dbos-transact-ts — 支撑依托现有关系型数据库事务日志实现免独立集群崩溃恢复的持久执行选型。

[17] LangChain — *LangGraph*. https://github.com/langchain-ai/langgraph — 支撑显式有向状态图、Checkpointer 持久化与 `interrupt()` 人机协同暂停恢复模式。

[18] OpenAI (2025). *A Practical Guide to Building Agents*. https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf — 系统梳理护栏分层与人机介入触发条件，支撑渐进自主上线路线图设计。

[19] OpenTelemetry GenAI Semantic Conventions (`semantic-conventions-genai`). https://github.com/open-telemetry/semantic-conventions-genai — 提供厂商中立的 `gen_ai.*` 追踪与指标语义规范，支撑全链路审计与成本归因。

[20] Langfuse — *Open-Source LLM Engineering & OTel Observability*. https://github.com/langfuse/langfuse — 支撑基于 OpenTelemetry OTLP 接入的开源可观测与在线评测平台选型。

[21] Arize Phoenix — *Open-Source AI Observability & Evaluation*. https://github.com/Arize-ai/phoenix — 支撑基于 OpenTelemetry 的 Agent 追踪回放与评测分析平台选型。

[22] Jing Yu Koh et al. (2024-01-24). *VisualWebArena: Evaluating Multimodal Agents on Realistic Visual Web Tasks*. https://arxiv.org/abs/2401.13649 — 实证大量真实 Web 任务依赖视觉信息，纯文本/DOM 代理存在系统性盲区，支撑本章 14.1 节混合多模态感知论证。

[23] Yadong Lu et al. / Microsoft (2024-08-01). *OmniParser for Pure Vision Based GUI Agent*. https://arxiv.org/abs/2408.00203 — 提出将 UI 截图解析为结构化可交互区域与语义表示的方法（开源实现：https://github.com/microsoft/OmniParser ），支撑结构化视觉 Grounding 路径。

[24] Jianwei Yang et al. / Microsoft (2023-10-17). *Set-of-Mark Prompting Unleashes Extraordinary Visual Grounding in GPT-4V*. https://arxiv.org/abs/2310.11441 — 提出在图像上叠加空间可指代标记（SoM）以显著增强多模态模型视觉定位能力（开源仓库：https://github.com/microsoft/SoM ）。
