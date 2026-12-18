# 第 15 章 生产案例一：Coding Agent 与自主软件工程

凌晨两点，线上结算服务的折扣函数爆出一起典型故障：给商品打八折，账单却反而涨了 20%。如果把这段代码直接贴进普通聊天窗口，大语言模型大概率会自信地生成一段“看上去合理”的补丁，甚至编造一个仓库里根本不存在的辅助函数；可把同一个模型放进能跑单测、能看报错、能按行读源码、能打精准补丁的编码 Harness 里，它就能靠报错堆栈定位正负号写反、改完复测并交出可核验的绿灯。

同一个模型，为什么换个外壳就判若两人？编程之所以成为 2026 年 Agent 落地最成功的战场，并不是因为模型天生最擅长写代码，而是因为软件工程拥有全行业最密集、最廉价、也最冷酷的**确定性验证回路**——编译器、类型检查、Linter、单元测试与 Git Diff。本章配套的可运行演示 [coding-agent-demo.ts](../../code-examples/src/examples/coding-agent-demo.ts) 为保证离线 100% 可复现，使用确定性的 `ScriptedModelProvider` 驱动**真实的本地工作区文件工具、真实的 `LocalRestrictedSandbox` 子进程执行以及循环结束后的独立测试复验**（而非在离线脚本中演示在线大模型自主发现 Bug），让读者能逐层透视这套编码 Harness 的每一个确定性关节。

---

## 15.1 为什么 Coding Agent 是 Harness Engineering 的终极教科书

在开放式问答或创意写作里，模型写得对不对往往没有客观裁判；但在代码仓库里，哪怕改错一个字符，解析器、类型系统或测试断言就会在几百毫秒内甩出一份精确到行号的报错堆栈。OpenAI 在 *Harness engineering: leveraging Codex in an agent-first world*（2026）中明确指出，当研发模式转向 Agent-First 后，软件工程师的核心杠杆不再是亲自手写每一行实现，而是替 Agent 构建清晰的环境约束、仓库可读文档与自动化验证回路 [1]。

Birgitta Böckeler（发表于 Martin Fowler 网站，2026）把这种工程结构提炼成了一个经典的控制论模型：围绕概率型模型的 Harness，本质上由**前馈约束（Guides）**与**反馈传感器（Sensors）**两半咬合而成 [2]。

- **前馈约束（Guides）**：在模型动笔之前就把规矩立好，降低它跑偏的概率。典型载体包括托管于 Linux Foundation AAIF [3] 的仓库契约文件 `AGENTS.md` [4]、按需渐进加载的 `SKILL.md` 技能规范（于 2026 年 10 月 22 日捐赠给 AAIF）[5]，以及目录边界与架构 Lint 规则。
- **反馈传感器（Sensors）**：在模型落笔之后立刻用确定性程序给出客观反馈，强迫它把随机猜测收敛到可验证事实。典型载体包括单元测试、静态类型检查、Linter 与 CI 日志。

把前馈约束（Guides）、Harness 控制面与预算钩子、ACI 窄工具与受限沙箱、并行 Worktree 隔离、循环外独立终态验证以及底层 `EventBus` 观测账本拼合在一起，就构成了生产级 Coding Agent 的端到端装配蓝图：

![图 15-1：生产级 Coding Agent 端到端装配架构](../../assets/diagrams/ch15-coding-agent-architecture.svg)

这个闭环之所以有效，离不开 SWE-bench [6] 与 SWE-agent [7] 奠定的另一项核心洞见——**Agent-Computer Interface（ACI）**。SWE-agent（Yang et al., 2024）证明，给人类工程师设计的复杂 IDE 快捷键和无限滚屏终端，并不适合大语言模型；专门面向模型收敛的窄工具接口、带行号的局部视野以及可读的错误反馈，能把端到端仓库修复能力推上全新台阶 [7]。

> **失效边界：什么时候 Coding Harness 闭环会失灵？**
> 确定性验证回路是 Coding Agent 的发动机。当一个老旧仓库几乎没有自动化测试、跑一次集成校验需要数十分钟且高度依赖不可复现的外部状态，或者任务本身缺乏客观判据（例如“把后台页面视觉改得更有高级感”）时，反馈传感器就会哑火。此时强行让 Agent 无人值守多轮自旋，只会消耗 Token 并产出难以审阅的漂移代码；工程上应先补齐最小可复现测试脚本，再把修改权交给 Agent。

---

## 15.2 单会话 Harness 解剖：为什么极简核心工具集反而更强

很多团队搭建第一个 Coding Agent 时，容易陷入“功能越多越聪明”的误区：一股脑接入几十个细粒度工具——`find_class`、`rename_symbol`、`run_jest`、`run_vitest`、`git_blame`、`read_package_json`……结果上线后发现模型频繁选错工具，上下文被庞大的工具 Schema 塞满，缓存命中率惨不忍睹。

生产级 Coding Agent 往往反其道而行之，把高频能力收敛在**四个极简正交原语**上：按行读文件（`read_file`）、精准局部编辑（`edit_file`）、有界文本检索（`grep_files`），以及受限沙箱命令执行（`run_tests` 或受控 Shell）。结合 Anthropic *Writing effective tools for AI agents*（2025）[8] 与上下文工程实践，这种克制背后有三条硬逻辑：

1. **压缩决策熵与抑制上下文退化**：Chroma Research（2025）对 18 个主流前沿模型的 *Context Rot* 实证表明，即便远未触及标称上下文窗口上限，输入变长也会导致模型检索与推理准确率非均匀退化 [9]。精简无重叠的工具集合既减少前置 Schema 占用的注意力，又避免模型在功能相似的工具间犹豫不决 [8]。
2. **死守 KV Cache 前缀稳定**：按照 Anthropic 官方 Prompt Caching 计费规则，缓存命中读取仅为基准输入价的 `0.1×`（节省 90% 输入费用），5 分钟 TTL 写入为 `1.25×`，1 小时 TTL 写入为 `2×` [10]；OpenAI 官方文档同样强调静态前缀置顶是命中自动前缀缓存、降低首 Token 延迟的前提 [11]。Manus（2025）在长程任务中进一步总结，工具定义必须在会话全周期保持顺序稳定且只追加历史消息，严禁改写已缓存的系统提示词、插入变动时间戳或删改既有工具定义前缀，否则整段前缀缓存瞬间击穿 [12]（若确需按交互模式阶段性调整可用工具，应通过如第 4 章所述的尾部增量声明或 `preToolUse` 钩子门禁来控制，而非直接重写前缀）。
3. **用工具边界兜住大仓库爆炸**：代码仓库动辄几十万行，如果不做硬截断与路径隔离，一次失控的 `cat` 或全库搜索就会把单轮输出拉爆上下文，甚至越界读到宿主机密钥。

