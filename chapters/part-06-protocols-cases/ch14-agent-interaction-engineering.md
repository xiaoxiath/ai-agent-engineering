# 第 14 章：Agent 交互工程 —— 从对话框到可控的人机协作系统

> **开篇故障现场（教学合成场景）**：一家研发团队给内部多 Agent 工作台接上了流畅的流式对话框和 AG-UI 推送。周五下午，一位工程师同时跑着 8 个 Agent：一个改代码、一个跑集成测试、一个处理退款工单、一个在共享浏览器里填后台表单。十分钟内事故接连发生——第一，退款审批卡被刷屏的工具日志顶出屏幕，等他三小时后看到时订单状态早已变更；第二，他在手机端顺手点了批准，回到电脑前桌面端卡片居然还亮着，手滑再点一次差点触发二次动作；第三，他看到数据库重构 Agent 即将执行迁移，在输入框急喊「先别动数据库」，界面显示已发送，Agent 却把当前批次里排好的写库工具全部跑完才回复「好的，我接下来不再动数据库」；第四，共享浏览器遇到验证码，他刚接管准备手动点登录，后台迟到的 Agent 点击事件把刚填的表单清空提交了。当晚复盘发现：模型理解了每一句话、工具协议全合规、事件存储零丢包——**真正出问题的，是系统从未把「人类如何观察、纠偏、审阅、授权、接管与恢复」设计成一等工程契约。**

序言第一条工程信念写道：**「外重内轻：把复杂度留给人类交互，把简洁留给模型内核。」** 前 13 章我们把「内」——单会话 Harness、上下文压缩、记忆隔离、沙箱、事件溯源、安全策略、评测、模型网关与开放协议线缆——逐层夯实。本章专门补齐「外」：**不造第四层框架**，依然坚守 `Model + Harness + Control Plane` 三层解耦公式，但换到**人类操作者**的视角，系统回答不同形态的 Agent 究竟如何设计交互对象、状态机与三层协作边界。

---

## 14.1 为什么「纯对话框」承载不了生产级 Agent

聊天框（Chat Box + 流式 Markdown）是为「一问一答、无副作用、单轮同步」的文本问答发明的。把它硬套到会改代码、调 API、跑十分钟、同时开八路的生产 Agent 上，会系统性暴露出六类工程失效（工程经验）：

1. **时间线即状态，阻塞请求被刷屏淹没**：把审批、提问、报错和普通日志混进同一条滚动消息流，人类根本分不清哪几个任务在干活、哪几个卡在等自己。
2. **单输入框混杂三种截然不同的用户意图**：当 Agent 正在执行一批工具，用户输入「先别动数据库」，系统其实面临三种完全不同的语义：

| 人类真实意图 | 对应的控制面原语 | 界面必须给出的诚实反馈 |
| :--- | :--- | :--- |
| **改变下一轮思路** | `steer`（运行中引导） | 已排队，将在**当前工具批次结束后**注入上下文 |
| **立刻停下手头工作** | `interrupt`（两阶段停止） | 正在请求停止，已启动操作需排空；超时提供 **Force stop** |
| **从此刻起禁止某类写操作** | `revoke_capability`（即时撤权） | 已写入执行策略拦截后续新调用，正在核对在途操作 |

仅靠第 2 章的 `SteeringQueue` 把自然语言塞进下一轮 Prompt，**绝不能替代即时撤权策略**——自然语言影响模型下一轮推理，但必须立刻生效的红线约束只能进确定性执行策略。

3. **缺少产物锚点，把审阅税全部转嫁给人类**：如果方案（Plan）、代码 Diff、文档改动和页面预览都只是一坨聊天文本，人类就得在几千行日志里人肉拼凑「它到底改了什么、没改什么」。
4. **单向门架构催生审批疲劳**：没有每轮 Checkpoint、Git Worktree、会话树分叉和 Undo 窗口，系统只能把每个微操作都做成弹窗确认——结果人类在 20 次弹窗后进入机械连点模式，安全门禁形同虚设（衔接第 9 章 ASI09 与审批疲劳）。
5. **注意力消耗随并发会话数线性爆炸**：每多开一个后台 Agent，如果都要人自己切窗口轮询进度，并发上限很快撞死在人类带宽上。
6. **把模型的自我陈述当成权威状态**：界面如果直接根据模型输出的「我已经帮你退款成功 / 已停止」亮绿灯，而不是依据确定性工具回执与状态机事件渲染，必然制造危险的状态失真。

---

## 14.2 交互设计坐标系、可逆性兑换律与八条不变量

