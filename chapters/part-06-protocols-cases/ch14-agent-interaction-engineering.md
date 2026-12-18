# 第 14 章：Agent 交互工程 —— 从对话框到可控的人机协作系统

> **开篇故障现场（教学合成场景）**：周五下午四点半，某研发团队的多 Agent 工作台正在进行高并发联调。一位工程师同时开启了 8 个 Agent：改代码、跑测试、审退款、填表单，桌面流式输出表面十分流畅。但在十分钟内连续出现四起典型事故：第一，一笔高危退款审批卡被高频刷屏的工具日志顶出可视区，三小时后他翻出来点击「批准」，订单状态早已变更；第二，他在手机端批准过一次，回到工位发现桌面端的审批卡仍处于可点击状态，再次点击险些造成重复退款；第三，他看到数据库重构 Agent 即将执行迁移，急忙在输入框发送「先别动数据库！」，界面显示「已发送」，Agent 却把当前轮次排队的写库工具**全部执行完毕**，才礼貌地回复「好的，接下来我不修改数据库」；第四，共享浏览器遇到验证码，他刚接管准备手动登录，后台滞后的 Agent 点击落在了页面上，直接清空并提交了表单。当晚复盘发现：模型理解无误，协议传输也未丢包——**真正失守的，是没有把「人类如何观察、纠偏、审批、交付与接管控制权」建模为确定性的工程状态机。**

序言第一条工程信念提出：**「外重内轻：把复杂度留给人类交互，把简洁留给模型内核。」** 前 13 章我们把「内」逐层建实——循环、上下文、工具、沙箱、事件溯源、安全策略、评测、模型网关与开放协议均已就位。本章聚焦于「外」。好消息是：**我们不额外引入第四层架构**，依然恪守 `Model + Harness + Control Plane` 三层边界，只是切换回人类操作者的视角，把「如何安全、低摩擦地监督多路 Agent」拆解为一套可测试、可并发、防误操作的工程契约。

---

## 14.1 为什么「套个聊天框」撑不起生产级 Agent

聊天框加流式 Markdown，最初是为「一问一答、用完即弃、不改变外部状态」的文本对话设计的。把它直接套用在会改代码、会发起资金变更、持续运行十分钟、同时并发多路的 Agent 身上，相当于用对讲机指挥机场塔台，通常会暴露六个结构性问题（工程经验）：

1. **状态混入时间线，负载越高操作者越难判断局势。** 审批、提问、报错与普通日志挤在同一条滚动瀑布流中，工具连续输出几屏后，关键审批卡就会被顶出可视区。
2. **单一输入框混载了三种截然不同的控制语义。** 当 Agent 正在执行工具时，操作者在输入框写下「先别动数据库」，背后可能对应三种完全不同的底层操作：

| 操作者的真实意图 | 底层对应原语 | 界面必须明确反馈的事实 |
| :--- | :--- | :--- |
| **等当前批次结束，下一轮改变方向** | `steer`（运行中引导） | 已排队，将在**当前工具批次结束后**生效 |
| **手头任务立刻中止** | `interrupt`（两阶段停止） | 正在中止，在途操作需排空；超时提供 **Force stop** |
| **从现在起禁止再访问数据库** | `revoke_capability`（即时撤权） | 已写入执行前策略拦截新调用，并核对在途动作 |

   第 2 章的 `SteeringQueue` 只负责把自然语言注入下一轮上下文，**无法阻断已经下发的工具调用**。协商方向依赖提示词，即时红线必须落入确定性执行 Hook（`preToolUse`）。

3. **缺少产物锚点，审阅退化为人工翻找。** Plan、代码 Diff 和文档修改如果全摊在聊天记录里，审阅一次改动就像在数百条群聊消息里人工拼接一份合同修订稿。
4. **单向门架构，迫使审批退化为「橡皮图章」。** 缺少每轮 Checkpoint、Git Worktree 与 Undo 时，团队不敢放权，只能给每个微操作加上弹窗。结果适得其反：Anthropic 2026 年 8 月公布的实证研究给出了冷峻的量化证据——线上用户平均批准了 **97%** 的手动权限弹窗；在 **1,053 名付费专业测试者**的受控实验里，中途暗中替换成明显危险命令后，人类仅拦下 **13.6%（143/1,053）**，且拦截率随会话变长从早期的 **约 17%** 跌至 **50 次及以上前置弹窗后的约 5%** [12]。**高频低价值弹窗越多，操作者越快退化为条件反射式点击，真正的安全防线反而越薄**（见第 9 章 ASI09 审批疲劳 [8]）。
5. **并发规模上升后，操作者沦为「标签页轮询员」。** 同时运行 8 个 Agent 时，如果每次都要手动切换窗口翻阅日志才能判断进展和卡点，人的注意力会迅速耗竭。
6. **轻信模型「自报平安」。** 只要前端敢凭模型口头输出「退款已到账 / 任务已停止」就渲染成功状态，而不以确定性工具回执与状态机事件为依据，线上迟早演变为难以追责的状态分歧。

---

## 14.2 先画坐标系，再谈界面：可逆性兑换律与八条不变量

设计 Agent 交互，最忌一开始就争论「该用侧边栏还是弹窗」。真正决定交互形态的不是视觉偏好，而是六个工程坐标：**人在场度**（同步在场 / 监督 / 离开 / 缺席）、**操作载体**（对话 / 代码 / 文档画布 / 浏览器 / 业务单据）、**行动所有权**（人主导 / 共驾 / 代理执行）、**操作可逆性**（只读 / 本地可逆 / 外部可补偿 / 不可逆）、**并发规模**与**延迟容忍度**。

将其中最核心的两个坐标轴——**「人的在场度 × 操作后果」**——展开成一张 4×4 地图，绝大多数产品的交互落点就能一目了然（图 14-1）：

![图 14-1：Agent 交互设计坐标系与可逆性兑换律](../../assets/diagrams/ch14-interaction-coordinate-plane.svg)

这张图最具工程价值的结论，是一条可直接用于和产品、安全团队对齐的法则——**可逆性兑换自主度定律（工程经验）**：

> **每通过工程设施将一项动作的可逆性提高一级（例如从 `L3 不可逆` 降为 `L2 可补偿`，乃至下沉至 `L1 本地可逆`），同步审批门槛就可以合法地随之降低。**

背后的逻辑非常直接：直接执行 `rm -rf` 一旦误删就会触发线上事故（L3 必审），但改造成「移入 `_to-clean/` 暂存区」（L1 本地可逆，见第 16 章实验），误删后只需从暂存区一键恢复，就能从强阻塞审批转为事后复核；直接修改 `main` 分支风险极高（L3），但加上「Git Worktree 隔离 + 每轮隐藏 Checkpoint + Draft PR」（L1），工程师就能放心地让 Coding Agent 在后台连续运行二十分钟。