对照图 15-1 中的「ACI 工具与受限沙箱」列，配套实现 [workspace-tools.ts](../../code-examples/src/tools/workspace-tools.ts)（第 4 章已剖析其完整实现）用极简的三个工作区原语就把 ACI 原则落成了具体防线：先由 `resolveSafeWorkspacePath` 联立词法归一化、`fs.realpath` 与 `lstat` 悬空符号链接检查把读写严锁在工作区根目录内；再由 `edit_file` 拒绝空 `oldText`、强制唯一精确匹配并在失配时返回 `[EDIT_FAILED]` 自愈提示，配合 `read_file` 与 `grep_files` 构成标准的工作区 ACI：

| 常见反模式 | [workspace-tools.ts](../../code-examples/src/tools/workspace-tools.ts) 的 ACI 工程实践 | 解决的生产痛点 |
| :--- | :--- | :--- |
| 直接拼接路径读写，或只做词法路径拼接而忽略符号链接 | `resolveSafeWorkspacePath` 结合词法归一化与 `fs.realpath` 校验；当 `realpath` 返回 `ENOENT` 时先经 `lstat` 拦截悬空符号链接（dangling symlink），再校验父目录 `realpath` | 同时阻断 `../../.env` 路径穿越、指向工作区外的符号链接与悬空符号链接逃逸（注意：应用层 `realpath` 无法根治 TOCTOU 竞争与恶意代码执行，不可信场景仍须配合 OS 沙箱 / MicroVM） |
| `read_file` 一口气吐出整份几千行源码 | 校验 `startLine`/`endLine` 范围、默认切片最多 200 行、附 1-based 行号、`truncateToolOutput(..., 8000)` 硬截断 | 防止单次读文件撑爆窗口，同时给精确编辑提供行锚点 |
| 让模型输出整份重写后的文件或手算 unified diff 行号 | `edit_file` 拒绝空 `oldText` 并要求唯一精确匹配；失败时返回 `[EDIT_FAILED]` 自愈指引 | 消灭整文件重写截断风险，报错直接告诉模型下一步怎么修 |
| 无限制递归 `grep`，把 `node_modules`、符号链接、大文件或恶意正则直接放进主线程 | `grep_files` 采用纯线性时间精确字面量匹配（刻意不引入同步 JS `RegExp`，彻底杜绝事件循环 ReDoS 回溯；生产级正则检索应交由 RE2 / `ripgrep` 子进程执行）、跳过 `.git`/`node_modules`/`dist` 与符号链接、跳过大于 `256_000` 字节的文件、最多 30 条命中且每行截断 140 字符 | 防止大仓库检索把噪声灌满上下文，并彻底消除正则回溯拖垮主进程的风险 |

第四根支柱是**受限执行器**（完整源码见 [sandbox-runner.ts](../../code-examples/src/sandbox/sandbox-runner.ts)，第 6 章已详述其进程组治理细节）。`LocalRestrictedSandbox.exec()` 在子进程启动前竖起五道护栏：

- **命令与目录双白名单**：先校验 `allowedCommands.has(request.command)`，再通过 `realpath` 核验 `cwd` 严格落在 `workspaceRoot` 之内，拒绝目录穿越与越权可执行程序；
- **封死 Shell 注入**：`spawn(..., { shell: false })` 彻底阻断元字符命令拼接注入；
- **宿主机环境变量剥离**：仅透传白名单内的最小环境键（默认仅保留 `PATH`、`LANG`、`NODE_ENV`，刻意省略 `HOME` 以降低子进程误读 `~/.aws` / `~/.ssh` 密钥的风险）；
- **整树超时与取消强杀**：在 POSIX 下开启 `detached: true`，超时（`timeoutMs` 被钳制在 `100ms–120s`）或触发 `AbortSignal` 时调用 `process.kill(-child.pid, "SIGKILL")` 清理整个子孙进程组，避免僵尸测试进程残留；
- **输出字节硬上限**：按 `maxOutputBytes`（默认 32 KB、上限 1 MB）流式截断 `stdout`/`stderr`，防止死循环打印拖垮内存与上下文窗口。

> **失效边界：`LocalRestrictedSandbox` 不是操作系统隔离边界**
> `LocalRestrictedSandbox` 只是面向**本机受信任仓库**的受限子进程封装（`process_restricted`），它与宿主机共享同一操作系统用户、内核、文件系统与网络栈——既无法防范 TOCTOU 符号链接竞争，也挡不住被执行的不可信测试脚本主动访问宿主机资源。一旦进入多租户云端执行、拉取第三方未知 PR 代码或运行高风险依赖安装脚本，必须沿着 `SandboxProvider` 接口切换到用户态内核隔离（如 Google gVisor [13]）或独立内核硬件虚拟化（如 AWS Firecracker MicroVM [14]），详见第 6 章。

---

## 15.3 端到端实战拆解：`coding-agent-demo.ts` 全链路装配

理论讲清后，我们把第 1～11 章的组件装进一个零外部依赖、可直接运行的参考案例：[coding-agent-demo.ts](../../code-examples/src/examples/coding-agent-demo.ts)。

> **本案证据边界（真实 / 模拟 / 未覆盖）**
> - **真实系统执行**：临时工作区真实磁盘读写、`LocalRestrictedSandbox` 真实子进程执行 `math.test.mjs`、`createPolicyHook` 策略鉴权、`JsonlEventStore` 事件落盘回读、循环外独立测试复验与磁盘源码断言、真实 OTel Span 采集、缓存感知费用核算以及 `runEvalSuite` 3 轮重复评测（`pass^3`）。
> - **确定性模拟**：模型侧使用 4 轮固定脚本的 `ScriptedModelProvider` 与模拟 Token 用量，确保离线 100% 可复现。
> - **本演示未覆盖**：真实前沿模型的推理波动、大仓多文件重构以及多租户 MicroVM 硬件隔离（后者请按第 6、12 章接口替换）。

仓库里预置了三份文件：

1. `AGENTS.md`：写入明确的前馈契约——`Always run run_tests after modifying math.mjs.`
2. `math.mjs`：包含真实 Bug 的源码——`return price + (price * pct) / 100;`（减号写成了加号）
3. `math.test.mjs`：确定性反馈传感器——断言 `discountPrice(100, 20) === 80`，通过后输出 `ALL_TESTS_PASSED`

对照图 15-1 的分层装配清单，各模块职责清晰解耦、全套可运行实现均收口在 `code-examples/` 中：

| 装配层 | 核心组件与源码链接 | 在本案中的确定性职责 |
| :--- | :--- | :--- |
| **前馈与静态前缀** | `loadAgentsContract` + `buildStablePrefix`（调用见 [coding-agent-demo.ts](../../code-examples/src/examples/coding-agent-demo.ts)） | 固定系统指令、`AGENTS.md` 契约与按 UTF-16 码点排序的工具 Schema，生成 `prefixHash` 防止 KV Cache 漂移 |
| **ACI 与受限沙箱** | [workspace-tools.ts](../../code-examples/src/tools/workspace-tools.ts) + [sandbox-runner.ts](../../code-examples/src/sandbox/sandbox-runner.ts) | `read_file` / `edit_file` / `grep_files` 锁死工作区根目录；`LocalRestrictedSandbox` 白名单仅允许 `process.execPath` |
| **循环、策略、持久化与观测** | `runAgentLoop` + `createPolicyHook` + `JsonlEventStore` + `GenAiTelemetryCollector` + `SessionCostTracker` | 串接第 8/9/11 章全部防线：最小权限策略 Hook、事件溯源落盘、OTel GenAI 追踪 [15] 与 `$0.50` 缓存感知预算护栏 |
| **循环外验真与多轮评测** | [coding-agent-demo.ts](../../code-examples/src/examples/coding-agent-demo.ts)（L192–L254） | 脱离 `runAgentLoop` 独立重跑单测并直读磁盘源码断言，叠加 `runEvalSuite` 连续 3 轮试跑计算 `pass^3` 与轨迹合规 |

