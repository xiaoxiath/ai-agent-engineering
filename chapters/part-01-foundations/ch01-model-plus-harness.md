# 第 1 章 从模型竞赛到 Harness 工程

周二凌晨两点，两支工程团队用**完全相同的模型权重**上线了各自的仓库级 Bug 修复助手。A 团队套了一层流行的多 Agent 编排框架，精心雕琢了七个角色提示词——「架构师」「开发者」「审查官」「测试专家」——还在流程图里手写了十几条状态跳转边。测试跑起来后，模型频繁幻觉不存在的文件路径，在报错的 Shell 命令上原地打转，七个角色互相发了几万 Token 的「礼貌评审意见」，却从头到尾没把一条真实单元测试跑绿。

B 团队把重型框架整块删掉，只留了一个不到三百行的执行循环。他们把工作区工具接口收窄到最小集合，在仓库根目录放了一份机器可读的规范文件，并规定模型每次改完代码必须接收编译器和单元测试的原始输出。一周内，B 团队的助手开始稳定产出可直接合并的 Pull Request。

同样的模型，天壤之别的工程结果。这背后藏着 2026 年 AI Agent 工程最核心的一次范式转移：决定生产可用性的，早已不只是模型排行榜上的那几分差距，而是包裹在模型外面的那套确定性执行系统。

用一句话概括全书的中心命题：

> **生产级智能体 = Model（概率推理内核） + Harness（单会话执行框架） + Control Plane（多会话生产控制面）。**

---

## 1.1 为什么「Prompt + 重框架」路线在生产中失灵

在 2024 到 2025 年的大部分时间里，行业里流行着一种直觉：只要把提示词写得足够像人类专家，再套一个支持链式调用、角色扮演和状态图的重型框架，就能「拼装」出生产级 Agent。真实上线之后，这条路线在两处撞上了硬墙。

第一堵墙是**把系统控制问题当成了文案问题**。许多团队在系统提示词里塞进上千字的行为守则——「修改前先思考」「绝不幻觉文件名」「务必验证测试」——却没有在运行时真正校验模型的动作。长程任务的实证数据已经拆穿了这种幻想：SWE-Bench Pro 在跨 41 个活跃维护仓库、1,865 道人工校验的长程软件工程难题上揭示，即便前沿模型在传统短程基准上接近饱和，面对企业级多文件任务时解决率仍显著下滑 [1]；Chroma Research 对 18 个主流前沿模型的实证评测（*Context Rot*）也表明，输入长度不断增长时，即便远未触及标称上下文窗口上限，模型的检索与推理准确率依然呈现非均匀退化 [2]。靠一厢情愿的提示词祈祷模型「永远记住规则」，在多步执行里注定失灵。

第二堵墙是**重型框架掩盖了真正的调试界面**。当你在模型和业务逻辑之间叠了四五层 `Chain`、`AgentExecutor`、`MemoryManager` 和隐式提示词模板后，发往模型 API 的究竟是什么字节流，连作者自己都说不清。一旦 Agent 在第 9 步跑偏，工程师排查的不再是上下文与工具反馈，而是框架源码里的黑盒回调。Anthropic 在 *Building effective AI agents* 中直言不讳地指出：生产中最成功的实现往往没有依赖复杂框架，而是直接调用底层模型 API，从最简单、可组合的基础模式起步 [3]。

2026 年，行业共识迅速转向 **Harness Engineering（驾驭框架工程）**。OpenAI 在总结 Codex 的 Agent-First 实践时提出，工程师的核心工作已经从「自己逐行写代码」转向「构建让 Agent 可靠工作的约束、反馈回路、仓库可读文档与自动化验证环境」 [4]。Birgitta Böckeler 在 Martin Fowler 的技术专栏中进一步用控制论（Cybernetics）为 Harness 给出精准定义：Harness 是围绕概率模型建立的控制系统，由**前馈约束（Guides）**与**反馈回路（Sensors）**两翼构成 [5]：