设计一款生产 Agent 的交互方案，第一步不是挑前端组件库，而是先回答六个分类维度：**人在场度**（同步 / 监督 / 离开 / 缺席）、**操作载体**（对话 / 代码 / 文档画布 / 浏览器 / 业务单据）、**行动所有权**（人主导 / 人机共驾 / 代理执行）、**操作可逆性**（只读 / 本地可逆 / 外部可补偿 / 不可逆）、**并发规模**（单任务 / 多线程 / 多用户）与**延迟容忍度**（即时 / 秒级 / 分钟级 / 跨天）。

把最核心的两个维度——**「人的在场度 × 操作后果」**——铺成 4×4 坐标系，就能直接定位绝大多数 Agent 场景的正确交互形态（图 14-1）：

![图 14-1：Agent 交互设计坐标系与可逆性兑换律](../../assets/diagrams/ch14-interaction-coordinate-plane.svg)

这张坐标系背后藏着一条极其值钱的工程规律——**可逆性兑换自主度定律（工程经验）**：

> **每把一项动作通过工程设施向上提升一级可逆性（`L3 不可逆 → L2 可补偿 → L1 本地可逆`），同步审批门槛就能合法下降一级。**

- 把直接 `rm -rf`（L3 必批）改造成「移入 `_to-clean/` 暂存区」（L1 本地可逆，见第 16 章零 Mock 实验），就能把高频清理从强阻塞变成事后复核；
- 把直接改 `main` 分支（L3 必批）改造成「Git Worktree 隔离 + 每轮隐藏 Checkpoint + Draft PR」（L1），就能放心让 Coding Agent 在后台连跑 20 分钟；
- 正如 T3 Code 仓库规范 `AGENTS.md` 中的一句工程铁律 [6]：*「Every way in needs a way out and a way to see it… A one-way door is a bug.」* Checkpoint、Worktree、树状会话和 5 秒 Undo 不是锦上添花的 UI 装饰，而是**合法购买 Agent 自主度的核心基础设施**。

围绕这套坐标系，任何生产级 Agent 交互层都必须守住 **八条工程不变量**：

1. **可见状态必须源自可核验事实**：进度条、成功绿标与测试通过只能由确定性事件驱动，绝不由模型自述文本驱动。
2. **五段承诺严格分开记账**：`用户点击 → 控制面已记录（answered）→ Provider 已收到（delivered）→ 工具已执行 → 外部结果已验证（executed）`，任两步不得混为一谈。
3. **用户输入带明确作用域与生效时机**：每条命令必须绑定 `commandId`、目标会话与版本，消费前尽量让用户看见、修改和撤回。
4. **注意力是比 Token 更稀缺的预算**：常规进度沉淀进时间线，只有「需要人类决策 / 出现失败 / 交付关键成果」才主动打断；后台正常运行时保持静默。
5. **渐进披露守住不可折叠底线**：日志与成功工具调用可以一路折叠到极简模式（Zen），但**待处理的审批、提问与报错永不折叠**。
6. **可变共享资源单时刻唯一所有权**：共享浏览器、终端与画布通过单调递增 `epoch` 仲裁控制权，切主瞬间作废旧代次排队动作。
7. **四类阻塞请求彻底隔离**：`question`（业务澄清）、`approval`（动作授权）、`secret`（凭证交付）、`takeover`（资源接管）拥有各自独立的数据流与状态机——**回答业务问题绝不能隐式生成执行授权**。
8. **诚实反映底层能力与预览边界**：崩溃后不可恢复的请求明确标为 `not_resumable`；截断的 Diff 必须明示截断边界；无 UI 的 CI/Headless 环境一律 Fail-Closed 拒绝需要人工确认的动作。

---

## 14.3 交互对象模型（IOM）与四条逻辑通道

既然「纯事件流」扛不住多端协作，Control Plane 应该维护哪几个一等数据结构？综合 `pi`（锚定提交 `cb45898` [5]）与 `t3code`（锚定提交 `42444929` [6]）两个真实生产代码库的源码实践，可提炼出**五大交互对象模型（Interaction Object Model, IOM）**与**四条逻辑通道**（图 14-2）：

![图 14-2：人机交互工程三层穿透架构与四条逻辑通道](../../assets/diagrams/ch14-human-agent-interaction-architecture.svg)

### 五大一等交互对象（IOM）