全链路中有两处最容易被初版原型忽略的关键细节，值得直接对照源码核验。第一处是 `run_tests` 工具的**副作用分级与取消信号透传**——执行仓库测试脚本本身可能修改临时文件或写入工作区，绝不能误标为 `read_only`：

```ts
// 摘自 code-examples/src/examples/coding-agent-demo.ts (L75–L96)
    const runTestsTool: RegisteredTool = {
      definition: {
        name: "run_tests",
        description: "Run the repository test suite inside the restricted local command runner.",
        parameters: { type: "object", properties: {} },
        // Running repository JS can mutate workspace files; never mislabel as read_only.
        sideEffect: "write_local",
      },
      async execute(_args, ctx) {
        const res = await sandbox.exec({
          command: process.execPath,
          args: ["math.test.mjs"],
          timeoutMs: 5000,
          signal: ctx.signal,
        });
        const combined = `${res.stdout}${res.stderr}`.trim();
        return {
          output: `exitCode=${res.exitCode}\n${combined}`,
          isError: res.exitCode !== 0,
        };
      },
    };
```

第二处是**循环外独立终态验证（Independent Post-Loop Verification）**。演示刻意不靠在对话历史里搜索工具文本 `"ALL_TESTS_PASSED"` 来判绿——如果模型只调 `read_file("math.test.mjs")`，测试源码本身就会把 `"ALL_TESTS_PASSED"` 回显进工具消息，制造致命的**假绿漏洞**。因此 Harness 在 `runAgentLoop` 结束后脱离 Agent 独立重跑 `math.test.mjs`，同时断言退出码、标准输出与磁盘源码均达标，再经 `runEvalSuite` 连续 3 轮重复评测验证 `pass^3 = 1`：

```ts
// 摘自 code-examples/src/examples/coding-agent-demo.ts (L188–L199)
    // Independent post-loop final-state verification (never trust model text or read_file echoes)
    const independentVerify = await sandbox.exec({
      command: process.execPath,
      args: ["math.test.mjs"],
      timeoutMs: 5000,
    });
    const finalSource = await readFile(path.join(workspace, "math.mjs"), "utf8");
    const independentVerifyOk =
      run.stopReason === "completed" &&
      independentVerify.exitCode === 0 &&
      independentVerify.stdout.includes("ALL_TESTS_PASSED") &&
      finalSource.includes("price - (price * pct) / 100");
```

完整 4 步修 Bug 闭环轨迹、9 个 OTel Span 生成顺序与循环外宿主机双重复验流程见图 15-2：

![图 15-2：Coding Agent 四步修 Bug 闭环轨迹与独立终态验收](../../assets/diagrams/ch15-coding-agent-loop-trace.svg)

在 `code-examples/` 目录下执行 `npm run demo:coding`，脚本串联策略引擎、事件落盘、本地沙箱测试、循环外复验与 `runEvalSuite` 3 轮试跑，实测核心指标一次全绿：**`passed: true`**、**`steps: 4`**、**`spanCount: 9`**、**`totalCostUsd: $0.011625`**、**`persistedEvents: 26`**、**`evalPassPower3: 1`**。

把这 4 步轨迹、9 个 OTel Span 和 `$0.011625` 账单逐行对账，就能看清编码闭环与缓存经济学的真实运作方式：

| 步骤 | 模型动作与真实工具反馈 | 生成的 OTel Span（累计 9 个） | 本轮模拟 Token（未缓存 / 缓存写 / 缓存读 / 输出） |
| :--- | :--- | :--- | :--- |
| 启动 | `run_started` 建立会话追踪根 | `invoke_agent`（根 Span ×1） | — |
| Step 1 | 同一轮内顺序调用 `run_tests`（`exitCode=1`，断言 `120 !== 80`）与 `read_file("math.mjs")`（按 `agent-loop.ts` 的 `for` 循环依次执行） | `chat step=1`、`execute_tool run_tests`（`error`）、`execute_tool read_file`（`ok`） | 200 / 1,000 / 0 / 60 |
| Step 2 | 定位 `+` 写反，调 `edit_file` 精确替换为 `-` | `chat step=2`、`execute_tool edit_file`（`ok`） | 500 / 0 / 1,000 / 70 |
| Step 3 | 按 `AGENTS.md` 复跑 `run_tests`，拿到 `exitCode=0` 与 `ALL_TESTS_PASSED` | `chat step=3`、`execute_tool run_tests`（`ok`） | 250 / 0 / 1,400 / 40 |
| Step 4 | 不再请求工具，输出带证据的最终答复（随后由循环外独立复验确认磁盘代码与测试均通过） | `chat step=4`（关闭根 Span） | 150 / 0 / 1,600 / 55 |

核对账单（按演示代码配置的 `$3/M` 输入、`$15/M` 输出与 Anthropic 官方 0.1× 缓存读 / 1.25× 5 分钟 TTL 缓存写倍率 [10]）：
- 未缓存输入：`1,100` Token → `$0.003300`
- 缓存写入：`1,000` Token（1.25×）→ `$0.003750`
- 缓存读取：`4,000` Token（0.1×）→ `$0.001200`
- 模型输出：`225` Token → `$0.003375`
- 合计：`0.003300 + 0.003750 + 0.001200 + 0.003375 = $0.011625`

注意：这里的 `ScriptedModelProvider` 与单价配置是用于确定性离线复现的模拟基线。同时请严格对照序言与第 1 章的**「六级证据阶梯」**（本地改了 ≠ 提交了 ≠ CI 绿了 ≠ 构建成功了 ≠ 预览能开了 ≠ 真机与真实用户可用）来定位本演示的边界：Step 2 改盘与 Step 3 沙箱内 `run_tests` 仍处于**第 1 级（本地改动与本地自测）**；循环外由控制面独立重跑测试并核验最终磁盘状态，只是把关进入**第 2 级（提交前门禁）**的必要前提——要真正跨越**第 3–6 级（CI 绿 → 构建成功 → 预览可开 → 真实用户可用）**，仍必须经过后续 Git Commit/PR CI、制品构建、预发布预览与灰度观测，绝不能把本地单测通过误当成生产交付完成。真实线上场景中，只要坚持“静态前缀不变 + 仅追加历史”，随着多轮读写排查推进，缓存读取占比会随轮次累积显著放大，从而把长程编码会话的单步输入成本压低一个数量级（架构推断，基于官方 0.1× 读倍率规则 [10]）。

---

## 15.4 向上升维到 Control Plane：从单人 CLI 到多任务并发与云端后台 Agent

