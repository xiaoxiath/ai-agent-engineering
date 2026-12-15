# 第 14 章：Agent 交互工程 —— 从对话框到可控的人机协作系统

> **开篇故障现场（教学合成场景）**：周五下午四点半，某研发团队的多 Agent 工作台迎来了「高光时刻」。一位工程师同时开了 8 个 Agent：改代码、跑测试、审退款、填表单，桌面流式输出丝滑得像科幻片。结果十分钟内四连翻车：第一，一笔高危退款审批卡被狂刷的工具日志顶出屏幕，三小时后他翻出来点「批准」，订单早就改了状态；第二，他在手机上批过一次，回工位发现电脑上的审批卡居然还亮着，手快再点一下差点打成双倍退款；第三，他眼看着数据库重构 Agent 准备跑迁移，急忙在对话框敲下「先别动数据库！」，界面乖乖显示「已发送」，Agent 却把这一轮排队的写库工具**全部跑完**，才礼貌地回复一句「好的，接下来我不动数据库了」；第四，共享浏览器撞上验证码，他刚接管准备手动登录，后台迟到的 Agent 点击一巴掌把表单清空提交了。当晚复盘很尴尬：模型一句没听错，协议一行没丢包——**真正炸掉的，是没人把「人怎么看、怎么插话、怎么审、怎么批、怎么抢方向盘」当成正经的状态机来写。**

序言第一条工程信念说：**「外重内轻：把复杂度留给人类交互，把简洁留给模型内核。」** 前 13 章我们把「内」打磨得够硬了——循环、上下文、工具、沙箱、事件溯源、安全策略、评测、模型网关和开放协议全都就位。这一章专门来补「外」。好消息是：**我们不造第四层框架**，依然死守 `Model + Harness + Control Plane` 三层结构，只是站回人类操作者的椅子上，把「人怎么放心把活交给一群 Agent」拆成一套可测试、可并发、防手滑的工程契约。

---

## 14.1 为什么「套个聊天框」撑不起生产级 Agent

聊天框加流式 Markdown，本来是为「一问一答、说完就忘、不改世界」的文本聊天发明的。把它硬套在会改代码、会扣钱、一跑十分钟、还同时开八路的 Agent 身上，等于拿对讲机指挥机场塔台，必踩六个坑（工程经验）：

1. **把状态塞进时间线，活越忙人越瞎。** 审批、提问、报错和普通日志挤在同一条滚动瀑布流里，工具多刷两屏，要命的审批卡就没影了。
2. **一个输入框，混装了三种完全不同的命令。** 当 Agent 正在执行工具，你冲着输入框喊一句「先别动数据库」，其实可能想表达三件截然不同的事：

| 你心里想干啥 | 底层该走哪个原语 | 界面必须说实话 |
| :--- | :--- | :--- |
| **等这波干完，下轮换方向** | `steer`（运行中引导） | 已排队，将在**当前工具批次结束后**生效 |
| **手头活立刻停下来** | `interrupt`（两阶段停止） | 正在停，已在途的操作需排空；超时提供 **Force stop** |
| **从现在起不准再碰数据库** | `revoke_capability`（即时撤权） | 已写入执行前策略立刻拦新调用，并核对在途动作 |

   第 2 章的 `SteeringQueue` 只负责把自然语言送进下一轮 Prompt，**它拦不住正在落刀的工具**。口头商量靠提示词，即时红线必须进确定性执行 Hook（`preToolUse`）。

3. **没有产物锚点，审阅全靠肉眼考古。** Plan、代码 Diff 和文档修改如果全摊在聊天记录里，审一次改动就像在微信群里翻三天前的聊天记录拼合同。
4. **单向门架构，把人类逼成「橡皮图章」。** 没有每轮 Checkpoint、Git Worktree 和 Undo，工程师不敢放手，只好给每个微操作都加弹窗。结果大家都懂：**连弹一连串确认框之后，人类的手指会自动进入「同意微信用户协议」的肌肉记忆模式**——弹窗越多，真正的防线反而越薄（见第 9 章 ASI09 审批疲劳 [8]）。
5. **并发一多，人就退化成「切窗口盯屏员」。** 同时跑 8 个 Agent，如果每个都要你自己切标签页翻日志才知道它干完没、卡住没，你的注意力很快就会被切碎。
6. **听信模型「自报平安」。** 界面只要敢凭模型口头说「退款已到账 / 任务已停止」就亮绿灯，而不是盯着确定性工具回执和状态机事件渲染，线上迟早演变成大型罗生门。