T3 Code 仓库规范 `AGENTS.md` 中有一句直指要害的工程原则（原句针对 snooze/close 等 UI 状态的可逆性）[6]：*「Every way in needs a way out and a way to see it… A one-way door is a bug.」* 将这一原则下沉到基础设施层：**Checkpoint、Worktree、树状会话和 5 秒 Undo 从来不是界面装饰，而是用来消除审批疲劳、合法换取 Agent 自主度的基础设施。**

围绕这张坐标系，任何生产级 Agent 交互层都必须守住 **八条不变量**：

1. **眼见必须为实**：成功状态、进度指示和测试通过只能由确定性事件驱动，绝不采信模型的口头声明。
2. **四态承诺严格分离**：`pending（待裁决）→ answered（控制面已记）→ delivered（Provider 已收）→ executed（外部回执已验）`，外加独立的 `delivery_failed` 故障分支。用户点击按钮，绝不等于外部副作用已经完成。
3. **每条输入均有标识与版本**：命令必带 `commandId`、目标会话与修订号；在被消费前应尽量可见、可编辑、可撤回。
4. **注意力比 Token 更稀缺**：正常推进静默沉淀进时间线，只在「等待决策 / 运行报错 / 任务交付」三个节点主动提醒。
5. **无论如何精简，绝不隐藏红线**：普通日志、成功调用与已在轮次内自愈的中途工具报错可以折叠至 Zen 模式，但**待处理请求与终局/运行级错误永远不可隐藏**（在多会话收件箱中更须零延迟上浮）。
6. **共享资源同一时刻只认一位控制者**：共享浏览器、终端与画布通过单调递增的 `epoch` 与 `draining` 排空屏障锁定控制权，切换瞬间将旧代次队列动作全部作废。
7. **四类阻塞请求严格隔离**：`question`（问需求）、`approval`（批操作）、`secret`（交密钥）、`takeover`（接管页面）各自独立流转——**回答了「选择生产环境」，绝不构成对删除生产库的授权**。
8. **边界诚实，无头必拒**：崩溃后无法恢复的请求明确标为 `not_resumable`；超长输出被截断时如实注明截断范围；没有人类界面的 CI / Headless 环境，遇到 `confirm()` 一律返回 `false`（Fail-Closed）。

---

## 14.3 五大交互对象模型（IOM）与四条逻辑通道

既然不能把所有交互状态塞进聊天消息数组，Control Plane 应该维护哪些一等数据结构？对照 `pi` [5]、`t3code` [6] 以及 OpenAI Codex App Server（采用 `Thread → Turn → Item` 双向 JSON-RPC 原语与 Submission/Event 双队列解耦多端表面 [10][11]）的演进路径，核心骨架收敛为 **五大一等交互对象（IOM）+ 四条逻辑通道**（图 14-2）：

![图 14-2：人机交互工程三层穿透架构与四条逻辑通道](../../assets/diagrams/ch14-human-agent-interaction-architecture.svg)

### 五大一等交互对象（IOM）

1. **`Status`（注意力投影）**：把离散事件流归约为一眼可读的状态灯：`idle | working | blocked{...} | done | error`。在 `pi` 中，终端通过 `OSC 7501` 向支持的终端和仪表盘上报 `permission | question | auth` 三类阻塞状态（`tmux`/`screen` 不转发该序列），并严格执行**隐私白名单**——仅上报标题、会话名或错误首行，绝不泄露用户 Prompt 与正文 [5]。本书在此基础上将阻塞子类扩展为五种，补齐了 `secret` 与 `takeover`。
2. **`Request`（持久化阻塞实体）**：不要把确认框当作浏览器内存里的瞬时组件状态。参考 `t3code` 的 `OrchestrationV2RuntimeRequest` [6]，每个阻塞请求都是服务端持久化实体，显式携带 `status` 与 `responseCapability`（`live | message | not_resumable`）——切换设备打开时，能否恢复由服务端权威判定。**本书的工程扩展**是结合第 9 章策略引擎，为其补齐 `expiresAt` 有效期与四态交付跟踪（`answered → delivered → executed` + `delivery_failed`）。
3. **`Artifact`（可寻址协作产物）**：Plan、按执行轮次切分并剔除 `git pull`/`rebase` 噪音的 `ThreadTurnDiff`（见 `t3code` `CheckpointDiffQuery` [6]）、Canvas 文档与页面预览。每个产物携带单调版本号与评论锚点，支持局部审阅与无冲突回滚。
4. **`Steering Input`（带投递语义的命令队列）**：每条运行中插话携带唯一 `commandId` 与修订号——同 `commandId` 且同载荷视为网络重试（幂等去重），同 `commandId` 但载荷变更则报冲突拒绝，换用新 `commandId` 发送相同文案则视为用户有意重复发送。`pi` 支持在消费前召回编辑排队消息；`t3code` 的排队编辑逻辑则在另一台设备抢先消费时拒绝陈旧提交，且在当前线程草稿为空时自动保住未保存内容（若已有新草稿则明确提示丢弃）[5][6]。
5. **`Control Lease`（共享资源共驾租约）**：`t3code` 的 `SessionControl` 通过串行排空队列与内部 `epoch`（对外暴露为 `generation`）复核实现了「立即预留、排空在途后再交权」，并在控制权变更时要求刷新快照 [6]；**本书的扩展**是将排空阶段显式建模为 `phase: "draining"` 立即拒绝屏障，并强制每次 Agent 动作必须携带整数 `domRefVersion`。

### 界面的本质：权威状态的受控投影

前端不应私自维护第二套「业务真相」，其职责由以下公式完整定义（工程经验）：

$$\text{Client View} = \text{Project}(\text{Authoritative State},\; \text{Principal Scope},\; \text{Client Capabilities}) + \text{Local Uncommitted Draft}$$

同一份任务状态，桌面端展开完整 Diff，手机端收敛为审批卡，IM 群里原地更新单张进度卡，无头 CI 里退化为结构化日志加 Fail-Closed 门禁。背后的数据流拆分为 **四条边界分明的逻辑通道**：

- **① 命令通道**：`steer / interrupt / approve / decline / answer / take_control`——强制幂等 `commandId`、由可信接入层注入真实身份并返回明确回执；
- **② 事实事件通道**：请求建单、审批裁决、工具执行、外部回执——严格有序落盘，配第 13 章 AG-UI 游标与快照续传 [1][2]；
- **③ 临时展示通道**：Token 流式增量、终端滚动日志、实时画面——**异步非阻塞 + 有界合并降采样**，绝不允许慢客户端反压后端主循环；
- **④ 独立秘密旁路通道**：涉及密码、API Token 或 2FA 验证码时，**严禁在聊天框明文输入**。参考 `t3code` 的独立秘密请求机制（其交付模式取值为 `secretRef | file` [6]），宿主弹出原生掩码输入框，秘密直接落入隔离保管库，会话与事件流里仅留一张一次性不透明取件码 `SecretRef`（绑定会话与请求、读完即焚、超期自动清理）。按本书契约命名（`tool_only` / `private_temp_file`），需严格区分两类投递边界：`tool_only` 经由受控内存通道直传工具，模型与会话日志全程不可见；而落盘临时文件模式（如 `0600` 文件）须配合路径隔离与受控工具，避免开放 Shell 命令直接读取文件造成回流。