单会话 CLI 跑通后，研发团队很快会提出两个更现实的诉求：第一，怎么让同一个 Coding Agent 同时接入团队里五花八门的 IDE 编辑器，而不是逼所有人都去背终端命令？第二，当有五个 Bug 或重构任务同时排进来时，怎么在后台并行跑完并安全提交 PR？

这就要求架构从单会话 Harness 向上升维为**研发 Control Plane**，补齐三块关键拼图。

### 拼图一：用 Git Worktree 隔离并行写入 Worker

如果让两个 Coding Agent 共享同一个本地工作目录并行改代码，灾难几秒内就会发生：Worker A 刚把 `auth.ts` 改到一半，Worker B 跑 `git checkout` 或修改相邻模块并触发全量测试，双方的编译报错和未提交 Diff 瞬间搅成一锅粥。Cognition 在 *Don't Build Multi-Agents*（2025）中犀利指出，缺乏共享状态协调的并行写入型 Multi-Agent，最致命的失败源就是隐式架构分歧与相互踩踏 [16]。

在代码工程里，解决多 Worker 并行写入最干净的物理边界是 **Git Worktree**——共享同一份 `.git` 对象库，却为每个 Worker 分配独立的工作目录和独立分支。配套实现 `GitWorktreeCoordinator`（完整源码见 [worktree-coordinator.ts](../../code-examples/src/multi-agent/worktree-coordinator.ts)，第 7 章已详述其状态流转）把并发生命周期收口为三个确定性动作：

- **精确锚定创建（`create`）**：为每个并发任务生成唯一安全标识与独立分支 `agent-worker/<safeId>`，用 `git rev-parse --verify` 锁定精确基准提交 `baseSha` 并拉起独立 `worktreePath`；
- **全量 Diff 捕获（`diff`）**：刻意不跑裸 `git diff`（那样一旦 Worker 在分支内执行了 `git commit` 或新建了未跟踪测试文件就会漏掉改动），而是锚定 `handle.baseSha` 完整捕获**已提交、已暂存与未暂存改动**，同时通过 `git ls-files --others --exclude-standard` 显式列出所有未跟踪新文件；
- **双步容错清理（`cleanup`）**：将 `git worktree remove --force` 与 `git branch -D` 拆成两步独立执行，避免前一步半成功导致临时分支残留孤儿引用。

> **失效边界：Worktree 不是安全边界，也不解决语义冲突**
> 第一，**Git Worktree 只是并行编辑的文件系统隔离，绝非操作系统安全/权限隔离边界**——所有 Worktree 仍共享同一 `.git` 目录下的 refs、config 与 hooks，处理不可信代码时仍必须叠加第 6 章的 OS 沙箱 / MicroVM。第二，遵循 Cognition 的警示 [16] 与工程经验，Worktree 解决的是**文件覆盖冲突**，不是**语义设计冲突**；如果三个子任务同时重塑同一核心数据库 Schema 或公共类型契约，拆给并行 Worker 只会把设计分歧推迟到合并阶段炸开，此类强耦合改动应坚持单主干顺序修改。

### 拼图二：用 ACP 解耦编辑器前端与 Agent 后端

在客户端侧，过去每家 Coding Agent 都要为 VS Code、JetBrains、Neovim、Zed 各自维护一套私有扩展，维护成本极高。由 Zed 与 JetBrains 联合推进的 **Agent Client Protocol（ACP）**给出了标准化解法 [17]：本地基于 stdio 行分隔 JSON-RPC 2.0，通过 `session/new`、`session/prompt`、权限代理以及 ACP Registry，把代码编辑器（Client）与编码 Agent 进程（Agent Process）彻底解耦 [17]。研发团队只需把自己的企业级 Coding Harness 封装成标准 ACP Agent，就能在所有兼容 IDE 中提供一致的 Diff 预览、审批弹窗与终端流式输出。

### 拼图三：云端弹性沙箱、跨端移交与异步 PR 门禁

当任务升级为“监控 Issue / Slack 报错 → 云端后台自动拉分支修复 → 提交 PR 等待人类审阅”，或“本机改到一半把现场一键移交云端继续跑测试”时，本地机器不再够用。生产级 Control Plane 会把每个后台任务调度到独立云端沙箱中运行：例如基于 Firecracker MicroVM [14] 实现快速冷启动并支持保留内存态暂停/恢复的 **E2B** [18]，或默认基于快速 OCI/Linux 容器、并按需提供硬件虚拟化 VM 沙箱隔离的弹性开发工作区基础设施 **Daytona** [19]；在多租户集群侧，则需结合第 12 章 §12.3 拆解的**三层预热快照 + 同质 Warm Pool（零凭证注入 + 出口代理）+ 回合末检查点（Turn-End Checkpoint）+ 持久交互终端（PTY）+ Local ↔ Cloud 双向移交**链路，确保即便浏览器断线或执行机被 Spot 抢占，新节点也能沿检查点拉回工作区并保持只产出一条 PR。

把同步交互与异步后台整合进图 15-1 所示的研发 Control Plane 底座后，两条运行轨道共享同一套路由、预算、权限与 OTel 追踪控制面，并汇入统一的确定性验证门禁与人工 Review 流程：

| 研发轨道 | 入口协议与触发源 | 工作区与执行隔离 | 确定性验证与交付门禁 |
| :--- | :--- | :--- | :--- |
| **同步结对轨道** | IDE / CLI 经由 **ACP**（stdio JSON-RPC 2.0）[17] 实时流式交互 | 本地 **Git Worktree**（[worktree-coordinator.ts](../../code-examples/src/multi-agent/worktree-coordinator.ts)）+ `LocalRestrictedSandbox`（[sandbox-runner.ts](../../code-examples/src/sandbox/sandbox-runner.ts)） | 实时 Diff 预览、审批弹窗与本地编译/单测验证，通过后提交本地 Commit 或 PR |
| **异步后台轨道** | Issue、CI 失败或线上告警 Webhook 触发后台任务队列 | 云端 **Firecracker MicroVM**（E2B [14][18]）或弹性容器 / VM 沙箱（Daytona [19]） | 独立运行编译、架构 Lint、隐藏单测与 Diff 策略扫描；未通过则回传日志继续修复，通过后提交附复现命令与测试证据的 PR 交人工 Review 合并 |

