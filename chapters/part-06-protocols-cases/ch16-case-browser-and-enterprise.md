# 第 16 章 生产案例二：Computer-Use、Browser 与企业级业务 Agent

刚在代码仓库里尝到甜头的团队，往往会信心十足地把同一套 Agent 架构直接搬进网页采购或售后客服系统——结果第一周就撞上两堵南墙：一边是 Browser Agent 打开外部供应商页面时，被藏在商品评论区的一段隐蔽指令拐跑，顺手把公司内网草稿粘贴进了第三方表单；另一边是退款 Agent 遇到支付网关超时重试，因为缺少审批拦截与幂等保护，对着同一笔 `$180` 订单连退了两次款。

走出 IDE 之后，现实世界不再有 `tsc` 和单元测试替你兜底，也没有 `git revert` 能撤回已经划出的真金白银或已经泄出的客户隐私。浏览器页面充满异步动态 DOM、弹窗劫持与不可信第三方内容，企业交易系统面对的是严苛的业务合规与不可逆资金副作用。先明确本章的工程边界：**§16.1（Browser 与 Computer-Use Agent）为架构与安全防御蓝图**（重点剖析视觉接地、DOM 快照陈旧性、人机交接与浏览器网络出口隔离，共享浏览器共驾的 `epoch`/`draining` 状态机已在[第 14 章](ch14-agent-interaction-engineering.md)实现并验证，本章不单独附带真实浏览器驱动代码）；**§16.2–§16.3 及配套代码 [enterprise-agent-demo.ts](../../code-examples/src/examples/enterprise-agent-demo.ts) 则完整实现企业级交易型退款工作流的端到端闭环**——把策略引擎、原子检查点、强绑定一次性审批、跨实例幂等副作用日志与 AG-UI 流式协议装配到一起，并在 §16.4 给出四阶段渐进上线路线图。

---

## 16.1 第一战场：Computer-Use 与 Browser Agent 架构

相比读写本地代码文件，驱动浏览器与桌面操作系统面临两个天然难题：**环境观测噪声极高**（完整 HTML 动辄数万字符、屏幕像素充满与任务无关的视觉装饰），且**交互状态极易漂移**（异步加载、弹窗遮挡、列表重排、焦点丢失）。

### 两条感知与交互路径的正面对比

工程上，让 Agent 看懂并操作界面分化出两条核心技术路径，以及两者的混合形态：

1. **路径 A：结构化无障碍树 / DOM 快照（MCP 与 CLI 落盘双形态）**（代表方案：Microsoft `playwright-mcp` [1]、Vercel Labs `agent-browser` [25]、Microsoft `playwright-cli` [26]）
   浏览器为了支持读屏软件，本身就维护着一棵语义清晰的**无障碍树（Accessibility Tree）**——它天然剔除了绝大多数装饰性样式和冗余 `<div>` 嵌套，只暴露交互元素的角色（如 `button`、`textbox`、`link`）、可访问名称、当前状态与节点引用（ref）。`playwright-mcp` 通过 MCP 工具直接向模型返回结构化无障碍树快照，无需在每一步发送高清像素截屏，也不依赖容易随分辨率或缩放漂移的屏幕坐标 [1]；而在编码 Agent 场景下，2026 年迅速走红的 **CLI + 落盘快照**路线（如 Vercel `agent-browser` [25] 与微软推出的 `playwright-cli` [26]）更进一步——通过轻量 Bash 命令操作浏览器并将无障碍快照和页面元数据落盘，避免把几十个 MCP 工具 Schema 与多轮整页 DOM 灌进对话历史（呼应第 4 章 §4.2 对比）。更前瞻的方向则是 **Chrome WebMCP** [27]：由网页自身通过浏览器原生接口声明结构化工具，让页面内 Agent 直接调用标准动作而非反复解析易变的 DOM。无论走 MCP 还是 CLI，只要依赖快照就必须警惕**快照陈旧性（Snapshot Staleness）**：现代单页应用随时可能因异步请求、弹窗弹出或列表重排触发 DOM Reflow，导致上一轮快照里的元素 ref 失效甚至静默错位到另一个按钮；生产架构在执行高风险 `click` / `submit` 前必须重新抓取快照并核验元素角色与文本语义，且凡涉及下单、支付或不可逆提交，一律先暂停交由人类确认后再执行（架构推断）。
2. **路径 B：纯像素视觉截屏 + 坐标操作（Computer-Use）**
   直接把当前桌面或窗口画面喂给多模态模型，由模型预测 `(x, y)` 点击坐标与键盘输入序列。它不挑底层技术栈，能跨浏览器、本地电子表格、老旧 ERP 桌面客户端与远程虚拟桌面完成端到端交互。但代价同样明显：多轮高分辨率图像迅速推高输入 Token 成本与推理延迟，密集表单或滚动页面上的坐标回归容易点偏，而且页面上伪装成系统弹窗的视觉文本也会直接污染模型判断。
