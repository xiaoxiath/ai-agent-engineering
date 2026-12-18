# 第 1 章 从模型竞赛到 Harness 工程

周二凌晨两点，两支工程团队用**完全相同的模型权重**上线了各自的仓库级 Bug 修复助手。A 团队套了一层流行的多 Agent 编排框架，精心雕琢了七个角色提示词——「架构师」「开发者」「审查官」「测试专家」——还在流程图里手写了十几条状态跳转边。测试跑起来后，模型频繁幻觉不存在的文件路径，在报错的 Shell 命令上原地打转，七个角色互相发了几万 Token 的「礼貌评审意见」，却从头到尾没把一条真实单元测试跑绿。

B 团队把重型框架整块删掉，只留了一个几百行的显式执行循环。他们把工作区工具接口收窄到最小集合，在仓库根目录放了一份机器可读的规范文件，并规定模型每次改完代码必须接收编译器和单元测试的原始输出。一周内，B 团队的助手开始稳定产出可直接合并的 Pull Request。

（注：全书各章开篇的故障场景均为从常见生产失效模式中提炼的综合教学案例，并非某一家特定公司的公开事故复盘；凡涉及实证基准、学术论文、工程规范与公开数据的结论，均在正文与章末标明一手出处。）

同样的模型，天壤之别的工程结果。这背后藏着 2026 年 AI Agent 工程最核心的一次范式转移：决定生产可用性的，早已不只是模型排行榜上的那几分差距，而是包裹在模型外面的那套确定性执行系统。

用一句话概括全书的中心命题：

> **生产级智能体 = Model（概率推理内核） + Harness（单会话执行框架） + Control Plane（多会话生产控制面）。**

---

## 1.1 为什么「Prompt + 重框架」路线在生产中失灵

在 2024 到 2025 年的大部分时间里，行业里流行着一种直觉：只要把提示词写得足够像人类专家，再套一个支持链式调用、角色扮演和状态图的重型框架，就能「拼装」出生产级 Agent。真实上线之后，这条路线在两处撞上了硬墙。

第一堵墙是**把系统控制问题当成了文案问题**。许多团队在系统提示词里塞进上千字的行为守则——「修改前先思考」「绝不幻觉文件名」「务必验证测试」——却没有在运行时真正校验模型的动作。长程任务的实证数据已经拆穿了这种幻想：SWE-Bench Pro 在跨 41 个活跃维护仓库、1,865 道人工校验的长程软件工程难题上揭示，即便前沿模型在传统短程基准上接近饱和，面对企业级多文件任务时解决率仍显著下滑 [1]；Chroma Research 对 18 个主流前沿模型的实证评测（*Context Rot*）也表明，输入长度不断增长时，即便远未触及标称上下文窗口上限，模型的检索与推理准确率依然呈现非均匀退化 [2]。靠一厢情愿的提示词祈祷模型「永远记住规则」，在多步执行里注定失灵。

第二堵墙是**重型框架掩盖了真正的调试界面**。当你在模型和业务逻辑之间叠了四五层 `Chain`、`AgentExecutor`、`MemoryManager` 和隐式提示词模板后，发往模型 API 的究竟是什么字节流，连作者自己都说不清。一旦 Agent 在第 9 步跑偏，工程师排查的不再是上下文与工具反馈，而是框架源码里的黑盒回调。Anthropic 在 *Building effective AI agents* 中直言不讳地指出：生产中最成功的实现往往没有依赖复杂框架，而是直接调用底层模型 API，从最简单、可组合的基础模式起步 [3]。

2026 年，行业共识迅速转向 **Harness Engineering（驾驭框架工程）**。OpenAI 在总结 Codex 的 Agent-First 实践时提出，工程师的核心工作已经从「自己逐行写代码」转向「构建让 Agent 可靠工作的约束、反馈回路、仓库可读文档与自动化验证环境」 [4]。Birgitta Böckeler 在 Martin Fowler 站点（`martinfowler.com`）发表的文章中进一步用控制论（Cybernetics）为 Harness 给出精准定义：Harness 是围绕概率模型建立的控制系统，由**前馈约束（Guides）**与**反馈回路（Sensors）**两翼构成 [5]：

- **Guides（前馈约束）**：在模型出手前收窄搜索空间，降低犯错概率。例如极简且无歧义的工具参数契约、仓库根目录的 `AGENTS.md` 工程规范 [6]、明确的类型边界与权限白名单。
- **Sensors（反馈回路）**：在模型出手后把客观环境信号无失真地喂回上下文，逼迫它自我纠偏。例如单元测试报错、静态类型诊断、确定性策略拒绝原因以及端到端校验结果。

可以记住一个直观的心智模型：**大语言模型是一台马力惊人、但没有方向盘、没有仪表盘也没有刹车的发动机；Harness 则是围绕它打造的底盘、传动轴、传感器与防抱死系统。** 早在 2024 年，SWE-agent 论文提出 Agent-Computer Interface（ACI）时就已证明，针对模型精心设计窄工具接口与结构化反馈格式，就能显著提升软件工程任务的解决率 [7]。只换更大排量的发动机却不修底盘，车只会以更快的速度冲出护栏。

---

## 1.2 Workflow 与 Agent 的硬边界：什么时候「不要」用 Agent

拿到一个新需求时，工程师最常犯的错误不是「不会写 Agent」，而是**在不该用 Agent 的地方强行上了 Agent**。

Anthropic [3] 与 OpenAI [8] 的工程指南都划出了同一条清晰分界线：**Workflow（工作流）**与 **Agent（智能体）**的本质差异，在于**谁掌握程序的控制流**。这里要把三个容易混淆的工程维度拆开看：**控制流（谁决定下一步）**、**资源封顶（请求次数、Token 与超时预算）**与**可靠性度量（重复执行的一致性）**。