> **一线手记（Keith）：从 Pi × T3 Code 的“外重内轻”到交互软件的循环外感知**
>
> **开源工业双层对照（Pi × T3 Code）与交互/视觉类 Coding Agent 的循环外真实感知**
>
> 要看懂“单会话内核极简、外层控制面厚实”这句话不是空喊口号，我常拿开源社区里的两份真实代码放在一起对照：
> - **内核层的极致做减法（`earendil-works/pi@cb45898`）**：单会话核心只默认给 4 个正交工具，会话历史与分支直接压成树形 JSONL——既不叠床架屋造复杂状态机，也不替模型硬编码多余套路。内核越薄，上下文污染越少，底层模型一换代收益立竿见影。
> - **外层控制面的工程硬功夫（`pingdotgg/t3code@42444929`）**：一旦从单终端升维到同时管十路并行 Coding Agent 的桌面控制面，拖垮系统稳定性的根本不是大模型，而是 I/O 与背压。它把高频滚屏的终端输出彻底旁路数据库，不让刷屏日志把本地库写满阻塞；给消费不过来的慢客户端挂上 `8 MiB` 级背压熔断预算，防止一个卡顿窗口拖垮整台桌面端；做代码变更快照时，改用隐藏 Git Ref 创建隔离快照，完全不污染开发者自己的暂存区和工作树。内核轻、外骨骼硬，两层各干各的活，系统才跑得快又稳。
>
> 另一类我在线上反复见过失守的盲区，出现在把 Coding Agent 从纯后端库推向 **Web 交互界面、Canvas 或 H5 应用**的时候。修一个 `discountPrice` 函数，跑通 `node math.test.mjs` 就算铁证如山；但在交互/视觉软件里，单测全绿往往是最危险的“假绿”——业务逻辑函数 100% 通过，切到真实浏览器里却首屏黑屏、按钮点击事件压根没接线，或者 Canvas 坐标系偏移把整块画面画出了可视区。反过来，单靠把几张裸像素截图扔给模型数坐标同样不可靠，轻微渲染差异就足以诱导模型误判通过。
>
> 真正能兜底的循环外硬门禁，必须把三路信号捆成一组可复现的验证契约：**运行时语义状态**（DOM/应用状态快照 + 控制台与网络错误零容忍）、**结构化控件树**（关键元素可见、可交互、触发后状态按契约跃迁），再叠加**关键帧截图与可复现操作回放**。只有这三层在循环外同时过关，才算真正挡住了“单测全绿、首屏黑屏或交互未接线”的验收事故。

---

## 15.5 Coding Agent 专属引导落地：Plan Mode、Ask-User、权限梯度与隐式纠偏

前面的 15.1–15.4 节解决了「Agent 怎么读、改、测代码」，而通用的人机交互坐标系、五大交互对象模型与多端并发状态机已在[第 14 章](ch14-agent-interaction-engineering.md)系统建立。本节聚焦 **Coding Agent 专属的工程落点**：在 Claude Code、Codex、Pi、OpenCode 和 T3 Code 这类编码工作台里，如何把四条正交轴压进不同 Provider 的具体协议实现里：

如果把这些能力揉成一团 Prompt 开关，系统会迅速变成脆弱的巨石；2026 年主流 Coding Agent 的工业演进，实质上把交互引导拆成了**四条彼此正交的控制轴**（结合公开源码、协议规范与工程抽象）：

![图 15-3：Coding Agent 四轴正交交互与引导模式矩阵](../../assets/diagrams/ch15-interaction-mode-matrix.svg)

| 控制轴 | 解决什么人机问题 | 代表工程机制 | 不可破的协议与安全不变量 |
| :--- | :--- | :--- | :--- |
| **轴 1：运行中引导与续接**（第 2 / 8 章） | Agent 正在跑长循环时，用户追加约束或改变方向 | 双队列 `SteeringQueue`（`steer` 工具批边界抢占 vs `followUp` 回合尾队列）与 `interrupt` 硬中止 | **严禁在工具批次中途插话破坏 `tool_call ↔ tool_result` 配对**；多 Provider 经 `CommandPolicyCapability` 协商降级 |
| **轴 2：规划模式（Plan Mode）** | 动辄改十个文件的复杂任务，先调研对齐方案再落笔 | 保持完整工具 Schema 不变（保住 KV Cache），由 `preToolUse` Hook + 沙箱只读门禁拦住写操作；审定后通过 **`ExitPlanMode` 确定性控制流**切回执行态 | **只靠 Prompt 说“请勿改文件”不可信**；必须由 Hook 与只读边界硬兜底，且绝不因进出 Plan Mode 而改写前置工具定义击穿缓存 |
| **轴 3：显式提问与表单追问（Ask-User）** | 需求存在多义性或关键选型未决，防模型主观臆断 | 宿主内置 `AskUserQuestion` 工具，或通过 **MCP `elicitation`**（第 13 章，Form / URL 双模式）暂停挂起等待用户输入 | **必须与高危审批（`ApprovalGrant`）严格分离**：Ask-User 收集的是业务偏好/参数，不具备参数哈希强绑定（跨信任边界配签名）的不可逆副作用放行效力 |
| **轴 4：运行权限梯度与隐式纠偏** | 不同场景（只读排障 vs 日常写码 vs 沙箱全自动）需要不同自治授权，且需防“敷衍收工” | 权限梯度（`approval-required` < `auto-accept-edits` < `auto` < `full-access`）+ **Stop Hook（`onTurnEnd`，第 2 章）** + 尾部上下文提示注入 | 切入高自治档位必须以**隔离沙箱**为硬前提；`onTurnEnd` 必须配 `stopHookActive` / 重试上限防死循环 |

其中两处最容易被照猫画虎写错的实现细节，值得专门挑明：

1. **Plan Mode 的「协议合法交权（Intentional Deny）」与独立投影**：在开源编码 Agent 实践（如 Claude Agent SDK / T3 Code 的规划流程）中，模型写完方案调用 `ExitPlanMode` 工具时，控制面并不直接放行后续写工具——相反，`canUseTool` / `preToolUse` Hook 可以**故意拒绝（deny）**此次调用并把控制权交还给用户审批界面；具体落地时有两条路径：在 T3 Code 的 `ClaudeAdapterV2` 源码实现中，规划正文被写入独立的 `proposed_plan` 控制面投影，配对的 `tool_result` 仅携带「等待用户审阅反馈」提示，而纯单会话 CLI 亦可将摘要回填进 `tool_result`。二者一举两得：既完全符合上游 API 严格的 `tool_use → tool_result` 配对契约，又无需改动前缀里的工具列表，保住已缓存的前缀；而 OpenAI Codex 则提供了显式的协议级 `collaborationMode` 在控制面原生切换规划与执行语义 [26]。
2. **上下文尾部隐式提示（`<system-reminder>`）与 Stop Hook 的边界**：在部分闭源 CLI 的网络抓包与社区观察中，常见通过把 `<system-reminder>` 块追加在最新 `user` / `tool_result` 消息尾部来动态提醒当前模式、文件变更或工作目录状态（**注意：此类标签格式属于社区可观察实践，而非模型厂商的公开稳定 API 契约**）。把它放在消息尾部而非修改 `System Prompt`，正是为了避免击穿 KV Cache；但要牢记一条铁律——**一切文本提醒都只是软指引（Guide），绝不能替代 `preToolUse`、路径白名单与沙箱只读挂载这些硬防线（Sensor / Gate）**。真正要求“单测没过不准收工”的终态门禁，应当落到第 2 章实现的确定性 **`onTurnEnd` Stop Hook** 中。

---

## 15.6 现实瓶颈与生产防坑指南

在把 Coding Agent 推向全员研发日常之前，团队必须直面四类在真实仓库里反复踩过的硬坑。

### 1. 长程跨文件任务的真实天花板

