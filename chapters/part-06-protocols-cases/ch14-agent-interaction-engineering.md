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
4. **单向门架构，迫使审批退化为「橡皮图章」。** 缺少每轮 Checkpoint、Git Worktree 与 Undo 时，团队不敢放权，只能给每个微操作加上弹窗。结果适得其反：**连续弹出十几个确认框后，操作者很快会陷入条件反射式的机械点击，不再逐项核对参数**——弹窗越多，真正的安全防线反而越薄（见第 9 章 ASI09 审批疲劳 [8]）。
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

既然不能把所有交互状态塞进聊天消息数组，Control Plane 应该维护哪些一等数据结构？解剖 `pi`（锚定提交 `cb45898` [5]）与 `t3code`（锚定提交 `42444929` [6]）两个开源代码库后，其核心骨架十分清晰：**五大一等交互对象（IOM）+ 四条逻辑通道**（图 14-2）：

![图 14-2：人机交互工程三层穿透架构与四条逻辑通道](../../assets/diagrams/ch14-human-agent-interaction-architecture.svg)

### 五大一等交互对象（IOM）

1. **`Status`（注意力投影）**：把离散事件流归约为一眼可读的状态灯：`idle | working | blocked{...} | done | error`。在 `pi` 源码 `packages/tui/src/program-status.ts` 与 `packages/coding-agent/src/modes/interactive/program-status-reporter.ts` 中，终端通过 `OSC 7501` 将 `permission | question | auth` 三类阻塞上报给支持该序列的终端与 Agent 仪表盘（注意：`pi` 官方 `packages/coding-agent/docs/terminal-setup.md` 明确标注 `tmux`/`screen` 不转发 `OSC 7501`），并严格执行**隐私白名单**——仅上报标题或错误首行，**绝不泄露用户 Prompt 或正文** [5]。本书在此基础上将阻塞子类扩展为五种，补齐了 `secret` 与 `takeover`。
2. **`Request`（持久化阻塞实体）**：不要把确认框当作浏览器内存里的瞬时组件状态，一旦刷新即丢失。参考 `t3code` 的 `OrchestrationV2RuntimeRequest`（`packages/contracts/src/orchestrationV2.ts:1477–1500` [6]），每个阻塞请求都是服务端持久化实体，显式携带 `status` 与 `responseCapability`（`live | message | not_resumable`）——切换设备打开时，请求是否可恢复由服务端权威判定。**本书在此基础上结合第 9 章策略引擎，进一步扩展了 `expiresAt` 有效期与四态交付跟踪（`answered → delivered → executed` + `delivery_failed`）。**
3. **`Artifact`（可寻址协作产物）**：Plan、按执行轮次切分并剔除 `git pull`/`merge` 噪音的 `ThreadTurnDiff`（`t3code` `checkpointDiff.ts` [6]）、Canvas 文档与页面预览。每个产物携带单调版本号与评论锚点，支持局部审阅与无冲突回滚。
4. **`Steering Input`（带投递语义的命令队列）**：每条运行中插话携带唯一 `commandId` 与修订号——同 `commandId` 且同载荷视为网络重试（幂等去重），同 `commandId` 但载荷变更则报冲突拒绝，使用新 `commandId` 发送相同文案则视为用户有意重复发送。`pi` 允许在消费前捞回并修改排队消息，`t3code` 的 `useQueuedRunEdit.ts` 则在另一台设备抢先消费时拒绝陈旧编辑，同时保全本地草稿不丢失 [5][6]。
5. **`Control Lease`（共享资源共驾租约）**：`t3code` 的 `SessionControl`（`apps/server/src/preview/SessionControl.ts` [6]）通过串行 `tail` 队列与内部 `epoch`（对外暴露为 `generation`）复核实现了「立即预留、排空在途后再交权」，并在控制权变更时要求刷新快照；**本书的扩展**是将排空阶段显式建模为 `phase: "draining"` 立即拒绝屏障，并强制每次 Agent 动作必须携带整数 `domRefVersion`（详见 §14.5）。

### 界面的本质：权威状态的受控投影

前端不应私自维护第二套「业务真相」，其职责由以下公式完整定义（工程经验）：

$$\text{Client View} = \text{Project}(\text{Authoritative State},\; \text{Principal Scope},\; \text{Client Capabilities}) + \text{Local Uncommitted Draft}$$

同一份任务状态，桌面端展开完整 Diff，手机端收敛为审批卡，IM 群里原地更新单张进度卡，无头 CI 里退化为结构化日志加 Fail-Closed 门禁。背后的数据流拆分为 **四条边界分明的逻辑通道**：

- **① 命令通道**：`steer / interrupt / approve / decline / answer / take_control`——强制幂等 `commandId`、由可信接入层注入真实身份并返回明确回执；
- **② 事实事件通道**：请求建单、审批裁决、工具执行、外部回执——严格有序落盘，配第 13 章 AG-UI 游标与快照续传 [1][2]；
- **③ 临时展示通道**：Token 流式增量、终端滚动日志、实时画面——**异步非阻塞 + 有界合并降采样**，绝不允许慢客户端反压后端主循环；
- **④ 独立秘密旁路通道**：涉及密码、API Token 或 2FA 验证码时，**严禁在聊天框明文输入**。参考 `t3code` 的 `secretRequest.ts` 与 `SecretRequests.ts` [6]，宿主弹出原生掩码输入框，秘密直接落入隔离保管库，会话与事件流里仅留一张一次性不透明取件码 `SecretRef`（绑定会话与请求、读完即焚、超期自动清理），受控工具从内存或 `0600` 临时文件直取——**模型全程不可见**。

