# 第 14 章 生产案例二：Computer-Use、Browser 与企业级业务 Agent

刚在代码仓库里尝到甜头的团队，往往会信心十足地把同一套 Agent 架构直接搬进网页采购或售后客服系统——结果第一周就撞上两堵南墙：一边是 Browser Agent 打开外部供应商页面时，被藏在商品评论区的一段隐蔽指令拐跑，顺手把公司内网草稿粘贴进了第三方表单；另一边是退款 Agent 遇到支付网关超时重试，因为缺少审批拦截与幂等保护，对着同一笔 `$180` 订单连退了两次款。

走出 IDE 之后，现实世界不再有 `tsc` 和单元测试替你兜底，也没有 `git revert` 能撤回已经划出的真金白银或已经泄出的客户隐私。浏览器页面充满异步动态 DOM、弹窗劫持与不可信第三方内容，企业交易系统面对的是严苛的业务合规与不可逆资金副作用。先明确本章的工程边界：**§14.1（Browser 与 Computer-Use Agent）为架构与安全防御蓝图**（重点剖析视觉接地、DOM 快照陈旧性、人机交接与浏览器网络出口隔离，不单独附带真实浏览器驱动代码）；**§14.2–§14.3 及配套代码 `enterprise-agent-demo.ts` 则完整实现企业级交易型退款工作流的端到端闭环**——把策略引擎、原子检查点、强绑定一次性审批、跨实例幂等副作用日志与 AG-UI 流式协议装配到一起，并在 §14.4 给出渐进上线路线图。

---

## 14.1 第一战场：Computer-Use 与 Browser Agent 架构

相比读写本地代码文件，驱动浏览器与桌面操作系统面临两个天然难题：**环境观测噪声极高**（完整 HTML 动辄数万字符、屏幕像素充满与任务无关的视觉装饰），且**交互状态极易漂移**（异步加载、弹窗遮挡、列表重排、焦点丢失）。

### 两条感知与交互路径的正面对比

工程上，让 Agent 看懂并操作界面分化出两条核心技术路径，以及两者的混合形态：

1. **路径 A：结构化无障碍树 / DOM 快照**（代表方案：Microsoft `playwright-mcp` [1]）
   浏览器为了支持读屏软件，本身就维护着一棵语义清晰的**无障碍树（Accessibility Tree）**——它天然剔除了绝大多数装饰性样式和冗余 `<div>` 嵌套，只暴露交互元素的角色（如 `button`、`textbox`、`link`）、可访问名称、当前状态与节点引用（ref）。`playwright-mcp` 正是通过暴露结构化无障碍树快照驱动浏览器操作，无需在每一步发送高清像素截屏，也不依赖容易随分辨率或缩放漂移的屏幕坐标 [1]。但必须警惕**快照陈旧性（Snapshot Staleness）**：现代单页应用随时可能因异步请求、弹窗弹出或列表重排触发 DOM Reflow，导致上一轮快照里的元素 ref 失效甚至静默错位到另一个按钮；生产架构在执行高风险 `click` / `submit` 前必须重新抓取快照并核验元素角色与文本语义，且凡涉及下单、支付或不可逆提交，一律先暂停交由人类确认后再执行（架构推断）。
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
- **BrowseComp**（Wei et al., OpenAI, 2025）[3] 专门检验浏览型 Agent 在开放互联网中检索“难以定位、但易于核验”的**简短事实性答案**的能力（由标准答案自动评分）[3]。需要区分的是：高分背后的“持续追踪线索、多源交叉验证、识别误导页面并在死胡同主动换向”属于实现检索韧性的有效**求解策略**，而非基准分数本身直接证明的中间过程（架构推断）。

> **失效边界：什么时候不该用 Browser / Computer-Use Agent？**
> 如果目标系统已经提供稳定、有权限管控的官方 REST/GraphQL API 或 MCP 接口，永远优先走 API/MCP，而不是让模型模拟鼠标去点前端按钮。UI 是为人类视觉演进的，前端一次不起眼的改版就能让界面自动化集体失灵；Computer-Use 应当留给**确实没有 API 的遗留系统**或**开放异构网页搜寻**场景。

### 浏览器安全红线：每打开一个网页都在逼近「致命三要素」

很多工程师没有意识到，Browser Agent 是最容易触发灾难级数据外泄的形态。Simon Willison（2025）提出了著名的**「致命三要素（The Lethal Trifecta）」**模型 [4]：一旦同一个 Agent 会话同时具备三项条件——①访问私有数据、②暴露于不可信外部内容、③拥有外部通信出口——藏在外部网页里的间接 Prompt 注入就能静默劫持 Agent 目标（对应 OWASP *Top 10 for Agentic Applications for 2026* 的 **ASI01：Agent Goal Hijack** [5]），把私有数据偷偷发往攻击者服务器。