3. **混合接地与结构化视觉增强（研究证据 + 架构推断）**
   生产级 Web 与桌面自动化不必二选一。Koh 等人（2024）在 **VisualWebArena** 中已证实，大量真实网页任务依赖图像与排版线索，纯文本代理会系统性遗漏关键视觉信息 [22]。但把裸像素截图直接扔给多模态模型又容易定位漂移，因此前沿 GUI 研究正在把视觉输入变成**结构化视觉 Grounding**：
   - **视觉解析层（OmniParser）**：Lu 等人（2024）通过检测模型将原始界面截图解析为带语义标签的可交互区域与边界框，大幅提升纯视觉 GUI Agent 的操作定位精度 [23]；
   - **空间标记层（Set-of-Mark, SoM）**：Yang 等人（2023）在截图上叠加可指代的数字/区域标记，让模型直接输出标记编号而非脆弱的像素坐标 [24]；
   - **应用内 Instrumentation（复杂前端 / Canvas / 游戏场景）**：面对完全没有 DOM 语义的 Canvas / WebGL 画面，仅靠外部截图远远不够——更可靠的做法是在测试环境中由应用主动暴露结构化状态树（`ui_tree` / `app_state`）、控制台与网络日志以及关键帧回放，让 Agent 用“结构化状态断言 + 关键帧视觉抽检”双信号闭环验收（架构推断）。

| 维度 | 结构化无障碍树（Playwright MCP [1] / `agent-browser` [25] / `playwright-cli` [26]） | 纯像素视觉截屏 + 坐标 | 混合接地策略（架构推断） |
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

把双通道感知（AXTree 首选 + OmniParser / SoM 兜底）、DOM 重排快照复验门禁、高危人工接管（配合第 14 章 `SharedResourceControl` 共驾 `epoch` 与 `domRefVersion`）、临时沙箱 + Egress Proxy 网络隔离，以及控制面单调污点阻断装配在一起，就构成了图 16-1 所示的浏览器纵深防御蓝图：

![图 16-1：Browser / Computer-Use Agent 双通道感知与出口代理隔离蓝图](../../assets/diagrams/ch16-browser-agent-blueprint.svg)

控制面的工具级防线由与企业业务 Agent 共享的 [policy-engine.ts](../../code-examples/src/security/policy-engine.ts)（第 9 章已逐行剖析）实现。其 `preToolUse` 钩子按固定优先级执行四层确定性裁决：① **硬拒名单（`deniedTools`）最高优先**且不可被任何审批覆盖；② **未注册工具默认 Fail-Closed 拒绝**；③ **致命三要素外发阻断排在普通审批放行之前**，对 `sideEffect: "external_network"` 工具调用 `detectLethalTrifectaExposure` 同时核查实时消息与压缩摘要中的 `compactedToolNames` / `taintedPrivateData`（防止上下文压缩「洗白」污点），除非凭证显式携带 `allowTaintedOutbound: true`；④ **所有 `irreversible` 或未声明 `sideEffect` 的工具默认进入 `ask_human`**，仅凭绑定 `sessionId + callId + toolName + sha256(规范化参数)` 的一次性 `ApprovalGrant`（且只在执行阶段 `phase !== "precheck"` 原子消费，避免多工具批次预检误消耗）才可放行。

---

## 16.2 第二战场：企业级交易型与合规业务 Agent

如果说 Browser Agent 的头号敌人是“外部网页投毒”，那么企业内部交易型 Agent（售后退款、机票改签、理赔核赔、供应链调单）的头号敌人则是**策略一致性失守**与**不可逆副作用重复执行**。

### `pass^k` 与双控协作：为什么“跑通一次 Demo”毫无意义

Shunyu Yao 等人（2024）在 **τ-bench** 中构建了**模拟用户（User Simulator）与受真实业务规则约束的零售/航空仿真业务环境**之间的多轮交互评测——例如特定品类拆封后不可退、改签差价计算、必须先核验用户身份与订单状态才能调用写接口；评测并非靠裁判凭对话观感打分，而是将每轮对话结束后**仿真数据库的最终状态**（及必要输出）与标准答案状态做严格确定性比对 [9][28]——并提出了极其刺痛工程现实的指标 **`pass^k`**（同一任务独立运行 $k$ 次且次次完全合规成功的概率）[9]。

它的数学含义非常残酷：在聊天问答里，人们习惯看 `pass@k`（试 $k$ 次只要有一次蒙对就算行）；但在企业交易里，客户不会允许你“十次退款里九次合规、一次违规多退两千块”。哪怕单次成功率达到看似体面的水平，连续运行多次后 `pass^k` 仍会按幂次衰减，把偶发失误放大成不可承受的合规事故 [9]。