1. **`Status`（注意力投影）**：从底层事件与未决请求归约出的紧凑状态机 `idle | working | blocked{permission|question|auth|secret|takeover} | done | error`。在 `pi` 源码 `packages/tui/src/program-status.ts` 与 `program-status-reporter.ts` 中，终端通过 `OSC 7501` 向上层多路复用器上报该状态，并严格执行**隐私白名单**：只报会话名、弹窗标题或错误首行，**用户 Prompt 与模型正文永不上报** [5]。
2. **`Request`（持久化阻塞实体）**：把「弹窗」升级为带 `id`、生命周期、有效期 `expiresAt` 与 `responseCapability`（`live | message | not_resumable`）的服务端实体（见 `t3code` `packages/contracts/src/orchestrationV2.ts` [6]）。客户端重启或换手机打开后，不需要猜测该请求还能不能点——权威能力由服务端直接声明。
3. **`Artifact`（可寻址协作产物）**：Plan、按执行轮次切分并剔除 `git pull`/`merge` 噪音的 `ThreadTurnDiff`（`t3code` `checkpointDiff.ts` [6]）、Canvas 文档与浏览器预览。所有产物带版本号与选区/行级评论锚点，支持局部审阅与回滚，并在超长截断时显式标出未展示边界。
4. **`Steering Input`（带投递语义的命令队列）**：每条运行中插话携带唯一 `commandId` 与修订号，严格区分「网络重试（同 `commandId` 幂等去重）」与「用户有意连发两条相同指令（不同 `commandId`）」。`pi` 的 `interactive-mode.ts` 允许在消费前将排队文字取回编辑，而 `t3code` 的 `useQueuedRunEdit.ts` 在另一端抢先消费后拒绝陈旧编辑并保留本地草稿 [5][6]。
5. **`Control Lease`（共享资源共驾租约）**：显式记录 `owner`（`agent | human | unclaimed`）、单调 `epoch`、`phase`（`active | draining`）与 `domRefVersion`，用于共享浏览器与桌面接管（见 §14.5 剖析）。

### 四条逻辑通道与状态投影公式

前端界面不应自行维护另一套业务真相，而应作为权威状态的受控投影（工程经验）：

$$\text{Client View} = \text{Project}(\text{Authoritative State},\; \text{Principal Scope},\; \text{Client Capabilities}) + \text{Local Uncommitted Draft}$$

同一份任务状态，在桌面工作台投影为完整 Diff 与终端，在手机投影为摘要与一键审批卡，在 IM 投影为原地更新卡片，在无头 CLI 投影为单行状态与 Fail-Closed 门禁。背后的数据流在逻辑上必须切分为 **四条通道**：

- **① 命令通道**：`steer / interrupt / approve / answer / take_control`——强制幂等 `commandId`、可信接入层注入真实身份、返回确定性回执；
- **② 事实事件通道**：请求创建、授权裁决、工具执行、外部回执——严格有序持久化，配合第 13 章 AG-UI 复合游标与快照基线恢复；
- **③ 临时展示通道**：Token 流式增量、终端滚动日志、光标与预览帧——**异步非阻塞派发**，允许合并与降采样，绝不允许慢 WebSocket 前端反压拖死核心执行循环（弥补第 2 章教学版 `EventBus.emit()` 顺序 `await` 的生产边界）；
- **④ 独立秘密旁路通道**：当 Agent 需要用户提供密码、API Token、2FA 验证码或 `sudo` 口令时，**严禁在聊天框明文索取**。参考 `t3code` 的 `secretRequest.ts` 与 `SecretRequests.ts` [6]，宿主弹出原生掩码卡片，把秘密值写入隔离保管库并仅向会话回传单次不透明引用 `SecretRef`（消费即销毁、超时失效），受控工具通过内存或 `0600` 临时文件消费——**模型上下文、聊天记录与通用事件日志全程物理不可见**。

> **真实跨层链路样本（`pi@cb45898` × `t3code@42444929`）** [5][6]：
> `pi` 核心扩展把交互意图抽象为与像素无关的 `ExtensionUIContext`（`select / confirm / input / editor / notify / setWidget`）：本地跑 TUI 时渲染终端弹窗；无 UI 时切到 `noOpUIContext`，其中 `confirm` 硬编码返回 `false`（Fail-Closed）；挂在 `t3code` 下以 RPC 模式运行时，工具调用前的 `ctx.ui.confirm()` 自动序列化为 `extension_ui_request`，经 T3 适配器转化为持久化的 `approval_request` 推送到桌面与手机端，用户批准后再经事务性 `EventSink` 与 `EffectWorker` 发回 `extension_ui_response` 放行执行。**一条链路同时印证了「意图抽象、协议承载、跨端投影、失败诚实降级」四项原则。**

---

## 14.4 六类主流 Agent 形态的交互工程方案