---

## 14.2 先画坐标系，再谈界面：可逆性兑换律与八条不变量

做 Agent 交互，最怕一上来先争论「用侧边栏还是弹窗」。真正决定交互形态的，不是审美，而是六个工程坐标：**人在场度**（同步在场 / 监督 / 离开 / 缺席）、**操作载体**（对话 / 代码 / 文档画布 / 浏览器 / 业务单据）、**行动所有权**（人主导 / 共驾 / 代理执行）、**操作可逆性**（只读 / 本地可逆 / 外部可补偿 / 不可逆）、**并发规模**与**延迟容忍度**。

把最硬核的两个轴——**「人的在场度 × 操作后果」**——铺成一张 4×4 地图，绝大多数产品的交互落点一眼就能看穿（图 14-1）：

![图 14-1：Agent 交互设计坐标系与可逆性兑换律](../../assets/diagrams/ch14-interaction-coordinate-plane.svg)

这张图最值钱的结论，是一条可以拿来跟产品和安全团队谈判的规律——**可逆性兑换自主度定律（工程经验）**：

> **每用工程设施把一项动作的可逆性拉高一截（比如从 `L3 不可逆` 降到 `L2 可补偿`，甚至直接降维到 `L1 本地可逆`），同步审批门槛就能合法往下降。**

道理特别朴素：直接 `rm -rf` 删错要上故障通报（L3 必批），但改造成「移入 `_to-clean/` 暂存区」（L1 本地可逆，见第 16 章实验），删错顶多笑自己两声，就能从强阻塞变成事后扫一眼；直接改 `main` 分支谁都发怵（L3），但套上「Git Worktree 隔离 + 每轮隐藏 Checkpoint + Draft PR」（L1），你就敢放心让 Coding Agent 后台连跑二十分钟。

T3 Code 仓库规范 `AGENTS.md` 里写了一句很狠的话（原句针对 snooze/close 这类 UI 状态的可逆性）[6]：*「Every way in needs a way out and a way to see it… A one-way door is a bug.」* 把这条精神往底层基础设施推一层：**Checkpoint、Worktree、树状会话和 5 秒 Undo 从来不是给 UI 镶金边，它们是用来消灭审批疲劳、合法买下 Agent 自主度的硬通货。**

围绕这张坐标系，任何生产级 Agent 交互层都要守住 **八条不变量**：

1. **眼见必须为实**：绿灯、进度条和测试通过只能由确定性事件驱动，绝不听模型嘴上吹牛。
2. **四态承诺严分家**：`pending（待裁决）→ answered（控制面已记）→ delivered（Provider 已收）→ executed（外部回执已验）`，外加独立的 `delivery_failed` 故障分支。用户点了按钮，绝不等于外部已经成功。
3. **每条输入都有身份证和版本**：命令必带 `commandId`、目标会话与版本；被消费前尽量让人看见、改掉或撤回。
4. **注意力比 Token 贵**：正常干活静默沉淀进时间线，只在「等你拍板 / 报错了 / 交活了」三个瞬间打扰你。
5. **再极简也不准藏红线**：日志和成功调用可以一路折叠到 Zen 模式，但**待处理的请求和报错永远不可隐藏**（在多会话收件箱中更要零延迟上浮）。
6. **共享资源同一瞬间只认一个司机**：共享浏览器、终端和画布靠单调递增 `epoch` 与 `draining` 排空锁死控制权，切人瞬间把旧队列动作一刀切废。
7. **四类阻塞请求井水不犯河水**：`question`（问需求）、`approval`（批操作）、`secret`（交密钥）、`takeover`（接管页面）各自独立流转——**你回答了「选生产环境」，绝不等于授权它删生产库**。
8. **边界诚实，无头必拒**：崩溃后接不上的请求老实标 `not_resumable`；超长 Diff 截断了就明说截到哪；没有人类界面的 CI / Headless 环境，遇到 `confirm()` 一律返回 `false`（Fail-Closed）。

---

## 14.3 五大交互对象模型（IOM）与四条逻辑通道

既然不能把所有状态都堆在聊天消息数组里，Control Plane 到底该管哪几个数据结构？把 `pi`（锚定提交 `cb45898` [5]）和 `t3code`（锚定提交 `42444929` [6]）两个开源代码库拆开看，核心骨架其实非常干净：**五大一等交互对象（IOM）+ 四条逻辑通道**（图 14-2）：

![图 14-2：人机交互工程三层穿透架构与四条逻辑通道](../../assets/diagrams/ch14-human-agent-interaction-architecture.svg)