- **Guides（前馈约束）**：在模型出手前收窄搜索空间，降低犯错概率。例如极简且无歧义的工具参数契约、仓库根目录的 `AGENTS.md` 工程规范 [6]、明确的类型边界与权限白名单。
- **Sensors（反馈回路）**：在模型出手后把客观环境信号无失真地喂回上下文，逼迫它自我纠偏。例如单元测试报错、静态类型诊断、确定性策略拒绝原因以及端到端校验结果。

可以记住一个直观的心智模型：**大语言模型是一台马力惊人、但没有方向盘、没有仪表盘也没有刹车的发动机；Harness 则是围绕它打造的底盘、传动轴、传感器与防抱死系统。** 早在 2024 年，SWE-agent 论文提出 Agent-Computer Interface（ACI）时就已证明，单纯针对模型优化窄工具接口与反馈格式，就能大幅改变软件工程任务的解决率 [7]。只换更大排量的发动机却不修底盘，车只会以更快的速度冲出护栏。

---

## 1.2 Workflow 与 Agent 的硬边界：什么时候「不要」用 Agent

拿到一个新需求时，工程师最常犯的错误不是「不会写 Agent」，而是**在不该用 Agent 的地方强行上了 Agent**。

Anthropic [3] 与 OpenAI [8] 的工程指南都划出了同一条清晰分界线：**Workflow（工作流）**与 **Agent（智能体）**的本质差异，在于**谁掌握程序的控制流**。

- **Workflow（确定性代码主导）**：执行路径由工程师提前写死在代码里（固定管线、条件路由、并行分片再汇总）。LLM 只作为局部算子被调用，负责分类、抽取、改写等语义子任务。它的运行步数、成本上界和延迟分布完全可预测。
- **Agent（概率模型主导）**：代码只提供一个循环外壳与工具箱，具体下一步调哪个工具、读哪份文件、是否继续探索、何时结束任务，全部由模型根据上一轮环境观测动态决定。它的价值在于应对分支空间无法提前枚举的开放问题。

把原本能用确定性 Workflow 解决的业务塞进自主 Agent，会立刻付出三重代价：

1. **延迟与 Token 成本成倍放大**：自主探索意味着多轮上下文重放，而复杂多 Agent 协作的放大效应更为惊人。Anthropic 披露其多 Agent 研究系统在内部评测中虽然大幅超越单 Agent 基线，但 Token 消耗约为常规聊天的 **15×** [9]。
2. **多轮一致性呈指数衰减**：τ-bench 在零售、航空等强业务规则场景下提出 `pass^k` 指标，专门衡量连续 `k` 次执行全部合规成功的概率 [10]。只要单步存在非零失误率，把原本确定性的分支交给概率模型自由发挥，连续稳定交付的可靠性就会急剧恶化。
3. **排障与审计复杂度飙升**：确定性流水线出错时看堆栈就能定位；自由循环的 Agent 每次跑出来的轨迹都可能不同，缺少完整事件记录与评测体系就根本无从回归。

> **工程经验**：凡是能画成一张有限状态机或确定性流程图解决的问题，就不要交给 Agent 自由发挥。只有当中间状态不可预知、必须依据外部环境反馈反复试错才能收敛时，才值得为「自主控制流」付费。

下表给出生产选型的硬边界，明确指出每种模式的适用区与**失效边界**：