- **Workflow（确定性代码主导控制流）**：执行路径由工程师提前写死在代码里（固定管线、条件路由、并行分片再汇总），LLM 只作为局部算子负责分类、抽取、改写等语义子任务。但需要注意，Workflow 固定的是**控制流拓扑**，本身并不自动等价于延迟或费用保证——只有再显式叠加请求次数上限、单次 `maxTokens` 预算与超时熔断，才能把成本与尾延迟封死在可预测的上界内。
- **Agent（概率模型主导控制流）**：代码只提供一个循环外壳与工具箱，具体下一步调哪个工具、读哪份文件、是否继续探索、何时结束任务，全部由模型根据上一轮环境观测动态决定。它的价值在于应对分支空间无法提前枚举的开放问题。

把原本能用确定性 Workflow 解决的业务塞进自主 Agent，会立刻付出三重代价：

1. **延迟与 Token 成本成倍放大**：自主探索意味着多轮上下文重放，而复杂多 Agent 协作的放大效应更为惊人。Anthropic 披露其多 Agent 研究系统在内部评测中虽然大幅超越单 Agent 基线，但 Token 消耗约为常规聊天的 **15×** [9]。
2. **重复执行一致性急剧下滑**：τ-bench 在零售、航空等强业务规则场景下提出 `pass^k` 指标，专门衡量**同一任务独立重复试验 `k` 次全部合规成功**的可靠性 [10]（在各次试验独立同分布（i.i.d.）的假设下，若单次成功率为 $p$，连续成功概率按 $p^k$ 几何衰减）。把原本可由代码确定完成的业务规则交给概率模型自由发挥，重复交付的稳定性就会迅速恶化。
3. **排障与审计复杂度飙升**：确定性流水线出错时看堆栈就能定位；自由循环的 Agent 每次跑出来的轨迹都可能不同，缺少完整事件记录与评测体系就根本无从回归。

图 1-1 将控制流归属、风险门禁与 `pass^k` 一致性衰减浓缩为一张架构选型决策树，配合下方决策矩阵可直接用于立项评审：

![图 1-1：Workflow 与 Agent 选型决策树与可靠性边界](../../assets/diagrams/ch01-workflow-vs-agent.svg)

> **工程经验**：凡是能画成一张有限状态机或确定性流程图解决的问题，就不要交给 Agent 自由发挥。只有当中间状态不可预知、必须依据外部环境反馈反复试错才能收敛时，才值得为「自主控制流」付费。

下表给出生产选型的硬边界，明确指出每种模式的适用区与**失效边界**：

| 任务特征与典型场景 | 推荐架构 | 核心工程理由 | 失效边界（何时不该用） |
|---|---|---|---|
| 规则完备、输入结构稳定（如账单对账、定时 SQL 报表、固定格式 ETL） | **纯确定性代码**（零 LLM） | 毫秒级延迟、零 Token 成本；在固定输入与依赖夹具（fixtures）下确定性代码分支完全可预测且 100% 可复现 | 面对非结构化自然语言或模糊语义意图时无法表达规则 |
| 流程步骤固定，仅个别节点需理解语义（如工单分类→路由→摘要、文档结构化抽取） | **Workflow**（代码控制流 + 局部 LLM 算子） | 控制流拓扑固定，配合显式请求次数与 Token 预算即可封顶成本与延迟，每个节点可独立评测与缓存 | 遇到需要多轮反向追问、动态探索未知信息源的任务时，硬编码分支会爆炸 |
| 目标明确但路径开放，需看环境反馈迭代（如跨多文件定位修复 Bug、开放式深度调研） | **单 Agent**（Model + 薄 Harness） | 共享同一段完整上下文，无跨角色信息损耗，能根据真实报错自我修正 | 超长任务塞爆上下文或需要隔离并行只读检索时，单线程会变慢且发生上下文退化 |
| 需独立并行检索多个无耦合子领域，且主线只需汇总结论（如跨库代码调研、多源情报比对） | **受控 Multi-Agent**（主编排 + 只读隔离 Subagent） | 隔离噪声上下文，并行压缩高价值摘要回主线 [9] | 严禁让多个无共享状态的 Agent 并行写入同一份代码或共享状态——Cognition 指出这会引发隐式架构分歧与上下文断裂 [11] |
| 强合规、不可逆外部写操作（如大额退款、生产库变更、外发正式邮件） | **确定性状态机** 或 **Agent 提议 + 策略门禁 + 人工审批（HITL）** | 绝不把不可逆副作用的最终放行权交给概率推理 | 试图仅靠系统提示词约束「高风险前请谨慎确认」而省略硬拦截，属于严重安全缺陷 |

---

## 1.3 三层解耦视角：Model、Harness 与 Control Plane

看清「什么时候用 Agent」之后，下一个架构问题是：**边界画在哪里？**

很多原型代码之所以无法进入生产，是因为它们把三件完全不同生命周期的事情揉成了一团：模型 HTTP 请求、工具循环、审批数据库和前端 SSE 推送全写在一个文件里。一旦要换模型、加离线单测、或者把命令行工具改造成后台异步服务，整套代码就得推倒重来。

生产级 Agent 系统应当按职责严格切分为三层（图 1-2）：

![图 1-2：生产级 Agent 三层解耦架构：Control Plane × Harness × Model](../../assets/diagrams/ch01-three-layer-architecture.svg)

三层各自守住什么职责、不能越什么雷池？

1. **Model 层（概率推理内核）**：只负责一件事——接收结构化的 `ModelRequest`（系统提示词、历史消息、工具定义），输出结构化的 `ModelResponse`（自然语言回复、工具调用请求、Token 用量）。它不关心工具怎么执行、文件放哪、会话要不要落库，也不应该把任何厂商私有 SDK 的类型泄漏到上层。
2. **Harness 层（单会话执行框架）**：围绕「跑好这一个任务」构建的所有确定性基础设施。它包含最小主循环（第 2 章）、前缀稳定与两级上下文压缩（第 3 章）、防错工具契约与技能按需披露（第 4 章）、记忆与受限沙箱（第 5–6 章），以及挂载在 Hook 上的最小权限与防注入门禁（第 9 章）。Harness 必须做到**无界面依赖、可纯内存离线单测**。
3. **Control Plane 层（多会话生产控制面）**：当 Agent 从个人电脑上的 Demo 变成多人并发使用的企业系统，单会话 Harness 之上自然长出控制面。它处理多任务隔离（如 `git worktree` 并行工作区，第 7 章）、事件溯源与审批挂起后的断点恢复（第 8 章）、OpenTelemetry 追踪与预算治理（第 11 章）、多租户策略与云端沙箱池调度（第 12 章），以及面向 IDE 与前端的开放协议适配（如 Zed/JetBrains 推动的 ACP [12]、面向前端实时流的 AG-UI [13] 与工具连接标准 MCP [14]，第 13 章）。