### 五大一等交互对象（IOM）

1. **`Status`（注意力投影）**：把杂乱的事件流归约成一眼看懂的状态灯：`idle | working | blocked{...} | done | error`。在 `pi` 源码 `packages/tui/src/program-status.ts` 与 `packages/coding-agent/src/modes/interactive/program-status-reporter.ts` 中，终端用 `OSC 7501` 把 `permission | question | auth` 三类阻塞上报给支持该序列的终端和 Agent 仪表盘（注意：`pi` 官方 `packages/coding-agent/docs/terminal-setup.md` 明确注明 `tmux`/`screen` 不转发 `OSC 7501`），并且死守**隐私白名单**——只报标题或错误首行，**用户 Prompt 与正文一字不泄** [5]。本书在此基础上将阻塞子类扩展为五种，补齐了 `secret` 与 `takeover`。
2. **`Request`（持久化阻塞实体）**：别再把弹窗当成浏览器的内存 React State，刷新一下就没了。参考 `t3code` 的 `OrchestrationV2RuntimeRequest`（`packages/contracts/src/orchestrationV2.ts:1477–1500` [6]），每个阻塞请求都是服务端持久化的实体，显式带 `status` 与 `responseCapability`（`live | message | not_resumable`）——换设备打开时，能不能恢复由服务端说了算。**本书在此基础上结合第 9 章策略引擎，进一步扩展了 `expiresAt` 有效期与四态交付跟踪（`answered → delivered → executed` + `delivery_failed`）。**
3. **`Artifact`（可寻址协作产物）**：Plan、按执行轮次切分并剔除 `git pull`/`merge` 噪音的 `ThreadTurnDiff`（`t3code` `checkpointDiff.ts` [6]）、Canvas 文档和页面预览。每个产物带单调版本号与评论锚点，支持局部审阅和无冲突回滚。
4. **`Steering Input`（带投递语义的命令队列）**：每条运行中插话带唯一 `commandId` 和修订号——同 `commandId` 且同载荷是网络重试（幂等去重），同 `commandId` 但载荷变了直接报冲突拒绝，换个新 `commandId` 发相同文案则是用户有意再发一次。`pi` 允许消费前把排队的文字捞回来改，`t3code` 的 `useQueuedRunEdit.ts` 则在另一台设备抢先消费时拒绝陈旧编辑、同时稳稳保住你的草稿不丢 [5][6]。
5. **`Control Lease`（共享资源共驾租约）**：`t3code` 的 `SessionControl`（`apps/server/src/preview/SessionControl.ts` [6]）已经通过串行 `tail` 队列和内部 `epoch`（对外暴露为 `generation`）复核实现了「立即预留、排空在途后再交权」，并在控制权变更时要求刷新快照；**本书的扩展**是把排空阶段显式化为 `phase: "draining"` 立即拒绝屏障，并强制要求每次 Agent 动作必须携带整数 `domRefVersion`（见 §14.5 细拆）。

### 界面的本质：权威状态的受控投影

前端千万别自己造第二套「业务真相」，它的职责只有一个公式（工程经验）：

$$\text{Client View} = \text{Project}(\text{Authoritative State},\; \text{Principal Scope},\; \text{Client Capabilities}) + \text{Local Uncommitted Draft}$$

同一份任务状态，桌面端摊开看完整 Diff，手机端缩成一张审批卡，IM 群里原地更新一张进度卡，无头 CI 里退化成一行日志加 Fail-Closed 门禁。背后的数据流拆成 **四条井然有序的逻辑通道**：

- **① 命令通道**：`steer / interrupt / approve / decline / answer / take_control`——强制幂等 `commandId`、由可信接入层注入真实身份、返回明确回执；
- **② 事实事件通道**：请求建单、审批裁决、工具执行、外部回执——严格有序落盘，配第 13 章 AG-UI 游标与快照续传 [1][2]；
- **③ 临时展示通道**：Token 流式吐字、终端滚动日志、预览画面——**异步非阻塞 + 有界合并降采样**，绝不让一个卡顿的浏览器标签页拖慢后端核心循环；
- **④ 独立秘密旁路通道**：需要密码、API Token 或 2FA 验证码时，**严禁在聊天框里明文敲出来**。参考 `t3code` 的 `secretRequest.ts` 与 `SecretRequests.ts` [6]，宿主弹出原生掩码输入框，秘密直接进隔离保管库，会话和事件流里只留一张一次性的不透明取件码 `SecretRef`（绑定会话与请求、读完即焚、超期自动清理），受控工具从内存或 `0600` 临时文件直取——**模型全程连影子都看不见**。