| 任务特征与典型场景 | 推荐架构 | 核心工程理由 | 失效边界（何时不该用） |
|---|---|---|---|
| 规则完备、输入结构稳定（如账单对账、定时 SQL 报表、固定格式 ETL） | **纯确定性代码**（零 LLM） | 毫秒级延迟、零 Token 成本、100% 可复现 | 面对非结构化自然语言或模糊语义意图时无法表达规则 |
| 流程步骤固定，仅个别节点需理解语义（如工单分类→路由→摘要、文档结构化抽取） | **Workflow**（代码控制流 + 局部 LLM 算子） | 步数与费用封顶，每个节点可独立评测与缓存 | 遇到需要多轮反向追问、动态探索未知信息源的任务时，硬编码分支会爆炸 |
| 目标明确但路径开放，需看环境反馈迭代（如跨多文件定位修复 Bug、开放式深度调研） | **单 Agent**（Model + 薄 Harness） | 共享同一段完整上下文，无跨角色信息损耗，能根据真实报错自我修正 | 超长任务塞爆上下文或需要隔离并行只读检索时，单线程会变慢且发生上下文退化 |
| 需独立并行检索多个无耦合子领域，且主线只需汇总结论（如跨库代码调研、多源情报比对） | **受控 Multi-Agent**（主编排 + 只读隔离 Subagent） | 隔离噪声上下文，并行压缩高价值摘要回主线 [9] | 严禁让多个无共享状态的 Agent 并行写入同一份代码或共享状态——Cognition 指出这会引发隐式架构分歧与上下文断裂 [11] |
| 强合规、不可逆外部写操作（如大额退款、生产库变更、外发正式邮件） | **确定性状态机** 或 **Agent 提议 + 策略门禁 + 人工审批（HITL）** | 绝不把不可逆副作用的最终放行权交给概率推理 | 试图仅靠系统提示词约束「高风险前请谨慎确认」而省略硬拦截，属于严重安全缺陷 |

---

## 1.3 三层解耦视角：Model、Harness 与 Control Plane

看清「什么时候用 Agent」之后，下一个架构问题是：**边界画在哪里？**

很多原型代码之所以无法进入生产，是因为它们把三件完全不同生命周期的事情揉成了一团：模型 HTTP 请求、工具循环、审批数据库和前端 SSE 推送全写在一个文件里。一旦要换模型、加离线单测、或者把命令行工具改造成后台异步服务，整套代码就得推倒重来。

生产级 Agent 系统应当按职责严格切分为三层：

```mermaid
flowchart TD
    subgraph CP["Control Plane（多会话生产控制面）"]
        SCHED["多会话调度与 Worktree 隔离"]
        ES["事件溯源存储与崩溃恢复"]
        UI["流式交互网关（ACP / AG-UI / CLI）"]
        OBS["可观测性与成本账本（OTel）"]
    end

    subgraph HARNESS["Harness（单会话确定性执行框架）"]
        LOOP["最小执行循环（Model -> Tool -> Observation）"]
        CTX["上下文与 KV Cache 管理"]
        HOOKS["Lifecycle Hooks（策略 / 审批 / 截断）"]
        TOOLS["工具契约与沙箱执行（Guides + Sensors）"]
    end

    subgraph MODEL["Model（概率推理内核）"]
        LLM["ModelProvider 抽象（前沿云端 / 本地模型 / ScriptedMock）"]
    end

    CP -->|"下发任务 / AbortSignal / 注入审批恢复"| LOOP
    LOOP -->|"只读结构化事件流（EventBus）"| CP
    LOOP <-->|"beforeModelCall / preToolUse / postToolUse"| HOOKS
    LOOP <-->|"稳定前缀 + 压缩历史"| CTX
    LOOP <-->|"执行工具并回传观测（Sensors）"| TOOLS
    LOOP <-->|"标准化 ModelRequest / ModelResponse"| LLM
```

三层各自守住什么职责、不能越什么雷池？

1. **Model 层（概率推理内核）**：只负责一件事——接收结构化的 `ModelRequest`（系统提示词、历史消息、工具定义），输出结构化的 `ModelResponse`（自然语言回复、工具调用请求、Token 用量）。它不关心工具怎么执行、文件放哪、会话要不要落库，也不应该把任何厂商私有 SDK 的类型泄漏到上层。
2. **Harness 层（单会话执行框架）**：围绕「跑好这一个任务」构建的所有确定性基础设施。它包含最小主循环（第 2 章）、前缀稳定与两级上下文压缩（第 3 章）、防错工具契约与技能按需披露（第 4 章）、记忆与受限沙箱（第 5–6 章），以及挂载在 Hook 上的最小权限与防注入门禁（第 9 章）。Harness 必须做到**无界面依赖、可纯内存离线单测**。
3. **Control Plane 层（多会话生产控制面）**：当 Agent 从个人电脑上的 Demo 变成多人并发使用的企业系统，单会话 Harness 之上自然长出控制面。它处理多任务隔离（如 `git worktree` 并行工作区，第 7 章）、事件溯源与审批挂起后的断点恢复（第 8 章）、OpenTelemetry 追踪与预算治理（第 11 章），以及面向 IDE 与前端的开放协议适配（如 Zed/JetBrains 推动的 ACP [12]、面向前端实时流的 AG-UI [13] 与工具连接标准 MCP，第 12 章）。