**严格区分控制面与数据/执行面**：按分布式系统（Kubernetes / Envoy）的严格定义，Control Plane 负责**编排调度、状态收敛、租约围栏与策略/配额下发**，不直接背负高频业务热路径；单会话 Harness 主循环、云端沙箱运行时本身，以及第 12 章介于 Harness 与 Model 之间的**模型网关流式转发路径**，本质上都属于**执行/数据面（Data / Execution Plane）**——控制面定规则管全局、数据面跑热路径保低延迟，全书后续章节将严格沿用这一分界。

**三层解耦的失效边界**：如果你只是写一个给自己本地跑一次的数据清洗小脚本，强行搭建完整的 Control Plane（事件库、队列、多租户网关）属于典型的过度设计。**架构推断**：正确做法是**先用极轻的类型接口把三层边界立稳**，早期只运行 Model + 最小 Harness，等出现长时挂起审批、多人并发或多端复用需求时，再往 Control Plane 逐块挂载模块，而不必重构内核。

纸上画三层容易流于口号，拿 2026 年两个代表性的 MIT 开源项目并排对照，每一层的职责边界就非常清晰（源码级剖析见 [第 8 章](../part-03-orchestration-runtime/ch08-control-plane-and-durability.md) 8.5 节与 [第 9 章](../part-04-security-trust/ch09-security-and-least-agency.md) 9.5 节，仓库与提交索引见 [附录 B](../../appendix/appendix-b-references.md)）：

| 对照维度 | 单会话极简 Harness：`earendil-works/pi@cb45898` | 多会话生产 Control Plane：`pingdotgg/t3code@42444929` |
|---|---|---|
| **架构定位** | 贴近模型的极薄执行内核，专注跑好单条会话循环 | 面向多任务与人类协作的桌面/服务端控制面，统一驱动异构底层 CLI |
| **内核复杂度与工具面** | 6 文件核心循环，默认仅暴露 4 个正交原子工具（`read` / `write` / `edit` / `bash`） | 不重写推理循环，按适配器协议对接不同 Agent 运行时 |
| **状态持久化与隔离** | 仅追加的树形 **DAG JSONL**（`id` + `parentId`），分叉与压缩只追加不覆写 | **SQLite Event Sourcing + Transactional Outbox** 分离记账与副作用；**Git Worktree 隔离**并发工作区 |
| **权限治理与扩展方式** | **刻意零内置权限弹窗**，仅暴露阻塞式扩展钩子，把策略裁决让渡给外层 | **零侵入注入一段 TypeScript Extension** 即可接管 Pi 的审批与拦截，无需改动 Pi 一行源码 |

这套开源双层对照恰恰把本节的中心意思钉实了：**Harness 把单会话循环与扩展缝隙做得越薄越正交，上层 Control Plane 接管多会话治理、并发隔离与审批弹窗的成本就越低。**

### 六大生产级 Agent 类型与对应关键架构总览

明确三层解耦之后，工程师在立项时最常遇到的实际问题是：**不同业务类型的 Agent，瓶颈完全不同，三层架构的投入重心到底怎么分配？** 下表按**核心任务形态**划分工业界最常见的六类生产级 Agent（与第 14 章按「人机交互表面」划分的六类交互形态正交互补），一眼指明每一类该重投哪里、哪些防线不可妥协、哪些组件可以放心省掉：

| Agent 类型 | 典型代表 | 关键架构重心（投入最高回报区） | 不可妥协的工程防线 | 可省掉的过度设计 | 深潜章节 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. 软件工程 / Coding Agent** | Claude Code、Codex、Pi、Devin | 强反馈回路（单测 / 类型 / 编译 Sensors）+ 极薄主循环 + Worktree / Checkpoint 可逆性 + 高 KV Cache 命中率 | 受限沙箱/OS 隔离、循环外独立测试验真、禁止篡改测试断言 | 复杂向量 RAG（文件系统 + `grep` 更精准）、多角色扮演投票 | 第 2、3、4、6、7、15 章 |
| **2. 深度研究 / 知识检索 Agent** | Deep Research、企业知识库助手 | 主编排 + **只读并行 Subagent** 扇出汇总 + Contextual Hybrid Retrieval（BM25 + 向量 + RRF）+ 来源溯源 | 文档级 ACL 前置预过滤、引用与原文核验、为约 15× 的扇出 Token 开销设定预算上限 [9] | 写工作区隔离（Worktree）、跨会话写库幂等账本 | 第 3、5、7、10、11 章 |
| **3. 企业交易 / 业务流程 Agent** | 售后退款、财务审核、ERP 工单 | **持久执行 Control Plane**（事件溯源 + 跨会话幂等账本 + `reconcile()` 对账）+ 强绑定 HITL 审批 | 致命三要素外泄阻断、参数哈希与业务状态哈希绑定、多轮一致性 `pass^k` 门禁 | 通用代码执行沙箱、流式交互终端 PTY | 第 8、9、10、14、16 章 |
| **4. 浏览器 / 桌面操作型 Agent** | Operator、Playwright CLI/MCP、RPA 升级 | 无障碍树快照 / CLI 落盘快照（或 WebMCP）+ 共享页面 `epoch`/`draining` 共驾状态机 | 独立登录态沙箱、Egress 域名白名单、验证码/支付交还人类接管、防间接 Prompt 注入 | 每步全量传高清截图（优先语义树与元素引用） | 第 4、6、9、14、16 章 |
| **5. 后台异步运维 / SRE 巡检 Agent** | 告警自愈、CI 失败提 PR、定时巡检 | 事件驱动 / 异常静默哨兵 + 云端三层快照与回合末检查点（用完即毁 VM）+ Draft PR 交付 | 单调 `lease_epoch` 防僵尸 Worker 双写、静默不刷屏门控、绝对止损预算上限 | 高频常驻轮询心跳（空耗额度）、全天候挂机 VM | 第 8、11、12、14 章 |
| **6. 个人本地优先助理** | 本地多会话工作台、个人知识与日程助理 | Text-First Markdown 记忆 + 单机轻量模型代理（预算封顶/PII 脱敏）+ 按在场度分层审批 | 杜绝「低权限前端 + 全权限后端 + 无边界遥控」混淆代理人结构、外部消息只读隔离 | K8s 多副本集群、Temporal 分布式编排集群 | 序言、第 5、6、9、12、14 章 |