> **真实跨层样本（`pi@cb45898` × `t3code@42444929`）** [5][6]：
> `pi` 把扩展 UI 抽象成与像素无关的 `ExtensionUIContext`（`select / confirm / input / notify`）：跑本地 TUI 时画终端弹窗；无 UI 时切到 `noOpUIContext`，`confirm` 写死返回 `false`；挂在 `t3code` 的 RPC 模式下，`ctx.ui.confirm()` 发出的 `extension_ui_request` 会被 `packages/provider-pi/src/server/adapter.ts:1885–1962` 翻译成持久化 `approval_request` 推到桌面与手机，人点完批准再经 `EventSink` 和 `EffectWorker` 送回 `extension_ui_response` 放行。一套意图，四端通吃。

---

## 14.4 六类主流 Agent 形态：各走各的道，别拿一套聊天框硬凑

不同场景下，人在不在屏幕前、干的是写代码还是打款，差别太大了。下面把工业界最常见的六类形态拆开讲——每一类只抓真正能救命的细节和最容易踩的雷（前五类为核心工程域，第六类为边界对照）：

### 14.4.1 CLI / TUI 终端型（代表：Pi [5]、Claude Code、Codex CLI）

工程师坐在终端前跟 Agent 结对，节奏快、手不离键盘，最烦的不是慢，是**日志狂刷把你正在敲的半行字顶飞了**。

- **杀手级设计**：① 高频日志做帧合并渲染，**绝不抢输入框和光标焦点**；② 用快捷键把意图分干净——`Enter` 插话纠偏（Steer）、`Alt+Enter` 排队追问（Follow-up）、`Alt+Up` 把还没消费的排队消息捞回来改；③ 工具输出默认折叠，只有报错自动展开高亮；④ 树状会话分叉，换分支尝试新思路时自动把失败教训压成摘要带走；⑤ 通过 `OSC 7501` 给终端标签页亮状态灯。
- **典型翻车现场**：脚本丢进 CI 跑无头模式，一个 `confirm()` 没人点直接挂到超时；用户按 `Ctrl+C` 取消了，宿主还留着一个僵尸弹窗；回退了对话记录，却忘了告诉用户「磁盘上的文件可没跟着回滚」。

### 14.4.2 IDE / 多会话工作台型（代表：T3 Code [6]、Cursor、Devin）

到了工作台阶段，人同时管着 5 到 20 条线程。如果所有线程在左侧排成一列全在转圈，你就像同时盯着八台洗衣机，每一台都得凑过去看洗完没有。

- **杀手级设计**：① **注意力分诊收件箱**（Pinned / Active / Working / Snoozed / Settled）——列表排序可以防抖防跳屏，但**一有待审批/报错必须零延迟上浮**，就算线程被 Snooze 了也要立刻叫醒；② 渐进披露分四档（`show_all` / `hide_successful` / `hide_all` / `zen`），但**待处理的请求和报错永远不许折叠**；③ `Plan` 只读规划与 `RuntimeMode` 执行权限正交拆开；④ 按轮次切分 `Turn Diff`（剔除 `git pull` 噪音），选中几行代码直接变成上下文标签；⑤ 子 Agent 遇到审批冒泡到父线程，权限绝不超过父线程。
- **典型翻车现场**：把「同意 Plan 方案」隐式当成「同意后面所有高危写库操作」；把整棵 Git 树的合并噪音全算成 Agent 的改动；看见模型输出「我修好了」就标绿勾，压根没跑测试。

### 14.4.3 Canvas / 生成式 UI / 直接操纵混合型（代表：Canvas、A2UI [3]、MCP Apps [4]）

改文档、调报表、拖拽页面时，人类动鼠标 1 秒能搞定的事，打字描述要写三行小作文。这时候最忌讳模型「一改全覆盖」。

- **技术选型四选一**：固定审批卡和 Diff 老实用**宿主原生组件**；跨端动态表单用 **A2UI** 声明式白名单组件目录 [3]；第三方工具自带微应用走 **MCP Apps（SEP-1865）**——`ui://` 资源 + CSP 沙箱 iframe + JSON-RPC 桥 + 来源 Server 锁死 + 纯文本降级 [4]；共享画布和文档走带 `baseRevision` 的局部修改协议（`previewEdit / commitEdit / undoEdit`）。
- **杀手级设计**：人直接拖改元素立刻把版本号加一；**哪怕点了 Undo，版本号也继续单调递增**（彻底掐死「改 A → Undo 退回旧号 → 改 B → 旧提案撞上同版本号覆盖 B」的 ABA 幽灵 bug！）；MCP App 通过 `ui/update-model-context` 写回模型的内容，按第 9 章一律打上 `untrusted_external` 污点标签。
- **典型翻车现场**：让你挪一下按钮，模型把整页重写把你手调的文案冲没了；宿主直接 `eval` 模型吐出的 HTML/JS 酿成 XSS；生成界面里的按钮绕过鉴权直连高危接口。