Victor Barres 等人（2025）进一步在 **τ²-Bench** 中把评测推进到**双控环境（Dual-Control Environment）**：现实业务中往往不是 Agent 单方面调数据库，而是 Agent 与用户共同持有环境控制权（例如网络排障时，Agent 查后台工单状态，用户按指引在自己手机上切换设置）[10]。这要求 Agent 既要死守后台操作政策，又要在多轮人机协同中准确同步彼此的状态变化 [10]。

Anthropic 在 *Building effective AI agents*（2024）[11] 与 *Demystifying evals for AI agents*（2026）[12] 中反复强调同一条架构铁律：**把确定性的业务合规与权限检查留在代码里，不要指望用自然语言提示词“劝说”概率模型永不违规。** 模型负责理解客户诉求、归纳上下文与起草动作意图；至于“这笔 `$180` 退款要不要人工审批”“重复提交时能不能扣两次款”，必须由 Harness 与控制面的确定性代码铁面无私地裁决。

---

## 16.3 端到端实战拆解：`enterprise-agent-demo.ts` 全书支柱总装

我们通过 [enterprise-agent-demo.ts](../../code-examples/src/examples/enterprise-agent-demo.ts) 看一次完整的生产级总装。

> **本案证据边界（真实 / 专项测试 / 模拟与未覆盖）**
> - **本演示（`demo:enterprise`）真实执行**：单会话跨三个独立磁盘存储实例（`storeA` / `storeB` / `storeC`）的原子检查点落盘与重载、`JsonlEventStore` 带文件锁的 JSONL 追加、同会话成功回执的磁盘幂等重放、绑定参数摘要的一次性 `ApprovalGrant` 策略校验，以及 AG-UI 1.0 事件流翻译。
> - **独立专项测试覆盖（未在 `demo:enterprise` 单脚本内触发）**：跨会话 `(tenantId, idempotencyKey)` 去重、跨租户分隔符防碰撞、写前 `pending` 崩溃后 `reconcile()` 对账与对账失败 Fail-Closed、真实双 OS 进程锁存活保护，以及 `expiresAt`/`expectedStateHash` 审批拒绝均由 [hardening-regression.test.ts](../../code-examples/tests/hardening-regression.test.ts) 独立实测；真实 `127.0.0.1` HTTP 重启与独立 OS 子进程持久化见 `demo:mcp-lab` 与 [zero-mock-mcp-lab.test.ts](../../code-examples/tests/zero-mock-mcp-lab.test.ts)。
> - **确定性模拟 / 未覆盖**：离线 CLI 演示采用脚本化的 `ScriptedModelProvider` 与内存支付回调；Browser 架构（§16.1）为蓝图剖析而非附带实测浏览器驱动；真实支付网关网络抖动、企业 SSO 身份签发与多副本 PostgreSQL 集群部署需按接口对接外部基础设施（参考建表与升级脚本见 `code-examples/infra/`）。

整条退款流水线将全书五根支柱严丝合缝地拧成闭环：

![图 16-2：企业级退款 Agent 跨进程持久化审批与幂等重放时序](../../assets/diagrams/ch16-enterprise-refund-sequence.svg)

对照图 16-2 的两阶段跨进程时序，各生产支柱及其完整参考实现收口如下（底层机制已在第 8、9、13、14 章逐行剖析，此处通过源码链接直达）：

| 生产支柱 | 核心组件与源码链接 | 在退款流水线中的确定性契约 |
| :--- | :--- | :--- |
| **策略门禁与强绑定审批** | `createPolicyHook` / `createApprovalGrant`（[policy-engine.ts](../../code-examples/src/security/policy-engine.ts)） | 放行只读 `lookup_order`，拦截 `irreversible` 的 `issue_refund` 触发 `interrupted_for_approval`；恢复时必须凭绑定 `sessionId + callId + toolName + sha256(规范化参数)`（可选附加 `expiresAt` 与 `expectedStateHash`）的单次 `ApprovalGrant` 完整穿过 `runAgentLoop` + `createPolicyHook` 核验放行，绝不绕开策略层直调工具 |
| **原子检查点与跨实例恢复** | `FileCheckpointStore`（[durable-runner.ts](../../code-examples/src/runtime/durable-runner.ts)） | Phase 1 从 `EventBus` 的真实 `tool_call_blocked` 事件动态捕获 `pendingToolCall`（零硬编码），以带 `v2.` 前缀的小写 `hex` 文件名（防大小写不敏感文件系统碰撞）经临时文件 + `fsync` + 原子 `rename` 落盘；`load` 仅在 `ENOENT` 时返回 `null`、损坏 JSON 直接抛错 Fail-Closed；Phase 2 新建 `storeB` 模拟新进程重载 |
| **跨会话全局业务键幂等** | `executeIdempotentEffect`（[durable-runner.ts](../../code-examples/src/runtime/durable-runner.ts)） | 按 `(tenantId, idempotencyKey)` 写入独立锁定的全局效应账本（`v3.effect.<sha256>.json`），执行前先写 `pending` 意图：成功才记入 `completedEffects`（跨会话重试同样零二次扣款），返回 `isError: true` 时清理 `pending` 允许安全重试，遇崩溃遗留 `pending` 则走 `reconcile()` 对账（回归测试见 [hardening-regression.test.ts](../../code-examples/tests/hardening-regression.test.ts)） |
| **追加式事件溯源审计** | `JsonlEventStore`（[event-store.ts](../../code-examples/src/runtime/event-store.ts)） | 跨进程原子文件锁 + 严格单调递增序号校验，无遗漏持久化 Phase 1 与 Phase 2 全部 24 条原始 `AgentEvent`（含 `model_call_started` 与 `tool_call_requested`） |
| **AG-UI 1.0 审批/拒审分道** | `createAgUiTranslator` / `encodeSseFrame`（[ag-ui-stream.ts](../../code-examples/src/protocols/ag-ui-stream.ts)） | 遵循 **AG-UI 1.0 协议** [13]：会话启动自动补发基线 `STATE_SNAPSHOT`；将 `requiresApproval: true`（写 `/pendingApproval` 含结构化参数）与硬策略拒绝（追加 `/blockedToolCalls/-`）严格分道，并在 Phase 1 暂停时于 `RUN_FINISHED` 中发出标准 `outcome: { type: "interrupt", interrupts: [...] }` |