> **真实跨层样本（`pi@cb45898` × `t3code@42444929`）** [5][6]：
> `pi` 将扩展 UI 抽象为与像素无关的 `ExtensionUIContext`（`select / confirm / input / notify`）：运行本地 TUI 时绘制终端弹窗；无 UI 时切至 `noOpUIContext`，`confirm` 固定返回 `false`；挂载在 `t3code` 的 RPC 模式下，`ctx.ui.confirm()` 发出的 `extension_ui_request` 会被 `packages/provider-pi/src/server/adapter.ts:1885–1962` 翻译为持久化 `approval_request` 推送至桌面与手机端，人类批准后再经 `EventSink` 与 `EffectWorker` 回传 `extension_ui_response` 放行。同一套交互意图，由此实现多端复用。

---

## 14.4 六类主流 Agent 形态：按场景分治，而非套用单一聊天框

不同工作场景中，操作者在场程度与操作后果差异悬殊。下面按工业界最常见的六类形态逐一拆解，每类提炼其**关键工程设计**与**典型失效模式**（前五类为核心工程域，第六类为边界对照）：

### 14.4.1 CLI / TUI 终端型（代表：Pi [5]、Claude Code、Codex CLI）

工程师在终端中与 Agent 结对编程，交互节奏紧凑、手不离键盘，最大的体验破坏来自**高频日志刷屏打断正在输入的命令**。

- **关键设计**：① 高频日志走帧合并渲染，**绝不抢占输入框与光标焦点**；② 用快捷键拆分输入语义——`Enter` 插话纠偏（Steer）、`Alt+Enter` 排队追问（Follow-up）、`Alt+Up` 召回未消费的排队消息进行编辑；③ 工具输出按类型区分默认预览（在 `pi` 源码中，`read` 成功时仅保留单行摘要、失败时展示 10 行，`renderers/read.ts:122`；`bash` 默认保留最后 5 行，`BASH_PREVIEW_LINES = 5`；`edit` 始终展示 Diff），并通过 `Ctrl+O` 全局切换展开/折叠（`interactive-mode.ts:4874`），工具报错时切换为错误背景色（`toolErrorBg`，`tool-execution.ts:283–287`）警示而非强制全局展开 [5]；④ 树状会话分叉，切换分支时自动将失败尝试压成摘要带走；⑤ 借助 `OSC 7501` 向终端标签页上报状态灯。
- **典型失效模式**：脚本放入 CI 无头模式运行，遇到 `confirm()` 无人响应而永久挂起；用户按 `Ctrl+C` 取消后，宿主界面残留僵尸弹窗；回退对话分支时未提示用户「磁盘文件并不会随对话自动回滚」。

### 14.4.2 IDE / 多会话工作台型（代表：T3 Code [6]、Cursor、Devin）

进入工作台阶段后，操作者往往同时监管 5 到 20 条会话线程。如果左侧列表全在旋转等待图标，人的工作就会退化为逐个标签页巡检日志。

- **关键设计**：① **注意力分诊收件箱**（Pinned / Active / Working / Snoozed / Settled）——普通排序可防抖防跳屏，但**待审批或报错必须零延迟上浮**，即便线程处于 Snooze 状态也须立即唤醒；② 渐进披露分四档（`t3code` 源码 `packages/contracts/src/settings.ts:371` 使用 camelCase `showAll / hideSuccessful / hideAll / zen`，默认 `showAll`；本书 TypeScript 契约使用 snake_case `show_all / hide_successful / hide_all / zen`），在 `t3code` 中 `hideAll`/`zen` 会折叠中途失败的普通命令输出，但始终保留待处理审批、提问、压缩分隔与运行级错误（`tone === "error"` / `runtime.error`，`MessagesTimeline.logic.ts:1453`）[6]；③ `Plan` 只读规划与 `RuntimeMode` 执行权限正交分离；④ 按轮次切分 `Turn Diff`（剔除 `git pull` 噪音），选中代码片段可直接挂载为上下文锚点；⑤ 子 Agent 的审批请求向上冒泡至父线程，且权限边界绝不超过父线程。
- **典型失效模式**：把「认可 Plan 方案」隐式视作「授权后续所有高危写库操作」；把整棵 Git 树的合并噪音混计为 Agent 改动；仅凭模型输出「已修复」就标绿，实际并未运行测试。

### 14.4.3 Canvas / 生成式 UI / 直接操纵混合型（代表：Canvas、A2UI [3]、MCP Apps [4]）

修改文档、调整报表或排布界面元素时，鼠标一秒能完成的操作，用自然语言反而需要反复编写长段文字描述。此类场景最忌讳模型「一改全覆盖」。