### 14.4.4 异步 / 后台 / IM / PR 嵌入型（代表：GitHub Coding Agent、飞书/Slack 卡片机器人）

人关了电脑去开会，Agent 在后台干活。这类场景的最高修养就四个字：**没事别吵**。

- **杀手级设计**：① 寄生在 PR、工单或**单张原地更新卡片**里，后台正常跑时保持安静；② 交付卡由确定性代码填表——改动范围、**已验证项**、**未验证项**、影响面清清楚楚；③ 通知门控守住三条线：首屏历史加载静音、用户正在前台盯着看时静音、跨设备按 `eventId` 去重；④ 手机端批完，桌面端自动消卡；⑤ 跨机接力（如 `t3code` `ThreadHandoff.ts` [6]）先落 `confirmingImport` 状态，目标端用确定性 `handoffId` 幂等防双跑。
- **典型翻车现场**：每调一次工具就往大群发一条消息刷屏；服务重启把过去一周的旧通知重推一遍炸手机；拿机器人的超级管理员 Token 替普通员工越权操作；三天前的过期审批卡片居然还能点出扣款。

### 14.4.5 Browser / Computer-Use 与企业高危 HITL 型（代表：Operator、T3 共享浏览器 [6]、财务/ERP Agent）

只要涉及真金白银、登录态或共享页面，**「允许干什么（审批）」和「此刻谁握方向盘（接管）」必须是两套独立的状态机**。

- **杀手级设计**：① 共享浏览器一键 `Take control / Release`，点击瞬间立刻进入 `draining` 屏障并把 `epoch + 1`，在途点击没跑完之前，**新旧双方都不准插新动作**；交还给 Agent 时强制把 `domRefVersion + 1`，逼着它重抓页面快照，旧坐标和旧按钮 ID 统统作废；② 人类输密码、过验证码时，**操作权和观察权分开**，按策略暂停截图与录屏；③ 高危审批卡由宿主确定性渲染原始参数、金额、目标与业务状态哈希，不可逆操作直接禁选 `Always`。
- **典型翻车现场**：人类刚输完登录信息，Agent 排队里迟到半秒的点击把表单清空了；让人类审批模型润色过的「总结文案」而不是真实扣款参数；把「审批已点」画成「退款已到账」。

### 14.4.6 实时语音 / 多模态（边界对照）

本书序言已经划清边界：不展开完整 WebRTC 音视频链路，只立三条救命铁律：① 语音听写只落进草稿框，绝不自己回车提交；② 用户喊「停」拆成**本地立刻闭嘴 + 取消生成 + 取消工具并查回执**，丢弃旧轮迟到的音频帧；③ **凡是花钱、删数据或对外发信的不可逆动作，绝不认口头一句「好的」，必须升级成看得见参数的视觉审批卡**。

---

## 14.5 别总让前端背锅：痛点穿透表与两大核心状态机

Agent 上线后，团队最爱把「点停止没反应」「双端重复审批」「浏览器抢鼠标」当成前端 Bug，结果前端在 React 里打了一礼拜补丁还是漏水。原因很简单：**九成交互顽疾的病根，长在 Harness 和 Control Plane 里。**