AgentDojo（Debenedetti et al., 2024）通过 97 个真实工具交互任务与数百项安全攻防用例证实，仅靠在系统提示词里写安全警告根本挡不住自适应的间接 Prompt 注入 [6]。而由 **Google、Google DeepMind 与 ETH Zürich** 研究团队联合提出的 **CaMeL**（Debenedetti, Carlini, Tramèr 等，2025，`arXiv:2503.18813v2`）给出了结构性破局思路：在架构层把控制流与不可信数据流解耦，用确定性的能力策略（Capability Policy）而非自然语言嘱咐来约束外发行为；在 AgentDojo 上实现了 **77% 的可证明安全任务完成率**（对比无防御基线的 **84%**），证明强隔离不必以可用性归零为代价 [7]。

对照致命三要素，就能立刻明白为什么**严禁把员工日常主浏览器的登录 Profile 交给 Browser Agent**——员工浏览器里同时装着企业邮箱/内网后台的登录态（私有数据）、任意打开的外部网页（不可信内容），以及提交表单和发消息的能力（外部出口），三要素当场集齐。

生产级 Browser Agent 必须守住四条硬红线：
1. **独立临时沙箱浏览器**：每个任务拉起无登录态或最小作用域 Cookie 的独立容器 / Firecracker MicroVM [8] 浏览器实例，任务结束立即销毁。
2. **沙箱出口代理（Egress Proxy）与网络白名单隔离**：在沙箱网络层强制所有出站流量经过受控 Egress Proxy，阻断对云元数据地址（如 `169.254.169.254`）、内网私网段及未授权外部域名的访问。**这一层绝不能仅靠工具层污点钩子替代**：工具层 Hook 只能拦住模型显式调用的外发工具，却拦不住浏览器引擎在渲染恶意页面或执行页面脚本时自主发起的 `<img>` / CSS / `fetch` / 表单跳转 / DNS 预取等**浏览器侧网络与渲染外发通道**（架构推断）。
3. **认证、人机校验与不可逆确认强制交人**：凡涉及账号密码登录、二次验证（2FA）、人机验证码（CAPTCHA）、最终下单/表单提交或资金支付确认，一律暂停会话并将控制权移交人类在可见界面亲自完成，严禁把明文凭证塞进上下文或尝试绕过校验。
4. **控制面单调污点阻断**：在 Harness 策略引擎中对外部网页内容打上 `untrusted_external` 溯源标签，即便触发上下文压缩也通过摘要元数据保留污点记录，实施结构性外发阻断。

这正是 `code-examples/src/security/policy-engine.ts` 中的真实防线（与企业业务 Agent 共享同一套控制面策略引擎）：

```ts
// 摘自 code-examples/src/security/policy-engine.ts (lines 125-188)
    preToolUse({ sessionId, toolCall, messages, phase }): PreToolDecision {
      const consumeGrant = phase !== "precheck";

      // 1. Explicit environment denylist always wins (cannot be overridden)
      if (denied.has(toolCall.name)) {
        return {
          action: "deny",
          reason: `Tool "${toolCall.name}" is explicitly denied by environment policy.`,
        };
      }

      // 2. Fail-Closed on unregistered tools
      const def = defMap.get(toolCall.name);
      if (!def) {
        return {
          action: "deny",
          reason: `Tool "${toolCall.name}" is not registered in policy toolDefinitions (fail-closed).`,
        };
      }

      const grantKey = `${sessionId}::${toolCall.id}`;
      const grant = remainingGrants.get(grantKey);
      const argsHash = fingerprintToolInvocation(toolCall.name, toolCall.arguments);
      const grantMatches =
        grant !== undefined &&
        grant.toolName === toolCall.name &&
        grant.argsHash === argsHash;

      // 3. Structural Lethal Trifecta barrier runs BEFORE generic approval bypass
      if (def.sideEffect === "external_network") {
        const exposure = detectLethalTrifectaExposure(messages, privateReaders);
        if (exposure.hasPrivateData && exposure.hasUntrustedContent) {
          if (grantMatches && grant.allowTaintedOutbound) {
            if (consumeGrant) remainingGrants.delete(grantKey);
            return { action: "allow" };
          }
          return {
            action: "deny",
            reason:
              `Lethal Trifecta guard blocked "${toolCall.name}": session contains both private data ` +
              `and untrusted external content; outbound communication is prohibited without isolation.`,
          };
        }
      }

      // 4. Irreversible or unclassified tools default to human approval (fail-closed)
      const needsApproval =
        requireApproval.has(toolCall.name) ||
        def.sideEffect === "irreversible" ||
        def.sideEffect === undefined;

      if (needsApproval) {
        if (grantMatches) {
          if (consumeGrant) remainingGrants.delete(grantKey); // Single-use atomic consumption at execution
          return { action: "allow" };
        }
        return {
          action: "ask_human",
          reason: `Tool "${toolCall.name}" requires explicit human approval bound to its exact arguments.`,
        };
      }

      return { action: "allow" };
    },
```