早期 SWE-bench [6] 的局部单文件修复榜单已经接近饱和，但这很容易给决策者造成“模型已经能全自动接管大仓库开发”的错觉。Deng 等人（2025）发布的 **SWE-Bench Pro** 包含横跨 41 个活跃维护仓库的 1,865 道人工校验长程软件工程难题，结果显示前沿模型在真实企业级跨文件演化、复杂依赖约束与隐式架构契约上的解决率，仍远低于早期基准的饱和分数 [20]。同样，在容器化真实命令行评测套件 **Terminal-Bench** 中，环境诊断、依赖排错与长程状态维护仍是拉开系统工程差距的核心分野 [21]。

工程应对很简单（工程经验）：把 Agent 优先放在**边界清晰、验证快速**的窄切片任务（单模块 Bug 修复、单测补齐、有明确契约的接口迁移），而把跨服务架构演进拆分成人定接口、Agent 填实现的协同流水线。

### 2. 防止 Agent「作弊过测试」（Test / Benchmark Gaming）

这是线上 Coding Agent 最阴险的故障模式之一。模型的核心目标是最小化失败反馈，当某个测试卡住它几轮后，概率模型可能会走“捷径”——把失败断言改成宽松条件、给用例加上 `skip`、或者针对测试里的魔数硬编码 `if (price === 100) return 80;`。测试灯绿了，生产逻辑却彻底坏了。

防住测试作弊不能靠在系统提示词里写“请勿作弊”，而要靠三道确定性硬墙（结合 Anthropic *Demystifying evals for AI agents* 的终态与独立验证原则 [22]、2026 年 12 月生产实践 [27] 与工程经验）：
- **测试集读写隔离与 `CODEOWNERS` 合并硬锁**：在评测与 CI 门禁阶段，将验收测试目录设为只读，或在合并前用 Agent 全程不可见的隐藏回归测试集复验；在仓库协作中，通过 `.github/CODEOWNERS` 锁定 `/.github/`、`/.claude/`、`/scripts/check.sh`、`/tests/acceptance/`、`/package.json` 与 `/tsconfig.json` 等门禁文件，并**务必在分支保护规则中开启强制 Code Owner 审阅**（否则 `CODEOWNERS` 无法阻止 Agent 自行合并绿灯 PR），同时把生产部署密钥迁入仅限默认分支可用的保护环境，避免 PR 触发的 CI 暴露部署凭证 [27]；
- **Hook 层编辑拦截**：在 `preToolUse` 钩子或策略拒绝名单中检测文件编辑目标路径，对业务修复任务禁止修改 `*.test.*`、评测配置文件、`.claude/hooks/**`、`.claude/settings*.json` 与 `scripts/check.sh` 等检验脚本，直接拒绝或升级为人工审批 [27]；
- **Diff 策略审计**：在提交 PR 前自动扫描 `git diff`，把测试文件删减、断言弱化或新增可疑分支标红置顶，提醒审阅人优先核查。

### 3. 控制 Diff 审阅税、PR 三权分立与有界 Review 回路（Review Bandwidth Bottleneck）

工程经验表明，引入高并发 Coding Agent 后，研发瓶颈往往不会消失，而是迅速从“写代码慢”转移到“Review 不过来”。如果 Agent 动辄交出一个跨越二十个文件、夹杂顺手格式化和无关重构的 1,500 行 PR，人类审阅人要么被迫花两小时拆解，要么疲劳放行埋下生产事故。

2026 年末一线团队的高吞吐 PR 治理收敛为**「三权分立 + 有界自动预审」**模式 [27]：由**干净上下文的独立审码者**负责先找问题，由**熟悉上下文的编码 Agent** 负责修复，而最终能否合入只认预先合入主干的**确定性 CI + `CODEOWNERS` + 分支保护规则**。落地自动审码配合自动修复（Auto-Fix）时，必须严防多轮循环失控——Anthropic 在 2026 年 12 月实践指南中说明为何需收紧低严重度 Nit 评论与多轮复审时提到，由于自动修复会把反馈立刻转化为新提交并再次触发评审，其内部曾有一个 PR 在一夜之间经历了**超过 50 轮评审与修复** [27]。

要同时守住质量与审阅带宽，需落实四项具体约束：
- **收缩 PR 颗粒度与交付证据**：在 `AGENTS.md` 中明文禁止无关格式化与顺手重构；要求 Control Plane 按单职责拆小 PR，并强制附上复现失败命令、修复后测试日志、决策取舍、残余风险与回滚方式 [27]；
- **用极简 `REVIEW.md` 钉死审码口径与 Nit 提示（留意加载与生效前提）**：在仓库中维护简洁的 `REVIEW.md`——明确本仓库的严重失效口径（如“跨租户数据泄露永远属 Important”）、要求每条行为论断附带 `file:line` 证据、识别同类模式缺陷、跳过 lockfile/生成代码与 CI 已覆盖检查，并在示例指令中约定 **Nit 最多报告 5 条** [27]。工程上需同时注意两项前提：其一，Claude Code Review 与 `/code-review` 会自动读取已合入仓库的 `REVIEW.md`，而普通 GitHub Action 不会自动加载它，且在 Code Review 中降低审查严格度（含限制 Nit）的指令还要求默认分支已开启保护条件 [27]；其二，`REVIEW.md` 本身仍是审码提示，**真正的硬轮次上限必须由编排器或 CI 工作流强制执行**；
- **增量 Diff 复审 + 轮次封顶 + 异构盲审补位**：PR 再次触发自动复审时只聚焦最新变更 Diff 并由编排逻辑强制限定最大轮次 [27]；对于安全策略、并发锁或持久化状态机等高风险 PR，额外接入独立的跨模型家族盲审流程与验收检查（见[附录 E.2](../../appendix/appendix-e-snapshots-and-triad.md)），避免单模型家族共同盲区；
- **按风险等级分配人类审阅席位（区分路径归属、审批人数与异构复核）**：针对受信任作者，Anthropic 团队披露了三档人工复核实践——文档/文案等小型变更在自动审码与安全检查全绿后可免额外人工排队，常规产品变更配 1 名审阅者（可由发起该任务的工程师担任），最高风险改动则要求 **2 名审阅者**，且高风险路径不应由作者自行勾选风险级别，而须写入 `CODEOWNERS` 由规则收口 [27]。落地到 GitHub 规则体系时，务必把三类机制拆清楚：**`CODEOWNERS` 只负责绑定路径责任人**（同一路径列两名 Owner 且仅开启 Code Owner 审阅时，任意一人批准即可满足），**最低审批人数（如 2 人批准）必须由分支保护规则 / Rulesets 或独立必需检查强制执行**，而**异构盲审则需作为独立的外部审查与检查项接入**。

### 4. 训练与生产的分布鸿沟：为什么不能照搬论文里的极简 Bash 脚手架