| 用户骂的「前端 Bug」 | 真正该动手治的地方 |
| :--- | :--- |
| 刷新页面审批卡没了，或手机和电脑重复批准 | **Control Plane**：`Request` 持久化落库，同 `requestId` 原子单胜者裁决，同 `commandId` 指纹幂等 |
| 点了批准卡消失了，Agent 却卡死不动 | **Control Plane**：拆开 `answered` 和 `delivered`；投递失败保留回答并显式标 `delivery_failed`（支持未过期时重投） |
| 点了「停止」，工具还在后台狂跑 | **Harness + Control Plane**：传透 `AbortSignal` + 两阶段停止（排空在途，超时才亮 Force stop） |
| 喊了「别动数据库」还是把库改了 | **Control Plane + Harness**：即时红线走 `revoke_capability` + `createInteractionExecutionHook` 在 `preToolUse` 硬拦截 |
| 流式日志一刷屏，后台任务卡成 PPT | **Control Plane**：临时展示通道走有界合并队列（`NonBlockingDisplayChannel`），满载直接丢旧帧保最新，绝不反压主循环 |
| 扔进 CI 跑无头模式永久挂死 | **Harness**：`UiIntentPort` 发现 `hasUI === false` 时 `confirm()` 硬返回 `false`（Fail-Closed） |
| 人在浏览器填密码，Agent 突然抢鼠标乱点 | **Control Plane + Harness**：`SharedResourceControl` 同步立 `draining` 屏障并 `epoch + 1`，交还强制递增 `domRefVersion` |
| 日志、聊天记录或终端标题泄露密码和 Prompt | **Control Plane**：密码走 `OutOfBandSecretVault`（单次 `SecretRef` + 过期自动清理）；状态栏走单行隐私白名单并剥离控制字符 |

其中最容易酿成线上事故的两套核心并发状态机——**持久化审批四态生命周期（含 `delivery_failed` 独立分支）**与**共享资源共驾（`epoch` + `draining`）**——完整流转见图 14-3：

![图 14-3：跨端审批四态生命周期与共享资源共驾状态机](../../assets/diagrams/ch14-approval-and-takeover-state-machines.svg)

---

## 14.6 怎么知道交互做得好不好？六项可观测性指标

光看任务通过率和 Token 账单，你看不到用户是不是已经被弹窗逼疯了。把下面六项交互指标接进第 11 章的 OpenTelemetry 事件流 [9]（先量自己的基线，再按业务定目标，别抄别人的神秘数字）：

| 交互指标 | 怎么算 | 一旦飙升说明啥 |
| :--- | :--- | :--- |
| **首个可核验反馈延迟（`T4 - T0`）** | 从提交命令到看见**第一个真实有效进展**（不是假骨架屏）的耗时 | 光压首 Token 没用，去查冷启动沙箱、前置检索或队列堵车 |
| **每有效小时打断次数** | 干活一小时要喊人类拍板/接管几次 | 太高说明工具可逆性不够，按「可逆性兑换律」加暂存区或 Worktree |
| **橡皮图章率（Rubber-Stamp Rate）** | 审批弹窗出现不到 **2 秒**就被点「批准」的比例（工程启发指标） | 飙升就是审批疲劳大爆发——人已经不看内容闭眼狂点了，必须砍低价值弹窗 |
| **Undo / 回滚率** | 产物被人类撤回、丢弃 Diff 或直接放弃的比例 | 比模型自评诚实十倍，直接反映审阅税和意图偏差 |
| **无效通知率** | 推完没点开、秒关或没产生决策的通知占比 | 通知门控漏风，补齐静默哨兵、原地更新和跨端去重 |
| **旧代次操作误执行次数** | 过期 `epoch`、`domRefVersion` 或陈旧审批触发执行的次数 | **唯一硬红线：必须恒等于 `0`**，只要冒出 1 次就是 P0 级并发缺陷 |

---

## 14.7 配套参考实现剖析：`src/interaction/` 与 `demo:interaction`

配套仓库 [code-examples/src/interaction/](../../code-examples/src/interaction/contracts.ts) 用零第三方运行时依赖实现了本章全套控制面组件（5 个模块 + [interaction-engineering.test.ts](../../code-examples/tests/interaction-engineering.test.ts) 覆盖 `H01`–`H18` 全部不变量与 100 轮并发压测）：

- `InteractionRequestStore` + `createInteractionExecutionHook`（[interaction-controller.ts](../../code-examples/src/interaction/interaction-controller.ts)）：封装四类阻塞请求、不可变深度冻结的参数快照、单胜者审批、四态交付、`OutOfBandSecretVault` 秘密保管库，并通过 `createInteractionExecutionHook` 直接挂进第 2 章 `runAgentLoop` 与第 9 章 `createPolicyHook` 的 `preToolUse` 边界——撤权或取消一旦生效，连**已经签发的 Grant 也会在执行前被当场拦停**；
- `SharedResourceControl`（[resource-control.ts](../../code-examples/src/interaction/resource-control.ts)）：封装同步 `draining` 双向排空屏障、FIFO 重叠交接串行化、单调 `epoch` 与强制 `domRefVersion` 校验；
- `UiIntentPort`（[ui-intent.ts](../../code-examples/src/interaction/ui-intent.ts)）：提供 Headless Fail-Closed 与带运行时载荷校验的 JSONL RPC 双适配器；
- `AttentionInbox` / `VersionedArtifactStore` / `NonBlockingDisplayChannel`（[attention-and-artifact.ts](../../code-examples/src/interaction/attention-and-artifact.ts)）：落地收件箱不可隐藏不变量、防 ABA 单调版本 Undo 与有界合并展示通道。