不同形态的 Agent，人类在场度、载体与风险截然不同，绝不能套用同一套聊天模板。下表汇总六类生产形态的核心架构与避坑清单（前五类为本书核心工程域，第六类为边界对照）：

| Agent 形态 | 代表实践 | 核心载体与杀手级细节 | 关键状态机 / 协议支撑 | 典型翻车反模式 |
| :--- | :--- | :--- | :--- | :--- |
| **1. CLI / TUI 终端型** | Pi [5]、Claude Code、Codex CLI | ① 高频日志合并渲染，**绝不抢占输入框与光标焦点**；② 双键位明确区分 `Enter`（Steer）与 `Alt+Enter`（Follow-up），支持 `Alt+Up` 取回编辑；③ 工具输出默认折叠，失败自动高亮；④ 树状会话分叉 + 切分支自动摘要失败经验；⑤ `OSC 7501` 上报阻塞状态给终端标签页 | `ExtensionUIContext` / `UiIntentPort`（TUI / RPC / Headless 三适配）；对话框绑定 `AbortSignal` 与倒计时超时；树状 `SessionManager` | 无头 CI 弹确认永久卡死；日志刷屏吞掉用户打字；Abort 后遗留僵尸弹窗；回退对话却未提示磁盘文件未回滚 |
| **2. IDE / 多会话工作台型** | T3 Code [6]、Cursor、Devin | ① **注意力分诊收件箱**（Pinned / Active / Working / Snoozed / Settled），列表排序可防抖，但**需人处理状态零延迟上浮**，Snooze 遇审批自动唤醒；② 渐进披露四档（到 Zen），但**审批/提问/报错永不隐藏**；③ `Plan` 模式与四档 `RuntimeMode` 正交分离；④ 按轮次切分 `Turn Diff` + 选代码行/圈网页元素直接转结构化上下文 Chip；⑤ 子 Agent 审批冒泡到父线程且权限 $\le$ 父线程 | 事件溯源单真相源 + `RuntimeRequest` 持久化；指令投递四层协商（第 8 章）；每轮隐藏 Git Checkpoint + Worktree 隔离；5 秒 Undo 窗口 | 20 个线程排成一列全在转圈；批准 Plan 隐式变成批准一切高危写操作；整树 Diff 混入 `git pull` 噪音；模型自称完成即亮绿灯 |
| **3. Canvas / 生成式 UI / 直接操纵混合型** | ChatGPT Canvas、Claude Artifacts、A2UI [3]、**MCP Apps (`SEP-1865`)** [4] | ① **四选一技术分流**：固定审批/Diff 用宿主原生组件；多端动态表单用 **A2UI** 声明式组件白名单 [3]；第三方工具自带微应用用 **MCP Apps**（`ui://` 资源 + CSP 沙箱 iframe + JSON-RPC 桥 + 来源 Server 锁死 + 纯文本渐进降级）[4]；文档/表格/设计画布用**带 `baseRevision` 的局部选区变更协议**；② 人直接拖改立即递增版本，旧模型建议命中冲突必须重算，保护人类手改不被覆盖；③ MCP App 通过 `updateModelContext` 回写模型的内容，必须按第 9 章标记 **`untrusted_external` 污点** | A2UI 声明式 Catalog；MCP Apps `io.modelcontextprotocol/ui` 能力协商；`VersionedArtifactStore`（`previewEdit / commitEdit / undoEdit`） | 改一个按钮重生成整个页面冲掉人类手改；宿主直接执行模型吐出的任意 HTML/JS；生成 UI 里的按钮直连无鉴权高危操作 |
| **4. 异步 / 后台 / IM / PR 嵌入型** | GitHub Coding Agent、Slack/飞书卡片机器人、本地静默助理 | ① 以现有协同对象（PR / 工单 / 单张原地更新卡片）作界面，**后台正常时保持静默**；② 交付卡由确定性代码填入「改动范围 / **已验证项** / **未验证项** / 影响面」；③ 通知门控做首屏加载静音、前台静音与跨端 `eventId` 去重；④ 手机批完桌面自动消卡；⑤ 跨机接力在发导入请求前先落 `confirmingImport`，目标端用确定性 `handoffId` 幂等防双跑（`t3code` `ThreadHandoff.ts` [6]） | 验签 → 去重 → 入队 → `202 Accepted`；执行身份映射为触发人而非机器人超管；交互卡片回调强验签与 TTL 过期失效 | 每调一次工具就往群里发消息刷屏；重启后把历史完成任务全部重推一遍；用机器人超管身份替普通用户越权执行；过期卡片按钮仍可触发扣款 |
| **5. Browser / Computer-Use 与企业高危 HITL 型** | Operator、T3 共享浏览器 `preview_*` [6]、企业财务/ERP Agent | ① 严格切分**接管（谁操作资源）**与**审批（允许执行什么动作）**；② 共享浏览器支持一键 `Take control / Release`、排空在途点击与交还后强制失效旧 DOM 引用；③ 登录 / CAPTCHA / 2FA 期间区分**操作权与观察权**，按策略暂停截图与录屏；④ 确定性审批卡展示真实原始参数、金额/目标、可逆性、TTL 与业务状态哈希，不可逆动作禁选 `Always` | `SharedResourceControl`（`epoch` + `draining` + `domRefVersion`）；第 16 章 HITL 六终态与单次强绑定 `ApprovalGrant`；独立 `SecretRef` 通道 | 人类点登录的同时 Agent 迟到点击把表单交错；让人类审批模型写的摘要而非真实参数；把「审批已提交」渲染成「退款已到账」 |
| **6. 实时语音 / 多模态（边界对照）** | 听写输入、双工语音助手 | 本书序言已声明不展开完整实时音视频/WebRTC 工程，此处仅立三条硬边界：① 听写只落草稿框不自动提交；② 用户说「停」拆成**本地立刻停播 + 取消生成 + 取消工具并查回执**三步，丢弃旧轮迟到音频帧；③ **高危不可逆操作绝不靠口头「好的」放行，必须升级到视觉审批卡** | 亚秒级音频打断队列（与本书 HITL 状态机正交）；草稿归属与取消状态机 | 临时半句识别触发不可逆写操作；口头确认直接放行资金或删库 |