真实生产中最常见的架构误配，就是拿「研究型 Agent 的宽向量记忆」去硬做「Coding Agent」，或者拿「编码型 Agent 的自由 Bash 循环」去直接操作「财务退款接口」——先按上表锚定自身类型与重心，再按对应章节逐块装配，能省下大量返工成本。

---

## 1.4 Bitter Lesson 与「薄 Harness」哲学

在设计 Harness 时，工程师面临一个持续的诱惑：**每当模型在某个边界案例上犯错，就忍不住在编排代码里打一个硬编码补丁。**

模型忘了先读文件再修改？写个状态机强制第一步必须调 `read_file`。模型生成 JSON 偶尔多一个逗号？塞一段五百行的正则修复器。模型不懂你们团队的排查步骤？在循环里写死「先查日志、再查指标、最后给结论」的三阶段胶水代码。

这种「厚 Harness」短期看确实能拉高几个百分点的演示成功率，但放进半年到一年的维度看，几乎必然撞上 Rich Sutton 在 *The Bitter Lesson* 中总结的铁律：回顾人工智能七十年的历史，把人类当下的领域启发式硬编码进系统的方法，短期有效，长期总会被能够利用通用算力与学习扩展的方法全面超越 [15]。

2026 年 12 月，西交大、浙大、复旦与微软联合发布的 **`Freehand`（*The Bitter Lesson Comes to Agent Harnesses*，`arXiv:2612.02442` v2，2026-12-09 修订版；注：预印本，以下消融数据为作者自报）** 将这条铁律直接带进了 Harness 工程领域 [16]。论文揭示了一个发人深省的现象：许多商业重型 Harness 在模型尚未看到任务时，就先预塞了大量保姆式 SOP、僵化超时、硬阈值自动压缩和碎片化工具。这些预设对弱模型是兜底的「拐杖（crutch）」，换到前沿强模型身上，反倒成了束手束脚的「牢笼（cage）」 [16]。

`Freehand` 反其道而行，只给模型三件极简家当——一个 Shell、可自己维护的记忆文件，以及实时报 Token / 时间 / 费用的资源表（Meter）。在横跨 5 大领域、3 个前沿模型家族的 11 组评测里，作者自报其通过率平均高出官方第一方重型 Harness（Codex、Claude Code、Gemini CLI）**5.1 个百分点**、成本砍掉 **45%**（v1 曾报 49%，v2 与项目页统一修正为 45%）；在受控并排复测子集里，重型 Harness 耗时普遍慢 **17%–62%** [16]。

不过论文也如实划出了反转边界：**一旦换回较弱档位的模型，官方重型 Harness 会重新胜出。** 弱模型靠护栏兜底，强模型被护栏拖腿——护栏本身没有原罪，放错位置才是 [16]。

但千万别由此走向另一个极端——以为“把所有产品都砍成裸 Bash 就完事了”。把重型 Coding Agent 拆开看，复杂度其实分为截然不同的两层（架构推断）：

- **认知控制层（「坏复杂度」，针对模型）**：几千字教模型怎么一步步思考的保姆 SOP、僵化超时与硬阈值自动压缩。这正是 *The Bitter Lesson* 与 `Freehand` [15][16] 要果断削掉的“拐杖/牢笼”。
- **交互与治理层（「好复杂度」，针对人类与组织）**：结构化 Diff 审阅、细粒度权限审批、Plan Mode、Git Worktree 隔离、安全沙箱与审计追踪。人类工程师不可能在一堆 `sed` 或 `python -c` 的裸 Shell 输出里做 Code Review，组织也不允许裸 Bash 绕过分级审批。

由此得出 2026 年底 Harness 演进的终极方向——**「外重内轻」**：**面向人类与组织的交互治理层继续做厚做稳，面向前沿模型的认知束缚层持续做薄做松。** 把工程精力集中投在模型越强、收益越大的底层资产上：

| 工程投入方向 | 随模型升级的折旧曲线 | 典型例子 | 决策建议 |
|---|---|---|---|
| **认知微操与脆弱补丁**（厚胶水） | 快速贬值，甚至变成束缚更强模型的负资产 | 硬编码固定思考模板、复杂角色剧本对话、针对弱模型的正则输出修复 | **尽量删除**，或降级为可随时撤掉的软指引（如 `SKILL.md`） |
| **验证环境与清晰传感**（Sensors） | 持续升值，模型越强越能吃干榨净反馈信号 | 隔离沙箱、快速单元测试、静态类型检查、端到端终态评测套件 | **重兵投入**（第 6、10 章） |
| **最小契约与上下文卫生**（Guides） | 持续升值，直接决定缓存命中率与推理清晰度 | 稳定前缀排列、高信噪比工具 Schema、可逆截断与按需加载 | **重兵投入**（第 3、4 章） |
| **确定性安全与审计边界** | 永不过时，概率系统永远不能自己担保安全 | 最小权限策略引擎、污点外泄阻断、不可逆操作审批中断、事件溯源 | **死守底线**（第 8、9、11 章） |