> **跨层协作样本（`pi` × `t3code`）** [5][6]：
> `pi` 将扩展 UI 抽象为与像素无关的意图接口（`select / confirm / input / notify`）：跑本地 TUI 时画终端弹窗；无 UI 时切到无操作适配器，`confirm` 固定返回 `false`；挂载在 `t3code` 的 RPC 模式下，一次 `confirm()` 请求会被适配层翻译成持久化 `approval_request` 推到桌面与手机端，人类批准后再经事件回流返回给 `pi` 放行。同一套交互意图，由此实现跨端复用。

---

## 14.4 六类主流 Agent 形态：按场景分治，而非套用单一聊天框

不同工作场景中，操作者在场程度与操作后果差异悬殊。下面按工业界最常见的六类形态逐一拆解，每类聚焦**关键工程设计**与**典型失效模式**（前五类为核心工程域，第六类为边界对照）：

### 14.4.1 CLI / TUI 终端型（代表：Pi [5]、Claude Code、Codex CLI）

工程师在终端中与 Agent 结对编程，交互节奏紧凑、手不离键盘，最大的体验破坏来自**高频日志刷屏打断正在输入的命令**。

- **关键设计**：① 高频日志走帧合并渲染，绝不抢占输入框与光标焦点；② 用快捷键拆分输入语义——`Enter` 插话纠偏（Steer）、`Alt+Enter` 排队追问（Follow-up）、`Alt+Up` 召回未消费的排队消息编辑；③ 工具输出按类型区分默认预览（在 `pi` 中，`read` 成功时仅留单行摘要、失败时展示 10 行；`bash` 默认保留最后 5 行；`edit` 始终展示 Diff），支持 `Ctrl+O` 全局切换展开/折叠，工具失败时切换为错误背景色警示而非强制全局展开 [5]；④ 树状会话分叉，离开分支时可按需选择将其摘要带入新分支（默认弹出确认并以不生成摘要为首选项）[5]；⑤ 借助 `OSC 7501` 向终端标签页上报状态灯。
- **典型失效模式**：脚本放入 CI 无头模式运行，遇到 `confirm()` 无人响应而永久挂起；用户按 `Ctrl+C` 取消后，宿主界面残留僵尸弹窗；回退对话分支时未提示「磁盘文件并不会随对话自动回滚」。

### 14.4.2 IDE / 多会话工作台型（代表：T3 Code [6]、Cursor、Devin）

进入工作台阶段后，操作者往往同时监管 5 到 20 条会话线程。如果左侧列表全在旋转等待图标，人的工作就会退化为逐个标签页巡检日志。

- **关键设计**：① **注意力分诊收件箱**（Pinned / Active / Working / Snoozed / Settled）——普通排序可防抖防跳屏，但待审批或报错必须零延迟上浮，即便线程处于 Snooze 状态也须立即唤醒；② 渐进披露分四档（`t3code` 采用 camelCase `showAll / hideSuccessful / hideAll / zen`，默认 `showAll`；本书 TS 契约采用 snake_case），其中两套过滤机制各司其职：`hideAll` 按条目类型隐藏工具调用（包含中途失败的命令），而 `zen` 模式（仅呈现最终答复视图）进一步收紧，只保留最终回答、已答复提问、压缩分隔、待处理请求与运行级错误 [6]；③ `Plan` 只读规划与 `RuntimeMode` 执行权限正交分离；④ 按轮次切分 `Turn Diff`（剔除 `git pull`/`rebase` 噪音），选中代码片段可直接挂载为上下文锚点；⑤ 子 Agent 的审批请求向上冒泡至父线程，且权限边界绝不超过父线程。
- **典型失效模式**：把「认可 Plan 方案」隐式视作「授权后续所有高危写库操作」；把整棵 Git 树的合并噪音混计为 Agent 改动；仅凭模型输出「已修复」就标绿，实际并未运行测试。

### 14.4.3 Canvas / 生成式 UI / 直接操纵混合型（代表：Canvas、A2UI [3]、MCP Apps [4]）

修改文档、调整报表或排布界面元素时，鼠标一秒能完成的操作，用自然语言反而需要反复编写长段文字描述。此类场景最忌讳模型「一改全覆盖」。

- **技术选型四选一**：固定审批卡与 Diff 使用**宿主原生组件**；跨端动态表单采用 **A2UI** 声明式白名单组件目录 [3]；第三方工具自带微应用采用 **MCP Apps（SEP-1865）**——`ui://` 资源 + CSP 沙箱 iframe + JSON-RPC 桥 + 来源 Server 绑定 + 纯文本降级 [4]；共享画布与文档采用带 `baseRevision` 的局部补丁协议（`previewEdit / commitEdit / undoEdit`）。
- **关键设计**：人类直接拖拽修改元素时立即递增版本号；**即使执行 Undo，版本号依然单调递增**（彻底消除「改 A → Undo 回退旧号 → 改 B → 旧提案撞上相同版本号覆盖 B」的 ABA 覆盖缺陷）；MCP App 通过 `ui/update-model-context` 写回模型的内容，按第 9 章规则一律标记为 `untrusted_external` 污点数据。
- **典型失效模式**：用户只要求微调按钮位置，模型却重写整页导致手工文案丢失；宿主直接 `eval` 模型生成的 HTML/JS 引发 XSS；生成界面中的按钮绕过鉴权直连高危接口。

### 14.4.4 异步 / 后台 / IM / PR 嵌入型（代表：GitHub Coding Agent、飞书/Slack 卡片机器人）

当操作者离开桌面进入会议、Agent 在后台自主推进时，交互设计的第一原则是**克制打扰**。

- **关键设计**：① 寄生于 PR、工单或**单张原地更新卡片**，正常推进阶段保持静默；② 交付卡由确定性代码填充——清晰列出净改动范围、**已验证项**、**未验证项**与影响面；③ 通知门控守住三条线：首屏历史回放静音（防静默哨兵误报）、用户位于前台聚焦时静音、跨设备按 `eventId` 去重；④ 手机端批准后，桌面端卡片自动收口；⑤ 跨机接力（如 `t3code` 的线程移交机制 [6]）在 `departing` 态上置位 `confirmingImport` 标记，目标端基于随机 UUID `handoffId` 在导入服务中做幂等去重防双跑。
- **典型失效模式**：每调用一次工具就向群聊发送一条消息导致刷屏；服务重启把历史一周的旧通知重推一遍；使用机器人的高权限 Token 替普通成员越权执行；过期数日的审批卡片仍能触发扣款。