**三层解耦的失效边界**：如果你只是写一个给自己本地跑一次的数据清洗小脚本，强行搭建完整的 Control Plane（事件库、队列、多租户网关）属于典型的过度设计。**架构推断**：正确做法是**先用极轻的类型接口把三层边界立稳**，早期只运行 Model + 最小 Harness，等出现长时挂起审批、多人并发或多端复用需求时，再往 Control Plane 逐块挂载模块，而不必重构内核。

---

## 1.4 Bitter Lesson 与「薄 Harness」哲学

在设计 Harness 时，工程师面临一个持续的诱惑：**每当模型在某个边界案例上犯错，就忍不住在编排代码里打一个硬编码补丁。**

模型忘了先读文件再修改？写个状态机强制第一步必须调 `read_file`。模型生成 JSON 偶尔多一个逗号？塞一段五百行的正则修复器。模型不懂你们团队的排查步骤？在循环里写死「先查日志、再查指标、最后给结论」的三阶段胶水代码。

这种「厚 Harness」短期看确实能拉高几个百分点的演示成功率，但放进半年到一年的维度看，几乎必然撞上 Rich Sutton 在 *The Bitter Lesson* 中总结的铁律：回顾人工智能七十年的历史，把人类当下的领域启发式硬编码进系统的方法，短期有效，长期总会被能够利用通用算力与学习扩展的方法彻底碾压 [14]。

2026 年 12 月，微软研究院等团队发布的 **`Freehand`（*The Bitter Lesson Comes to Agent Harnesses*）** 用一组硬核消融实验把这条铁律直接带进了 Harness 领域 [18]：论文指出，主流商业 Harness 在模型看到任务之前就替它做好了大量预设（冗长 SOP、僵化超时、硬阈值自动压缩、碎片化工具集）——这些预设对较弱模型是「拐杖（crutch）」，对前沿强模型却沦为了「牢笼（cage）」 [18]。`Freehand` 只给模型三件极简原语——一个 Shell、可自行编辑的记忆文件与实时反馈 Token/时间/费用的资源表（Meter）——在横跨 5 大领域、3 个前沿模型家族的全部 11 组评测设置中，平均比官方第一方重 Harness（Codex、Claude Code、Gemini CLI）高出 **5.1 分**、成本降低 **49%**、且在对照复测中其余 Harness 耗时普遍多出 **17%–62%**；而在较弱模型上，官方第一方重脚手架则重新胜出 [18]。

但千万别由此走向另一个极端——以为“把所有产品都砍成裸 Bash 就完事了”。把重型 Coding Agent 拆开看，复杂度其实分为截然不同的两层（架构推断）：

- **认知控制层（「坏复杂度」，针对模型）**：几千字教模型怎么一步步思考的保姆 SOP、僵化超时与硬阈值自动压缩。这正是 *The Bitter Lesson* 与 `Freehand` [14][18] 要果断削掉的“拐杖/牢笼”。
- **交互与治理层（「好复杂度」，针对人类与组织）**：结构化 Diff 审阅、细粒度权限审批、Plan Mode、Git Worktree 隔离、安全沙箱与审计追踪。人类工程师不可能在一堆 `sed` 或 `python -c` 的裸 Shell 输出里做 Code Review，组织也不允许裸 Bash 绕过分级审批。

由此得出 2026 年底 Harness 演进的终极方向——**「外重内轻」**：**面向人类与组织的交互治理层继续做厚做稳，面向前沿模型的认知束缚层持续做薄做松。** 把工程精力集中投在模型越强、收益越大的底层资产上：