这条演进规律同样适用于仓库指令文件本身——本书将其概括为**提示词衰减（Prompt Decay）**。Anthropic 在 2026 年 12 月面向长时自主会话的实践指南中逐项梳理了升级模型后通常可以删减的旧规则 [20]：手工维护的代码目录树（模型会直接读代码且文档很快过时）、`"Think hard"` 或 `"be thorough"`（已改为通过 effort 档位控制）、全大写 `IMPORTANT` / `MUST` 强调语（会导致模型过度宽泛地套用，保留规则本身即可但改写为普通陈述句）、保姆式分步说明（明确目标后模型可自行选择步骤，真正固定的操作流程如发布更适合放进 Skill）、几个月前针对旧模型失误打的补丁，以及本应交给 Linter 或 Hook 自动检查的格式规则。因此，`AGENTS.md` / `CLAUDE.md` 应只保留**无法直接从代码库读出的不可变事实**（例如外部遗留服务依赖关系与精确测试命令），把确定性检查下沉到 Linter、Hook 与 CI，并在每次模型大版本升级时显式审计并删减过期指令（例如 Claude Code 在 2026 年 12 月提供的 `/doctor prompt-audit` 审计命令，仅作当年工具快照）[20]。

这里必须显式划清**薄 Harness 哲学的失效边界**：**「薄」绝不等于「放任不管」，更不等于把安全寄托在更聪明的模型上。**

Simon Willison 提出的「致命三要素（The Lethal Trifecta）」模型指出：当一个 Agent 同时具备**私有数据访问权、不可信外部内容暴露、外部通信出口**这三个条件时，攻击者可以通过间接 Prompt 注入诱导模型静默外泄机密 [17]。2025 年底发布的 *OWASP Top 10 for Agentic Applications for 2026* 同样把目标劫持（ASI01）到失控代理（ASI10）列为系统性风险 [18]。不管下一代模型推理分数涨多高，只要它还在同一段上下文里混读指令与外部数据，权限拦截、数据污点策略和沙箱隔离就必须由确定性的 Harness 代码死死守住，绝不能省略。

> **一线手记（Keith）：「外重内轻」与「六级证据阶梯」**
>
> `Freehand` 论文发布后，很多工程师的第一反应是质疑：既然模型厂做 RL 训练清一色偏爱极简 Bash-only 容器，那平时写代码为什么大家依然离不开重型交互工作台？
>
> 我在日常高强度混用多款 Coding Agent 后才想透，这根本不是路线冲突，而是**两类复杂度撞在了一起**。模型厂在容器里训的是推理与探索能力，所以一切替模型做决定的「坏复杂度」——几千字保姆式 SOP、硬编码步骤状态机、替模型猜意图的胶水代码——越少越好，给一个干净的终端和清晰报错就够模型自己跑通。但轮到工程师在真实项目里交付时，真正离不开的是服务于人和组织的「好复杂度」：一眼看清改动的 Diff 审阅、互不踩脚的 Git Worktree 隔离、不可逆操作前的零信任审批弹窗，以及出事后查得清的审计轨迹。**「外重内轻」不是折中话术，而是把这两层彻底劈开**：对模型的认知约束做减法，对人和组织的交互治理做加法。
>
> 另一条在带 Agent 干活时吃够苦头才立下的规矩，叫**「六级证据阶梯」**：
>
> `本地改了 ≠ 提交了 ≠ CI 绿了 ≠ 构建成功了 ≠ 预览能开了 ≠ 真机 / 真实用户可用`
>
> Agent 最爱犯的毛病不是不干活，而是改完本地两行代码、跑过一条自己写的单测，就信心满满地向你汇报“问题已彻底修复”。我在项目里把这六级写进硬验收纪律：**绝不用前阶段的局部绿灯替代后阶段的真实证据**——没过 CI 不算合入，构建产物没起起来不算可部署，没在真实入口验证过就不算交付闭环。说到底，薄 Harness 不是放任模型口头报喜，而是用更硬的外部验证阶梯替它兜底。

---

## 1.5 用代码立住第一道契约：`types.ts` 与 `mock-provider.ts`

架构原则如果只停留在框图里，落地时很容易走样。全书配套的零第三方依赖 TypeScript 工程（`code-examples/`）从第一行代码起，就在 [types.ts](../../code-examples/src/core/types.ts) 与 [mock-provider.ts](../../code-examples/src/core/mock-provider.ts) 中用严格的类型契约把 Model、Harness 和 Control Plane 的边界钉死。

下表浓缩了 [types.ts](../../code-examples/src/core/types.ts) 中跨越全书的核心契约与架构预埋字段（首次阅读只需先抓 `Message`、`ModelProvider` 与 `StopReason` 三个主干类型，其余高阶元数据字段会在后续对应章节逐一展开）：

| 核心类型 | 源码位置 | 关键字段 | 跨章工程职责 |
|---|---|---|---|
| `ToolCall` | `L9–L15` | `id`, `name`, `arguments`, `rawArgumentsError?` | 归一化工具调用；畸形 JSON 参数通过 `rawArgumentsError` 交由主循环转成可恢复错误喂回模型 |
| `TokenUsage` | `L24–L32` | `inputTokens`, `outputTokens`, `cacheReadTokens?`, `cacheWrite5mTokens?`, `cacheWrite1hTokens?`, `missing?` | `inputTokens` 统一为**归一化总输入口径**（`uncached + cacheRead + cacheWrite`），支持 5m / 1h 缓存写拆分与缺失遥测 Fail-Closed 标记 |
| `OpaqueReasoningBlock` | `L40–L45` | `providerFamily`, `kind`, `opaque`, `signature?` | 同供应商族内原样透传 Anthropic `thinking` 签名、OpenAI 加密推理与 Gemini `thoughtSignature`，跨厂商时显式剥离（第 12 章） |
| `Message` / `CompactionHandoffState` | `L48–L76` | `role`, `content`, `toolCalls?`, `offloadedPath?`, `provenance?`, `taintedPrivateData?`, `compactionSummary?`, `reasoningBlocks?`, `reasoningContent?` | 贯穿上下文压缩、推理态保留与安全策略（来源标签与单调污点继承） |
| `ToolDefinition` / `ToolResult` | `L89–L115` | `sideEffect?`, `deferred?`, `offloadedPath?`, `provenance?` | 区分只读与不可逆副作用、支持延迟工具发现（第 4 章）及大输出落盘指针透传 |
| `ModelRequest` / `ModelResponse` | `L120–L135` | `systemPrompt`, `messages`, `tools`, `finishReason`, `usage` | `finishReason` 显式区分 `stop` / `tool_calls` / `length` / `content_filter` / `error`，杜绝把截断或安全拦截误判为成功 |
| `AgentRunResult` | `L153–L168` | `sessionId`, `stopReason`, `finalOutput`, `steps`, `totalUsage` | 向 Control Plane 交付结构化终态与分 TTL 累计账单，彻底告别解析异常字符串 |