下面两段源码直接摘自生产级防线最核心的位置——**不可变快照 + 原子审批裁决**（[interaction-controller.ts](../../code-examples/src/interaction/interaction-controller.ts)，`L879–L925`）与**双向排空屏障 + 强制 DOM 版本守卫**（[resource-control.ts](../../code-examples/src/interaction/resource-control.ts)，`L96–L153`）：

```ts
// 摘自 code-examples/src/interaction/interaction-controller.ts (L879–L925)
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

> **边界提示**：教学版 `InteractionRequestStore` 用单进程内存存储演示精确的并发不变量；部署到多副本集群时，须把 `pending → answered` 的条件更新与 Outbox 记录塞进同一关系型事务（对照第 8 章 `infra/schema.sql`）。

在 `code-examples/` 目录运行 `npm run demo:interaction`（[interaction-agent-demo.ts](../../code-examples/src/examples/interaction-agent-demo.ts)），一次走完命令行队列去重、提问不可作授权、执行前撤权拦截、双端审批竞态、同 `owner` 旧 `epoch` 拦截、秘密旁路零泄露、Canvas 冲突保护、无头 Fail-Closed 与 Snooze 唤醒，实测输出如下：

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
  "finalApprovalStatus": "executed"
}
```

---

## 14.8 失效边界与一线手记

### 什么时候别上这套重型交互体系

- **一次性只读脚本 / 内部定时任务**：没有多端协作、没有外部写副作用、也不用人中途抢方向盘，退回第 2 章最小循环加 Print/JSON 输出就够了，别为炫技造一艘航空母舰 [7]。
- **字段固定的确定性 CRUD 表单**：用户本来填完三个输入框点提交就能走人，老老实实画传统表单比让大模型现场生成 UI 更快、更省钱、还零幻觉。

> **一线手记（Keith）：真正决定 Agent 能不能留住用户的，往往不是模型多聪明 3%，而是「我敢不敢转身去倒杯咖啡」**
>
> 天天开着多 Agent 工作台写代码、跑调研、磨书稿之后，我最深的体感是：**人对 Agent 的信任不是看全自动宣传片看出来的，是被三个实在瞬间攒出来的**——
> 1. 它在干活时，我扫一眼就能分辨哪几路正常跑、哪一路卡着等我，不用切十个标签页挨个翻日志；
> 2. 它苗头不对时，我随手丢一句 `steer` 能掰回来，实在不行退回上一轮 Checkpoint，不用怕一句话说错前功尽弃；
> 3. 碰到花钱、删数据或验证码时，它稳稳停在红线前，把真实参数摆在眼前让我批，或者一键交出方向盘等我点完再接回去。
>
> 把「人敢离开、随时回来、一眼看懂、改得了方向、接得住失控」这五件事写成确定性状态机，才算真正落地了序言里那句「外重内轻」。

到这里，全书从底层循环、记忆沙箱、持久控制面、安全观测、模型网关、开放协议到人机交互工程的所有积木已经全部备齐。接下来的第 15 章和第 16 章，我们将把这些积木真正拧在一起，先后跑通 **Coding Agent（软件工程战场）** 与 **Browser / 企业交易型退款 Agent（高危资金与不可信外部战场）** 两套端到端生产实战。

---

> **2026 生态版本快照（时效信息隔离）**：
> 本章提炼的**在场度×后果坐标系、可逆性兑换自主度、五大交互对象模型（IOM）、四条逻辑通道（含独立秘密旁路）、四态审批生命周期与共驾 `epoch`/`draining` 状态机**属于跨代稳定的工程原则；具体源码锚点与协议规范——包括 `pi@cb45898`（`ExtensionUIContext` / `OSC 7501` / 树状会话 [5]）、`t3code@42444929`（`OrchestrationV2RuntimeRequest` / `SessionControl`（含串行排空与 `epoch`/`generation` 复核）/ `SecretRequests` / `ThreadHandoff` / `provider-pi/src/server/adapter.ts` [6]）、AG-UI 1.0 [1]、A2UI `v1.0` [3] 与 MCP Apps `SEP-1865`（`io.modelcontextprotocol/ui` / `ui://` [4]）——均为 2026 年底生态截面快照；其中 `expiresAt`、`delivery_failed` 四态跟踪、显式立即拒绝的 `phase: "draining"` 屏障与强制整数 `domRefVersion` 为本书在参考原型之上补齐的工程扩展。完整链接索引见[附录 B](../../appendix/appendix-b-references.md)。