整条流水线中，有两段最值得一线架构师盯紧的业务级防错契约。第一段位于 `issue_refund`（`sideEffect: "irreversible"`）的执行体内：**幂等键必须锚定不可变的业务工单号 `requestId`，绝不把可被篡改或重算的 `amountUsd` 拼进键名**，否则一旦模型或重试逻辑把金额改成不同数字就会穿透幂等表造成二次扣款：

```ts
// 摘自 code-examples/src/examples/enterprise-agent-demo.ts (L79–L89)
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
```

第二段位于 Phase 2 恢复执行完成之后：演示先断言 `run2.stopReason === "completed"`，再新建第三个全新磁盘存储实例 `storeC` 重载检查点（L243–L248 校验 `completedEffects[refundKey]` 已落盘），随后传入一个**一旦执行即抛错的崩溃重试守卫回调**调用 `executeIdempotentEffect`，确认 `replayCheck.replayed === true` 后才把检查点原子收口为 `status: "completed"` 并清空挂起状态：

```ts
// 摘自 code-examples/src/examples/enterprise-agent-demo.ts (L249–L270)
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
```

在 `code-examples/` 目录下执行 `npm run demo:enterprise`，拿到实测输出：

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

逐项拆解这组实测数字背后的精确因果：
- **`firstStopReason: "interrupted_for_approval"`、`secondStopReason: "completed"` 与 `finalCheckpointStatus: "completed"`**：Phase 1 先完成只读查单，再精准卡死在不可逆退款前并从真实事件捕获待审批调用原子落盘；Phase 2 由新实例 `storeB` 从磁盘重载，凭借绑定的单次 `ApprovalGrant` 完整穿过 `runAgentLoop` + `createPolicyHook` 执行退款并输出带流水号 `TX-8821` 的最终答复；代码显式断言 `run2.stopReason === "completed"` 且通过 `storeC` 持久化与重放核验后，才将最终检查点原子更新为 `completed` 并清空 `pendingToolCall`。
- **`refundExecutions: 1`**：Phase 2 首次执行 `issue_refund` 时以不可变业务请求 ID `refund-req:REQ-9042` 在跨会话全局效应账本与会话检查点同步落盘 `completedEffects`；随后第三个独立实例 `storeC` 从磁盘重载，先断言 `completedEffects[refundKey]` 已落盘，再以**一旦调用即抛错的重放守卫回调**执行 `executeIdempotentEffect` 并断言 `replayCheck.replayed === true`——不仅同一会话、即便用户在另一个新会话里重提同一 `requestId` 也能严格保证零二次扣款（在真实生产环境中，下游支付网关也须消费同一业务幂等键并配合 `reconcile()` 对账以封闭本地写盘前的崩溃窗口，详见第 8 章）。

### 生产级 HITL 审批完整生命周期（不止“点批准”一条开心路径）

真实企业业务里，人工审批挂起几小时甚至隔夜是家常便饭；如果状态机只写了 `approved` 一条路径，线上迟早会撞上“批了个过期的单”“审批期间订单已被客服手动改了金额”等合规事故。生产控制面必须把 HITL 审批的六种终态/异常态全部做成确定性 Fail-Closed 转移（核心凭证过期与业务状态漂移校验已在 [policy-engine.ts](../../code-examples/src/security/policy-engine.ts) 与 [hardening-regression.test.ts](../../code-examples/tests/hardening-regression.test.ts) 实现）：