| 工程投入方向 | 随模型升级的折旧曲线 | 典型例子 | 决策建议 |
|---|---|---|---|
| **认知微操与脆弱补丁**（厚胶水） | 快速贬值，甚至变成束缚更强模型的负资产 | 硬编码固定思考模板、复杂角色剧本对话、针对弱模型的正则输出修复 | **尽量删除**，或降级为可随时撤掉的软指引（如 `SKILL.md`） |
| **验证环境与清晰传感**（Sensors） | 持续升值，模型越强越能吃干榨净反馈信号 | 隔离沙箱、快速单元测试、静态类型检查、端到端终态评测套件 | **重兵投入**（第 6、10 章） |
| **最小契约与上下文卫生**（Guides） | 持续升值，直接决定缓存命中率与推理清晰度 | 稳定前缀排列、高信噪比工具 Schema、可逆截断与按需加载 | **重兵投入**（第 3、4 章） |
| **确定性安全与审计边界** | 永不过时，概率系统永远不能自己担保安全 | 最小权限策略引擎、污点外泄阻断、不可逆操作审批中断、事件溯源 | **死守底线**（第 8、9、11 章） |

这里必须显式划清**薄 Harness 哲学的失效边界**：**「薄」绝不等于「放任不管」，更不等于把安全寄托在更聪明的模型上。**

Simon Willison 提出的「致命三要素（The Lethal Trifecta）」模型指出：当一个 Agent 同时具备**私有数据访问权、不可信外部内容暴露、外部通信出口**这三个条件时，攻击者可以通过间接 Prompt 注入诱导模型静默外泄机密 [15]。OWASP 2026 年发布的 *OWASP Top 10 for Agentic Applications* 同样把目标劫持（ASI01）到失控代理（ASI10）列为系统性风险 [16]。不管下一代模型推理分数涨多高，只要它还在同一段上下文里混读指令与外部数据，权限拦截、数据污点策略和沙箱隔离就必须由确定性的 Harness 代码死死守住，绝不能省略。

---

## 1.5 用代码立住第一道契约：`types.ts` 与 `mock-provider.ts`

架构原则如果只停留在框图里，落地时很容易走样。全书配套的零第三方依赖 TypeScript 工程（`code-examples/`）从第一行代码起，就用严格的类型定义把 Model、Harness 和 Control Plane 的边界钉死。

先看 `code-examples/src/core/types.ts` 的前半部分——它定义了消息、调用与用量契约：

```typescript
// code-examples/src/core/types.ts (L7-L31)
export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface Message {
  readonly role: Role;
  readonly content: string;
  readonly toolCalls?: readonly ToolCall[];
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly isError?: boolean;
  /** Optional taint / provenance tag used by Ch09 capability policy checks. */
  readonly provenance?: "trusted_user" | "system" | "untrusted_external" | "tool_output";
}
```

不要把这段类型当成普通的样板代码，里面有两处专为生产架构预埋的「地基」：

- **`TokenUsage` 拆分了 `cacheReadTokens` 与 `cacheWriteTokens`**：在多轮 Agent 执行里，前缀缓存命中与否直接决定成本量级——以 Anthropic 官方 Prompt Caching 计费规则为例，缓存命中读取（Cache Read）仅为基准输入价的 **0.1×**（节省 90%），而 5 分钟 TTL 写入为 1.25×、1 小时 TTL 写入为 2× [17]。如果核心类型只记一个笼统的 `inputTokens`，你在第 3 章和第 11 章根本算不清缓存是否被击穿。
- **`Message.provenance` 把数据血统变成一等字段**：用户输入的指令（`trusted_user`）和从网页抓回来的不可信文本（`untrusted_external`）在类型层面就被打上了不可混淆的来源标记。到了第 9 章，安全策略引擎无需做脆弱的文本猜测，直接基于 `provenance` 就能阻断「致命三要素」外泄链路。

再看 `code-examples/src/core/types.ts` 中工具定义、模型供应商抽象与终态契约：