注意这段策略钩子的四层确定性约束：① 硬拒名单（`deniedTools`）优先级最高且不可被任何审批覆盖；② 未注册工具 Fail-Closed 拒绝；③ 致命三要素外发阻断排在普通审批放行之前，且 `detectLethalTrifectaExposure` 同时检查实时消息与压缩摘要里的 `compactedToolNames` / `taintedPrivateData`，防止上下文压缩“洗白”污点（除非审批凭证显式携带 `allowTaintedOutbound: true`）；④ 所有 `irreversible` 或未声明 `sideEffect` 的工具默认进入 `ask_human`，且必须凭借绑定了 `sessionId + callId + toolName + sha256(规范化参数)` 的一次性 `ApprovalGrant`（仅在执行阶段 `phase !== "precheck"` 原子消费，避免多工具批次预检误消耗）才可放行。

---

## 14.2 第二战场：企业级交易型与合规业务 Agent

如果说 Browser Agent 的头号敌人是“外部网页投毒”，那么企业内部交易型 Agent（售后退款、机票改签、理赔核赔、供应链调单）的头号敌人则是**策略一致性失守**与**不可逆副作用重复执行**。

### `pass^k` 与双控协作：为什么“跑通一次 Demo”毫无意义

Shunyu Yao 等人（2024）在 **τ-bench** 中构建了**模拟用户（User Simulator）与受真实业务规则约束的零售/航空仿真业务环境**之间的多轮交互评测——例如特定品类拆封后不可退、改签差价计算、必须先核验用户身份与订单状态才能调用写接口——并提出了极其刺痛工程现实的指标 **`pass^k`**（同一任务独立运行 $k$ 次且次次完全合规成功的概率）[9]。

它的数学含义非常残酷：在聊天问答里，人们习惯看 `pass@k`（试 $k$ 次只要有一次蒙对就算行）；但在企业交易里，客户不会允许你“十次退款里九次合规、一次违规多退两千块”。哪怕单次成功率达到看似体面的水平，连续运行多次后 `pass^k` 仍会按幂次衰减，把偶发失误放大成不可承受的合规事故 [9]。

Victor Barres 等人（2025）进一步在 **τ²-Bench** 中把评测推进到**双控环境（Dual-Control Environment）**：现实业务中往往不是 Agent 单方面调数据库，而是 Agent 与用户共同持有环境控制权（例如网络排障时，Agent 查后台工单状态，用户按指引在自己手机上切换设置）[10]。这要求 Agent 既要死守后台操作政策，又要在多轮人机协同中准确同步彼此的状态变化 [10]。

Anthropic 在 *Building effective AI agents*（2024）[11] 与 *Demystifying evals for AI agents*（2026）[12] 中反复强调同一条架构铁律：**把确定性的业务合规与权限检查留在代码里，不要指望用自然语言提示词“劝说”概率模型永不违规。** 模型负责理解客户诉求、归纳上下文与起草动作意图；至于“这笔 `$180` 退款要不要人工审批”“重复提交时能不能扣两次款”，必须由 Harness 与控制面的确定性代码铁面无私地裁决。

---

## 14.3 端到端代码实战拆解：`enterprise-agent-demo.ts` 全书支柱总装

我们通过 `code-examples/src/examples/enterprise-agent-demo.ts` 看一次完整的生产级总装。需要提前说明其运行边界：该演示在单个离线 CLI 脚本中采用确定性 `ScriptedModelProvider` 与内存模拟支付回调，但真实走完了**原子磁盘检查点落盘 → 新实例从磁盘重载 → 密码学绑定一次性审批 → 经由 `runAgentLoop` 与 `createPolicyHook` 恢复执行 → 第三个独立实例跨进程幂等重放**的全链路，将全书五根支柱严丝合缝地拧成一条退款流水线：

1. **Fail-Closed 最小权限策略与绑定审批（第 9 章）**：`createPolicyHook` 放行只读工具 `lookup_order`，遇到 `sideEffect: "irreversible"` 的 `issue_refund` 确定性拦截并触发 `interrupted_for_approval`；恢复阶段必须由人工审阅参数后签发绑定 `sessionId + callId + toolName + sha256(规范化参数)` 的单次 `ApprovalGrant`，并重新经过 `runAgentLoop` + `createPolicyHook` + `EventBus` 核验放行，绝不绕开策略层直调工具。
2. **真实事件捕获与原子检查点跨进程恢复（第 8 章）**：Phase 1 从 `EventBus` 的真实 `tool_call_blocked` 事件动态捕获 `pendingToolCall`（零硬编码参数），通过 `FileCheckpointStore`（临时文件 + `fsync` + 原子 `rename`）落盘；Phase 2 创建全新的 `storeB` / `eventStoreB` 实例模拟新进程从磁盘重载恢复。
3. **业务操作 ID 幂等与跨实例去重（第 8 章）**：`executeIdempotentEffect` 使用**不可变业务请求 ID** `refund-req:REQ-9042` 作为幂等键（绝不把可被篡改的金额拼进键名），在执行前按**会话粒度（`sessionId`）**串行加锁并重读磁盘最新检查点（检查点文件以小写 `hex` 编码命名），确保即便是第三个新实例 `storeC` 验证 `completedEffects[refundKey]` 已落盘并以“一旦触发即抛错”的守卫回调模拟崩溃重试，依然保持 `refundExecutions === 1`。
4. **追加式事件溯源审计（第 8 章）**：`JsonlEventStore` 跨实例延续单调递增序号，顺序持久化 Phase 1 与 Phase 2 全部 17 条原始 `AgentEvent`。
5. **AG-UI 1.0 实时审批与拒审分离（第 12 章）**：`createAgUiTranslator`（底层调用 `translateToAgUiEvents`）与 `encodeSseFrame` 遵循 **AG-UI 1.0 协议** [13]，在会话启动时先发基线 `STATE_SNAPSHOT`，将 `requiresApproval: true`（写 `/pendingApproval` 含结构化原始参数）与硬策略拒绝（追加 `/blockedToolCalls/-`）严格分道，杜绝被硬拒绝的违规调用误渲染成审批卡片，并在 Phase 1 暂停时于 `RUN_FINISHED` 中发出标准 `outcome: { type: "interrupt", interrupts: [...] }`。