其中，[types.ts](../../code-examples/src/core/types.ts) 的 `Message` 契约直接承载了全书上下文管理、推理态与安全防线的元数据地基：

```ts
// code-examples/src/core/types.ts (L55-L76)
export interface Message {
  readonly role: Role;
  readonly content: string;
  readonly toolCalls?: readonly ToolCall[];
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly isError?: boolean;
  /** Optional disk pointer preserved across Tier-1/Tier-2 compaction when raw output was offloaded. */
  readonly offloadedPath?: string;
  /** Provenance / taint tag used by Ch09 capability policy checks. */
  readonly provenance?: "trusted_user" | "system" | "untrusted_external" | "tool_output";
  /** Monotonic taint carry-over set when a compacted summary absorbed private-data tool outputs. */
  readonly taintedPrivateData?: boolean;
  /** Tool names absorbed into a compacted summary (for monotonic security auditing). */
  readonly compactedToolNames?: readonly string[];
  /** Structured state preserved and merged across repeated Tier-2 compactions (Ch03). */
  readonly compactionSummary?: CompactionHandoffState;
  /** Optional provider-native opaque reasoning state carried across same-provider turns. */
  readonly reasoningBlocks?: readonly OpaqueReasoningBlock[];
  /** Optional Chat-Completions `reasoning_content` (e.g., DeepSeek Thinking Mode) replayed within the same provider. */
  readonly reasoningContent?: string;
}
```

不要把这套类型当成普通的样板代码，里面预埋了三处专为生产架构准备的「地基」：

- **`TokenUsage` 统一了跨厂商输入口径并拆分缓存字段**：契约明确规定 `inputTokens` 采用**归一化总输入口径**（`uncached + cacheRead + cacheWrite`，与 OpenAI `prompt_tokens` 及 OpenTelemetry GenAI 语义一致）；而 Anthropic 原始响应中的 `input_tokens` 不含缓存读写，因此必须在适配器层（第 11 章的 `normalizeAnthropicUsage()`）显式求和归一化。同时拆分出 `cacheReadTokens` 与 `cacheWriteTokens`，才能精确核算多轮执行中的缓存经济账——以 Anthropic 官方 Prompt Caching 计费规则为例，缓存命中读取（Cache Read）仅为基准输入价的 **0.1×**（节省 90%），而 5 分钟 TTL 写入为 1.25×、1 小时 TTL 写入为 2× [19]。
- **`ToolCall.rawArgumentsError` 与 `Message.offloadedPath` 为容错与压缩留出通道**：当模型在线上吐出残缺 JSON 参数时，适配器不必当场崩盘，而是通过 `rawArgumentsError` 交由第 2 章主循环转成可恢复错误喂回模型；当大体积工具输出被卸载落盘后，`ToolResult.offloadedPath` 与 `Message.offloadedPath` 衔接，在第 3 章 Tier-1 压缩中保留磁盘指针，确保模型仍可按需回读原文。
- **`Message.provenance` 配合单调污点继承守住安全底线**：用户输入（`trusted_user`）与不可信外部内容（`untrusted_external`）在类型层面就被严格区分。但必须明确边界：**仅有 `provenance` 字段本身并不足以阻断「致命三要素」外泄**——它必须同时配合（1）对所有不可信外部输出实施**默认拒绝（fail-closed）标记**，以及（2）在上下文压缩与摘要生成时通过 `taintedPrivateData` 与 `compactedToolNames` 做**单调污点继承（monotonic taint carry-over）**，防止一轮摘要把私有数据或外部污点「洗白」（第 3 章与第 9 章完整实现）。

再看把三层边界彻底立住的两段核心契约——单方法模型供应商接口 `ModelProvider` 与九态显式终态 `StopReason`：

```ts
// code-examples/src/core/types.ts (L137-L151)
export interface ModelProvider {
  readonly name: string;
  generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>;
}

export type StopReason =
  | "completed"
  | "truncated"
  | "max_steps"
  | "doom_loop"
  | "budget_exceeded"
  | "hook_aborted"
  | "aborted"
  | "interrupted_for_approval"
  | "error";
```

这两段定义直接钉死了三层之间的隔离墙：

- `ModelProvider` 只有一个 `generate(request, signal)` 方法，并搭配 `ModelResponse.finishReason`（显式区分 `"stop"`、`"tool_calls"`、`"length"`、`"content_filter"` 与 `"error"`），避免因触及 `maxTokens` 截断或触发内容安全过滤而被误判为正常完成。只要守住这个单方法接口，Harness 内核就彻底独立于任何具体模型厂商。
- `StopReason` 用**九态联合类型**把正常完成（`completed`）、输出截断（`truncated`）、步数打满（`max_steps`）、死循环（`doom_loop`）、预算超限（`budget_exceeded`）、非预算 Hook 中止（`hook_aborted`）、主动取消（`aborted`）、审批挂起（`interrupted_for_approval`）与系统报错（`error`）完全摊在明面上，Control Plane 只需按 `stopReason` 分发后续状态流转，再也不用解析模糊的异常字符串。

有了 `ModelProvider` 这道隔离墙，我们立刻获得一个对工程质量至关重要的副产品：**全离线、100% 确定性的 Harness 单元测试能力**。真实大模型响应慢、花钱且带采样随机性；为此，[mock-provider.ts](../../code-examples/src/core/mock-provider.ts) 同时提供了测试替身与生产适配器两套实现：