- **技术选型四选一**：固定审批卡与 Diff 使用**宿主原生组件**；跨端动态表单采用 **A2UI** 声明式白名单组件目录 [3]；第三方工具自带微应用采用 **MCP Apps（SEP-1865）**——`ui://` 资源 + CSP 沙箱 iframe + JSON-RPC 桥 + 来源 Server 绑定 + 纯文本降级 [4]；共享画布与文档采用带 `baseRevision` 的局部补丁协议（`previewEdit / commitEdit / undoEdit`）。
- **关键设计**：人类直接拖拽修改元素时立即递增版本号；**即使执行 Undo，版本号依然单调递增**（彻底消除「改 A → Undo 回退旧号 → 改 B → 旧提案撞上相同版本号覆盖 B」的 ABA 覆盖缺陷）；MCP App 通过 `ui/update-model-context` 写回模型的内容，按第 9 章规则一律标记为 `untrusted_external` 污点数据。
- **典型失效模式**：用户只要求微调按钮位置，模型却重写整页导致手工文案丢失；宿主直接 `eval` 模型生成的 HTML/JS 引发 XSS；生成界面中的按钮绕过鉴权直连高危接口。

### 14.4.4 异步 / 后台 / IM / PR 嵌入型（代表：GitHub Coding Agent、飞书/Slack 卡片机器人）

当操作者离开桌面进入会议、Agent 在后台自主推进时，交互设计的第一原则是**克制打扰**。

- **关键设计**：① 寄生于 PR、工单或**单张原地更新卡片**，正常推进阶段保持静默；② 交付卡由确定性代码填充——清晰列出净改动范围、**已验证项**、**未验证项**与影响面；③ 通知门控守住三条线：首屏历史回放静音、用户位于前台聚焦时静音、跨设备按 `eventId` 去重；④ 手机端批准后，桌面端卡片自动收口；⑤ 跨机接力（如 `t3code` `ThreadHandoff.ts` [6]）先落入 `confirmingImport` 状态，目标端通过确定性 `handoffId` 幂等防双跑。
- **典型失效模式**：每调用一次工具就向群聊发送一条消息导致刷屏；服务重启把历史一周的旧通知重推一遍；使用机器人的高权限 Token 替普通成员越权执行；过期数日的审批卡片仍能触发扣款。

### 14.4.5 Browser / Computer-Use 与企业高危 HITL 型（代表：Operator、T3 共享浏览器 [6]、财务/ERP Agent）

凡涉及资金流转、敏感登录态或共享页面，**「授权做什么（审批）」与「此刻谁操控页面（接管）」必须是两套独立的状态机**。

- **关键设计**：① 共享浏览器提供一键 `Take control / Release`，触发瞬间立刻立起 `draining` 屏障并将 `epoch + 1`，在途动作排空之前，**新旧双方均不可插入新动作**；交还给 Agent 时强制将 `domRefVersion + 1`，迫使其重新抓取页面快照，所有旧坐标与旧节点引用一并作废；② 人类输入密码或通过验证码期间，**操作权与观察权分离**，按策略暂停截图与录屏；③ 高危审批卡由宿主确定性渲染原始参数、金额、目标与业务状态哈希，不可逆操作直接禁用 `Always`。
- **典型失效模式**：人类刚输入完登录凭据，Agent 队列中迟到的点击清空并提交了表单；让人类审批模型润色过的「摘要文案」而非真实参数；将「已点击批准」直接展示为「退款已到账」。

### 14.4.6 实时语音 / 多模态（边界对照）

本书序言已明确不展开完整 WebRTC 音视频链路，仅确立三条底线约束：① 语音听写仅写入草稿框，绝不自动提交；② 用户发出停止指令时拆解为**本地立即停播音频 + 取消模型生成 + 取消工具并核对回执**，丢弃旧轮滞后的音频帧；③ **凡涉及资金、删数据或对外发送的不可逆动作，绝不以口头确认作为放行依据，必须升级为可核对原始参数的视觉审批卡**。

---

## 14.5 前端症状与控制面根因：痛点穿透表与两大核心状态机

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

其中最易酿成线上事故的两套核心并发状态机——**持久化审批四态生命周期（含 `delivery_failed` 独立分支）**与**共享资源共驾（`epoch` + `draining`）**——完整流转见图 14-3：

![图 14-3：跨端审批四态生命周期与共享资源共驾状态机](../../assets/diagrams/ch14-approval-and-takeover-state-machines.svg)

---

## 14.6 UI 信息架构：展示边界、过程聚合与关键信息呈现

前五节解决了「交互控制面如何保证状态不出错」，但如果**展示层把所有事件不加筛选地平铺到屏幕上**，工程师依然会淹没在 40 条连续的 `read_file` / `grep` 日志里，或者在一眼扫过审批卡时漏看藏在长命令末尾的 `| sh`。

因此，展示层本身必须是一套确定性的**信息架构与视图投影管道**，回答三个核心问题：**哪些信息该露、哪些该藏（四级可见性）？冗长过程如何折叠而不遮蔽风险（两层聚合与断路器）？审批与交付卡片怎样排版才能防欺骗、防误判（三种视觉声音）？** 整体漏斗见图 14-4：

![图 14-4：UI 信息架构与聚合漏斗](../../assets/diagrams/ch14-ui-information-architecture.svg)

### 14.6.1 四级可见性契约（L0–L3）

任何 Agent 界面在开工前，都应把后端可能产生的所有数据显式划入四个层级，并在**控制面出站投影**阶段完成裁切，绝不依赖前端 CSS 隐藏敏感数据：