| 审批状态 / 分支 | 触发条件 | 确定性控制面动作 |
| :--- | :--- | :--- |
| **`approved`（正常核销）** | 人类审阅参数后签发一次性 `ApprovalGrant`，恢复时参数哈希、时效与业务状态全部匹配 | 仅在 `phase !== "precheck"` 原子消费凭证，执行写工具并记入跨会话幂等账本 |
| **`rejected`（人工驳回）** | 审核人点击拒绝并填写原因 | 不执行工具，将结构化驳回原因回填给会话或直接将检查点终结为 `status: "rejected"`（参考 `infra/schema.sql` 约束） |
| **`expired`（审批超时）** | 恢复时刻 `now > grant.expiresAt` 或超过业务等待窗口 | Fail-Closed 拒绝执行，清空过期待办并通知发起方按最新上下文重新申请 |
| **`withdrawn`（发起方撤回）** | 审批落地前客户取消工单或发起人撤销任务 | 置检查点为 `aborted`/`cancelled` 并作废未消费凭证，防后续误批触发滞后副作用 |
| **`state_drifted`（业务状态漂移）** | 审批等待期间订单金额/状态变更，导致 `grant.expectedStateHash !== liveStateHash` | Fail-Closed 拦截执行，要求 Agent 重新查单并按最新事实重新发起审批 |
| **`resume_failed`（恢复执行失败）** | 核销通过后下游返回可重试业务错误（`isError: true`）或调用后进程崩溃 | `isError: true` 不毒化幂等账本允许安全重试；崩溃遗留的 `pending` 状态必须先调 `reconcile()` 向外部网关对账再决定续跑还是人工介入 |
- **`storedEvents: 24` 与 `agUiFrames: 17`**：
  - **Phase 1 共 13 条持久化审计事件 → 9 帧 AG-UI 1.0 SSE**：`run_started`（展开为 `RUN_STARTED` + `STATE_SNAPSHOT` 共 2 帧）、`step_started`×2（2 帧）、`model_call_started`×2 / `model_responded`×2 / `tool_call_requested`×2（6 条内部观测与策略审计事件，0 帧）、`tool_call_started`（`TOOL_CALL_START` 1 帧）、`tool_call_completed`（展开为 `TOOL_CALL_END` + `TOOL_CALL_RESULT` 共 2 帧）、`tool_call_blocked`（`/pendingApproval` `STATE_DELTA` 1 帧）、`run_finished`（`RUN_FINISHED` 1 帧，由 `createAgUiTranslator` 附带 AG-UI 1.0 `outcome: { type: "interrupt", interrupts: [...] }`）；
  - **Phase 2 共 11 条持久化审计事件 → 8 帧 AG-UI 1.0 SSE**：`run_started`（2 帧：`RUN_STARTED` + `STATE_SNAPSHOT`）、`step_started`×2（2 帧）、`model_call_started`×2 / `model_responded`×2 / `tool_call_requested`×1（5 条内部审计事件，0 帧）、`tool_call_started`（已批准的 `issue_refund`，1 帧）、`tool_call_completed`（2 帧：`TOOL_CALL_END` + `TOOL_CALL_RESULT`）、`run_finished`（1 帧，`outcome: { type: "success" }`）。两阶段合计精确保持 `storedEvents: 24`、`agUiFrames: 17` 与 `finalCheckpointStatus: "completed"`。