---

## 14.5 从前端痛点倒推三层架构：穿透表与双状态机

许多研发团队在 Agent 上线后把「点停止没反应」「跨端审批乱套」「浏览器抢鼠标」归咎于前端 Bug，反复在 React 组件里打补丁却永远修不完。原因在于，**绝大多数交互顽疾的根因在 Harness 与 Control Plane**：

| 用户感知到的“前端痛点” | 真实工程归属与根治方案 |
| :--- | :--- |
| 刷新页面后审批弹窗消失，或手机/桌面重复批准 | **Control Plane**：`Request` 持久化建表，按 `requestId` 原子单胜者裁决并按 `commandId` 幂等返回回执 |
| 点了批准卡片消失，但 Agent 仍然卡死等待 | **Control Plane**：把「已记录回答（`answered`）」与「Provider 已收到（`delivered`）」分离；投递失败保留回答并显式标为 `delivery_failed` |
| 点了「停止」但工具还在跑 | **Harness + Control Plane**：传递 `AbortSignal` + 两阶段停止（记录在途工具排空，超时未响应才暴露 Force stop） |
| 运行中插话「别动数据库」却仍被改库 | **Control Plane + Harness**：区分 `steer`、`interrupt` 与 `revoke_capability`；即时红线必须进执行前策略检查 |
| 刷屏流式输出导致后台任务变慢或丢帧 | **Control Plane**：临时展示通道走异步非阻塞派发 + 背压降采样，绝不与事实事件持久化共锁 |
| 无头模式 / CI 跑着跑着永久挂起 | **Harness**：`UiIntentPort` 检测 `hasUI === false` 时 `confirm()` 强制返回 `false`（Fail-Closed），绝不阻塞等输入 |
| 人在共享浏览器填密码时 Agent 突然乱点 | **Control Plane + Harness**：`SharedResourceControl` 立刻递增 `epoch` 拦截旧队列动作、`draining` 排空在途操作，交还后递增 `domRefVersion` 强制重抓快照 |
| 聊天记录、日志或终端标题泄露用户密码 / Prompt | **Control Plane**：敏感凭证走独立 `OutOfBandSecretVault`（单次 `SecretRef`）；状态栏与通知走标题首行白名单 |

其中最容易引发线上资金或数据事故的两套核心并发状态机——**持久化审批五段承诺**与**共享资源共驾（`epoch` + `draining`）**——完整流转如图 14-3 所示：

![图 14-3：跨端审批五段承诺与共享资源共驾状态机](../../assets/diagrams/ch14-approval-and-takeover-state-machines.svg)

---

## 14.6 交互可观测性与度量体系

第 10 章和第 11 章度量了任务成功率、Token 成本与 P95 延迟，但要判断一个 Agent 的人机协作「到底好不好用、人类是不是在走过场」，必须在可观测性面板上补齐六项交互工程指标（接入第 11 章 OpenTelemetry 事件流 [9]，先采集自有基线再按任务类型设定目标，不盲搬统一阈值）：