| 层级 | 展示规则 | 典型内容 | 工程硬约束 |
| :--- | :--- | :--- | :--- |
| **L0 始终可见** | **绕过一切折叠、收起与 Snooze，强制直达首屏与顶栏计数** | 待审批请求、阻塞提问、接管/秘密请求、终局/运行级错误、当前正在执行的工具及取消按钮 | 任何披露级别（含 `zen`）均不可隐藏；审批卡长参数须保尾可见 |
| **L1 默认摘要** | 首屏默认呈现，作为人类快速判断全局的视觉锚点 | 最终回答、已结束轮次的折叠工作摘要、净变更文件清单、绑版本的交付验证证据卡、上下文占比与花费遥测 | 必须由确定性状态与工具回执驱动；未知数值诚实显示 `"?"` |
| **L2 折叠按需** | 默认收起，支持点击展开或快捷键全局切换 | 连续只读探索步骤、已完成思考过程（`thinking`）、已在轮次内自愈的中途报错、完整命令输出与 Diff 原文 | 组 ID 锚定首条记录，流式追加不丢失用户展开态；保留截断提示 |
| **L3 永不展示** | **物理禁区：控制面出站前直接剥离，绝不发给客户端** | `SecretRef` 对应的凭证原值、系统提示词与策略规则内部权重、专供模型的截断提示注脚、宿主内部栈帧、未脱敏跨租户载荷 | 出站 Schema 白名单硬过滤，审计测试验证事件流与投影零泄露 |

### 14.6.2 两层过程聚合与断路器：既降噪，又绝不藏匿边界

生产级 Agent 一轮任务经常调用二三十次工具。过程聚合需要同时兼顾**运行中实时可读**与**结束后全局清爽**，工程上对应清晰的两层机制：

1. **层 A · 轮次内只读步骤聚合（本书 `projectTimeline` 参考实现）**：
   - **固定管线顺序**：`权威快照 → 归一化 → Fail-Closed 聚合 → 披露策略过滤`。**聚合必须严格发生在披露过滤之前**——如果先过滤掉写操作或已处理审批，再做聚合，原本的 `读 A → 写 B → 读 C` 就会被错误焊成一整组只读探索，让关键的写入边界凭空消失。
   - **最小分组单元与断路器**：仅当条目显式标注 `sideEffect === "read_only"`、已完成（`ok`）、非待处理且同属一个 `turnId` 时，才合并为 `exploration_group`（如 `Explored 6 read-only steps`），组 ID 固定为 `grp:${first.id}`，确保流式追加新步骤时组件不闪烁、不冲掉用户已手动展开的状态。**一旦命中以下任一断路器，立即封组**：任何写操作、无法静态判定只读的 `bash`/未分类工具、运行中工具、报错、交互请求、消息或轮次切换。
   - **流式单调归并**：通过 `mergeStreamingEntry` 按稳定 `id` 原地更新，单调检查 `updateSeq` 并锁定终态——网络乱序送达的旧 `running` 帧绝不能把已完成的工具复活回旋转状态，终局 `tool_error` 也绝不能被降级覆盖为 `tool_ok`。
2. **层 B · 轮次收尾折叠（`t3code@42444929` `deriveTurnFolds` 生产模式）** [6]：
   - 当一个完整轮次干净结束（无流式输出、无终局错误、无待处理审批）时，`t3code`（`MessagesTimeline.logic.ts:1064, 1263, 2079–2105`）会将整个中间过程收束为一条折叠摘要，如 `Worked for 3m 12s`、`You stopped after 42s` 或在 Steer 切分后的 `Continued for 1m 08s`。
   - **写操作优先的摘要措辞**：在已结束的轮次折叠组内，写文件与跑命令允许随轮次一并折叠，但摘要标题必须按 `summaryActionPriority`（`presentation.ts:742`）**优先点名写操作与命令**，最多展示两类核心动作加尾注（例如 `Edited 3 files, ran 2 commands, and performed 4 other actions`），绝不让大量只读步骤把实质改动挤出标题；同时，L0 穿透项（最终答复、从 `collapsedEntryIds` 剔除的待审批请求 `:1721–1728`、持久卡片、仍在运行的子 Agent 以及仅保留最新一条的上下文压缩分隔线）一律穿透折叠直达界面。如果中途曾有一次工具报错但后续重试成功，`hasFailure` 仅检查最后一条工具项（`:2189`），避免把整组已自愈的工作误标成刺眼的红色。

### 14.6.3 关键卡片排版与三种视觉声音

展示层最隐蔽的安全与认知陷阱，是让**系统事实**与**模型自述**穿着一模一样的外衣。界面上必须严格区分三种视觉声音：