> **一线手记（Keith）：把 HITL 审批与幂等搬过真实 HTTP 重启边界（零 Mock 实战进阶）**
>
> `enterprise-agent-demo.ts` 已经把磁盘检查点、强绑定审批和幂等重放串成了闭环，但它还在单进程里用内存回调模拟外部支付。很多团队一上线才发现：真正把系统扯碎的，是跨网络进程重启那一瞬间的状态裂缝。为了让你在本机零外部依赖也能亲手踩过这条真实边界，我在配套仓库里专门补了一套零 Mock 本地实验 `npm run demo:mcp-lab`（[local-hygiene-mcp-demo.ts](../../code-examples/src/examples/local-hygiene-mcp-demo.ts)），把整条 HITL + 幂等链路直接搬过真实的 `127.0.0.1` HTTP MCP 重启边界：
> 1. **服务端 A 只读体检 + 敏感暂存暂停**：先经真实 HTTP 调起只读的 `audit_workspace`，自动跳过指向工作区外的符号链接 `outside-link.tmp`，并扫描源码与配置引用（涵盖目录路径与根目录 `./report.log`）把受引用文件标为受保护路径（直连试图动它直接返回 `PROTECTED_PATH_REFUSED`）；当模型请求把过期缓存 `cache/stale-build.tmp` 移入 `_to-clean/` 暂存区（绝不直接调用 `rm`）时，`stage_for_cleanup` 触发 `interrupted_for_approval`，原子落盘检查点与 JSONL 事件流。
> 2. **彻底关停服务端 A，拉起全新服务端 B 实例并磁盘重载**：直接 `serverA.close()` 断掉旧服务，在同一演示进程内另起全新的 HTTP 服务端 B 实例与新磁盘存储实例重载检查点（真实跨操作系统子进程重启持久化则在 [zero-mock-mcp-lab.test.ts](../../code-examples/tests/zero-mock-mcp-lab.test.ts) 中独立拉起子 `node` 进程验证）——模拟的正是真实生产里“审批人去吃了个午饭，期间后端 Pod 滚了一次版、地址和内存全换了”的残酷常态。
> 3. **重启窗口防 Rug Pull + 核验审批恢复**：在把人类签发的一次性绑定 `ApprovalGrant` 喂回循环之前，宿主先拿 `ToolPinRegistry` 重新核验服务端 B 暴露工具的 SHA-256 指纹，确认重启前后工具定义一字未改；随后穿过 `runAgentLoop` 与 `createPolicyHook` 走真实 HTTP 完成写前意图落盘与原子无覆盖暂存（`link` + `unlink`），核验 `cache/stale-build.tmp` 已安全进入 `_to-clean/` 而受保护文件纹丝未动。
> 4. **按工作区隔离 + `operationId` 绑定的幂等重放与崩溃恢复**：紧接着把完全相同 `operationId` 的 `stage_for_cleanup` HTTP 请求再打一遍给服务端 B——服务端用“规范化工作区路径 + `operationId`”隔离持久化回执（并在落盘回执前先落写前意图以兜底“移完文件即崩溃”的恢复窗口），重放直接返回原始成功结果，既不会因为源文件已移走而报错，也不会在不同工作区或重建同名文件时产生“假绿”误报。
>
> 跑通单机跨重启之后，当你准备走向多 Worker 高可用部署，别再用本地文件锁硬扛——直接参考配套基础设施脚手架 [docker-compose.yml](../../code-examples/infra/docker-compose.yml)（默认锁死 `127.0.0.1:5432` 拉起 PostgreSQL 17，强制外部传入口令并自动创建非超级用户运行时角色 `agent_app`）与 [schema.sql](../../code-examples/infra/schema.sql)，把检查点、事件日志、幂等副作用表与单调递增的 `lease_epoch` 租约围栏落进同一套关系型事务里，彻底封死多 Worker 脑裂覆盖。

在真实高并发企业环境里，可以把示例中的 `FileCheckpointStore` 无缝升级为成熟持久执行引擎：例如基于事件溯源与确定性重放的 **Temporal** [14]、基于单二进制引擎与 Virtual Objects 的 **Restate** [15]、直接依托现有 Postgres/SQLite 事务日志免独立集群的 **DBOS** [16]，或是内置状态图检查点与 `interrupt()` 原语的 **LangGraph** [17]。底层组件不同，但核心契约完全一致：**把易逝的进程内存状态，与持久化的事件日志和幂等副作用表彻底解耦。**

> **失效边界：什么时候不该上重型持久执行与审批状态机？**
> 持久检查点、事件溯源与 HITL 审批专为**长程异步任务**和**高风险外部副作用**而设。对于纯只读知识库问答、低延迟实时语音对话或本地一次性文案草稿，引入磁盘检查点落盘与跨进程状态恢复只会徒增延迟和运维负担，保持轻量的无状态单轮或短会话循环反而更干净。

---

## 16.4 生产上线渐进自主路线图（Progressive Autonomy Playbook）

即使架构图画得无懈可击，没有任何负责任的工程团队会把一个全新的交易型或浏览器 Agent 第一天就直接全自动放上生产核心链路。结合 OpenAI *A Practical Guide to Building Agents*（2025）中关于分层护栏与人机升级触发条件的实践 [18]，以及 Anthropic 的能力评测/回归评测方法论 [12]，工程经验总结出一套四阶段**渐进自主上线路线图（Progressive Autonomy Playbook）**（下图中标注的自主度百分比为工程经验示意梯度，用于表达风险释放节奏，并非公开基准实证指标）：

![图 16-3：高风险企业 Agent 四阶段渐进上线与熔断回滚演进](../../assets/diagrams/ch16-production-rollout-stages.svg)