先看 `issue_refund` 工具如何按不可变业务请求 ID 做幂等封装（`code-examples/src/examples/enterprise-agent-demo.ts`, lines 63-89）：

```ts
// 摘自 code-examples/src/examples/enterprise-agent-demo.ts (lines 63-89)
      const issueRefundTool: RegisteredTool = {
        definition: {
          name: "issue_refund",
          description: "Issue an irreversible payment refund for a specific refund request ID.",
          parameters: {
            type: "object",
            properties: {
              requestId: { type: "string", description: "Business refund ticket/request ID" },
              orderId: { type: "string", description: "Order identifier" },
              amountUsd: { type: "number", description: "Refund amount in USD" },
            },
            required: ["requestId", "orderId", "amountUsd"],
          },
          sideEffect: "irreversible",
        },
        async execute(args) {
          // Key by immutable business request ID—NOT by mutable amount—so amount tampering cannot create a second refund.
          const key = `refund-req:${String(args.requestId)}`;
          const execOut = await executeIdempotentEffect(store, fallbackCp, key, async () => {
            refundExecutions++;
            return {
              output: `Refunded $${args.amountUsd} for ${args.orderId} (req=${args.requestId}, tx=TX-8821)`,
            };
          });
          return execOut.result;
        },
      };
```

Phase 1 订阅 `EventBus`，一边把所有原始事件追加写入 JSONL 审计库并通过有状态的 `createAgUiTranslator("run-phase-1")` 翻译为 AG-UI 1.0 SSE 帧，一边直接从真实的 `tool_call_blocked` 事件捕获待审批调用（`code-examples/src/examples/enterprise-agent-demo.ts`, lines 112-122）：

```ts
// 摘自 code-examples/src/examples/enterprise-agent-demo.ts (lines 112-122)
    const busA = new EventBus();
    const translatePhase1 = createAgUiTranslator("run-phase-1");
    busA.subscribe(async (ev) => {
      await eventStoreA.append(ev);
      if (ev.type === "tool_call_blocked" && ev.requiresApproval) {
        capturedBlockedCall = ev.toolCall;
      }
      for (const ag of translatePhase1(ev)) {
        agUiFrames.push(encodeSseFrame(ag));
      }
    });
```

接下来看 Phase 1 原子落盘检查点，以及 Phase 2 模拟**全新进程实例（`storeB` / `eventStoreB`）**从磁盘重载检查点并签发强绑定一次性 `ApprovalGrant`（`code-examples/src/examples/enterprise-agent-demo.ts`, lines 161-200）：

```ts
// 摘自 code-examples/src/examples/enterprise-agent-demo.ts (lines 161-200)
    if (!capturedBlockedCall) {
      throw new Error("Expected Phase 1 to emit a tool_call_blocked approval event.");
    }

    // Persist paused checkpoint derived strictly from the real blocked event (no hardcoding).
    // Strip the trailing unexecuted assistant tool-call turn so Phase 2 replays cleanly upon approval.
    const historyBeforeBlockedTurn = run1.messages.slice(0, -1);
    await storeA.save({
      ...initialCp,
      status: "waiting_human_approval",
      messages: historyBeforeBlockedTurn,
      pendingToolCall: capturedBlockedCall,
      pendingReason: run1.errorMessage,
      updatedAt: new Date().toISOString(),
    });

    // ================= PHASE 2 (Simulated Fresh Process Instance B) =================
    const storeB = new FileCheckpointStore(stateDir);
    const eventStoreB = new JsonlEventStore(stateDir);
    const loaded = await storeB.load(sessionId);
    if (!loaded?.pendingToolCall) throw new Error("Reloaded checkpoint missing pendingToolCall");

    // Human inspects structured toolName + arguments and mints a single-use bound ApprovalGrant
    const grant = createApprovalGrant({
      sessionId,
      callId: loaded.pendingToolCall.id,
      toolName: loaded.pendingToolCall.name,
      arguments: loaded.pendingToolCall.arguments,
      approvedBy: "finance-reviewer@example.com",
    });

    const toolsB = buildTools(storeB, loaded);
    const busB = new EventBus();
    const translatePhase2 = createAgUiTranslator("run-phase-2");
    busB.subscribe(async (ev) => {
      await eventStoreB.append(ev);
      for (const ag of translatePhase2(ev)) {
        agUiFrames.push(encodeSseFrame(ag));
      }
    });
```