| 交互指标 | 定义与计算口径 | 异常飙升时的工程诊断 |
| :--- | :--- | :--- |
| **首个可核验反馈延迟（`T4 - T0`）** | 从用户提交命令到收到**首个有意义的真实状态进展**（而非空转骨架屏或模型首 Token）的耗时 | 仅优化 TTFT 无效，需检查冷启动沙箱、前置检索或队列阻塞 |
| **每有效小时打断次数** | 单位工作时长内需要人类主动介入（审批/提问/接管）的频次 | 过高说明可逆性不足或授权粒度过粗，应按「可逆性兑换律」改造工具 |
| **橡皮图章率（Rubber-Stamp Rate）** | 审批耗时 **$< 2$ 秒** 即点击批准的占比（工程启发指标） | 飙升代表审批疲劳已全面爆发，人类不再阅读参数——必须减少低价值弹窗、提炼高危差异摘要 |
| **Undo / 回滚率** | 人类对 Agent 产物点击撤回、丢弃 Diff 或切分支放弃的比例 | 反映意图对齐质量与审阅税，比模型自评更有说服力 |
| **无效通知率** | 推送后用户未点开、立即关闭或未产生决策价值的通知占比 | 通知门控失效，需加强静默哨兵、原地更新与跨端去重 |
| **旧代次操作误执行次数** | 已失效的 `epoch`、过期 `domRefVersion` 或陈旧审批触发执行的次数 | **硬红线必须恒等于 `0`**，一旦 $> 0$ 属于 P0 级并发竞态缺陷 |

---

## 14.7 配套参考实现剖析：`src/interaction/` 与 `demo:interaction`

配套仓库 [code-examples/src/interaction/](../../code-examples/src/interaction/contracts.ts) 提供了零第三方运行时依赖的完整交互工程参考实现（5 个模块 + `tests/interaction-engineering.test.ts` 覆盖 18 项竞态与安全不变量），直接复用第 9 章 `createApprovalGrant` 与 `fingerprintToolInvocation`。

下面两段核心代码分别展示**原子单胜者审批裁决**（[interaction-controller.ts](../../code-examples/src/interaction/interaction-controller.ts)，`L389–L432`）与**共享资源共驾 `epoch` / `draining` 守卫**（[resource-control.ts](../../code-examples/src/interaction/resource-control.ts)，`L51–L94`）：

```ts
// 摘自 code-examples/src/interaction/interaction-controller.ts (L389–L432)
  approve(params: {
    readonly commandId: string;
    readonly requestId: string;
    readonly scope: ApprovalScope;
    readonly expectedArgsHash: string;
    readonly liveStateHash: string;
    readonly trustedActorId: string;
    readonly now: number;
  }): ResolveApprovalResult {
    const dup = this.commandReceipts.get(params.commandId);
    if (dup) return { receipt: { ...dup, status: "duplicate" } };

    const req = this.requests.get(params.requestId);
    if (!req || req.kind !== "approval") {
      return this.reject(params.commandId, "request_not_found", params.now);
    }
    if (req.status !== "pending") {
      return this.reject(params.commandId, `already_${req.status}`, params.now);
    }
    if (params.now > req.expiresAt) {
      this.requests.set(req.id, { ...req, status: "expired" });
      this.emit("request_expired", req.sessionId, params.now, { requestId: req.id });
      return this.reject(params.commandId, "request_expired", params.now);
    }
    if (req.responseCapability === "not_resumable") {
      return this.reject(params.commandId, "not_resumable", params.now);
    }
    if (req.irreversible && params.scope === "always") {
      return this.reject(params.commandId, "always_scope_forbidden_for_irreversible", params.now);
    }
    if (params.expectedArgsHash !== req.argsHash) {
      return this.reject(params.commandId, "args_hash_mismatch", params.now);
    }
    if (params.liveStateHash !== req.expectedStateHash) {
      this.requests.set(req.id, { ...req, status: "superseded", failureReason: "state_drifted" });
      this.emit("request_superseded", req.sessionId, params.now, {
        requestId: req.id,
        reason: "state_drifted",
      });
      return this.reject(params.commandId, "state_drifted", params.now);
    }
    if (this.isCapabilityRevoked(req.sessionId, req.toolName)) {
      return this.reject(params.commandId, "capability_revoked", params.now);
    }
```