### 14.4.5 Browser / Computer-Use 与企业高危 HITL 型（代表：Operator、T3 共享浏览器 [6]、财务/ERP Agent）

凡涉及资金流转、敏感登录态或共享页面，**「授权做什么（审批）」与「此刻谁操控页面（接管）」必须是两套独立的状态机**。

- **关键设计**：① 共享浏览器提供一键 `Take control / Release`，触发瞬间同步建立 `draining` 屏障并将 `epoch + 1`，在途动作排空之前，**新旧双方均不可插入新动作**；交还给 Agent 时强制将 `domRefVersion + 1`，迫使其重新抓取页面快照，所有旧坐标与旧节点引用一并作废；② 人类输入密码或通过验证码期间，**操作权与观察权分离**，按策略暂停截图与录屏；③ 高危审批卡由宿主确定性渲染原始参数、金额、目标与业务状态哈希，不可逆操作直接禁用 `Always`。
- **典型失效模式**：人类刚输入完登录凭据，Agent 队列中迟到的点击清空并提交了表单；让人类审批模型润色过的「摘要文案」而非真实参数；将「已点击批准」直接展示为「退款已到账」。

### 14.4.6 实时语音 / 多模态（边界对照）

本书序言已明确不展开完整 WebRTC 音视频链路，仅确立三条底线约束：① 语音听写仅写入草稿框，绝不自动提交；② 用户发出停止指令时拆解为**本地立即停播音频 + 取消模型生成 + 取消工具并核对回执**，丢弃旧轮滞后的音频帧；③ **凡涉及资金、删数据或对外发送的不可逆动作，绝不以口头确认作为放行依据，必须升级为可核对原始参数的视觉审批卡**。

---

## 14.5 前端症状与控制面根因：痛点穿透表与竞态慢动作回放

Agent 上线后，团队往往把「点停止没反应」「双端重复审批」「浏览器误操作」归咎于前端界面缺陷，但在 UI 组件层反复打补丁始终治标不治本。根本原因在于：**绝大多数交互顽疾的根因，都在 Harness 与 Control Plane 的状态一致性上。**

| 表层界面故障现象 | 控制面与 Harness 根因治理 |
| :--- | :--- |
| 刷新页面审批卡消失，或手机与电脑重复批准 | **Control Plane**：`Request` 持久化落库，同 `requestId` 原子单胜者裁决，同 `commandId` 指纹幂等 |
| 点击批准后卡片消失，Agent 却停滞不动 | **Control Plane**：拆分 `answered` 与 `delivered`；投递失败保留回答并显式标 `delivery_failed`（支持未过期重投） |
| 点击「停止」后，工具仍在后台继续执行 | **Harness + Control Plane**：传透 `AbortSignal` + 两阶段停止（排空在途，超时亮出 Force stop） |
| 发送「别动数据库」后，数据库仍被修改 | **Control Plane + Harness**：即时红线走 `revoke_capability` + `createInteractionExecutionHook` 在 `preToolUse` 硬拦截 |
| 流式日志刷屏导致后端任务严重卡顿 | **Control Plane**：临时展示通道走有界合并队列（`NonBlockingDisplayChannel`），满载丢弃陈旧帧保最新，绝不反压主循环 |
| 放入 CI 无头模式永久挂死 | **Harness**：`UiIntentPort` 检测到 `hasUI === false` 时 `confirm()` 硬返回 `false`（Fail-Closed） |
| 人类在浏览器填密码时，Agent 误触发旧动作 | **Control Plane + Harness**：`SharedResourceControl` 同步立 `draining` 屏障并 `epoch + 1`，交还强制递增 `domRefVersion` |
| 日志、聊天记录或终端标题泄露密码与 Prompt | **Control Plane**：密码走 `OutOfBandSecretVault`（单次 `SecretRef` + 过期自动清理）；状态栏走单行隐私白名单并剥离控制字符 |

### 竞态慢动作回放：两大核心状态机如何拦住开篇事故

与其逐行啃读数百行并发状态代码，不如用一张毫秒级时序表，直接看开篇的「双端重复审批」与「浏览器抢方向盘」是如何被两大核心状态机（图 14-3）当场拦下的：

| 时刻 | 外部动作（人类 / Agent） | 控制面状态跃迁与裁决 | 结果 |
| :--- | :--- | :--- | :--- |
| **`T+0ms`** | 手机端点击批准退款 `$240`（`cmd-mobile`） | 核验 `pending`、未过期、`argsHash` 与 `liveStateHash` 一致 → 状态迁至 `answered`，签发单次 Grant | 手机端获得 `applied`，等待投递确认 |
| **`T+45ms`** | 桌面端迟到点击同一张旧审批卡（`cmd-desktop`） | 发现请求已非 `pending`（当前 `answered`），直接原子拒收 `already_answered` | **零双写**：桌面端同步收口，绝不发第二张 Grant |
| **`T+90ms`** | 投递至 Provider 闪断，随后重投成功 | `answered → delivery_failed`（保留裁决并告警）→ 重投成功后迁至 `delivered` → 执行回执后落 `executed` | 回答不丢失、不误报「已到账」 |
| **`T+200ms`** | 共享浏览器遇验证码，人类点击 `Take control` | 同步置位 `draining = true` 且 `epoch: 1 → 2`；等待在途动作排空 | 排空期间，**人类与 Agent 的新动作均被拦截** |
| **`T+240ms`** | 人类输完验证码后点击 `Release`，Agent 旧队列动作迟到 | 交权走统一屏障：`epoch: 2 → 3` 且 `domRefVersion: 1 → 2`；迟到点击携旧 `epoch=1` 或旧 `domRefVersion=1` | **旧代次误执行 = 0**，迫使 Agent 重新抓页再操作 |

![图 14-3：跨端审批四态生命周期与共享资源共驾状态机](../../assets/diagrams/ch14-approval-and-takeover-state-machines.svg)

---

## 14.6 UI 信息架构：展示边界、过程聚合与关键信息呈现

解决了控制面并发正确性之后，展示层还面临第二个现实问题：**如果把后端产生的 40 条事件原样平铺到屏幕上，工程师依然会被海量 `read_file` / `grep` 日志淹没，或在一眼扫过审批卡时漏看藏在长命令末尾的 `| sh`。**

先看同一轮 12 步任务在两种界面上的真实差距——不需要一行源码，差别一目了然：