随后把带有 `approvalGrants: [grant]` 的策略钩子注入恢复后的 `runAgentLoop`——被批准的 `issue_refund` 真实穿过 `createPolicyHook` 核验（原子消费单次凭证）、真实执行并通过 `busB` 记入审计与 AG-UI 流；紧接着代码先断言 `run2.stopReason === "completed"`，再构造第三个全新实例 `storeC` 从磁盘重载，确认 `completedEffects[refundKey]` 已真实落盘，并用一个**一旦执行即抛错的重放守卫回调**调用 `executeIdempotentEffect` 验证 `replayCheck.replayed === true`，全部通过后才原子更新检查点状态为 `status: "completed"` 并清空 `pendingToolCall`（`code-examples/src/examples/enterprise-agent-demo.ts`, lines 223-271）：

```ts
// 摘自 code-examples/src/examples/enterprise-agent-demo.ts (lines 223-271)
    const run2 = await runAgentLoop(loaded.messages, {
      sessionId,
      model: "enterprise-sim-v1",
      systemPrompt: "Verify order records before initiating any refund.",
      provider: phase2Provider,
      tools: toolsB,
      eventBus: busB,
      hooks: createPolicyHook({
        toolDefinitions: toolsB.map((t) => t.definition),
        approvalGrants: [grant],
      }),
    });

    if (run2.stopReason !== "completed") {
      throw new Error(`Expected Phase 2 to complete cleanly, got: ${run2.stopReason}`);
    }

    // Verify from a fresh store instance (`storeC`) that the refund outcome is persisted on disk
    // and that a crash-retry idempotent replay NEVER invokes a live payment callback.
    const storeC = new FileCheckpointStore(stateDir);
    const reloadedAfterRun2 = await storeC.load(sessionId);
    const refundKey = `refund-req:${String(loaded.pendingToolCall.arguments.requestId)}`;
    if (!reloadedAfterRun2?.completedEffects[refundKey]) {
      throw new Error(`Expected cached idempotency record "${refundKey}" on disk after Phase 2.`);
    }
    const replayCheck = await executeIdempotentEffect(
      storeC,
      reloadedAfterRun2,
      refundKey,
      async () => {
        throw new Error("Replay fault: live refund callback MUST NOT run when cached on disk.");
      }
    );
    if (!replayCheck.replayed) {
      throw new Error("Expected crash-retry replayCheck.replayed === true.");
    }

    // Finalize checkpoint state cleanly only after Phase 2 and persistence verification succeed
    const finalCp: SessionCheckpoint = {
      ...replayCheck.checkpoint,
      status: "completed",
      messages: run2.messages,
      pendingToolCall: undefined,
      pendingReason: undefined,
      updatedAt: new Date().toISOString(),
    };
    await storeC.save(finalCp);

    const allStoredEvents = await eventStoreB.readAll(sessionId);
```

支撑上述可靠性的底层实现同样简洁透明。其一是 `code-examples/src/runtime/durable-runner.ts`：其中 `FileCheckpointStore.pathFor`（lines 33-37）使用带 `v2.` 前缀的小写 `hex` 编码生成检查点文件名（杜绝大小写不敏感文件系统上的碰撞风险，并在 `load` 中提供经 `sessionId` 严格校验的旧 `base64url` 升级回读兼容），`save`（lines 45-60）采用临时文件写入 + `handle.sync()` 刷盘 + `rename()` 原子替换，`load`（lines 63-81）仅在 `ENOENT` 时返回 `null`、遇到损坏 JSON 直接抛错 Fail-Closed；而 `executeIdempotentEffect`（lines 91-129）按**会话粒度（`sessionId`）**串行化并发检查点更新，先从磁盘重读最新检查点再决定执行或重放：

```ts
// 摘自 code-examples/src/runtime/durable-runner.ts (lines 91-129)
export async function executeIdempotentEffect(
  store: FileCheckpointStore,
  fallbackCheckpoint: SessionCheckpoint,
  idempotencyKey: string,
  effectFn: () => Promise<ToolResult>
): Promise<{
  readonly result: ToolResult;
  readonly replayed: boolean;
  readonly checkpoint: SessionCheckpoint;
}> {
  const lockKey = fallbackCheckpoint.sessionId;
  const prev = inflightLocks.get(lockKey) ?? Promise.resolve();

  const run = prev.then(async () => {
    const latest = (await store.load(fallbackCheckpoint.sessionId)) ?? fallbackCheckpoint;
    const cached = latest.completedEffects[idempotencyKey];
    if (cached) {
      return { result: cached, replayed: true, checkpoint: latest };
    }

    const freshResult = await effectFn();
    const updated: SessionCheckpoint = {
      ...latest,
      completedEffects: {
        ...latest.completedEffects,
        [idempotencyKey]: freshResult,
      },
      updatedAt: new Date().toISOString(),
    };
    await store.save(updated);
    return { result: freshResult, replayed: false, checkpoint: updated };
  });

  inflightLocks.set(
    lockKey,
    run.catch(() => undefined)
  );
  return run;
}
```