```ts
// 摘自 code-examples/src/interaction/resource-control.ts (L51–L94)
  async take(newOwner: Exclude<ResourceOwner, "unclaimed">): Promise<ResourceControlState> {
    this.owner = newOwner;
    this.epoch += 1;
    if (this.inFlight > 0) {
      await new Promise<void>((resolve) => {
        this.drainWaiters.push(resolve);
      });
    }
    return this.snapshot();
  }

  /**
   * Releases human control back to the agent, incrementing `epoch` AND `domRefVersion`
   * so any DOM element references captured before takeover are invalidated.
   */
  async releaseToAgent(): Promise<ResourceControlState> {
    this.owner = "agent";
    this.epoch += 1;
    this.domRefVersion += 1;
    if (this.inFlight > 0) {
      await new Promise<void>((resolve) => {
        this.drainWaiters.push(resolve);
      });
    }
    return this.snapshot();
  }

  /**
   * Runs an action only if both owner and `epoch` still match at execution start.
   * For agents, also validates `domRefVersion` so post-takeover stale selectors cannot fire.
   */
  async runGuarded<T>(
    actor: Exclude<ResourceOwner, "unclaimed">,
    expectedEpoch: number,
    fn: () => Promise<T>,
    expectedDomRefVersion?: number
  ): Promise<T> {
    if (this.owner !== actor || this.epoch !== expectedEpoch) {
      throw new StaleControlEpochError(this.resourceId, expectedEpoch, this.epoch, this.owner);
    }
    if (actor === "agent" && expectedDomRefVersion !== undefined && expectedDomRefVersion !== this.domRefVersion) {
      throw new StaleControlEpochError(this.resourceId, expectedEpoch, this.epoch, this.owner);
    }
    this.inFlight += 1;
```

> **边界提示**：教学版 `InteractionRequestStore` 使用单进程内存存储演示精确的状态转换与并发竞态；部署到多副本集群时，须将 `pending → answered` 的条件更新与 Outbox 副作用记录放进同一关系型事务（参考第 8 章 `infra/schema.sql`）。

在 `code-examples/` 目录运行 `npm run demo:interaction`（[interaction-agent-demo.ts](../../code-examples/src/examples/interaction-agent-demo.ts)），一次串通 CLI 队列幂等、提问不发授权、不可逆禁 `always`、手机/桌面双端竞态、共享浏览器接管拦截旧点击、独立 `SecretRef` 零泄露、Canvas 版本冲突、无头 Fail-Closed 与 Snooze 提前唤醒，实测输出如下：

```json
{
  "steeringDuplicateDetected": true,
  "mobileApprovalAccepted": true,
  "desktopStaleApprovalReason": "already_answered",
  "irreversibleAlwaysBlocked": true,
  "questionMintedGrant": false,
  "staleBrowserClickBlocked": true,
  "postReleaseDomRefVersion": 2,
  "secretLeakedInEvents": false,
  "canvasConflictDetected": true,
  "headlessConfirmDefault": false,
  "snoozedThreadWokeUp": true,
  "finalApprovalStatus": "executed"
}
```

---

## 14.8 失效边界与一线手记

### 何时不需要这套重型交互体系（失效边界）

- **一次性只读 CLI / 内部定时批处理脚本**：没有多端协作、没有外部写副作用、也没有并发人类接管，退回第 2 章最小循环 + Print/JSON 模式即可，不必强行引入收件箱、共驾租约与跨端投影。
- **纯粹的确定性 CRUD 业务表单**：如果用户只需要填 3 个固定字段提交审核，老老实实写传统表单比套 Agent 生成式 UI 更快、更便宜、也零幻觉。

> **一线手记（Keith）：真正决定 Agent 能不能留住用户的，往往不是模型多聪明 3%，而是“我敢不敢转身去倒杯咖啡”**
>
> 自己天天用多 Agent 工作台写代码、跑调研、改书稿之后，我最深的一个体感是：**人对 Agent 的信任不是被“全自动宣传片”建立起来的，而是被三次关键时刻建立起来的**——
> 1. 它在干活时，我能一眼扫见哪几路在正常跑、哪一路卡在等我，而不是切十个标签页逐个翻日志；
> 2. 它准备跑偏时，我能顺手插一句 `steer` 把它掰回来，或者直接回滚到上一轮 Checkpoint，不用怕一句说错前功尽弃；
> 3. 遇到高危外部动作或登录验证码时，它能稳稳停在红线前，让我清清楚楚看到真实参数、或者一键接管点完再交还。
>
> 把「人敢离开、随时回来、看得懂现状、改得了方向、接得住失控」这五件事用状态机写死在 Control Plane 里，这才是序言里那句「外重内轻」真正的工程落点。

---