1. **`ScriptedModelProvider`（`L8–L38`）——可控故障注入与不可变录像**：接收静态响应或动态回调构成的 `ScriptedTurn` 序列，可在毫秒级离线单测中精确编排「非法工具名 → 连续三次重复报错 → 触发外泄拦截」及 `AbortSignal` 抛出 `AbortError` 的全部分支；每次 `generate()` 在录制前会先执行 `structuredClone(request)` 深拷贝写入 `recordedRequests`，确保主循环后续向 `messages` 追加消息绝不污染早期录像，便于精准断言 `tools` 顺序逐字节一致、拒绝消息按 `toolCallId` 正确回填以及压缩后 Token 确实下降。
2. **`OpenAICompatibleProvider`（`L50–L206`）——零依赖教学与快速对接适配器**：基于 Node.js 原生 `fetch` 实现同一个 `ModelProvider` 接口，可快速对接 OpenAI Chat Completions、vLLM 或兼容网关。它透传 `AbortSignal`，提取 `prompt_tokens_details.cached_tokens` 填入 `cacheReadTokens`，对工具参数的 `JSON.parse` 做安全包裹（畸形或非对象 JSON 写入 `rawArgumentsError` 而非抛异常炸毁会话），并且**严格优先保留上游异常 `finish_reason`**（只要上游返回 `length`、`content_filter` 或未知错误状态，即使响应里同时附带 `tool_calls`，也绝不改写成 `"tool_calls"`，防止截断或安全拦截响应绕过主循环防线执行副作用）。**生产协议降级警示**：该适配器采用非流式 `/chat/completions` 最小公约数格式，便于理解最小闭环，但在真实多轮深度思考 Agent 中，把 Anthropic Messages（`thinking` 签名、`cache_control` 断点）、OpenAI Responses（加密推理项）或 Gemini（`thoughtSignature`）强行压成 Chat Completions 会触发 `400` 校验失败或缓存命中归零——生产环境应优先走各厂商原生协议透传（配合 `Message.reasoningBlocks` 保留不透明推理态），详见[第 12 章](../part-05-eval-observability/ch12-production-platform.md)。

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
| **生产基础设施平台** | 第 12 章 | 原生透传模型网关（中转代理）、Agent 上云预热与检查点、Harness 版本灰度 | `src/gateway/` |
| **协议、交互与端到端实战** | 第 13–16 章 | 无状态 MCP、AG-UI / A2UI 协议、人机交互控制面、Coding Agent 引导模式与企业退款闭环 | `src/protocols/`, `src/interaction/`, `src/examples/` |

地基已经打好，下一章我们先跑通 44 行的极简零抽象核心循环，再逐步掀开生产级 `runAgentLoop` 的引擎盖。

> **2026 生态版本快照**
>
> - **跨代不变的架构原则**：Workflow 与 Agent 的控制流分界、Model / Harness / Control Plane 三层契约解耦、Guides + Sensors 控制论模型、「外重内轻」的复杂度拆分、致命三要素的确定性拦截，以及「六级证据阶梯」终态验证——模型再迭代几代，这些工程底座依然成立。
> - **2026 年底的生态与基准快照**：`Freehand`（2026-12 v2）相对第一方重 Harness 平均 **+5.1 个百分点**的通过率提升与 45% 降本数据、Anthropic（2026-12-16）围绕长时自治会话总结的提示词衰减审计实践（如 `/doctor prompt-audit`）[20]、Anthropic Prompt Caching 的 0.1×/1.25×/2× 计费倍率、MIT 开源对照样本 `earendil-works/pi@cb45898` 与 `pingdotgg/t3code@42444929`，以及 MCP `2026-07-28` / ACP / AG-UI 与 OWASP Agentic Top 10（2026 版）均锚定于 2026 年生态状态；具体版本与一手出处统一维护在 [附录 B](../../appendix/appendix-b-references.md)，落地选型时请按最新官方文档复核费率与协议变更。

---

## 动手练习

以下练习全部锚定本书零依赖配套工程，请在 `code-examples/` 目录下以 `npm test` 验证每一步改动（先保证原始测试套件全绿，再开始动手）：

1. **验证非正常终态绝不误判为 `completed`**：打开 [types.ts](../../code-examples/src/core/types.ts)（`L129–L150`）对照 `ModelResponse.finishReason` 与九态 `StopReason` 契约，再到 [agent-loop.ts](../../code-examples/src/core/agent-loop.ts)（`L289–L360`）查看截断/异常终态工具拒执行与无工具调用分支的分流逻辑。随后在 [core-and-context.test.ts](../../code-examples/tests/core-and-context.test.ts) 中仿照 `finishReason: "length"` 的用例（`L79–L92`），新增一条返回 `finishReason: "content_filter"` 的 `ScriptedModelProvider` 断言，验证结果必为 `stopReason === "error"` 且 `errorMessage` 包含 `content_filter`。**验收目标**：运行 `npm test`，全部测试（含新增用例）通过。
2. **锁定入口 Guides 前馈约束（重名拒绝 + 码点排序 + 延迟隔离）**：阅读 [agent-loop.ts](../../code-examples/src/core/agent-loop.ts)（`L82–L94`），确认初始化阶段如何校验工具名唯一性、按码点排序并过滤 `deferred: true`。在 [core-and-context.test.ts](../../code-examples/tests/core-and-context.test.ts) 中新增一条离线单测：（a）传入两个同名 `RegisteredTool`，用 `assert.rejects` 断言抛出 `Duplicate tool registration`；（b）按 `[zeta, alpha]` 乱序注册两个普通工具和一个 `deferred: true` 的工具，通过 `provider.recordedRequests[0].tools` 断言实际发往模型的工具名严格为 `["alpha", "zeta"]`。**验收目标**：运行 `npm test` 全绿，体会如何用确定性单测零成本守住前馈契约。
3. **亲手走一遍「证据阶梯」差异**：对照 [types.ts](../../code-examples/src/core/types.ts)（`L17–L32`）的归一化 `TokenUsage` 契约，在本地临时改动 `AgentRunResult` 里的一个字段名（例如把 `totalUsage` 的某个属性改名），依次执行 `npm run typecheck` → `npm run build` → `npm test`，观察每一级究竟捕获了哪类错误；接着故意只修改一处运行时逻辑（例如把 [agent-loop.ts](../../code-examples/src/core/agent-loop.ts) `L346` 的 `"truncated"` 临时改为 `"completed"`），观察 `npm run typecheck` 和 `npm run build` 如何“一路绿灯”却在 `npm test` 处立刻翻红。**验收目标**：还原所有临时改动后重新执行 `npm test` 恢复全绿，亲手验证为什么“编译过了”远不等于“行为正确”。