| 维度 | 糟糕的纯聊天瀑布流 | 做好信息架构的工作台首屏 |
| :--- | :--- | :--- |
| **过程噪音** | 连续刷出 8 屏 `read_file` / `grep` 原始输出 | 同轮次连续只读折叠为 `▸ Explored 4 read-only steps`；写操作与命令独立断组显露 |
| **关键审批** | 退款审批卡被顶到三屏之上；长命令只显示前 200 字，末尾 `\| sh` 被隐藏 | **L0 红框穿透**钉在首屏；中间截断保留头尾，末尾 `\| sh` 清晰可见，主按钮仅留 `Decline / Approve` |
| **交付汇报** | 模型口头一句「修改完成、测试全绿」 | **L1 交付证据卡**仅认当前版本的校验结果，明确标出 `✓ typecheck (rev #5)` 与 `⚠ unit (过时 rev #4)` |
| **全局状态** | 8 个标签页逐个点开看有没有卡住 | 顶栏徽章直报 `2 待审批 · 5 运行中`，打盹线程一旦触发审批立刻上浮 |

这套高信噪比展示架构由四级可见性、两层过程聚合与关键卡片纯函数投影构成（图 14-4）：

![图 14-4：UI 信息架构与聚合漏斗](../../assets/diagrams/ch14-ui-information-architecture.svg)

### 14.6.1 四级可见性契约（L0–L3）

任何 Agent 界面在开工前，都应把后端事件显式划入四个层级，并在**控制面出站投影**阶段完成裁切，绝不依赖前端 CSS 隐藏敏感数据：

| 层级 | 展示规则 | 典型内容 | 工程硬约束 |
| :--- | :--- | :--- | :--- |
| **L0 始终可见** | **绕过一切折叠、收起与 Snooze，强制直达首屏与顶栏计数** | 待审批请求、阻塞提问、接管/秘密请求、终局/运行级错误（含 `status` 级运行错误）、当前正在执行的工具及取消按钮 | 任何披露级别（含 `zen`）均不可隐藏；审批卡长参数须保尾可见 |
| **L1 默认摘要** | 首屏默认呈现，作为人类快速判断全局的视觉锚点 | 最终回答、已结束轮次的折叠工作摘要、净变更文件清单、绑版本的交付验证证据卡、上下文占比与花费遥测 | 必须由确定性状态与工具回执驱动；未知数值诚实显示 `"?"` |
| **L2 折叠按需** | 默认收起，支持点击展开或快捷键全局切换 | 连续只读探索步骤、已完成思考过程（`thinking`）、已在轮次内自愈的中途报错、完整命令输出与 Diff 原文 | 组 ID 锚定首条记录，流式追加不丢失用户展开态；保留截断提示 |
| **L3 永不展示** | **物理禁区：控制面出站前直接剥离，绝不发给客户端** | `SecretRef` 对应的凭证原值、系统提示词与策略规则内部权重、专供模型的截断提示注脚、宿主内部栈帧、未脱敏跨租户载荷 | 出站 Schema 白名单硬过滤，审计测试验证事件流与投影零泄露 |

### 14.6.2 两层过程聚合与断路器：既降噪，又绝不藏匿边界

生产级 Agent 一轮任务经常调用二三十次工具。过程聚合需要同时兼顾**运行中实时可读**与**结束后全局清爽**，工程上对应清晰的两层机制：

1. **层 A · 轮次内只读步骤聚合（本书 `projectTimeline` 参考实现）**：
   - **固定管线顺序**：`权威快照 → 归一化 → Fail-Closed 聚合 → 披露策略过滤`。**聚合必须严格发生在披露过滤之前**——如果先隐藏写操作再聚合，`读 A → 写 B → 读 C` 就会被误合并为同一组只读探索，让关键写入边界凭空消失。
   - **断路器规则**：仅当条目显式标注 `sideEffect === "read_only"`、已完成（`ok`）、非待处理且同属一个 `turnId` 时，才合并为 `exploration_group`（组 ID 固定为 `grp:${first.id}`，流式追加不丢展开态）。一旦命中任何写操作、`bash`/未分类工具、运行中工具、报错、交互请求或轮次切换，立即封组。
   - **流式单调归并**：按稳定 `id` 原地更新，校验非负安全整数 `updateSeq` 并锁定终态——乱序迟到的 `running` 帧无法复活已完成工具，`tool_error` 与 `runtime` 错误也绝不可被降级覆盖。
2. **层 B · 相邻工具组摘要与轮次收尾折叠（`t3code` 生产模式）** [6]：
   - 这是两个相互配合的独立机制：**其一，相邻工具调用折叠行**负责将连续工具压成单行，按「写操作与命令优先」生成摘要（最多列两类核心动作加尾注，如 `Edited 3 files, ran 2 commands, and performed 4 other actions`），且整组失败态仅检查最后一条工具项，避免中途已自愈的报错把整组染成红色错误态；**其二，轮次收尾折叠**负责将整个已结束或被用户中止的轮次收束为一条固定标题（如 `Worked for 3m 12s`、`You stopped after 42s` 或 Steer 切分后的 `Continued for 1m 08s`）——仅当运行仍活跃/终局失败、消息正在流式输出、最新轮次被中断或开启 `zen` 模式时才关闭折叠，而待审批请求并非阻断折叠，而是直接穿透折叠停留在首屏可见区。

### 14.6.3 三种视觉声音与六类防欺骗投影守卫

展示层最隐蔽的陷阱，是让**系统事实**与**模型自述**穿着一样的外衣。界面上必须严格区分三种视觉声音：**系统事实**（由控制面与工具回执确定性填充，绝不靠扫描模型推理文本里的失败关键词来判定成败 [6]）、**模型自述**（普通正文或斜体弱化的 `thinking` 文本 [5]，进入审批/交付卡时严格隔离在清洗过的 `untrustedNote` 区）与**人类操作区**（审批卡主按钮仅放 `Decline` 与 `Approve`，把会话级放行与取消收进 `More` 菜单 [6]）。

下表汇总了展示层最容易失守的六类反例，以及本书 [ui-projection.ts](../../code-examples/src/interaction/ui-projection.ts) 的确定性防线：