- **系统事实（权威区）**：由控制面与工具回执确定性填充（如工具名、状态色、退出码、截断警告、校验和）。`t3code` 在 `presentation.ts:362` 中有一条值得铭记的源码注释：**绝不能靠扫描推理或模型文本里的关键词来判定工具是否失败**，因为模型解释 `"that exit code 2 is expected"` 会直接触发误报 [6]。
- **模型自述（非权威区）**：普通正文回答或斜体弱化的 `thinking` 文本（如 `pi` 以斜体配 `thinkingText` 色区分思考过程 [5]）。当审批卡或交付卡附带模型解释时，必须将其隔离在明确标注的 `untrustedNote` 区域，剥离所有 ANSI OSC/CSI 转义序列、控制字符与双向文本控制符（BiDi），绝不允许覆盖权威字段。
- **人类操作区（防误触主次分层）**：
  - **审批卡（`projectApprovalCard`）**：参考 `t3code` 的 `ComposerPendingApprovalActions.tsx:31–36` 与 `ApprovalText.tsx` [6]，主操作区**只放 `Decline` 与 `Approve` 两个按钮**，把「本次会话始终允许」与「取消」降级收进 `More (⋯)` 菜单，不可逆操作彻底移除 `Always`；参数区按规范化 JSON 顺序渲染（安全保留 `"__proto__"` 键），对不可见字符与 BiDi 覆盖符（如 `U+202E`）**显式渲染为 `[U+202E]` 而非静默删除**，既暴露视觉欺骗又不歪曲原始字节；超长参数采用**头尾双保的中间截断**（`t3code` 在超过 10 万字符时保留头部与末尾 4,000 字符），守住藏在命令末尾的 `| sh`，并在高危参数被截断时要求显式展开核对原文（`requiresFullReviewBeforeApprove`）后才解锁批准按钮。
  - **交付证据卡（`projectDeliverySummary`，本书工程扩展）**：从基线与最终文件快照计算**净变更**（自动抵消中途创建又删除的临时文件）；**仅承认绑定当前 `artifactRevision` 的通过记录**，改过文件后未重跑的旧测试自动降级为 `stale_revision`；显式列出 `not_run / failed / skipped / timed_out` 缺口；当未声明期望检查清单且无已知失败时，诚实标为 `unknown_scope`（而非虚假的 `all_verified`），若额外上报的检查出现失败则强制标为 `partial_or_failed`。

### 14.6.4 六类高频灰色地带与多会话注意力衰减

最后，一线工程里还有六处看似琐碎、实则直接决定可用性的展示边界：

1. **工具输出双层截断分离**：在 `pi` 源码中，`core/tools/bash.ts:378–399` 会往工具输出末尾追加面向模型的截断说明，而 `renderers/bash.ts:41–89` 在渲染给人类看之前会**先剥离模型专用注脚，再换上人类可读的截断提示** [5]。本书 `projectTimeline` 同样保留 `truncated` 标记与字节数提示，若原始大小未知则明确标出 `original size unknown`。
2. **思考过程（`thinking`）的即时展开与完工收起**：流式生成时可默认展开帮助人类确认方向未跑偏，一旦进入答案正文或轮次结束即默认折叠；在 `zen` 模式下即便是运行中的 `thinking` 也不占 L0 位置。
3. **诚实的遥测与未知态**：参考 `pi` 状态栏 `footer.ts:151–230` [5]，上下文使用率超过 70% 转黄、超过 90% 转红；**执行上下文压缩（Compaction）后，在下一次真实响应返回前，上下文占比诚实显示 `"?"`**——宁可标未知，绝不伪造精确数字。
4. **多会话收件箱计数与优先级阶梯（`projectInboxBadges`）**：跨线程聚合时必须扫描**全部状态桶**（包含 `snoozed` 与 `settled`），对父子线程镜像的同一 `(sessionId, requestId)` 按状态单调优先级去重，过滤已过期请求，将 `delivery_failed` 计入 `errorCount`，允许同一线程同时贡献错误计数与待审批计数，并把阻塞/报错线程剔除出健康 `workingCount`；未读完成态通过服务端单调递增的 `completedRevision > readCursor` 判定，避免本地设备时钟漂移。文件夹圆点按严格优先级折叠为唯一信号：`attention > failed > unread > working > quiet`。
5. **注意力衰减而非永久亮红**：参考 `t3code` `Sidebar.logic.ts:793–1054` [6]，后台安静运行的 `working` 线程可适度视觉后退（`shouldRecedeSidebarThread`），而已看过的错误随确认衰减，唯有等待人类输入或审批的 `attention` 永不后退。
6. **截断与失效态的精确对齐**：审批卡展示的过期倒计时必须与控制面执行裁决共享同一边界（`now > expiresAt` 为过期，`now === expiresAt` 仍有效），杜绝界面显示「已过期」而后端仍能放行（或反之）的临界错位。

---

## 14.7 交互质量可观测性：七项核心指标

仅关注任务通过率与 Token 账单，无法发现用户是否已陷入审批疲劳或信息过载。建议将以下七项交互指标接入第 11 章的 OpenTelemetry 事件流 [9]（先测出自身基线，再按业务设定阈值，不必盲从经验常数）：