> **2026 生态版本快照（时效信息隔离）**：
> 本章提炼的**在场度×后果坐标系、可逆性兑换自主度、五大交互对象模型（IOM）、四条逻辑通道（含独立秘密旁路）、五段审批承诺与共驾 `epoch`/`draining` 状态机**属于长期有效的工程原则；具体源码锚点与协议规范——包括 `pi@cb45898`（`ExtensionUIContext` / `OSC 7501` / 树状会话 [5]）、`t3code@42444929`（`RuntimeRequest` / `SessionControl` / `SecretRequests` / `ThreadHandoff` [6]）、AG-UI 1.0 [1]、A2UI `v1.0` [3] 与 MCP Apps `SEP-1865`（`io.modelcontextprotocol/ui` / `ui://` [4]）——均为 2026 年底生态截面快照。完整链接索引见[附录 B](../../appendix/appendix-b-references.md)。

---

## 动手练习

1. **跑通多端并发与接管演示**：在 `code-examples/` 下执行 `npm run demo:interaction` 与 `npm test`，阅读 [interaction-engineering.test.ts](../../code-examples/tests/interaction-engineering.test.ts) 中的 `H01`–`H18`，尝试把 `SharedResourceControl.take()` 里的 `this.epoch += 1` 挪到 `await` 之后，观察 `H10` 如何立刻精准捕获迟到旧点击竞态。
2. **用坐标系重构你手头的 Agent 流程**：挑一个你团队现有或计划上线的 Agent 高频弹窗动作，先标出它在图 14-1 中的坐标，再设计一种「通过工程基础设施提升一级可逆性」的方案（如改用暂存区、Draft PR 或带 Undo 的草稿表），量化估算它能帮你削减多少比例的同步审批与橡皮图章点击。
3. **补一条 `Canvas` 选择区并发测试**：基于 [attention-and-artifact.ts](../../code-examples/src/interaction/attention-and-artifact.ts) 的 `VersionedArtifactStore`，为「模型对节点 A 提出修改建议、人类同时修改了无关节点 B」设计一种细粒度节点级版本策略，并分析与整文档 `baseRevision` 相比的收益与复杂度取舍。

---

## 本章参考与出处

[1] CopilotKit. *Agent-User Interaction (AG-UI) Protocol — Introduction*. https://docs.ag-ui.com/introduction — 支撑本章关于事实事件通道、状态同步与前端运行时协议的架构定位。

[2] CopilotKit. *AG-UI Architecture Concepts*. https://docs.ag-ui.com/concepts/architecture — 支撑本章关于流式事件流与客户端状态投影的解耦设计。

[3] Google. *A2UI (Agent to User Interface) Specification (v1.0)*. https://a2ui.org — 支撑本章关于声明式安全组件白名单目录与跨平台原生渲染的选型对比。

[4] Model Context Protocol. *MCP Apps (`modelcontextprotocol/ext-apps`, SEP-1865 / `io.modelcontextprotocol/ui`)*. https://github.com/modelcontextprotocol/ext-apps — 支撑本章关于 `ui://` 沙箱微应用、CSP 隔离 iframe、JSON-RPC 宿主桥接与纯文本渐进降级的协议分析。

[5] Earendil Works. *Pi Coding Agent (`earendil-works/pi`, commit `cb45898`)*. https://github.com/earendil-works/pi — 支撑本章关于 `ExtensionUIContext` 意图抽象、RPC `extension_ui_request`、无 UI Fail-Closed、`OSC 7501` 隐私状态白名单、双键队列与树状会话分叉的一手源码剖析。

[6] Ping Labs. *T3 Code (`pingdotgg/t3code`, commit `42444929`)*. https://github.com/pingdotgg/t3code/tree/42444929 — 支撑本章关于 `RuntimeRequest` 持久化与 `responseCapability`、注意力收件箱、渐进披露底线、独立 `SecretRef` 旁路、`SessionControl` 共驾 `epoch`/`draining` 及 `ThreadHandoff` 幂等跨机接力的一手源码剖析。

[7] Anthropic. *Building Effective Agents*. https://www.anthropic.com/research/building-effective-agents — 支撑本章关于何时应保持极简工作流/传统表单而非强行引入复杂 Agent 交互的失效边界论证。

[8] OWASP GenAI Security Project. *OWASP Top 10 for Agentic Applications for 2026*. https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/ — 支撑本章关于人类信任校准、ASI09 审批疲劳与不可逆高危动作红线的威胁模型依据。

[9] OpenTelemetry. *GenAI Semantic Conventions (`semantic-conventions-genai`)*. https://github.com/open-telemetry/semantic-conventions-genai — 支撑本章将交互工程指标纳入统一可观测性事件流的集成方案。