| 欺骗 / 失真反例 | 常见前端为何失守 | 确定性视图投影守卫（`ui-projection.ts`） |
| :--- | :--- | :--- |
| **长命令末尾藏 `\| sh` 或嵌入 BiDi 反转符 `U+202E`** | 头部截断把尾巴切没了；或直接渲染/静默删除不可见字符 | 借鉴 `t3code` 头尾双保中间截断（超 10 万字符保末尾 4,000 字）[6]；不可见/BiDi 符显式转义为 `[U+202E]`；高危截断须确认看完全文才解锁批准；不可逆禁选 `Always`（本书扩展） |
| **参数含 `NaN / Infinity` 或 `__proto__`** | `JSON.stringify` 静默显示为 `null`，导致界面展示与真实参数脱节 | 建单与投影双端递归拒绝非有限数值；规范化序列化保留自有键 `"__proto__"` |
| **改完文件没重跑单测，模型却口头宣称「测试全绿」** | 界面只显示模型正文或未绑定版本号的旧绿勾 | **交付证据卡（本书扩展）**：计算基线到终态净变更（抵消临时建删）；仅承认匹配当前 `artifactRevision` 的通过记录，旧通过标为 `stale_revision`；同版本无序号冲突时保守保留失败；空检查清单无已知失败时诚实标 `unknown_scope`（有实际失败则标 `partial_or_failed`） |
| **截断字节矛盾或压缩后上下文未知** | 拼出 `showing 120 of 100 bytes`，或压缩后继续显示过期百分比 | 联合校验 `shownBytes <= rawBytes`，矛盾时诚实降级为 `original size unknown`；借鉴 `pi` 状态栏，上下文 `>70%` 黄、`>90%` 红，压缩后在下一次响应前诚实标 `"?"` [5]，并剥离专供模型的截断注脚再渲染人类提示 |
| **审批投递失败后重投成功，或父子线程镜像同一请求** | 重复计数把 1 个审批算成 2 个，或旧失败快照覆盖已恢复的 `delivered` | 按 `(sessionId, requestId)` 无歧义元组去重并按状态机单调序合并（`delivered > delivery_failed`）；跨全桶扫描（含 `snoozed`/`settled`）；同线程合并保留最大单调 `readCursor` |
| **已看过的历史提示永久亮红，重要审批反被淹没** | 所有状态同样刺眼，缺乏注意力衰减 | 借鉴 `t3code` 侧边栏视觉后退策略：安静运行的 `working` 与已读未唤醒的 `approval` 允许适度后退，而等待输入/请求（`input` / `request`）永不后退 [6]；文件夹圆点按严格优先级折叠为 `attention > failed > unread > working > quiet` |

---

## 14.7 交互质量可观测性：七项核心指标

仅关注任务通过率与 Token 账单，无法发现用户是否已陷入审批疲劳或信息过载。建议将以下七项交互指标接入第 11 章的 OpenTelemetry 事件流 [9]（先测出自身基线，再按业务设定阈值，不必盲从经验常数）：

| 交互指标 | 计算方式 | 异常飙升时的诊断方向 |
| :--- | :--- | :--- |
| **首个可核验反馈延迟（`T4 - T0`）** | 从提交命令到看见**第一个真实有效进展**（非骨架屏占位）的耗时 | 单纯压缩首 Token 效果有限，需排查沙箱冷启动、前置检索或队列拥堵 |
| **每有效小时打断次数** | 有效工作一小时内要求人类拍板或接管的次数 | 偏高说明工具可逆性不足，按「可逆性兑换律」引入暂存区或 Worktree |
| **橡皮图章率（Rubber-Stamp Rate）** | 审批卡片出现不足 **2 秒**即点击「批准」的比例（工程启发指标；对照 2026 实证中 97% 总体批准率与 50+ 弹窗后仅约 5% 的人工危令拦截率 [12]） | 飙升意味着操作者已进入机械批准状态，实质审批防线失效，须用可逆设施与自动分诊削减低价值弹窗 |
| **首屏 L0 覆盖率（工程启发指标）** | 任一待处理请求或终局错误出现在首屏无须滚动即可见区域的比例 | 低于 100% 说明时间线瀑布流或折叠逻辑漏掉了 L0 穿透通道 |
| **Undo / 回滚率** | 产物被人类撤回、丢弃 Diff 或放弃交付的比例 | 比模型自评更客观，直接映射审阅成本与意图偏差 |
| **无效通知率** | 推送后未打开、瞬时关闭或未产生决策的通知占比 | 通知门控存在漏洞，需补齐首屏历史静音、原地更新与跨端去重 |
| **旧代次操作误执行次数** | 过期 `epoch`、`domRefVersion` 或陈旧审批触发执行的次数 | **唯一硬红线：必须恒等于 `0`**，出现任意 1 次均为 P0 级并发缺陷 |

---

## 14.8 配套参考实现剖析：`src/interaction/` 与 `demo:interaction`

配套仓库 [code-examples/src/interaction/](../../code-examples/src/interaction/contracts.ts) 用零第三方运行时依赖实现了本章全套控制面与视图投影组件（6 个模块 + [interaction-engineering.test.ts](../../code-examples/tests/interaction-engineering.test.ts) 覆盖 `H01`–`H26` 全部不变量与 100 轮并发压测）：

- **控制面与执行拦截**（[interaction-controller.ts](../../code-examples/src/interaction/interaction-controller.ts)）：封装四类阻塞请求、不可变深度冻结快照（拒收非有限数值）、原子单胜者审批、四态交付、`OutOfBandSecretVault` 保管库，并通过 `createInteractionExecutionHook` 在 `preToolUse` 边界实时拦停已撤权或已取消的 Grant；
- **共驾与多端意图**（[resource-control.ts](../../code-examples/src/interaction/resource-control.ts)、[ui-intent.ts](../../code-examples/src/interaction/ui-intent.ts)、[attention-and-artifact.ts](../../code-examples/src/interaction/attention-and-artifact.ts)）：分别落地 `draining`/`epoch`/`domRefVersion` 双向排空屏障、无头 Fail-Closed 与 JSONL RPC 适配器、收件箱不可隐藏不变量、防 ABA 单调版本 Undo 与有界合并展示通道；
- **确定性视图投影**（[ui-projection.ts](../../code-examples/src/interaction/ui-projection.ts)）：纯函数实现 §14.6 的四级可见性过滤、先聚合后披露的时间线管线、防欺骗审批卡、绑版本交付证据卡与跨桶去重收件箱徽章。

为了保持正文明快，这里仅摘录最核心的两段守卫骨架——**同步排空屏障与代次递增**（[resource-control.ts](../../code-examples/src/interaction/resource-control.ts)，`L96–L113`）与**后置披露过滤的 L0 穿透底线**（[ui-projection.ts](../../code-examples/src/interaction/ui-projection.ts)，`L389–L415`），完整实现与 26 项不变量测试可直接查阅对应源文件：

```ts
// 摘自 code-examples/src/interaction/resource-control.ts (L96–L113)
  take(newOwner: Exclude<ResourceOwner, "unclaimed">): Promise<ResourceControlState> {
    if (this.draining) {
      return new Promise<ResourceControlState>((resolve) => {
        this.queuedHandoffs.push({ newOwner, resolve });
      });
    }
    this.draining = true;
    this.epoch += 1;
    if (this.inFlight === 0) {
      const snap = this.commitOwnerTransition(newOwner);
      this.draining = false;
      return Promise.resolve(snap);
    }
    return new Promise<ResourceControlState>((resolve) => {
      this.activeDrainTarget = newOwner;
      this.activeDrainResolve = resolve;
    });
  }
```