| 交互指标 | 计算方式 | 异常飙升时的诊断方向 |
| :--- | :--- | :--- |
| **首个可核验反馈延迟（`T4 - T0`）** | 从提交命令到看见**第一个真实有效进展**（非骨架屏占位）的耗时 | 单纯压缩首 Token 效果有限，需排查沙箱冷启动、前置检索或队列拥堵 |
| **每有效小时打断次数** | 有效工作一小时内要求人类拍板或接管的次数 | 偏高说明工具可逆性不足，按「可逆性兑换律」引入暂存区或 Worktree |
| **橡皮图章率（Rubber-Stamp Rate）** | 审批卡片出现不足 **2 秒**即点击「批准」的比例（工程启发指标） | 飙升意味着操作者已进入机械批准状态，实质审批防线失效，须削减低价值弹窗 |
| **首屏 L0 覆盖率（工程启发指标）** | 任一待处理请求或终局错误出现在首屏无须滚动即可见区域的比例 | 低于 100% 说明时间线瀑布流或折叠逻辑漏掉了 L0 穿透通道 |
| **Undo / 回滚率** | 产物被人类撤回、丢弃 Diff 或放弃交付的比例 | 比模型自评更客观，直接映射审阅成本与意图偏差 |
| **无效通知率** | 推送后未打开、瞬时关闭或未产生决策的通知占比 | 通知门控存在漏洞，需补齐首屏静音、原地更新与跨端去重 |
| **旧代次操作误执行次数** | 过期 `epoch`、`domRefVersion` 或陈旧审批触发执行的次数 | **唯一硬红线：必须恒等于 `0`**，出现任意 1 次均为 P0 级并发缺陷 |

---

## 14.8 配套参考实现剖析：`src/interaction/` 与 `demo:interaction`

配套仓库 [code-examples/src/interaction/](../../code-examples/src/interaction/contracts.ts) 用零第三方运行时依赖实现了本章全套控制面与视图投影组件（6 个模块 + [interaction-engineering.test.ts](../../code-examples/tests/interaction-engineering.test.ts) 覆盖 `H01`–`H26` 全部不变量与 100 轮并发压测）：

- `InteractionRequestStore` + `createInteractionExecutionHook`（[interaction-controller.ts](../../code-examples/src/interaction/interaction-controller.ts)）：封装四类阻塞请求、深度冻结的参数快照、单胜者审批、四态交付、`OutOfBandSecretVault` 秘密保管库，并通过 `createInteractionExecutionHook` 接入第 2 章 `runAgentLoop` 与第 9 章 `createPolicyHook` 的 `preToolUse` 边界——撤权或取消一旦生效，连**已经签发的 Grant 也会在执行前被当场拦停**；
- `SharedResourceControl`（[resource-control.ts](../../code-examples/src/interaction/resource-control.ts)）：封装同步 `draining` 双向排空屏障、FIFO 重叠交接串行化、单调 `epoch` 与强制 `domRefVersion` 校验；
- `UiIntentPort`（[ui-intent.ts](../../code-examples/src/interaction/ui-intent.ts)）：提供 Headless Fail-Closed 与带运行时载荷校验的 JSONL RPC 双适配器；
- `AttentionInbox` / `VersionedArtifactStore` / `NonBlockingDisplayChannel`（[attention-and-artifact.ts](../../code-examples/src/interaction/attention-and-artifact.ts)）：落地收件箱不可隐藏不变量、防 ABA 单调版本 Undo 与有界合并展示通道；
- `projectTimeline` / `projectApprovalCard` / `projectDeliverySummary` / `projectInboxBadges`（[ui-projection.ts](../../code-examples/src/interaction/ui-projection.ts)）：纯函数实现 §14.6 的四级可见性过滤、Fail-Closed 轮次内只读聚合、头尾截断与 BiDi 显式转义审批卡、绑版本交付证据卡与跨桶去重收件箱徽章。

下面三段源码直接摘自生产防线最关键的位置——**不可变快照 + 原子审批裁决**（[interaction-controller.ts](../../code-examples/src/interaction/interaction-controller.ts)，`L889–L935`）、**双向排空屏障 + 强制 DOM 版本守卫**（[resource-control.ts](../../code-examples/src/interaction/resource-control.ts)，`L96–L153`）与**先聚合后披露的时间线投影管道**（[ui-projection.ts](../../code-examples/src/interaction/ui-projection.ts)，`L293–L347`）：

```ts
// 摘自 code-examples/src/interaction/interaction-controller.ts (L889–L935)
    const req = this.requests.get(params.requestId);
    if (!req || req.kind !== "approval") {
      return this.reject(params.commandId, cmdFp, "request_not_found", params.now);
    }
    if (req.status !== "pending") {
      return this.reject(params.commandId, cmdFp, `already_${req.status}`, params.now);
    }
    if (params.now > req.expiresAt) {
      this.requests.set(req.id, deepFreeze({ ...req, status: "expired" }));
      this.emit("request_expired", req.sessionId, params.now, { requestId: req.id });
      return this.reject(params.commandId, cmdFp, "request_expired", params.now);
    }
    if (req.responseCapability === "not_resumable") {
      return this.reject(params.commandId, cmdFp, "not_resumable", params.now);
    }
    if (req.irreversible && params.scope === "always") {
      return this.reject(params.commandId, cmdFp, "always_scope_forbidden_for_irreversible", params.now);
    }
    const recomputedHash = fingerprintToolInvocation(req.toolName, req.arguments);
    if (recomputedHash !== req.argsHash || params.expectedArgsHash !== recomputedHash) {
      return this.reject(params.commandId, cmdFp, "args_hash_mismatch", params.now);
    }
    if (params.liveStateHash !== req.expectedStateHash) {
      this.requests.set(req.id, deepFreeze({ ...req, status: "superseded", failureReason: "state_drifted" }));
      this.emit("request_superseded", req.sessionId, params.now, {
        requestId: req.id,
        reason: "state_drifted",
      });
      return this.reject(params.commandId, cmdFp, "state_drifted", params.now);
    }
    if (this.isCapabilityRevoked(req.sessionId, req.toolName)) {
      return this.reject(params.commandId, cmdFp, "capability_revoked", params.now);
    }

    // Construct grant BEFORE mutating state so any constructor failure leaves request cleanly pending.
    const grant = createApprovalGrant({
      sessionId: req.sessionId,
      callId: req.callId,
      toolName: req.toolName,
      arguments: structuredClone(req.arguments),
      approvedBy: params.trustedActorId,
      expiresAt: req.expiresAt,
      expectedStateHash: req.expectedStateHash,
    });
    if (grant.argsHash !== req.argsHash) {
      throw new Error("Internal invariant violation: approval grant argsHash diverged from request snapshot");
    }
```