其二是 `code-examples/src/protocols/ag-ui-stream.ts` 的事件适配逻辑：`run_started` 自动补发基线 `STATE_SNAPSHOT`（让前端 JSON Patch 有锚点可依），`tool_call_completed` 拆分为 `TOOL_CALL_END` + `TOOL_CALL_RESULT`（附 `messageId`），`tool_call_blocked` 严格区分人工审批与硬策略拒绝（lines 122-160），并且有状态的 `createAgUiTranslator`（lines 219-232）会记住触发审批的 `toolCallId`，让 Phase 1 暂停时的 `RUN_FINISHED`（lines 161-177）发出符合 AG-UI 1.0 规范的 `outcome: { type: "interrupt", interrupts: [...] }`（异常失败则发出 `RUN_ERROR`）：

```ts
// 摘自 code-examples/src/protocols/ag-ui-stream.ts (lines 122-160)
    case "tool_call_blocked":
      if (event.requiresApproval) {
        return [
          {
            type: "STATE_DELTA",
            timestamp: event.timestamp,
            delta: [
              {
                op: "replace",
                path: "/pendingApproval",
                value: {
                  toolCallId: event.toolCall.id,
                  toolName: event.toolCall.name,
                  arguments: event.toolCall.arguments,
                  reason: event.reason,
                },
              },
            ],
          },
        ];
      }
      // Hard denials MUST NOT populate /pendingApproval; append to /blockedToolCalls instead.
      return [
        {
          type: "STATE_DELTA",
          timestamp: event.timestamp,
          delta: [
            {
              op: "add",
              path: "/blockedToolCalls/-",
              value: {
                toolCallId: event.toolCall.id,
                toolName: event.toolCall.name,
                reason: event.reason,
              },
            },
          ],
        },
      ];
```

整个两阶段中断、磁盘重载、强绑定审批恢复与跨实例幂等验证的交互流转如下所示：

```mermaid
sequenceDiagram
    participant U as 客户 / 发起方
    participant L as Agent Harness Loop
    participant P as Policy Hook (策略引擎)
    participant D as Checkpoint & JSONL Store
    participant UI as 前端审批台 (AG-UI SSE)
    participant PAY as 支付接口 (幂等保护)

    U->>L: 申请退单 ORD-9042 (工单 REQ-9042, $180)
    L->>P: preToolUse(lookup_order)
    P-->>L: allow (read_only)
    L->>UI: TOOL_CALL_START / TOOL_CALL_END / TOOL_CALL_RESULT
    L->>P: preToolUse(issue_refund)
    P-->>L: ask_human (irreversible)
    L->>UI: STATE_DELTA (/pendingApproval 含结构化参数) + RUN_FINISHED (outcome: interrupt)
    L->>D: 原子落盘 Checkpoint (waiting_human_approval + 真实 blocked call)
    Note over L,D: 进程 A 退出释放算力，由模拟新进程 B 从磁盘重载
    UI->>D: 人工审核参数 -> 签发绑定一次性 ApprovalGrant
    D->>L: 注入 ApprovalGrant 恢复 runAgentLoop (Phase 2)
    L->>P: preToolUse(issue_refund) 校验 sessionId + callId + sha256(args)
    P-->>L: allow (原子消费单次凭证)
    L->>PAY: executeIdempotentEffect(refund-req:REQ-9042)
    PAY-->>D: 执行退款 TX-8821 并原子写入 completedEffects
    L->>UI: TOOL_CALL_START / TOOL_CALL_END / TOOL_CALL_RESULT + RUN_FINISHED (outcome: success)
    Note over D,PAY: 断言 run2 completed -> 新实例 C 校验磁盘记录并用抛错守卫重放 (refundExecutions = 1)
    D->>D: 验证通过后原子更新 Checkpoint status = completed 并清空 pendingToolCall
```

在 `code-examples/` 目录下执行 `npm run demo:enterprise`，拿到实测输出：

```json
{
  "firstStopReason": "interrupted_for_approval",
  "secondStopReason": "completed",
  "refundExecutions": 1,
  "storedEvents": 17,
  "agUiFrames": 17,
  "finalCheckpointStatus": "completed"
}
```