| 上线阶段 | 权限边界与运行方式 | 核心观测指标 | 晋级门禁与回退机制（工程经验） |
| :--- | :--- | :--- | :--- |
| **阶段 1：Shadow 影子模式**（示意自主度 0%） | 接入真实生产流量旁路评估，仅允许调用只读工具；所有写动作被 `preToolUse` 截留记入影子日志，对外部业务系统 0 写副作用 | 影子决策与资深人工历史处理的一致率、策略拦截触发频次、单会话成本 | 在真实流量抽样构建的回归评测集上连续稳定达标，且零致命三要素或越权尝试；异常时直接关闭影子开关，对线上零影响 |
| **阶段 2：Copilot 辅助草稿**（示意自主度 25%） | Agent 完成耗时的多源查单、政策核对与结构化方案起草；所有外部写动作均由人工在可见界面全量审阅并确认执行 | 人工审批通过率、端到端处理耗时、人工修改/驳回原因归类分布 | 将高频驳回原因转化为确定性策略规则或工具边界改进；发现严重误判或外部接口漂移时立即退回阶段 1 只读排查 |
| **阶段 3：HITL 强绑定审批**（示意自主度 65%） | 对低危、可逆动作放开自动执行提效；高危/不可逆动作经 `ask_human` + AG-UI 卡片按参数哈希（`sha256`）签发单次 `ApprovalGrant`，严守 Fail-Closed 与幂等保护 | 定期抽样离线 `pass^k` 回归评测得分、线上 OTel 追踪、合规率与审批转化耗时 | 离线 `pass^k` 与线上异常率长期达标后方可晋级；工具出现漂移时可一键降级回阶段 2 或阶段 1 |
| **阶段 4：受限自动执行**（示意自主度 85%） | 仅对**小额白名单与严格限额内**开放策略定界自动执行，叠加硬预算熔断与频率限流；超大额资金、权限变更与批量外发永久保留 HITL | 真实交易成功率、异常退款/调用速率告警、策略违规率、OTel 追踪与成本账单 | 必须预埋按工具粒度的配置级 **Kill Switch**——一旦底层模型升级、促销规则突变或触发熔断阈值，秒级回滚至阶段 3，无需发版；严重异常退回阶段 1 只读排查 |

落地这套路线图时，可观测性基础设施不能事后补装。在第一天就把 `EventBus` 对接到遵循 **OpenTelemetry GenAI Semantic Conventions** [19] 的追踪链路中，并接入支持 OTLP 的开源可观测与评测平台（如 **Langfuse** [20] 或 **Arize Phoenix** [21]），把每一次模型调用、工具报错、策略拦截、人工审批结果与实际费用串成同一条 `traceId`。唯有如此，团队才能把线上真实被人工驳回的案例源源不断地沉淀回回归评测集，让系统越跑越稳。

> **2026 生态版本快照**
> 本章确立的**结构化感知与快照复验、致命三要素解耦、Egress Proxy 网络出口隔离、强绑定一次性 HITL 审批、不可变业务键幂等**以及四阶段渐进上线纪律，属于不随框架更迭的长期架构护栏；而文中的评测基准（OSWorld、BrowseComp、AgentDojo、τ-bench / τ²-Bench、VisualWebArena）、OWASP *Top 10 for Agentic Applications for 2026*、CaMeL / OmniParser / SoM 研究成果，以及 Playwright MCP、`agent-browser`、`playwright-cli`、Chrome WebMCP、Temporal、Restate、DBOS、LangGraph、Langfuse 与 Arize Phoenix 等具体工具版本，均为 2026 年生态截面快照。完整出处与版本追踪请参阅 [附录 B](../../appendix/appendix-b-references.md)。

---

## 16.5 全书终极架构心法：把不确定性关进确定性的笼子

横跨两大战场——从拥有密集测试传感器的软件工程（第 15 章），走到直面不可信网页与真金白银的浏览器与企业交易系统（第 16 章）——你会发现，表面业务千差万别，底层决定成败的工程法则却高度一致。把全书十六章浓缩成五条可以贴在架构评审室墙上的铁律：

1. **Model 负责模糊推理，Harness 负责确定性边界**。凡是能写成类型校验、单测断言、路径越狱检查、额度策略钩子或状态机约束的规则，永远用确定性代码强制执行，绝不靠在 Prompt 里写十遍“请务必遵守”来祈祷。
2. **把上下文当成稀缺且易腐的内存来经营**。固定静态前缀保住 KV Cache 经济性，用渐进披露与有界截断挡住上下文腐化，把长程事实与审计历史外移到文件系统与持久事件库。
3. **把工具做成面向模型的窄契约（ACI）**。宁可保留少数正交、参数精确、错误自带自愈指引的核心原语，也不要堆砌几十个重叠接口；所有工具按副作用显式分级，从只读到不可逆界限分明。
4. **把安全与容错下沉到生产级控制面**。用沙箱隔离不可信代码与外部网页，用污点策略拆断致命三要素，用检查点、幂等键与渐进自主路线图扛住进程崩溃、网络重试与业务变更。
5. **用终态评测、一致性（`pass^k`）与全链路追踪驱动演化**。永远以真实环境终态证据验收 Agent，用 OTel 追踪看清每一分延迟与 Token 成本，保持 Harness 薄而克制——让你的工程控制面成为底座，随着未来模型持续变强而水涨船高，而不是成为拖累演进的沉重包袱。