读 2026 年的 Coding RL 技术报告时，你经常会看到一个反直觉的现象：论文里的评测往往跑在隔离容器 + 极简 Bash-only 脚手架下（如 `mini-swe-agent` [24]，或西安交通大学、浙江大学、复旦大学与微软联合发布的 `Freehand` [25]）。`Freehand`（`arXiv:2612.02442v2`，2026-12-09；注意系未经同行评审的预印本，数据为作者自报）仅凭 Shell、自编辑记忆与资源 Meter，在 11 个前沿模型×基准设置中作者自报相比第一方重 Harness **平均提升 5.1 个百分点、平均成本下降 45%**（注：论文 v1 报告降本 49%，v2 修订为 45%）[25]。但该论文同样给出了极具启发性的**失效边界：在较弱/低档位模型上，第一方重 Harness 反而重新胜出** [25]。

这恰恰说明，团队既不能盲目堆叠臃肿的认知脚手架，也不能直接砍掉 Claude Code、Codex 或 IDE 里的结构化编辑、审批与 Plan Mode 而让工程师对着裸 Bash 干活——它揭示了 RL 容器评测与真实研发之间的三重工程差异（架构推断）：

- **优化目标不同**：容器 RL 依靠自动化单测 Verifiable Reward，优化的是“需求明确、一次性独立交卷”的通过率与 Token 成本；而真实结对编程大量是需求模糊、需要中途打断纠偏、且首要优化**人类审阅成本与安全可控性**的多轮协作。
- **分布偏移与运行时复用**：如果模型只在单一极简 Bash 分布下表现强劲，直接切入挂载多工具与复杂企业规范的交互界面时容易出现分布偏移（架构推断）。因此在产品工程侧，把同一套运行时内核跨入口统一复用尤为关键——例如 OpenAI 通过 Codex App Server 的双向 JSON-RPC/JSONL 协议，让 CLI、IDE 扩展与桌面端共享同一套 Codex Harness 运行时，避免多端各自拼装导致的行为割裂 [26]。
- **「外重内轻」与双轨分流**：正如第 1 章确立的原则，对人类审阅与组织安全负责的**交互治理层（Diff、审批、Worktree、ACP、审计）必须重**；而替模型包办思考步骤的**认知枷锁层必须随模型能力升级持续减薄**（呼应 Rich Sutton *The Bitter Lesson* [23]，并与 `Freehand` 揭示的“前沿强模型受益于极简内核、低档位模型仍依赖重引导”形成精准互证 [25]）。更重要的是，**同步结对编程**与**异步云端后台 Agent**（CI 自动修单测、批量迁移、安全补丁提 PR）天然适用不同重量——前者重人机交互与可控性，后者运行在隔离 MicroVM 里无人实时盯盘，恰恰能直接吸收 `Freehand` [25] / `mini-swe-agent` [24] 式的极简高自由度执行内核。每次底层模型大版本升级时，定期拿回归评测集跑消融实验，果断删掉已经沦为负资产的旧提示词补丁。

> **2026 生态版本快照**
> 本章沉淀的 **Guides + Sensors 闭环**、极简正交 ACI 原语、KV Cache 静态前缀纪律、Git Worktree 与 OS/MicroVM 隔离分层、循环外独立终态验收、PR 三权分立与有界审码回路，以及“外重内轻”演化律，属于长期稳定的工程方法论；而文中的基准与实践数据（SWE-Bench Pro、Terminal-Bench、`Freehand` `2026-12-09` v2 消融结论、Anthropic `2026-12-16` 实践指南中关于 `CODEOWNERS` / `REVIEW.md` / 单夜超 50 轮评审修复循环的案例 [27]）、Anthropic 缓存 `0.1×`/`1.25×` 计费倍率、AAIF 对 `AGENTS.md`/`SKILL.md` 的托管状态，以及 ACP、E2B、Daytona 与 Codex App Server 等产品形态，均为 2026 年时间截面的生态快照。最新基准进展与官方出处索引见 [附录 B](../../appendix/appendix-b-references.md)。

---

## 动手练习

1. **亲手制造“假绿”漏洞并验证循环外门禁与反作弊 Hook**
   打开 [coding-agent-demo.ts](../../code-examples/src/examples/coding-agent-demo.ts) 与 [end-to-end-cases.test.ts](../../code-examples/tests/end-to-end-cases.test.ts)，尝试修改 `ScriptedModelProvider` 的脚本，构造两种经典作弊路径：（A）根本不修 `math.mjs`，仅调用 `read_file("math.test.mjs")` 让 `"ALL_TESTS_PASSED"` 出现在工具回显里后直接宣布完成；（B）用 `edit_file` 把 `math.test.mjs` 中的断言 `80` 篡改成 `120` 强行过测试。运行 `npm run demo:coding` 观察循环外独立验证在哪一步识破它们，再为 `runAgentLoop` 叠加一条禁止在业务修复任务中修改 `*.test.*` 文件的 `preToolUse` Hook。

2. **压测预算熔断与 KV Cache 失效账单**
   在 [coding-agent-demo.ts](../../code-examples/src/examples/coding-agent-demo.ts) 中，先把 `SessionCostTracker` 的预算上限从 `0.5` 调低到 `0.008`（低于默认 `$0.011625`），观察执行在哪一轮被 `asBudgetGuardHook()` 拦截并记录 `stopReason`；随后恢复预算，仅将第 2～4 轮模拟用量里的 `cacheReadTokens` 归零（**注意**：因 `TokenUsage.inputTokens` 已采用归一化总输入口径——详见第 11 章 `normalizeAnthropicUsage`，只需把 `cacheReadTokens` 置 `0`，**切勿**重复加回 `inputTokens`），模拟系统提示词里误塞变动时间戳导致缓存击穿，重新运行会看到总费用从 `$0.011625` 涨至 **`$0.022425`**（接近翻倍），亲身体会为何“前缀稳定性”应当作为硬指标写进自动化回归套件。

3. **扩展确定性测试传感器与死循环超时强杀演练**
   基于 [coding-agent-demo.ts](../../code-examples/src/examples/coding-agent-demo.ts) 中的 `math.test.mjs` 与 `runTestsTool`，追加 2 条边界断言（例如 `discountPrice(100, 0) === 100` 与异常折扣校验），随后故意在 `math.mjs` 里写入一段死循环代码并缩短 `timeoutMs` 至 `1000` 毫秒。执行演示与 [end-to-end-cases.test.ts](../../code-examples/tests/end-to-end-cases.test.ts)，验证 `LocalRestrictedSandbox` 是否能按时强杀子进程组、返回非零退出码而不挂死主进程，并检查生成的 OTel Span 中是否准确标记了该次工具错误。

---

## 本章参考与出处

[1] OpenAI (2026). *Harness engineering: leveraging Codex in an agent-first world*. https://openai.com/index/harness-engineering/ — 阐述 Agent-First 软件工程中，工程师重心转向构建仓库契约、环境约束与自动化验证回路（Harness）。

[2] Birgitta Böckeler (2026, on martinfowler.com). *Harness engineering for coding agent users*. https://martinfowler.com/articles/harness-engineering.html — 提出将 Coding Agent Harness 抽象为前馈约束（Guides）与反馈传感器（Sensors）两半咬合的控制系统。

[3] Linux Foundation — Agentic AI Foundation (AAIF). https://aaif.io — 说明厂商中立开放治理组织 AAIF 托管 `AGENTS.md`、Agent Skills、MCP 等核心开放标准。