---

## 本章参考与出处

[1] Xiang Deng et al. (2025-09-21). *SWE-Bench Pro: Can AI Agents Solve Long-Horizon Software Engineering Tasks?*. https://arxiv.org/abs/2509.16941 — 支撑第 1.1 节关于跨 41 个仓库 1,865 道长程软件工程难题的实证结论，说明前沿模型在长程多文件任务上仍显著低于短程基准分数。

[2] Chroma Research (2025-07). *Context Rot: How Increasing Input Tokens Impacts LLM Performance*. https://www.trychroma.com/research/context-rot — 支撑第 1.1 节关于 18 个主流模型随输入增长出现非均匀性能退化的实证依据。

[3] Anthropic (2024-12). *Building effective AI agents*. https://www.anthropic.com/research/building-effective-agents — 支撑第 1.1–1.2 节关于区分 Workflow 与 Agent、以及提倡从简单可组合模式起步而非盲目引入重型框架的核心论断。

[4] OpenAI (2026). *Harness engineering: leveraging Codex in an agent-first world*. https://openai.com/index/harness-engineering/ — 支撑第 1.1 节关于 Agent-First 时代工程师工作重心转向构建约束、反馈回路与验证环境（Harness）的论述。

[5] Birgitta Böckeler (2026), published on `martinfowler.com` (Martin Fowler's site). *Harness engineering for coding agent users*. https://martinfowler.com/articles/harness-engineering.html — 支撑第 1.1 节将 Harness 定义为前馈约束（Guides）与反馈回路（Sensors）控制系统的核心心智模型。

[6] `AGENTS.md` Open Standard. https://agents.md — 支撑第 1.1 节中作为前馈约束（Guides）的仓库级编码 Agent 契约文件标准。

[7] John Yang et al. (2024-05-06). *SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering*. https://arxiv.org/abs/2405.15793 — 支撑第 1.1 节关于 Agent-Computer Interface（ACI）证明窄工具接口与反馈设计显著提升解决率的论据。

[8] OpenAI (2025). *A Practical Guide to Building Agents*. https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf — 支撑第 1.2 节关于单/多 Agent 编排边界、护栏分层与人机介入触发条件的工程框架。

[9] Anthropic (2025). *How we built our multi-agent research system*. https://www.anthropic.com/research/multi-agent-research-system — 支撑第 1.2 节关于多 Agent 系统 Token 消耗约为常规聊天 15× 及主编排+隔离检索子 Agent 适用场景的公开数据。

[10] Shunyu Yao et al. (2024-06-17). *τ-bench: A Benchmark for Tool-Agent-User Interaction in Real-World Domains*. https://arxiv.org/abs/2406.12045 — 支撑第 1.2 节关于强规则业务场景下引入 `pass^k` 衡量同一任务重复试验一致性的论点。

[11] Walden Yan / Cognition (2025-06). *Don't Build Multi-Agents*. https://cognition.com/blog/dont-build-multi-agents — 支撑第 1.2 节决策矩阵中关于并行写入型多 Agent 易产生隐式架构分歧与共享上下文断裂的警示。

[12] Agent Client Protocol (ACP) — Zed & JetBrains. https://agentclientprotocol.com/get-started/introduction — 支撑第 1.3 节 Control Plane 面向 IDE/编辑器解耦编码 Agent 的开放协议说明。

[13] Agent-User Interaction (AG-UI) Protocol. https://docs.ag-ui.com/introduction — 支撑第 1.3 节 Control Plane 面向前端实时双向流与进度同步的交互协议说明。

[14] Model Context Protocol Specification (`2026-07-28`). https://modelcontextprotocol.io/specification/2026-07-28 — 支撑第 1.3 节 Control Plane 开放协议栈中关于工具与上下文连接标准 MCP 的引用。

[15] Rich Sutton (2019-03-13). *The Bitter Lesson*. http://www.incompleteideas.net/IncIdeas/BitterLesson.html — 支撑第 1.4 节关于避免在 Harness 中硬编码脆弱领域启发式、顺应通用算力与模型能力演进的「薄 Harness」哲学。

[16] Zezi Zeng et al. (XJTU, ZJU, Fudan University, Microsoft; 2026-12-01, v2 修订于 2026-12-09). *Freehand: The Bitter Lesson Comes to Agent Harnesses*. https://arxiv.org/abs/2612.02442 — 实证前沿强模型上极简 Harness（Shell + 自编辑记忆 + 资源表）在全部 11 组评测中平均较第一方重 Harness 高 5.1 个百分点、降本 45%（v1 曾报告 49%，v2 与项目页统一为 45%），受控并排复测子集中其余重型 Harness 慢 17%–62%；而面对较弱模型时，第一方重脚手架重新胜出（开源实现：https://github.com/microsoft/FreeHand ）。

[17] Simon Willison (2025-06-16). *The lethal trifecta for AI agents: private data, untrusted content, and external communication*. https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/ — 支撑第 1.4–1.5 节关于「致命三要素」静默数据外泄模型及 `Message.provenance` / 单调污点继承字段的设计动因。

[18] OWASP GenAI Security Project (2025-12-09). *OWASP Top 10 for Agentic Applications for 2026*. https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/ — 支撑第 1.4 节关于 ASI01–ASI10 自主 Agent 系统性风险与安全边界不可省略的论据（发布于 2025 年 12 月 9 日）。

[19] Anthropic. *Prompt caching — Claude Platform Docs*. https://platform.claude.com/docs/en/build-with-claude/prompt-caching — 支撑第 1.5 节关于 Cache Read 为基准输入价 0.1×（省 90%）、5 分钟 TTL 写入 1.25× 及 1 小时 TTL 写入 2× 的官方计费规则。

[20] Lydia Hallie / Anthropic (2026-12-16). *Rethinking Claude Code best practices*. https://claude.dev/blog/rethinking-claude-code-best-practices/ — 支撑第 1.4 节关于随模型演进精简过时仓库指令（仅留代码库不可推断事实、将确定性检查移交 Linter/Hook）及使用 `/doctor prompt-audit` 审计的一手实践指南。