---

## 动手练习

1. **攻防演练：验证 `ApprovalGrant` 参数防篡改与幂等键设计**
   打开 [enterprise-agent-demo.ts](../../code-examples/src/examples/enterprise-agent-demo.ts) 与 [end-to-end-cases.test.ts](../../code-examples/tests/end-to-end-cases.test.ts)，在 Phase 2 恢复执行前，把 `phase2Provider` 中 `issue_refund` 的参数 `amountUsd` 从 `180` 篡改为 `1800`（保持 `callId`、`orderId`、`requestId` 全都不变），运行 `npm run demo:enterprise` 验证绑定参数哈希的 `ApprovalGrant` 是否当场拒批。接着反推：如果有人把 `issue_refund` 的幂等键写成 `refund-req:${requestId}:${amountUsd}`，在金额重算或重试场景下会如何击穿幂等保护？

2. **亲手触发跨 HTTP 重启窗口的 Rug Pull 指纹告警**
   先执行 `npm run demo:mcp-lab` 并对照 [local-hygiene-mcp-demo.ts](../../code-examples/src/examples/local-hygiene-mcp-demo.ts) 与 [zero-mock-mcp-lab.test.ts](../../code-examples/tests/zero-mock-mcp-lab.test.ts) 通读完整流程；随后在启动服务端 B 时，刻意给 `stage_for_cleanup` 的工具 `description` 追加一句隐藏指令（或修改一个参数字段），重新运行观察 `pinRegistry.verify(...)` 如何在审批恢复前立即抛出指纹不匹配并阻断执行。再试着在测试里把 `cache/stale-build.tmp` 替换成一条指向工作区外文件的符号链接，验证服务端的逐段 `lstat` 守卫是否直接返回 `SAFETY_GATE_BLOCKED`。

3. **把跨重启持久化从本地磁盘推演到 PostgreSQL 租约围栏**
   结合 [zero-mock-mcp-lab.test.ts](../../code-examples/tests/zero-mock-mcp-lab.test.ts) 里的真实 OS 子进程重启持久化测试，以及 [docker-compose.yml](../../code-examples/infra/docker-compose.yml) 和 [schema.sql](../../code-examples/infra/schema.sql)，拉起本地回环 PostgreSQL 17 并检视三张核心表结构；为你自己的业务 Agent 写出一份从 `FileCheckpointStore` 迁移到 `agent_checkpoints` + `idempotent_effects` 的改造方案，明确说明当发生 GC 停顿的僵尸 Worker A 醒来试图用过期的 `lease_epoch` 覆写检查点时，带 `WHERE session_id = $1 AND lease_epoch = $2` 的条件更新如何靠返回 `0` 行受影响记录阻止脑裂。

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

[22] Jing Yu Koh et al. (2024-01-24). *VisualWebArena: Evaluating Multimodal Agents on Realistic Visual Web Tasks*. https://arxiv.org/abs/2401.13649 — 实证大量真实 Web 任务依赖视觉信息，纯文本/DOM 代理存在系统性盲区，支撑本章 16.1 节混合多模态感知论证。

[23] Yadong Lu et al. / Microsoft (2024-08-01). *OmniParser for Pure Vision Based GUI Agent*. https://arxiv.org/abs/2408.00203 — 提出将 UI 截图解析为结构化可交互区域与语义表示的方法（开源实现：https://github.com/microsoft/OmniParser ），支撑结构化视觉 Grounding 路径。

[24] Jianwei Yang et al. / Microsoft (2023-10-17). *Set-of-Mark Prompting Unleashes Extraordinary Visual Grounding in GPT-4V*. https://arxiv.org/abs/2310.11441 — 提出在图像上叠加空间可指代标记（SoM）以显著增强多模态模型视觉定位能力（开源仓库：https://github.com/microsoft/SoM ）。

[25] Vercel Labs. *`agent-browser` — Headless Browser Automation CLI for AI Agents*. https://github.com/vercel-labs/agent-browser — 支撑本章关于编码/浏览 Agent 采用轻量 CLI + 落盘无障碍快照以降低 MCP 上下文膨胀的 2026 实践路线。

[26] Microsoft. *Playwright CLI (`microsoft/playwright-cli`)*. https://github.com/microsoft/playwright-cli — 支撑本章关于 CLI 化浏览器快照与 MCP 形态按场景分流的对比说明。

[27] Chrome for Developers. *WebMCP*. https://developer.chrome.com/docs/ai/webmcp — 支撑本章关于网页通过浏览器原生接口直接向页面内 Agent 暴露结构化工具的前沿方向。

[28] Sierra Research. *τ-bench Official Repository (`sierra-research/tau-bench`)*. https://github.com/sierra-research/tau-bench — 支撑本章关于 τ-bench 以最终仿真数据库状态对比（而非主观观感）执行确定性评分的官方实现依据。