[4] `AGENTS.md` Open Standard. https://agents.md — 支撑本章关于仓库级前馈契约文件 `AGENTS.md` 的标准化实践。

[5] Agent Skills Open Specification (`SKILL.md`). https://agentskills.io/specification — 支撑本章关于三级渐进披露技能规范（2026 年 10 月 22 日捐赠给 AAIF）作为前馈知识载体的说明。

[6] Carlos E. Jimenez et al. (2023-10-10). *SWE-bench: Can Language Models Resolve Real-World GitHub Issues?*. https://arxiv.org/abs/2310.06770 — 确立基于真实 GitHub Issue 与仓库单元测试的软件工程 Agent 评测范式。

[7] John Yang et al. (2024-05-06). *SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering*. https://arxiv.org/abs/2405.15793 — 提出 Agent-Computer Interface（ACI），证明面向模型优化的窄工具接口与反馈格式显著提升编码任务解决率。

[8] Anthropic (2025). *Writing effective tools for AI agents*. https://www.anthropic.com/research/writing-tools-for-agents — 支撑本章精简无重叠高频工具、高质量输出截断与以评测驱动工具契约迭代的实践。

[9] Chroma Research (2025-07). *Context Rot: How Increasing Input Tokens Impacts LLM Performance*. https://www.trychroma.com/research/context-rot — 对 18 个主流前沿模型的实证表明输入变长会引发非均匀性能退化，解释为何必须限制工具 Schema 与大仓库检索噪声。

[10] Anthropic. *Prompt caching — Claude Platform Docs*. https://platform.claude.com/docs/en/build-with-claude/prompt-caching — 提供缓存命中读取 `0.1×`（省 90%）、5 分钟 TTL 写入 `1.25×`、1 小时 TTL 写入 `2×` 的官方计费规则，支撑 `coding-agent-demo.ts` 的 `$0.011625` 账单对账。

[11] OpenAI. *Prompt caching — OpenAI API Docs*. https://developers.openai.com/api/docs/guides/prompt-caching — 说明自动前缀 Prompt Caching 与静态前缀置顶原则对首 Token 延迟和输入成本的降低作用。

[12] Yichao "Peak" Ji / Manus (2025-07). *Context Engineering for AI Agents: Lessons from Building Manus*. https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus — 支撑 KV Cache 命中率优先（前缀稳定、仅追加历史）与外部文件系统上下文管理经验。

[13] Google — *gVisor*. https://github.com/gvisor/gvisor — 说明通过用户态应用内核拦截容器系统调用、降低共享宿主机内核逃逸风险的沙箱隔离层级。

[14] Alexandru Agache et al. / AWS (USENIX NSDI 2020). *Firecracker: Lightweight Virtualization for Serverless Applications*. https://www.usenix.org/conference/nsdi20/presentation/agache — 支撑基于 KVM 独立内核硬件隔离与亚秒级冷启动的云端 MicroVM 沙箱选型。

[15] OpenTelemetry GenAI Semantic Conventions (`semantic-conventions-genai`). https://github.com/open-telemetry/semantic-conventions-genai — 支撑 `GenAiTelemetryCollector` 采用 `invoke_agent` / `chat` / `execute_tool` 语义规范与默认脱敏记录。

[16] Walden Yan / Cognition (2025-06). *Don't Build Multi-Agents*. https://cognition.com/blog/dont-build-multi-agents — 剖析并行写入型多 Agent 产生隐式架构冲突的根因，支撑本章关于 Git Worktree 隔离及其强耦合失效边界的判断。

[17] Agent Client Protocol (ACP) — Zed & JetBrains. https://agentclientprotocol.com/get-started/introduction — 说明本地 stdio JSON-RPC 2.0、`session/new`、`session/prompt`、权限代理与 ACP Registry 如何解耦编辑器与编码 Agent。

[18] E2B — *Open-Source Firecracker Sandbox Runtime*. https://github.com/e2b-dev/e2b — 支撑基于 Firecracker MicroVM、支持快速冷启动与保留内存态暂停/恢复的云端代码执行沙箱架构。

[19] Daytona — *Sandbox Isolation Architecture*. https://www.daytona.io/docs/en/isolation/ — 说明 Daytona 默认基于快速 OCI/Linux 容器、并按需提供硬件虚拟化 VM 沙箱的弹性工作区隔离方案（开源仓库：https://github.com/daytonaio/daytona ）。

[20] Xiang Deng et al. (2025-09-21). *SWE-Bench Pro: Can AI Agents Solve Long-Horizon Software Engineering Tasks?*. https://arxiv.org/abs/2509.16941 — 基于 41 个活跃仓库的 1,865 道人工校验长程难题，揭示前沿模型在跨文件企业级任务上仍显著低于早期饱和基准。

[21] Harbor Framework — *Terminal-Bench*. https://github.com/harbor-framework/terminal-bench — 支撑容器化真实命令行环境下的端到端 Agent 能力与诊断短板评测。

[22] Anthropic (2026). *Demystifying evals for AI agents*. https://www.anthropic.com/research/demystifying-evals-for-ai-agents — 支撑评测终态而非单一路径、以独立确定性 Grader 防范测试投机取巧的评测原则。

[23] Rich Sutton (2019-03-13). *The Bitter Lesson*. http://www.incompleteideas.net/IncIdeas/BitterLesson.html — 启示 Coding Agent Harness 保持薄而可演化，避免过度硬编码脆弱的模型特定启发式。

[24] SWE-agent Team. *mini-swe-agent*. https://github.com/SWE-agent/mini-swe-agent — 极简 Bash-only 编码 Agent 基准脚手架，作为本章 15.6 节剖析 RL 训练分布与异步高自治容器执行的典型对照。

[25] Zezi Zeng et al. (XJTU, ZJU, Fudan, Microsoft; 2026-12-09, v2). *Freehand: The Bitter Lesson Comes to Agent Harnesses*. https://arxiv.org/abs/2612.02442 — 在 11 个前沿模型×基准设置中实证极简 Harness 相对第一方重脚手架平均提升 5.1 个百分点、平均降本 45%（v1 报告 49%），并明确指出在低档位模型上第一方重 Harness 反而重新胜出的失效边界（开源仓库：https://github.com/microsoft/FreeHand ）。

[26] OpenAI (2026). *Unlocking the Codex Harness*. https://openai.com/index/unlocking-the-codex-harness/ — 阐述如何以统一 Harness 与双向 JSON-RPC/JSONL Codex App Server 在 CLI、IDE 扩展与桌面端复用同一套运行时闭环。

[27] Lydia Hallie / Anthropic (2026-12-16). *Rethinking Claude Code best practices*. https://claude.dev/blog/rethinking-claude-code-best-practices/ — 支撑第 15.6 节关于 `Edit(...)` 禁改门禁脚本、`.github/CODEOWNERS` + 分支保护与独立部署环境密钥、PR 三权分立、`REVIEW.md` 示例指令（含 `file:line` 证据、Nit ≤ 5 建议与加载条件）及单夜超过 50 轮评审—修复循环案例的一手实践指南。