```typescript
// code-examples/src/core/types.ts (L46-L119)
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: ToolParametersSchema;
  /** Declares whether the tool mutates external state or only reads. */
  readonly sideEffect?: "read_only" | "write_local" | "external_network" | "irreversible";
  /** Optional: if true, tool schema is deferred until discovered via Tool Search (Ch04). */
  readonly deferred?: boolean;
}

export interface ToolExecutionContext {
  readonly sessionId: string;
  readonly step: number;
  readonly workspaceRoot?: string;
  readonly signal?: AbortSignal;
}

export interface ToolResult {
  readonly output: string;
  readonly isError?: boolean;
  /** Optional artifact path when large raw output was offloaded to disk (Ch03/Ch04). */
  readonly offloadedPath?: string;
  readonly provenance?: "tool_output" | "untrusted_external";
  readonly metadata?: Record<string, unknown>;
}

export interface RegisteredTool {
  readonly definition: ToolDefinition;
  execute(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolResult>;
}

export interface ModelRequest {
  readonly model: string;
  readonly systemPrompt: string;
  readonly messages: readonly Message[];
  readonly tools: readonly ToolDefinition[];
  readonly temperature?: number;
  readonly maxTokens?: number;
}

export interface ModelResponse {
  readonly message: Message;
  readonly finishReason: "stop" | "tool_calls" | "length" | "error";
  readonly usage: TokenUsage;
}

export interface ModelProvider {
  readonly name: string;
  generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>;
}

export type StopReason =
  | "completed"
  | "max_steps"
  | "doom_loop"
  | "budget_exceeded"
  | "aborted"
  | "interrupted_for_approval"
  | "error";

export interface AgentRunResult {
  readonly sessionId: string;
  readonly stopReason: StopReason;
  readonly finalOutput: string;
  readonly messages: readonly Message[];
  readonly steps: number;
  readonly totalUsage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
  readonly errorMessage?: string;
}
```

把这组类型串起来看，三层边界立刻变得一目了然：

- `ToolDefinition.sideEffect` 把只读查询与不可逆外部操作区分开；`deferred` 为第 4 章的延迟工具发现预留开关；`ToolResult.offloadedPath` 为大体积工具输出落盘留出指针，避免整份日志直接灌爆上下文。
- `ModelProvider` 只有一个 `generate(request, signal)` 方法。只要守住这个单方法接口，Harness 内核就彻底独立于任何具体模型厂商。
- `StopReason` 用七态联合类型把正常结束、步数打满、死循环、预算超限、主动取消、审批挂起与系统报错完全摊在明面上，Control Plane 只需按 `stopReason` 分发后续状态流转，再也不用解析模糊的异常字符串。

有了 `ModelProvider` 这道隔离墙，我们立刻获得一个对工程质量至关重要的副产品：**全离线、100% 确定性的 Harness 单元测试能力**。

真实大模型不仅响应慢、花钱，还天生带有采样随机性。如果每次改动死循环检测或审批拦截逻辑都要去调线上 API，团队很快就会放弃写测试。看 `code-examples/src/core/mock-provider.ts` 如何用不到三十行代码解决这个问题：

```typescript
// code-examples/src/core/mock-provider.ts (L8-L33)
export type ScriptedTurn =
  | ModelResponse
  | ((request: ModelRequest, turnIndex: number) => ModelResponse | Promise<ModelResponse>);

export class ScriptedModelProvider implements ModelProvider {
  readonly name = "scripted-mock";
  private readonly turns: ScriptedTurn[];
  private cursor = 0;
  readonly recordedRequests: ModelRequest[] = [];

  constructor(turns: readonly ScriptedTurn[]) {
    this.turns = [...turns];
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.recordedRequests.push(request);
    const turn = this.turns[this.cursor];
    if (!turn) {
      throw new Error(
        `ScriptedModelProvider exhausted at turn ${this.cursor} (configured ${this.turns.length} turns)`
      );
    }
    const idx = this.cursor++;
    return typeof turn === "function" ? await turn(request, idx) : turn;
  }
}
```

`ScriptedModelProvider` 的巧妙之处在于两点：