逐项拆解这组实测数字背后的精确因果：
- **`firstStopReason: "interrupted_for_approval"`、`secondStopReason: "completed"` 与 `finalCheckpointStatus: "completed"`**：Phase 1 先完成只读查单，再精准卡死在不可逆退款前并从真实事件捕获待审批调用原子落盘；Phase 2 由新实例 `storeB` 从磁盘重载，凭借绑定的单次 `ApprovalGrant` 完整穿过 `runAgentLoop` + `createPolicyHook` 执行退款并输出带流水号 `TX-8821` 的最终答复；代码显式断言 `run2.stopReason === "completed"` 且通过 `storeC` 持久化与重放核验后，才将最终检查点原子更新为 `completed` 并清空 `pendingToolCall`。
- **`refundExecutions: 1`**：Phase 2 首次执行 `issue_refund` 时以不可变业务请求 ID `refund-req:REQ-9042` 落盘 `completedEffects`；随后第三个独立实例 `storeC` 从磁盘重载，先断言 `completedEffects[refundKey]` 已落盘，再以**一旦调用即抛错的重放守卫回调**执行 `executeIdempotentEffect` 并断言 `replayCheck.replayed === true`，严格保证零二次扣款（在真实生产环境中，下游支付网关也须消费同一业务幂等键以封闭本地写盘前的双写崩溃窗口，详见第 8 章）。
- **`storedEvents: 17` 与 `agUiFrames: 17`**：
  - **Phase 1 共 9 条审计事件 → 9 帧 AG-UI 1.0 SSE**：`run_started`（展开为 `RUN_STARTED` + `STATE_SNAPSHOT` 共 2 帧）、`step_started`×2（2 帧）、`model_responded`×2（仅内部记账审计，0 帧）、`tool_call_started`（`TOOL_CALL_START` 1 帧）、`tool_call_completed`（展开为 `TOOL_CALL_END` + `TOOL_CALL_RESULT` 共 2 帧）、`tool_call_blocked`（`/pendingApproval` `STATE_DELTA` 1 帧）、`run_finished`（`RUN_FINISHED` 1 帧，由 `createAgUiTranslator` 附带 AG-UI 1.0 `outcome: { type: "interrupt", interrupts: [...] }`）；
  - **Phase 2 共 8 条审计事件 → 8 帧 AG-UI 1.0 SSE**：`run_started`（2 帧：`RUN_STARTED` + `STATE_SNAPSHOT`）、`step_started`×2（2 帧）、`model_responded`×2（0 帧）、`tool_call_started`（已批准的 `issue_refund`，1 帧）、`tool_call_completed`（2 帧：`TOOL_CALL_END` + `TOOL_CALL_RESULT`）、`run_finished`（1 帧，`outcome: { type: "success" }`）。两阶段合计仍精确保持 `storedEvents: 17`、`agUiFrames: 17` 与 `finalCheckpointStatus: "completed"`。

在真实高并发企业环境里，可以把示例中的 `FileCheckpointStore` 无缝升级为成熟持久执行引擎：例如基于事件溯源与确定性重放的 **Temporal** [14]、基于单二进制引擎与 Virtual Objects 的 **Restate** [15]、直接依托现有 Postgres/SQLite 事务日志免独立集群的 **DBOS** [16]，或是内置状态图检查点与 `interrupt()` 原语的 **LangGraph** [17]。底层组件不同，但核心契约完全一致：**把易逝的进程内存状态，与持久化的事件日志和幂等副作用表彻底解耦。**

> **失效边界：什么时候不该上重型持久执行与审批状态机？**
> 持久检查点、事件溯源与 HITL 审批专为**长程异步任务**和**高风险外部副作用**而设。对于纯只读知识库问答、低延迟实时语音对话或本地一次性文案草稿，引入磁盘检查点落盘与跨进程状态恢复只会徒增延迟和运维负担，保持轻量的无状态单轮或短会话循环反而更干净。

---

## 14.4 生产上线渐进自主路线图（Progressive Autonomy Playbook）

即使架构图画得无懈可击，没有任何负责任的工程团队会把一个全新的交易型或浏览器 Agent 第一天就直接全自动放上生产核心链路。结合 OpenAI *A Practical Guide to Building Agents*（2025）中关于分层护栏与人机升级触发条件的实践 [18]，以及 Anthropic 的能力评测/回归评测方法论 [12]，工程经验总结出一套三阶段**渐进自主上线路线图（Progressive Autonomy Playbook）**：

```mermaid
stateDiagram-v2
    [*] --> S1: 上线只读影子流水线
    S1: 阶段 1：Shadow Mode (只读影子比对)
    S2: 阶段 2：Draft / Human-Gated (人机审批门禁)
    S3: 阶段 3：Policy-Scoped Autonomy (策略定界自主)

    S1 --> S2: 回归评测 pass^k 稳定达标 + 零高危策略违例
    S2 --> S3: 人工拒审/改写率持续收敛 + 补齐边界规则
    S3 --> S2: Kill Switch 一键降级 (模型变更 / 异常熔断)
    S2 --> S1: 发现严重误判或外部接口漂移
```