```ts
// 摘自 code-examples/src/interaction/ui-projection.ts (L389–L415)
  // Stage 3: Apply disclosure policy AFTER grouping while preserving L0 floor & truncation honesty.
  return grouped.filter((row) => {
    if (row.kind === "exploration_group") {
      if (options.level === "zen") return false;
      if (options.expandedGroupIds?.has(row.id)) return true;
      if (options.level === "show_all") return true;
      if (options.level === "hide_successful" && row.truncatedCount > 0) return true;
      return false;
    }
    const e = row.entry;
    if (isL0AlwaysVisibleEntry(e)) return true;
    if (options.level === "show_all") return true;
    if (options.level === "hide_successful") {
      if (options.expandedGroupIds?.has(row.id)) return true;
      if (e.kind === "tool_ok") {
        // Keep non-read-only writes/unknown sideEffects and any truncated read warnings visible.
        return e.sideEffect !== "read_only" || e.truncated === true;
      }
      return true;
    }
    if (options.level === "hide_all") {
      if (options.expandedGroupIds?.has(row.id)) return true;
      return e.kind === "message" || e.kind === "status";
    }
    // `zen`: keep ONLY messages + L0 (running tools / pending requests / non-recovered errors).
    return e.kind === "message";
  });
```

> **边界提示**：教学版 `InteractionRequestStore` 采用单进程内存存储演示精确的并发不变量；部署至多副本集群时，须将 `pending → answered` 的条件更新与 Outbox 记录放入同一关系型事务（对照第 8 章 `infra/schema.sql`）。

在 `code-examples/` 目录运行 `npm run demo:interaction`（[interaction-agent-demo.ts](../../code-examples/src/examples/interaction-agent-demo.ts)），一次贯通控制面竞态与 §14.6 四项视图投影，关键验证结果如下：

- **命令与审批防线**：重发命令去重（`steeringDuplicateDetected: true`）；提问不可签发授权（`questionExecutableAsGrant: false`）；不可逆禁选 `always`（`irreversibleAlwaysBlocked: true`）；手机先批成功、桌面迟到拒收 `already_answered`，终态 `executed`；撤权后执行前即拦截（`revokedToolBlockedAtExecution: true`）。
- **共驾、秘密与画布防线**：交权后旧 `epoch` 被拒（`staleEpochAgentClickBlocked: true`，`postReleaseDomRefVersion: 2`）；秘密零泄露进事件流（`secretLeakedInEvents: false`）；画布并发冲突拦截（`canvasConflictDetected: true`）；无头确认默认拒绝（`headlessConfirmDefault: false`）；打盹线程遇审批即刻唤醒（`snoozedThreadWokeUp: true`）。
- **视图投影防线**：时间线聚出 1 组只读探索（`timelineExplorationGroups: 1`）；超长审批卡完整保尾 `| sh`（`approvalCardTailPreserved: true`）；含过时检查的交付卡诚实返回 `deliveryScopeStatus: "partial_or_failed"`；跨桶收件箱最高优先级亮起 `inboxFolderDot: "attention"`。

---

## 14.9 失效边界与一线手记

### 什么时候不需要引入这套交互体系

- **一次性只读脚本 / 内部定时任务**：没有多端协作、没有外部写副作用、也不存在人类中途接管需求时，回到第 2 章的最小循环加结构化输出即可，不必过度工程化 [7]。
- **字段固定的确定性 CRUD 表单**：用户填写几个明确字段点击提交即可完成的流程，传统静态表单比由大模型动态生成界面更快、更低成本且零幻觉。

> **一线手记（Keith）：真正决定 Agent 能否留住用户的，往往不是模型多聪明 3%，而是「我敢不敢转身去倒杯咖啡」**
>
> 长期使用多 Agent 工作台写代码、做调研与修订书稿之后，我最深的体会是：**人对 Agent 的信任并非来自全自动演示视频，而是由三个具体瞬间累积起来的**——
> 1. 它在后台推进时，我扫一眼就能分辨哪几路运行正常、哪一路停下来等我，不必在十个标签页之间逐一翻日志；
> 2. 它方向稍有偏差时，我发一条 `steer` 就能拉回正轨，必要时退回上一轮 Checkpoint，不必担心一步出错前功尽弃；
> 3. 触及资金、删数据或验证码时，它稳稳停在红线之前，把原始参数完整摆在眼前供我核对，或一键交出控制权等我操作完再继续。
>
> 把「敢离开、随时回、一眼明、改得回、接得住」这五件事写成确定性状态机与诚实的视图投影，才算真正兑现了序言中的「外重内轻」。

至此，全书从底层循环、记忆沙箱、持久控制面、安全观测、模型网关、开放协议到人机交互与视图投影的全部模块均已齐备。接下来的第 15 章与第 16 章，我们将把这些模块组装成两套完整的生产实战系统：**Coding Agent（软件工程场景）** 与 **Browser / 企业交易型退款 Agent（高危资金与不可信外部环境）**。

---

> **2026 生态版本快照与一手源码锚点（时效信息隔离）**：
> 本章提炼的**在场度×后果坐标系、可逆性兑换自主度、五大交互对象模型（IOM）、四条逻辑通道（含独立秘密旁路）、四态审批生命周期、共驾 `epoch`/`draining` 状态机与四级可见性 UI 信息架构**属于跨代稳定的工程原则；具体源码锚点与协议规范均为 2026 年底生态截面快照：
> - **`pi@cb45898`** [5]：`ExtensionUIContext`；`OSC 7501` 隐私白名单含会话名（`program-status.ts` / `program-status-reporter.ts:19–20`，`terminal-setup.md` 注明 `tmux`/`screen` 不转发）；工具按类型默认预览与 `Ctrl+O` 全局切换（`renderers/read.ts:122`、`BASH_PREVIEW_LINES=5`、`interactive-mode.ts:4874`、`tool-execution.ts:283–287` `toolErrorBg`）；双层截断剥离（`core/tools/bash.ts:378–399` 与 `renderers/bash.ts:41–89`）；分支切换可选摘要（`interactive-mode.ts:5914–5920`）；状态栏阈值与压缩后未知态 `"?"`（`footer.ts:151–230`）。
> - **`t3code@42444929`** [6]：`OrchestrationV2RuntimeRequest`（`orchestrationV2.ts:1477–1501`）；`CheckpointDiffQuery.ts:135` 排除 pull/rebase 噪音；`useQueuedRunEdit.ts` 草稿保留边界；`SessionControl.ts` 串行排空与 `epoch`/`generation` 复核；`SecretRequests.ts` 与 `orchestratorMcp.ts:951` 秘密旁路；`provider-pi/src/server/adapter.ts`（请求翻译 `:1885–1962`、响应回传 `:3856–3860`）；`ThreadHandoff.ts` 与 `ThreadImportService.ts:100–112`；披露设置 `settings.ts:371`、`hideAll`（`packages/client-runtime/src/work-log/presentation.ts:409–424`）与 `zen`（`MessagesTimeline.logic.ts:1453, 1467–1468`）；轮次折叠（`deriveTurnFolds` `:1064, 1174–1182, 1260–1300, 1592–1728`）与相邻工具组摘要（`MessagesTimeline.logic.ts:2079–2189`、`packages/client-runtime/src/work-log/presentation.ts:357–359, 742`）；审批主次按钮（`ComposerPendingApprovalActions.tsx:56–61`）与头尾截断（`threadRequests.ts:155–160, 233–275`）；侧边栏后退策略（`Sidebar.logic.ts:947–969`）。
> - **协议与本书扩展**：AG-UI 1.0 [1]、A2UI `v1.0` [3]、MCP Apps `SEP-1865` [4]、Codex App Server [10][11]、Anthropic Auto Mode 审批疲劳受控实验（2026-08-07）[12]；`expiresAt`、`delivery_failed` 四态跟踪、显式立即拒绝的 `phase: "draining"` 屏障、强制整数 `domRefVersion`、不可逆禁选 `Always` 以及 `ui-projection.ts` 中的绑版本交付证据卡（`projectDeliverySummary`）为本书在参考原型之上补齐的工程扩展。完整链接索引见[附录 B](../../appendix/appendix-b-references.md)。