1. **可控的确定性故障注入**：你可以精确编排「第 1 轮返回非法工具名 → 第 2 轮重复三次相同报错调用 → 第 3 轮触发敏感外泄工具」，在毫秒级离线测试中把 Harness 的每一条保护分支跑透。
2. **完整的请求录像（`recordedRequests`）**：它不只是吐出假响应，还把每一轮真正发给模型的 `ModelRequest` 原样记录下来。测试脚本可以直接断言：两轮请求的 `tools` 顺序是否保持完全一致、拒绝消息是否按 `toolCallId` 正确回填、上下文压缩后 Token 是否确实下降。

当需要切到真实模型时，同一文件里的 `OpenAICompatibleProvider`（`code-examples/src/core/mock-provider.ts`）基于 Node.js 原生 `fetch` 实现了同一个 `ModelProvider` 接口，可直接对接 OpenAI、OpenRouter、vLLM 或任意兼容网关，同时透传 `AbortSignal` 并提取 `prompt_tokens_details.cached_tokens` 填入 `cacheReadTokens`。从测试替身切到生产模型，只需替换配置里的一个 `provider` 实例，Harness 内核代码一行不用改。

**`ScriptedModelProvider` 的失效边界**：脚本化 Mock 只能验证 **Harness 的确定性代码逻辑**（循环控制、Hook 拦截、事件发射、压缩算法），绝不能替代面向真实模型的端到端能力评测。模型到底能不能看懂你写的工具描述、面对真实脏数据会不会犯糊涂，必须留给第 10 章的真实模型评测套件来回答。

---

## 1.6 从最小契约走向完整生产系统

本章用 `types.ts` 和 `mock-provider.ts` 立住了最小地基。接下来的章节不会引入任何突然空降的魔法黑盒，而是在这套契约上逐层生长出完整的生产级 Agent 体系：

| 架构层次 | 对应章节 | 核心工程命题 | 配套源码目录 |
|---|---|---|---|
| **Harness 内核** | 第 2 章 | 最小循环、错误分层、Lifecycle Hooks 与结构化事件流 | `src/core/` |
| **上下文与工具层** | 第 3–4 章 | KV Cache 稳定前缀、两级压缩、ACI 工具契约与 `SKILL.md` 渐进披露 | `src/context/`, `src/tools/`, `src/skills/` |
| **记忆与隔离执行** | 第 5–6 章 | 文件系统优先记忆、混合检索与沙箱隔离执行 | `src/memory/`, `src/sandbox/` |
| **多会话控制面** | 第 7–8 章 | 上下文隔离 Subagent、`git worktree` 并行、事件溯源与持久恢复 | `src/multi-agent/`, `src/runtime/` |
| **安全与质量防线** | 第 9–11 章 | 最小代理权、防外泄策略、工具指纹、`pass^k` 评测与 OTel 可观测 | `src/security/`, `src/eval/`, `src/observability/` |
| **协议与端到端实战** | 第 12–14 章 | 无状态 MCP、AG-UI 流式协议、Coding Agent 与企业级退款 Agent 闭环 | `src/protocols/`, `src/examples/` |

地基已经打好，下一章我们直接掀开引擎盖，拆解 `runAgentLoop` 这三百行核心循环的每一颗螺丝。

---

## 本章参考与出处

[1] Xiang Deng et al. (2025-09-21). *SWE-Bench Pro: Can AI Agents Solve Long-Horizon Software Engineering Tasks?*. https://arxiv.org/abs/2509.16941 — 支撑第 1.1 节关于跨 41 个仓库 1,865 道长程软件工程难题的实证结论，说明前沿模型在长程多文件任务上仍显著低于短程基准分数。

[2] Chroma Research (2025-07). *Context Rot: How Increasing Input Tokens Impacts LLM Performance*. https://www.trychroma.com/research/context-rot — 支撑第 1.1 节关于 18 个主流模型随输入增长出现非均匀性能退化的实证依据。

[3] Anthropic (2024-12). *Building effective AI agents*. https://www.anthropic.com/research/building-effective-agents — 支撑第 1.1–1.2 节关于区分 Workflow 与 Agent、以及提倡从简单可组合模式起步而非盲目引入重型框架的核心论断。

[4] OpenAI (2026). *Harness engineering: leveraging Codex in an agent-first world*. https://openai.com/index/harness-engineering/ — 支撑第 1.1 节关于 Agent-First 时代工程师工作重心转向构建约束、反馈回路与验证环境（Harness）的论述。