```ts
// 摘自 code-examples/src/interaction/resource-control.ts (L96–L153)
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

  /**
   * Releases human control back to the agent through the unified `take("agent")` barrier,
   * guaranteeing both monotonic `epoch` and `domRefVersion` invalidation.
   */
  releaseToAgent(): Promise<ResourceControlState> {
    return this.take("agent");
  }

  /**
   * Runs an action only when no handoff is draining AND owner + epoch match.
   * For `"agent"`, `expectedDomRefVersion` is MANDATORY and must match the live `domRefVersion`.
   */
  async runGuarded<T>(
    actor: Exclude<ResourceOwner, "unclaimed">,
    expectedEpoch: number,
    fn: () => Promise<T>,
    expectedDomRefVersion?: number
  ): Promise<T> {
    if (this.draining) {
      throw new StaleControlEpochError(this.resourceId, expectedEpoch, this.epoch, this.owner, "handoff draining");
    }
    if (this.owner !== actor || this.epoch !== expectedEpoch) {
      throw new StaleControlEpochError(this.resourceId, expectedEpoch, this.epoch, this.owner);
    }
    if (
      actor === "agent" &&
      (expectedDomRefVersion === undefined ||
        !Number.isInteger(expectedDomRefVersion) ||
        expectedDomRefVersion !== this.domRefVersion)
    ) {
      throw new StaleControlEpochError(
        this.resourceId,
        expectedEpoch,
        this.epoch,
        this.owner,
        "stale or missing domRefVersion"
      );
    }
    this.inFlight += 1;
```

```ts
// 摘自 code-examples/src/interaction/ui-projection.ts (L293–L347)
  for (const entry of normalized) {
    if (isGroupableReadOnly(entry)) {
      if (buffer.length > 0 && buffer[0]!.turnId !== entry.turnId) {
        flushBuffer();
      }
      buffer.push(entry);
      continue;
    }
    flushBuffer();
    const isLiveThinking = entry.kind === "thinking" && entry.status === "running";
    const defaultExpanded =
      options.expandedGroupIds?.has(entry.id) ??
      (entry.kind === "thinking"
        ? isLiveThinking
        : entry.kind === "tool_ok"
          ? options.level === "show_all"
          : true);
    grouped.push({
      kind: "entry",
      id: entry.id,
      entry,
      defaultExpanded,
      truncationNotice: buildTruncationNotice(entry),
    });
  }
  flushBuffer();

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
}
```

> **边界提示**：教学版 `InteractionRequestStore` 采用单进程内存存储演示精确的并发不变量；部署至多副本集群时，须将 `pending → answered` 的条件更新与 Outbox 记录放入同一关系型事务（对照第 8 章 `infra/schema.sql`）。

在 `code-examples/` 目录运行 `npm run demo:interaction`（[interaction-agent-demo.ts](../../code-examples/src/examples/interaction-agent-demo.ts)），一次贯通命令队列去重、提问不可作授权、执行前撤权拦截、双端审批竞态、同 `owner` 旧 `epoch` 拦截、秘密旁路零泄露、Canvas 冲突保护、无头 Fail-Closed、Snooze 唤醒以及 §14.6 的四项确定性视图投影，实测输出如下：

```json
{
  "steeringDuplicateDetected": true,
  "mobileApprovalAccepted": true,
  "desktopStaleApprovalReason": "already_answered",
  "irreversibleAlwaysBlocked": true,
  "questionExecutableAsGrant": false,
  "revokedToolBlockedAtExecution": true,
  "staleEpochAgentClickBlocked": true,
  "postReleaseDomRefVersion": 2,
  "secretLeakedInEvents": false,
  "canvasConflictDetected": true,
  "headlessConfirmDefault": false,
  "snoozedThreadWokeUp": true,
  "finalApprovalStatus": "executed",
  "timelineExplorationGroups": 1,
  "approvalCardTailPreserved": true,
  "deliveryScopeStatus": "partial_or_failed",
  "inboxFolderDot": "attention"
}
```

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