| 上线阶段 | 权限边界与运行方式 | 核心观测指标 | 晋级门禁与回退机制（工程经验） |
| :--- | :--- | :--- | :--- |
| **阶段 1：Shadow Mode（只读影子比对）** | 接入真实生产流量，仅允许调用只读工具；所有写动作被 `preToolUse` 截留记入影子日志，不触达外部系统 | 影子决策与资深人工历史处理的一致率、策略拦截触发频次、单会话成本 | 在真实流量抽样构建的回归评测集上连续稳定达标，且零致命三要素或越权尝试；异常时直接关闭影子开关，对线上零影响 |
| **阶段 2：Draft / Human-Gated（人工审批门禁）** | Agent 完成耗时的多源查单、政策核对与表单起草；每一笔外部写动作都走 `ask_human` + AG-UI 卡片，由人类一键确认并带幂等键执行 | 人工审批通过率、人工修改/驳回原因分布、端到端处理耗时 | 高频驳回原因转化为确定性策略规则或工具改进；任何工具出现漂移可立即退回阶段 1 |
| **阶段 3：Policy-Scoped Autonomy（策略定界自主）** | 仅对**低风险、可逆或严格限额内**的动作解除人工阻断；高额资金、权限变更、批量外发永久保留 HITL，并叠加频率熔断与预算上限 | 对线上抽样工单在隔离回放环境中定期执行离线 `pass^k` 回归测试，并在线监控真实交易成功率、策略违规率、异常退款/调用速率告警、OTel 追踪与成本账单 | 必须预埋按工具粒度的配置级 **Kill Switch**——一旦底层模型升级、促销规则突变或触发熔断阈值，秒级降级回阶段 2，无需发版 |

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

[3] Jason Wei et al. / OpenAI (2025-04-16). *BrowseComp: A Simple Yet Challenging Benchmark for Browsing Agents*. https://arxiv.org/abs/2504.12516 — 支撑浏览型 Agent 在开放网络中检索“难以定位、但易于核验”简短事实性答案的能力边界评估（官方介绍见 https://openai.com/index/browsecomp/ ）。

[4] Simon Willison (2025-06-16). *The lethal trifecta for AI agents: private data, untrusted content, and external communication*. https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/ — 提出私有数据、不可信内容与外部通信出口同时具备时引发静默数据外泄的「致命三要素」模型，支撑浏览器沙箱红线与 `policy-engine.ts` 污点阻断设计。

[5] OWASP GenAI Security Project (2026). *OWASP Top 10 for Agentic Applications for 2026*. https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/ — 定义 ASI01（Agent Goal Hijack）至 ASI10（Rogue Agents）十大自主 Agent 风险分类，支撑网页间接 Prompt 注入威胁定级。

[6] Edoardo Debenedetti et al. (2024-06-19). *AgentDojo: A Dynamic Environment to Evaluate Prompt Injection Attacks and Defenses for LLM Agents*. https://arxiv.org/abs/2406.13352 — 基于 97 个真实工具交互任务与数百项攻防用例的动态评测框架，实证纯提示词防御面对间接 Prompt 注入的脆弱性。

[7] Edoardo Debenedetti, Ilia Shumailov, Nicholas Carlini, Florian Tramèr et al. (Google, Google DeepMind, ETH Zürich; 2025, `arXiv:2503.18813v2`). *Defeating Prompt Injections by Design*. https://arxiv.org/abs/2503.18813 — 提出 CaMeL 架构，以控制流/数据流分离及能力策略防御间接 Prompt 注入，在 AgentDojo 上取得 77% 可证明安全完成率（对比无防御基线 84%）（开源实现：https://github.com/google-research/camel-prompt-injection ）。

[8] Alexandru Agache et al. / AWS (USENIX NSDI 2020). *Firecracker: Lightweight Virtualization for Serverless Applications*. https://www.usenix.org/conference/nsdi20/presentation/agache — 支撑将高风险浏览器任务隔离在独立内核 KVM MicroVM 中的硬件级沙箱方案。

[9] Shunyu Yao et al. (2024-06-17). *τ-bench: A Benchmark for Tool-Agent-User Interaction in Real-World Domains*. https://arxiv.org/abs/2406.12045 — 通过模拟用户与受策略约束的零售/航空仿真业务环境交互评测多轮工具调用一致性，并提出衡量连续多次成功概率的 `pass^k` 指标。

[10] Victor Barres et al. (2025-06-09). *τ²-Bench: Evaluating Conversational Agents in a Dual-Control Environment*. https://arxiv.org/abs/2506.07982 — 将策略一致性评测拓展至 Agent 与用户共享环境控制权的双控协作场景。

[11] Anthropic (2024-12). *Building effective AI agents*. https://www.anthropic.com/research/building-effective-agents — 区分确定性代码编排（Workflow）与模型自主循环（Agent），支撑将硬合规校验下沉至确定性代码的架构原则。

[12] Anthropic (2026). *Demystifying evals for AI agents*. https://www.anthropic.com/research/demystifying-evals-for-ai-agents — 支撑终态评测、确定性 Grader 与区分能力/回归评测及 `pass^k` 门禁的方法论。

[13] Agent-User Interaction (AG-UI) Protocol (CopilotKit). https://docs.ag-ui.com/introduction — 标准化 Agent → Client 单向事件流（SSE / WebSocket）与 HTTP 请求输入交互模型，提供 `STATE_SNAPSHOT`、`STATE_DELTA` 与工具调用状态事件，支撑 `ag-ui-stream.ts` 的审批与拒审分流推送实现。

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