[5] Birgitta Böckeler / Martin Fowler (2026). *Harness engineering for coding agent users*. https://martinfowler.com/articles/harness-engineering.html — 支撑第 1.1 节将 Harness 定义为前馈约束（Guides）与反馈回路（Sensors）控制系统的核心心智模型。

[6] `AGENTS.md` Open Standard. https://agents.md — 支撑第 1.1 节中作为前馈约束（Guides）的仓库级编码 Agent 契约文件标准。

[7] John Yang et al. (2024-05-06). *SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering*. https://arxiv.org/abs/2405.15793 — 支撑第 1.1 节关于 Agent-Computer Interface（ACI）证明窄工具接口与反馈设计显著影响解决率的论据。

[8] OpenAI (2025). *A Practical Guide to Building Agents*. https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf — 支撑第 1.2 节关于单/多 Agent 编排边界、护栏分层与人机介入触发条件的工程框架。

[9] Anthropic (2025). *How we built our multi-agent research system*. https://www.anthropic.com/research/multi-agent-research-system — 支撑第 1.2 节关于多 Agent 系统 Token 消耗约为常规聊天 15× 及主编排+隔离检索子 Agent 适用场景的公开数据。

[10] Shunyu Yao et al. (2024-06-17). *τ-bench: A Benchmark for Tool-Agent-User Interaction in Real-World Domains*. https://arxiv.org/abs/2406.12045 — 支撑第 1.2 节关于强规则业务场景下引入 `pass^k` 衡量连续成功一致性的论点。

[11] Walden Yan / Cognition (2025-06). *Don't Build Multi-Agents*. https://cognition.com/blog/dont-build-multi-agents — 支撑第 1.2 节决策矩阵中关于并行写入型多 Agent 易产生隐式架构分歧与共享上下文断裂的警示。

[12] Agent Client Protocol (ACP) — Zed & JetBrains. https://agentclientprotocol.com/get-started/introduction — 支撑第 1.3 节 Control Plane 面向 IDE/编辑器解耦编码 Agent 的开放协议说明。

[13] Agent-User Interaction (AG-UI) Protocol. https://docs.ag-ui.com/introduction — 支撑第 1.3 节 Control Plane 面向前端实时双向流与进度同步的交互协议说明。

[14] Rich Sutton (2019-03-13). *The Bitter Lesson*. http://www.incompleteideas.net/IncIdeas/BitterLesson.html — 支撑第 1.4 节关于避免在 Harness 中硬编码脆弱领域启发式、顺应通用算力与模型能力演进的「薄 Harness」哲学。

[15] Simon Willison (2025-06-16). *The lethal trifecta for AI agents: private data, untrusted content, and external communication*. https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/ — 支撑第 1.4–1.5 节关于「致命三要素」静默数据外泄模型及 `Message.provenance` 血统字段的设计动因。

[16] OWASP GenAI Security Project (2026). *OWASP Top 10 for Agentic Applications for 2026*. https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/ — 支撑第 1.4 节关于 ASI01–ASI10 自主 Agent 系统性风险与安全边界不可省略的论据。

[17] Anthropic. *Prompt caching — Claude Platform Docs*. https://platform.claude.com/docs/en/build-with-claude/prompt-caching — 支撑第 1.5 节关于 Cache Read 为基准输入价 0.1×（省 90%）、5 分钟 TTL 写入 1.25× 及 1 小时 TTL 写入 2× 的官方计费规则。

[18] Zezi Zeng et al. / Microsoft Research (2026-12-01). *Freehand: The Bitter Lesson Comes to Agent Harnesses*. https://arxiv.org/abs/2612.02442 — 实证前沿强模型上极简 Harness（Shell + 自编辑记忆 + 资源表）在全部 11 组评测中平均较第一方重 Harness 高 5.1 分、降本 49%，且其他 Harness 耗时多出 17%–62%，而较弱模型仍需重脚手架兜底（开源实现：https://github.com/microsoft/FreeHand ）。