---

## 动手练习

1. **击穿测试：亲手破坏 `epoch` 单调递增**：在 `code-examples/` 下先跑通 `npm run demo:interaction` 和 `npm test` 确认全绿，然后打开 [resource-control.ts](../../code-examples/src/interaction/resource-control.ts) 的 `take()`，把第 103 行的 `this.epoch += 1;` 注释掉或移到排空完成后再执行，重新运行 `npm test`——观察 [interaction-engineering.test.ts](../../code-examples/tests/interaction-engineering.test.ts) 中的 `H10–H12`（含顺序交接与并发抢占期间的 `epoch` 单调递增断言）如何立刻精准翻红。
2. **验证聚合顺序不变量**：打开 [ui-projection.ts](../../code-examples/src/interaction/ui-projection.ts) 的 `projectTimeline()`，试着把第 3 阶段的披露过滤挪到第 2 阶段只读聚合之前，再运行 `npm test`——观察 `H19–H20` 中针对 `b-r1 (read_only) → b-w1 (write_local) → b-r2 (read_only)`（在 `hide_all` 下保留已展开项 `b-r1` 与 `b-r2`）的断言如何立刻翻红，直观验证为什么「先过滤再聚合」会悄悄吞掉写操作边界、把两次分离的读操作误合并成同一组。
3. **用坐标系为线上 Agent 削减弹窗**：挑选一个你团队现有或计划上线的 Agent 高频确认动作，先放入图 14-1 的格子定位，再设计一套提升可逆性的工程改造（如暂存区、Draft PR 或带 5 秒 Undo 的草稿表），测算它能削减多少同步弹窗与「不足 2 秒橡皮图章点击」。

---

## 本章参考与出处

[1] CopilotKit. *Agent-User Interaction (AG-UI) Protocol — Introduction*. https://docs.ag-ui.com/introduction — 支撑本章关于事实事件通道、状态同步与前端运行时协议的架构定位。

[2] CopilotKit. *AG-UI Architecture Concepts*. https://docs.ag-ui.com/concepts/architecture — 支撑本章关于流式事件流与客户端状态投影的解耦设计。

[3] Google. *A2UI (Agent to User Interface) Specification (v1.0)*. https://a2ui.org — 支撑本章关于声明式安全组件白名单目录与跨平台原生渲染的选型对比。

[4] Model Context Protocol. *MCP Apps (`modelcontextprotocol/ext-apps`, SEP-1865 / `io.modelcontextprotocol/ui`)*. https://github.com/modelcontextprotocol/ext-apps — 支撑本章关于 `ui://` 沙箱微应用、CSP 隔离 iframe、JSON-RPC 宿主桥接与纯文本渐进降级的协议分析。

[5] Earendil Works. *Pi Coding Agent (`earendil-works/pi`, commit `cb45898`)*. https://github.com/earendil-works/pi — 支撑本章关于 `ExtensionUIContext` 意图抽象、RPC `extension_ui_request`、无 UI Fail-Closed、`OSC 7501` 隐私状态白名单、按工具差异化渲染、双层截断与未知态遥测的一手源码剖析。

[6] Ping Labs. *T3 Code (`pingdotgg/t3code`, commit `42444929`)*. https://github.com/pingdotgg/t3code/tree/42444929 — 支撑本章关于 `OrchestrationV2RuntimeRequest` 与 `responseCapability`、注意力收件箱与衰减、渐进披露、轮次收尾折叠与相邻工具组摘要、审批卡防欺骗截断、独立 `SecretRef` 旁路、`SessionControl` 共驾原型、`provider-pi` 适配器桥接及 `ThreadHandoff` 幂等跨机接力的一手源码剖析。

[7] Anthropic. *Building Effective Agents*. https://www.anthropic.com/research/building-effective-agents — 支撑本章关于何时应保持极简工作流/传统表单而非强行引入复杂 Agent 交互的失效边界论证。

[8] OWASP GenAI Security Project. *OWASP Top 10 for Agentic Applications for 2026*. https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/ — 支撑本章关于人类信任校准、ASI09 审批疲劳与不可逆高危动作红线的威胁模型依据。

[9] OpenTelemetry. *GenAI Semantic Conventions (`semantic-conventions-genai`)*. https://github.com/open-telemetry/semantic-conventions-genai — 支撑本章将交互工程指标纳入统一可观测性事件流的集成方案。

[10] OpenAI (2026). *Unlocking the Codex Harness*. https://openai.com/index/unlocking-the-codex-harness/ — 阐述 Codex App Server 以 `Thread → Turn → Item` 双向 JSON-RPC 原语统一服务多端交互表面的架构模式。

[11] OpenAI. *Codex CLI (`openai/codex`) — `codex-rs/app-server`*. https://github.com/openai/codex — 官方开源实现，支撑本章 14.3 节关于 Submission/Event 双队列与多端解耦原语的行业对照。

[12] Anthropic (2026-08-07). *Auto mode is now the default in Claude Code for Pro, Max, Ultra, and Team plans*. https://claude.com/resources/articles/auto-mode-default-in-claude-code — 提供 97% 手动弹窗批准率、1,053 人受控实验中人类仅拦截 13.6% 危险命令且在 50+ 弹窗后从约 17% 跌至约 5% 的实证数据，支撑本章 14.1 节与 14.7 节关于消除审批疲劳与监控橡皮图章率的论证。