---

## 动手练习

1. **击穿测试：亲手破坏 `epoch` 单调递增**：在 `code-examples/` 下先跑通 `npm run demo:interaction` 和 `npm test` 确认全绿，然后打开 [resource-control.ts](../../code-examples/src/interaction/resource-control.ts) 的 `take()`，把第 103 行的 `this.epoch += 1;` 注释掉或移到排空完成后再执行，重新运行 `npm test`——观察 [interaction-engineering.test.ts](../../code-examples/tests/interaction-engineering.test.ts) 中的 `H10–H12`（含顺序交接同 `owner` 旧 `epoch` 行为断言）与 `H16–H18`（`demo:interaction` 的 `staleEpochAgentClickBlocked`）如何立刻精准翻红。
2. **用坐标系给你的线上 Agent「减弹窗」**：挑一个你团队现有或准备上线的 Agent 高频确认动作，先把它放进图 14-1 的格子，再设计一套「拉高可逆性」的工程改造（比如改用暂存区、Draft PR 或带 5 秒 Undo 的草稿表），算一笔账：它能帮你砍掉多少同步弹窗和「小于 2 秒橡皮图章点击」？
3. **进阶挑战：把整文档版本细化到节点级并发**：阅读 [attention-and-artifact.ts](../../code-examples/src/interaction/attention-and-artifact.ts) 的 `VersionedArtifactStore`，思考当「模型建议改节点 A、人类同时拖了无关节点 B」时，如何设计节点级单调版本号（同时不破坏 Undo 防 ABA 语义），并权衡它与整文档 `baseRevision` 的复杂度差异。

---

## 本章参考与出处

[1] CopilotKit. *Agent-User Interaction (AG-UI) Protocol — Introduction*. https://docs.ag-ui.com/introduction — 支撑本章关于事实事件通道、状态同步与前端运行时协议的架构定位。

[2] CopilotKit. *AG-UI Architecture Concepts*. https://docs.ag-ui.com/concepts/architecture — 支撑本章关于流式事件流与客户端状态投影的解耦设计。

[3] Google. *A2UI (Agent to User Interface) Specification (v1.0)*. https://a2ui.org — 支撑本章关于声明式安全组件白名单目录与跨平台原生渲染的选型对比。

[4] Model Context Protocol. *MCP Apps (`modelcontextprotocol/ext-apps`, SEP-1865 / `io.modelcontextprotocol/ui`)*. https://github.com/modelcontextprotocol/ext-apps — 支撑本章关于 `ui://` 沙箱微应用、CSP 隔离 iframe、JSON-RPC 宿主桥接与纯文本渐进降级的协议分析。

[5] Earendil Works. *Pi Coding Agent (`earendil-works/pi`, commit `cb45898`)*. https://github.com/earendil-works/pi — 支撑本章关于 `ExtensionUIContext` 意图抽象、RPC `extension_ui_request`、无 UI Fail-Closed、`OSC 7501` 隐私状态白名单、双键队列与树状会话分叉的一手源码剖析。

[6] Ping Labs. *T3 Code (`pingdotgg/t3code`, commit `42444929`)*. https://github.com/pingdotgg/t3code/tree/42444929 — 支撑本章关于 `OrchestrationV2RuntimeRequest` 与 `responseCapability`、注意力收件箱、渐进披露底线、独立 `SecretRef` 旁路、`SessionControl` 共驾基础原型、`provider-pi` 适配器桥接及 `ThreadHandoff` 幂等跨机接力的一手源码剖析。

[7] Anthropic. *Building Effective Agents*. https://www.anthropic.com/research/building-effective-agents — 支撑本章关于何时应保持极简工作流/传统表单而非强行引入复杂 Agent 交互的失效边界论证。

[8] OWASP GenAI Security Project. *OWASP Top 10 for Agentic Applications for 2026*. https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/ — 支撑本章关于人类信任校准、ASI09 审批疲劳与不可逆高危动作红线的威胁模型依据。

[9] OpenTelemetry. *GenAI Semantic Conventions (`semantic-conventions-genai`)*. https://github.com/open-telemetry/semantic-conventions-genai — 支撑本章将交互工程指标纳入统一可观测性事件流的集成方案。