> **2026 生态版本快照（时效信息隔离）**：
> 本章提炼的**在场度×后果坐标系、可逆性兑换自主度、五大交互对象模型（IOM）、四条逻辑通道（含独立秘密旁路）、四态审批生命周期、共驾 `epoch`/`draining` 状态机与四级可见性 UI 信息架构**属于跨代稳定的工程原则；具体源码锚点与协议规范——包括 `pi@cb45898`（`ExtensionUIContext` / `OSC 7501` / 树状会话 / `renderers/` 双层截断 / `footer.ts` 未知态遥测 [5]）、`t3code@42444929`（`OrchestrationV2RuntimeRequest` / `SessionControl`（含串行排空与 `epoch`/`generation` 复核）/ `SecretRequests` / `ThreadHandoff` / `deriveTurnFolds` / `ApprovalText` / `Sidebar.logic` / `provider-pi/src/server/adapter.ts` [6]）、AG-UI 1.0 [1]、A2UI `v1.0` [3] 与 MCP Apps `SEP-1865`（`io.modelcontextprotocol/ui` / `ui://` [4]）——均为 2026 年底生态截面快照；其中 `expiresAt`、`delivery_failed` 四态跟踪、显式立即拒绝的 `phase: "draining"` 屏障、强制整数 `domRefVersion` 以及 `ui-projection.ts` 中的绑版本交付证据卡（`projectDeliverySummary`）为本书在参考原型之上补齐的工程扩展。完整链接索引见[附录 B](../../appendix/appendix-b-references.md)。

---

## 动手练习

1. **击穿测试：亲手破坏 `epoch` 单调递增**：在 `code-examples/` 下先跑通 `npm run demo:interaction` 和 `npm test` 确认全绿，然后打开 [resource-control.ts](../../code-examples/src/interaction/resource-control.ts) 的 `take()`，把第 103 行的 `this.epoch += 1;` 注释掉或移到排空完成后再执行，重新运行 `npm test`——观察 [interaction-engineering.test.ts](../../code-examples/tests/interaction-engineering.test.ts) 中的 `H10–H12`（含顺序交接同 `owner` 旧 `epoch` 行为断言）与 `H16–H18`（`demo:interaction` 的 `staleEpochAgentClickBlocked`）如何立刻精准翻红。
2. **验证聚合顺序不变量**：打开 [ui-projection.ts](../../code-examples/src/interaction/ui-projection.ts) 的 `projectTimeline()`，试着把第 3 阶段的披露过滤挪到第 2 阶段只读聚合之前，再运行 `npm test`——观察 `H19–H20` 中针对 `b-r1 (read_only) → b-w1 (write_local) → b-r2 (read_only)`（在 `hide_all` 下保留已展开项 `b-r1` 与 `b-r2`）的断言如何立刻翻红，直观验证为什么「先过滤再聚合」会悄悄吞掉写操作边界、把两次分离的读操作误合并成同一组。
3. **用坐标系为线上 Agent 削减弹窗**：挑选一个你团队现有或计划上线的 Agent 高频确认动作，先放入图 14-1 的格子定位，再设计一套提升可逆性的工程改造（如暂存区、Draft PR 或带 5 秒 Undo 的草稿表），测算它能削减多少同步弹窗与「不足 2 秒橡皮图章点击」。

---

## 本章参考与出处

[1] CopilotKit. *Agent-User Interaction (AG-UI) Protocol — Introduction*. https://docs.ag-ui.com/introduction — 支撑本章关于事实事件通道、状态同步与前端运行时协议的架构定位。

[2] CopilotKit. *AG-UI Architecture Concepts*. https://docs.ag-ui.com/concepts/architecture — 支撑本章关于流式事件流与客户端状态投影的解耦设计。

[3] Google. *A2UI (Agent to User Interface) Specification (v1.0)*. https://a2ui.org — 支撑本章关于声明式安全组件白名单目录与跨平台原生渲染的选型对比。

[4] Model Context Protocol. *MCP Apps (`modelcontextprotocol/ext-apps`, SEP-1865 / `io.modelcontextprotocol/ui`)*. https://github.com/modelcontextprotocol/ext-apps — 支撑本章关于 `ui://` 沙箱微应用、CSP 隔离 iframe、JSON-RPC 宿主桥接与纯文本渐进降级的协议分析。

[5] Earendil Works. *Pi Coding Agent (`earendil-works/pi`, commit `cb45898`)*. https://github.com/earendil-works/pi — 支撑本章关于 `ExtensionUIContext` 意图抽象、RPC `extension_ui_request`、无 UI Fail-Closed、`OSC 7501` 隐私状态白名单、按工具差异化渲染、双层截断与未知态遥测的一手源码剖析。

[6] Ping Labs. *T3 Code (`pingdotgg/t3code`, commit `42444929`)*. https://github.com/pingdotgg/t3code/tree/42444929 — 支撑本章关于 `OrchestrationV2RuntimeRequest` 与 `responseCapability`、注意力收件箱与衰减、渐进披露、轮次收尾折叠（`deriveTurnFolds`）、审批卡防欺骗截断、独立 `SecretRef` 旁路、`SessionControl` 共驾原型、`provider-pi` 适配器桥接及 `ThreadHandoff` 幂等跨机接力的一手源码剖析。

[7] Anthropic. *Building Effective Agents*. https://www.anthropic.com/research/building-effective-agents — 支撑本章关于何时应保持极简工作流/传统表单而非强行引入复杂 Agent 交互的失效边界论证。

[8] OWASP GenAI Security Project. *OWASP Top 10 for Agentic Applications for 2026*. https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/ — 支撑本章关于人类信任校准、ASI09 审批疲劳与不可逆高危动作红线的威胁模型依据。

[9] OpenTelemetry. *GenAI Semantic Conventions (`semantic-conventions-genai`)*. https://github.com/open-telemetry/semantic-conventions-genai — 支撑本章将交互工程指标纳入统一可观测性事件流的集成方案。
