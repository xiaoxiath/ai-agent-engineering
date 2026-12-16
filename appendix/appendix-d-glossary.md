# 附录 D：中英文核心术语表

为保持全书概念精确无歧义，本表按英文术语字母顺序收录全书核心工程词汇、统一中文译法、首次主讲章节与工程边界。

| 英文术语 | 本书中文译法 | 首次出现 | 核心含义与工程边界 |
|---|---|---|---|
| **A2A (Agent2Agent Protocol)** | Agent 间互操作协议 | 第 13 章 | 面向异构、跨系统 Agent 间能力发现（Agent Card）与任务委派的开放协议（原 IBM ACP 已并入此体系）。 |
| **A2UI (Agent to User Interface)** | 声明式生成式 UI 协议（Google） | 第 13 章 | 坚持 "Data, not code" 的声明式界面载荷规范（v1.0，Apache 2.0）：Agent 流式输出 `createSurface` / `updateComponents` / `updateDataModel` 纯 JSON 与 `@path` 绑定，由客户端信任目录渲染原生组件，大幅降低任意脚本注入风险。 |
| **AAIF** | Agentic AI Foundation | 第 4 章 | Linux 基金会下设的厂商中立开放治理组织，截至 2026-10-22 共托管 10 个核心项目：MCP、A2A、`AGENTS.md`、Agent Skills、goose、Open Responses、OpenEnv、OpenSandbox、agentgateway 与 Agent Router。 |
| **ACI (Agent-Computer Interface)** | 面向 Agent 的计算接口（ACI） | 第 1 章（主讲第 4 章） | 专为 LLM 设计的窄而防错的工具接口、返回格式与错误反馈契约（Yang et al., SWE-agent, 2024）。 |
| **ACL / ReBAC (Pre-filter)** | 文档级权限过滤 / 关系型访问控制 | 第 5 章 | 企业检索与记忆系统的防越权底线：在向量与 BM25 召回前强制执行主体权限预过滤（Pre-filter）与已授权子集 IDF 计算，高敏场景叠加 Zanzibar/ReBAC 批量复核（配补召回循环）或运行时委派身份（OBO）直查源系统。 |
| **ACP (Agent Client Protocol)** | Agent 客户端协议（Zed / JetBrains） | 第 13 章 | 解耦代码编辑器/IDE 与编码 Agent 进程的开放标准（常被称为 AI 编程 Agent 界的 LSP），注意与已并入 A2A 的旧版 IBM ACP 区分。 |
| **Agent Harness** | Agent 约束框架（Harness） | 第 1 章 | 包裹在模型外部的确定性软件外壳（循环、工具、上下文管理、验证回路与 Hook 约束），决定 `Agent = Model + Harness` 的可靠性上限。 |
| **Agent Skills (`SKILL.md`)** | Agent 技能标准 | 第 4 章 | 以 YAML Frontmatter + Markdown 指令 + 随附脚本构成的三级渐进披露能力包开放标准（2026-10 捐赠至 Linux Foundation AAIF）。 |
| **`AGENTS.md`** | 仓库级 Agent 契约 | 第 1 章 | 放置在代码库中、面向编码 Agent 说明构建/测试规范与约束的开放标准文件（AAIF 托管）。 |
| **AG-UI** | Agent-用户交互协议 | 第 13 章 | 由 CopilotKit 发起的传输层无关（常见默认 HTTP SSE，亦支持 WebSocket/Webhook）交互层协议：推送工具状态与增量状态补丁（`STATE_SNAPSHOT` / `STATE_DELTA`），配合帧级复合游标断线续传与客户端 HTTP 请求输入实现人工审批与中途纠偏。 |
| **Benchmark Gaming / Reward Hacking** | 评测作弊 / 奖励黑客 | 第 10 章 | Agent 绕过任务本意，通过偷看 Git 历史、修改测试脚本或利用隔离缺陷骗取评测通过的行为。 |
| **Cache-Affinity Routing** | 缓存亲和粘滞路由 | 第 12 章 | 在合规与能力硬过滤之后，按会话或稳定前缀指纹（如 HRW 哈希 + 租约 TTL）将同一多轮对话稳定路由到同一上游部署/账号，保住 Prompt Caching 90% 读折扣。 |
| **CaMeL (Capabilities for Machine Learning)** | 控制流与数据流分离防注入架构 | 第 9 章 | Google DeepMind（`arXiv:2503.18813v2`）提出的双模型安全架构：特权规划模型仅看可信输入并生成受限程序，隔离模型处理不可信外部数据，通过字段级数据血缘与能力策略在确定性解释器层阻断提示注入提权。 |
| **Code Mode (Cloudflare)** | 代码模式（Cloudflare） | 第 4 章 | Cloudflare 提出的工具编排范式：不在上下文中展开大量工具 Schema，而是在隔离沙箱（如 V8 Isolate）中执行模型生成的 JavaScript 直接调用类型化 API/MCP 规范接口，以代码组合替代逐轮工具往返。 |
| **Compaction** | 上下文压缩 | 第 3 章 | 接近窗口预算时，将冗长历史工具输出裁剪或把早期对话折叠为结构化交接摘要的过程（须单调保留污点与工具配对）。 |
| **Confused Deputy** | 困惑代理人漏洞 | 第 9 章 | 高权限 Agent（如手握企业内网工具令牌的代理）受到低信任外部数据诱导，以自身高权限替攻击者执行未授权写操作或外泄数据的典型提权故障。 |
| **Context Engineering** | 上下文工程 | 第 3 章 | 动态编排模型每一步推理所见 Token 集合的工程实践（静态前缀保护、按需加载、压缩、外部卸载与上下文隔离）。 |
| **Context Rot** | 上下文腐化 | 第 1 章（主讲第 3 章） | 随着输入上下文增长，即使远未触及模型标称窗口上限，检索与推理准确率仍持续非均匀退化的现象（Chroma Research, 2025）。 |
| **Control Lease (`epoch` / `draining`)** | 共享资源共驾租约 | 第 14 章 | 人机共享浏览器或桌面视口时的互斥所有权协议：接管瞬间递增单调 `epoch` 拒绝旧队列点击、`draining` 排空在途操作，交还后递增 `domRefVersion` 强制 Agent 重新观察页面。 |
| **Control Plane** | 控制面 | 第 1 章 | 位于单会话 Harness 与数据/执行面之上的编排与治理中枢，负责多会话并发、事件溯源、持久执行、租约围栏、策略/预算下发、Worktree 隔离与多端协议状态同步。 |
| **Doom-Loop Guard** | 死循环熔断守卫 | 第 2 章 | 对每轮工具调用批次做规范化哈希指纹追踪，连续重复相同 `(tool, args)` 达到阈值时强制终止循环并返回显式 `doom_loop` 终态，避免静默空烧预算。 |
| **Durable Execution** | 持久执行 | 第 8 章 | 通过事件溯源、日志化检查点与幂等副作用记录，使长程任务在进程崩溃或跨天等待人工审批后可无损恢复的执行模型。 |
| **Event Sourcing** | 事件溯源 | 第 8 章 | 将 Agent 会话的每一次模型响应、工具调用、审批裁决与状态变迁按单调递增序号仅追加落盘（Append-Only），通过重放事件重建投影状态并支撑审计与回放。 |
| **Fail-Closed** | 默认闭环拒绝 | 第 1 章（主讲第 9 章） | 遇未知工具、缺失用量遥测、损坏检查点、超时审批或对账结果不明时默认拒绝并停机告警的安全设计原则，宁可中断也不静默放行高危副作用。 |
| **Generator-Verifier** | 生成器-验证器模式 | 第 7 章 | 将产出改动（Generator）与独立校验/盲审（Verifier）解耦到独立上下文甚至异构模型家族，避免同上下文自审的迎合偏见与盲区共振。 |
| **Git Worktree** | Git 工作树隔离 | 第 7 章 | Git 原生支持从同一仓库检出多个独立工作目录与分支的机制，用于防止多写 Worker 并发修改同一代码库时产生文件覆盖冲突（注意并非 OS 安全沙箱）。 |
| **Handoff** | 专员交棒 / 控制权移交 | 第 7 章 | 多 Agent 或人机协同中将当前会话后续控制权移交给领域专员 Agent（或从云端沙箱交回本地终端）的模式，须显式裁剪输入过滤以防权限或噪音外溢。 |
| **Harness Bundle** | 不可变 Harness 发布包 | 第 12 章 | 将系统提示词、工具 Schema、压缩阈值、缓存 TTL 与模型版本打包为单一不可变版本标识，配合灰度评测与在途会话钉住（Session Pinning）实现可回滚发布。 |
| **HITL (Human-in-the-Loop)** | 人在回路 | 第 1 章（主讲第 9 章） | 在不可逆、高风险或策略受限动作前暂停执行并交由人类审阅结构化原始参数后签发强绑定凭证恢复的人机协作机制。 |
| **IOM (Interaction Object Model)** | 交互对象模型 | 第 14 章 | 将人机协作从纯事件流升维为五类一等控制面对象（`Status` 注意力投影、`Request` 持久化阻塞实体、`Artifact` 版本化产物、`Steering Input` 幂等命令队列、`Control Lease` 共驾租约）的工程模型。 |
| **Idempotency Key** | 业务幂等键 | 第 8 章 | 绑定到不可变业务实体（如 `(tenantId, refundRequestId)` 而非可变金额或会话 ID）的去重标识，配合写前 `pending` 意图与下游 `reconcile()` 实现端到端等效一次执行。 |
| **KV Cache / Prompt Caching** | KV 缓存 / 提示词前缀缓存 | 第 1 章（主讲第 3 章） | 推理引擎复用相同请求前缀的注意力键值计算结果，显著降低首 Token 延迟与输入成本（要求前缀字节级稳定）。 |
| **`lease_epoch` (Fencing Token)** | 租约纪元 / 围栏令牌 | 第 8 章 | 单调递增的 Worker 持锁代次编号；旧 Worker 在 GC 暂停或抢占后携带过期 `lease_epoch` 发起的迟到写操作会被存储层与工具网关硬拒绝，彻底阻断脑裂双写。 |
| **Least Agency** | 最小代理权 | 第 9 章 | 最小权限原则在 Agent 领域的延伸：仅授予完成当前任务必需的最小工具集、数据域与自治幅度。 |
| **Lethal Trifecta** | 致命三要素 | 第 1 章（主讲第 9 章） | 私有数据访问、不可信外部内容暴露、外部通信出口三者同处一个 Agent 上下文时引发的静默数据外泄结构性风险（Simon Willison, 2025）。 |
| **MCP (Model Context Protocol)** | 模型上下文协议 | 第 13 章 | 连接 Agent 与外部工具、数据源的 JSON-RPC 2.0 开放协议；`2026-07-28` 版转向无状态 Streamable HTTP 与扩展插件模型。 |
| **MCP Apps (`SEP-1865`)** | MCP 沙箱微应用扩展 | 第 13 章（主讲第 14 章） | 官方 `io.modelcontextprotocol/ui` 扩展：允许工具通过 `ui://` 资源返回运行在 CSP 沙箱 iframe 中的交互式微应用，经 JSON-RPC 与宿主通信并保留纯文本渐进降级；回写模型上下文须打 `untrusted_external` 污点。 |
| **MCP Elicitation** | MCP 结构化人机追问 | 第 13 章 | MCP `2026-07-28` 客户端原语，允许工具服务端在活跃请求内按 Form Mode（JSON Schema 表单）或 URL Mode（外带 OAuth/支付页）暂停收集用户输入，与不可逆高危操作的强绑定审批凭证严格解耦。 |
| **MCP Tool Poisoning / Rug Pull** | MCP 工具投毒 / 定义拉地毯 | 第 9 章 | 恶意或被劫持的 MCP Server 在工具描述元数据或返回值中嵌入注入指令，或在初次审核通过后静默篡改工具定义。 |
| **MicroVM** | 微虚拟机 | 第 6 章 | 基于硬件虚拟化（如 KVM）且为每个沙箱提供独立 Linux 内核的轻量虚拟机（代表实现 AWS Firecracker）。 |
| **Native Passthrough** | 原生协议透传（模型网关） | 第 12 章 | 模型网关「只观测不篡改」的核心原则：直通厂商原生端点、版本头、推理加密签名与缓存断点，避免强转统一格式导致的协议降级与签名失效。 |
| **OTel GenAI SemConv** | OpenTelemetry GenAI 语义规范 | 第 11 章 | CNCF 制定的厂商中立 LLM/Agent 遥测属性与指标命名规范（`gen_ai.*` 命名空间）。 |
| **PAI / LifeOS** | 个人 AI 基础设施 | 第 5 章 | 以本地纯文本 Markdown 与 Git 仓库承载长期目标、记忆与技能的 Text-First 个人 Agent 组织范式（Daniel Miessler）。 |
| **`pass@k` vs `pass^k`** | 能力上限 vs 连续一致性 | 第 10 章 | `pass@k` 衡量独立尝试 $k$ 次至少成功一次的概率；`pass^k` 衡量独立尝试 $k$ 次全部成功的概率（Yao et al., τ-bench, 2024），更贴近生产可靠性。 |
| **`ProgrammaticToolBridge`** | 编程式工具桥接（本书参考实现） | 第 4 章 | 本书 `code-examples/src/tools/ptc-runner.ts` 对 PTC/Code Mode 的零依赖本地参考抽象，演示 `allowedCallers` 闸门、调用配额、宿主机 `HarnessHooks` 策略校验、`EventBus` 审计与中间结果旁路上下文（生产多租户须把脚本放入隔离沙箱经 RPC 通信）。 |
| **Prompt Injection (Indirect)** | 间接提示注入 | 第 9 章 | 攻击者将恶意指令埋入网页、邮件、工单或工具输出等外部数据中，利用大模型无法从机制上区分指令与数据的弱点劫持 Agent 后续工具调用。 |
| **PTC (Programmatic Tool Calling, Anthropic)** | 编程式工具调用（Anthropic） | 第 4 章 | Anthropic 提出的容器内脚本编排模式：模型在代码执行容器中编写脚本并发调用经 `allowed_callers` 开放的工具，原始中间结果旁路上下文、仅回传浓缩摘要；注意 `allowed_callers` 为平台路由声明，**不构成独立安全授权边界**，宿主机仍须强制策略鉴权。 |
| **RRF (Reciprocal Rank Fusion)** | 倒数名次融合 | 第 5 章 | Cormack 等人（SIGIR 2009）提出的多路排序融合算法 $\sum 1/(k + \text{rank}_r(d))$（常取 $k=60$），摒弃不可比原始分值、仅按正分有效榜单名次融合 BM25 与向量召回。 |
| **Rubber-Stamp Rate** | 橡皮图章率 | 第 14 章 | 审批耗时低于启发阈值（如 `< 2s`）即点击批准的占比；指标飙升表明审批疲劳失控、人类已停止审阅真实参数，必须提高工具可逆性以削减低价值弹窗。 |
| **SecretRef (Out-of-Band Secret)** | 旁路单次秘密引用 | 第 14 章 | 独立于聊天记录与通用事件流的凭证交付通道：用户通过原生掩码卡片输入密码/Token 后由保管库存证并签发单次不透明 `SecretRef`，供受控工具消费即毁，模型全程物理不可见。 |
| **SSE Commit Point** | 流式响应提交点 | 第 12 章 | 模型网关划分故障切换边界的状态机节点：**尚未提交且上游错误可重试**（`PRE_COMMIT`，受 64 KiB 有界缓冲上限约束，超限或遇不可重试 4xx 将提前提交）时可安全切换备用上游；进入 `COMMITTED` 态后严禁静默重放造成双写或内容撕裂。 |
| **Steering / Follow-Up** | 运行中抢占引导 / 回合尾续接 | 第 2 章 | 在长周期 Agent 循环中向 `SteeringQueue` 投递用户新指令的两种语义：`steer` 在当前工具批安全闭合后插入纠偏，`followUp` 待当前主任务收束后再延续执行。 |
| **Subagent** | 上下文隔离只读子智能体 | 第 7 章 | 由主循环派生、在独立干净上下文中执行只读调研/检索并仅回传精炼结论的子会话单元（须继承父会话安全污点，不得成为洗白通道）。 |
| **TOCTOU (Time-of-Check to Time-of-Use)** | 检查时与使用时竞态 | 第 8 章 | 安全校验或锁过期检测与后续实际执行/删除之间存在时间窗，被并发进程穿插修改状态引发的竞态漏洞（如固定路径锁 `unlink` 误删新锁或符号链接偷换）。 |
| **TOFU (Trust On First Use)** | 首次信任并固定指纹 | 第 9 章 | 首次接入外部 MCP Server 时由人工核验并记录每个工具的 SHA-256 描述与副作用指纹，后续运行若发生静默漂移立即拒载（防 Rug Pull）。 |
| **Trajectory** | 执行轨迹 | 第 10 章 | Agent 从收到任务到结束期间产生的可观测的消息序列、工具调用、环境观测与状态迁移记录。 |
| **Transactional Outbox** | 事务性发件箱模式 | 第 8 章 | 在同一数据库事务内原子提交状态事件与待执行的外部副作用任务，由后台消费器配合幂等键异步派发，避免“记账成功但发外部请求崩溃”造成状态撕裂。 |
| **Turn-End Checkpoint** | 回合末检查点 | 第 12 章 | 云端 Agent 在每回合工具批收束后同步落盘「事件流/对话状态 + 工作区增量快照」的策略，兼顾断线/Spot 抢占恢复能力与快照写入开销。 |
| **UI View Projection (L0–L3)** | UI 信息架构与四级可见性投影 | 第 14 章 | 将权威事件流通过纯函数投影为高信噪比界面的分层契约：L0（待审批/终局错误/运行中）穿透一切折叠，L1 呈现默认摘要与绑版本交付证据，L2 按需折叠只读探索与思考过程（先聚合后过滤），L3（密钥与模型专用注脚）在服务端出站前物理剥离。 |
| **Warm Pool** | 预热沙箱池 | 第 12 章 | 云端沙箱平台预先启动好基础镜像、仓库增量快照与依赖缓存的同质 MicroVM / 容器池；结合外部零凭证 Egress Proxy 使池内实例不带租户密钥，实现秒级认领。 |
| **Write Gate** | 记忆写门禁 | 第 5 章 | 在向长期记忆落盘前校验数据来源信任级别（`provenance`）与时效元数据的确定性闸门，阻断 `untrusted_external` 文本借长期记忆实现跨会话持久化投毒（OWASP ASI06）。 |
| **ZDR (Zero Data Retention)** | 零数据留存合规边界 | 第 12 章 | 模型供应商承诺不留存或训练请求/响应载荷的合规契约；在模型网关路由中属于硬过滤条件，故障切换宁可返回 `503` 也绝不降级到非 ZDR 上游。 |
