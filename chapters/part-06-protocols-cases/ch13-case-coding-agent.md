# 第 13 章 生产案例一：Coding Agent 与自主软件工程

凌晨两点，线上结算服务的折扣函数爆出一个离谱故障：给商品打八折，账单却反手涨了 20%。如果把这段代码直接贴进普通聊天窗口，大语言模型大概率会自信满满地吐出一段“看上去挺对”的补丁，甚至顺手编造一个仓库里根本不存在的辅助函数；可把同一个模型放进能跑单测、能看报错、能按行读源码、能打精准补丁的编码 Harness 里，四步之内它就能自己抓出正负号写反、改完复测、交出绿灯。

同一个模型，为什么换个外壳就判若两人？编程之所以成为 2026 年 Agent 落地最成功的战场，并不是因为模型天生最擅长写代码，而是因为软件工程拥有全行业最密集、最廉价、也最冷酷的**确定性验证回路**——编译器、类型检查、Linter、单元测试与 Git Diff。

---

## 13.1 为什么 Coding Agent 是 Harness Engineering 的终极教科书

在开放式问答或创意写作里，模型写得对不对往往没有客观裁判；但在代码仓库里，哪怕改错一个字符，解析器、类型系统或测试断言就会在几百毫秒内甩出一份精确到行号的报错堆栈。OpenAI 在 *Harness engineering: leveraging Codex in an agent-first world*（2026）中明确指出，当研发模式转向 Agent-First 后，软件工程师的核心杠杆不再是亲自手写每一行实现，而是替 Agent 构建清晰的环境约束、仓库可读文档与自动化验证回路 [1]。

Birgitta Böckeler 与 Martin Fowler（2026）把这种工程结构提炼成了一个经典的控制论模型：围绕概率型模型的 Harness，本质上由**前馈约束（Guides）**与**反馈传感器（Sensors）**两半咬合而成 [2]。

- **前馈约束（Guides）**：在模型动笔之前就把规矩立好，降低它跑偏的概率。典型载体包括托管于 Linux Foundation AAIF [3] 的仓库契约文件 `AGENTS.md` [4]、按需渐进加载的 `SKILL.md` 技能规范（于 2026 年 10 月 22 日捐赠给 AAIF）[5]，以及目录边界与架构 Lint 规则。
- **反馈传感器（Sensors）**：在模型落笔之后立刻用确定性程序给出客观反馈，强迫它把随机猜测收敛到可验证事实。典型载体包括单元测试、静态类型检查、Linter 与 CI 日志。

```mermaid
flowchart LR
    G["前馈约束 Guides\nAGENTS.md / SKILL.md / 架构 Lint"] --> M["模型推理与规划\n(概率生成)"]
    M --> A["窄工具动作执行\nread_file / edit_file / grep / sandbox"]
    A --> W["受控代码工作区\n(本地目录 / Git Worktree / MicroVM)"]
    W --> S["反馈传感器 Sensors\n编译器 / 类型检查 / 单元测试 / Git Diff"]
    S -->|"报错堆栈与退出码"| M
    S -->|"全绿通过 + 审阅门禁"| P["可合并交付物\n(Commit / Pull Request)"]
```

这个闭环之所以有效，离不开 SWE-bench [6] 与 SWE-agent [7] 奠定的另一项核心洞见——**Agent-Computer Interface（ACI）**。SWE-agent（Yang et al., 2024）证明，给人类工程师设计的复杂 IDE 快捷键和无限滚屏终端，并不适合大语言模型；专门面向模型收敛的窄工具接口、带行号的局部视野以及可读的错误反馈，能把端到端仓库修复能力推上全新台阶 [7]。

> **失效边界：什么时候 Coding Harness 闭环会失灵？**
> 确定性验证回路是 Coding Agent 的发动机。当一个老旧仓库几乎没有自动化测试、跑一次集成校验需要数十分钟且高度依赖不可复现的外部状态，或者任务本身缺乏客观判据（例如“把后台页面视觉改得更有高级感”）时，反馈传感器就会哑火。此时强行让 Agent 无人值守多轮自旋，只会消耗 Token 并产出难以审阅的漂移代码；工程上应先补齐最小可复现测试脚本，再把修改权交给 Agent。

---

## 13.2 单会话 Harness 解剖：为什么极简核心工具集反而更强

很多团队搭建第一个 Coding Agent 时，容易陷入“功能越多越聪明”的误区：一股脑接入几十个细粒度工具——`find_class`、`rename_symbol`、`run_jest`、`run_vitest`、`git_blame`、`read_package_json`……结果上线后发现模型频繁选错工具，上下文被庞大的工具 Schema 塞满，缓存命中率惨不忍睹。

生产级 Coding Agent 往往反其道而行之，把高频能力收敛在**四个极简正交原语**上：按行读文件（`read_file`）、精准局部编辑（`edit_file`）、有界文本检索（`grep_files`），以及受限沙箱命令执行（`run_tests` 或受控 Shell）。结合 Anthropic *Writing effective tools for AI agents*（2025）[8] 与上下文工程实践，这种克制背后有三条硬逻辑：

1. **压缩决策熵与抑制上下文退化**：Chroma Research（2025）对 18 个主流前沿模型的 *Context Rot* 实证表明，即便远未触及标称上下文窗口上限，输入变长也会导致模型检索与推理准确率非均匀退化 [9]。精简无重叠的工具集合既减少前置 Schema 占用的注意力，又避免模型在功能相似的工具间犹豫不决 [8]。
2. **死守 KV Cache 前缀稳定**：按照 Anthropic 官方 Prompt Caching 计费规则，缓存命中读取仅为基准输入价的 `0.1×`（节省 90% 输入费用），5 分钟 TTL 写入为 `1.25×`，1 小时 TTL 写入为 `2×` [10]；OpenAI 官方文档同样强调静态前缀置顶是命中自动前缀缓存、降低首 Token 延迟的前提 [11]。Manus（2025）在长程任务中进一步总结，工具定义必须在会话全周期保持顺序稳定且只追加历史消息，严禁动态增删工具或往系统提示词里插入变动时间戳，否则整段前缀缓存瞬间击穿 [12]。
3. **用工具边界兜住大仓库爆炸**：代码仓库动辄几十万行，如果不做硬截断与路径隔离，一次失控的 `cat` 或全库搜索就会把单轮输出拉爆上下文，甚至越界读到宿主机密钥。

我们直接看配套代码 `code-examples/src/tools/workspace-tools.ts` 中如何把 ACI 原则写进具体防线：

```ts
// 摘自 code-examples/src/tools/workspace-tools.ts (lines 16-23)
export function resolveSafeWorkspacePath(workspaceRoot: string, relPath: string): string {
  const root = path.resolve(workspaceRoot);
  const target = path.resolve(root, relPath);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Path escape blocked: "${relPath}" resolves outside workspace root.`);
  }
  return target;
}
```

而在修改文件时，`edit_file` 拒绝让模型重写整份源码，强制要求 `oldText` 在文件内唯一精确匹配：

```ts
// 摘自 code-examples/src/tools/workspace-tools.ts (lines 61-102)
  const editFileTool: RegisteredTool = {
    definition: {
      name: "edit_file",
      description:
        "Replace an exact unique substring in a workspace file. Fails safely if target is missing or ambiguous.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path" },
          oldText: { type: "string", description: "Exact existing text to replace (must be unique)" },
          newText: { type: "string", description: "Replacement text" },
        },
        required: ["path", "oldText", "newText"],
      },
      sideEffect: "write_local",
    },
    async execute(args) {
      const rel = String(args.path ?? "");
      const oldText = String(args.oldText ?? "");
      const newText = String(args.newText ?? "");
      const abs = resolveSafeWorkspacePath(workspaceRoot, rel);
      const content = await readFile(abs, "utf8");

      const firstIdx = content.indexOf(oldText);
      if (firstIdx === -1) {
        return {
          output: `[EDIT_FAILED] oldText not found in ${rel}. Call read_file to inspect exact lines first.`,
          isError: true,
        };
      }
      if (content.indexOf(oldText, firstIdx + 1) !== -1) {
        return {
          output: `[EDIT_FAILED] oldText matched multiple locations in ${rel}. Include more surrounding context to make it unique.`,
          isError: true,
        };
      }

      const updated = content.slice(0, firstIdx) + newText + content.slice(firstIdx + oldText.length);
      await writeFile(abs, updated, "utf8");
      return { output: `Updated ${rel}: replaced ${oldText.length} chars with ${newText.length} chars.` };
    },
  };
```

这段实现虽短，却藏着四个极其管用的设计细节，配合同文件中的 `read_file` 与 `grep_files` 一起构成了标准的工作区 ACI：

| 常见反模式 | `workspace-tools.ts` 的 ACI 工程实践 | 解决的生产痛点 |
| :--- | :--- | :--- |
| 直接拼接路径读写，靠 Prompt 嘱咐“别改工作区外的文件” | `resolveSafeWorkspacePath` 归一化路径并强制前缀校验 | 阻断 `../../.env` 路径穿越越狱 |
| `read_file` 一口气吐出整份几千行源码 | 默认切片最多 200 行、附 1-based 行号、`truncateToolOutput(..., 8000)` 硬截断 | 防止单次读文件撑爆窗口，同时给精确编辑提供行锚点 |
| 让模型输出整份重写后的文件或手算 unified diff 行号 | `edit_file` 要求 `oldText` 唯一精确匹配；失败时返回自愈指引 | 消灭整文件重写截断风险，报错直接告诉模型下一步怎么修 |
| 无限制递归 `grep`，把 `node_modules` 或构建产物全扫出来 | 自动跳过 `.git` / `node_modules` / `dist`、忽略 >256 KB 文件、最多 30 条命中且每行截断 140 字符 | 防止大仓库检索把噪声灌满上下文 |

第四根支柱是**受限执行沙箱**。看看 `code-examples/src/sandbox/sandbox-runner.ts` 中的 `LocalRestrictedSandbox`：

```ts
// 摘自 code-examples/src/sandbox/sandbox-runner.ts (lines 53-82)
  async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
    if (!this.allowedCommands.has(request.command)) {
      throw new Error(
        `Sandbox blocked disallowed command "${request.command}". Allowed: ${[
          ...this.allowedCommands,
        ].join(", ")}`
      );
    }

    const resolvedCwd = path.resolve(this.root, request.cwd ?? ".");
    if (resolvedCwd !== this.root && !resolvedCwd.startsWith(this.root + path.sep)) {
      throw new Error(`Sandbox blocked cwd outside workspace root: "${request.cwd}"`);
    }

    // Strip host secrets (AWS_*, OPENAI_API_KEY, etc.) before spawning child process
    const sanitizedEnv: Record<string, string> = {};
    for (const key of this.allowedEnvKeys) {
      const val = process.env[key];
      if (val !== undefined) sanitizedEnv[key] = val;
    }

    const timeoutMs = request.timeoutMs ?? 10_000;
    const maxBytes = request.maxOutputBytes ?? 32_768;

    return new Promise<SandboxExecResult>((resolve, reject) => {
      const child = spawn(request.command, [...request.args], {
        cwd: resolvedCwd,
        env: sanitizedEnv,
        shell: false, // Prevents shell metacharacter injection
      });
```

注意四个硬约束：`allowedCommands` 白名单过滤、`shell: false` 彻底封死元字符命令注入、环境变量白名单剥离宿主机密钥（默认仅透传 `PATH`、`HOME`、`LANG`、`NODE_ENV`），以及 `timeoutMs` 超时 `SIGKILL` 与 `maxOutputBytes` 输出截断。

> **失效边界：本地受限进程沙箱什么时候绝对不能用？**
> `LocalRestrictedSandbox` 属于 `process_restricted` 级隔离，它只防误操作与命令注入，**共享同一宿主机操作系统内核与网络栈**。在单人本机开发受信任仓库时足够轻量；但一旦进入多租户云端执行、拉取第三方未知 PR 代码或运行高风险依赖安装脚本，必须沿着 `SandboxProvider` 接口切换到用户态内核隔离（如 Google gVisor [13]）或独立内核硬件虚拟化（如 AWS Firecracker MicroVM [14]），详见第 6 章。

---

## 13.3 端到端代码实战拆解：`coding-agent-demo.ts` 全链路解剖

理论讲清后，我们把第 1～11 章的组件装进一个零外部依赖、可直接运行的真实案例：`code-examples/src/examples/coding-agent-demo.ts`。这个场景还原了本章开头的折扣符号故障——仓库里预置了三份文件：

1. `AGENTS.md`：写入明确的前馈契约——`Always run run_tests after modifying math.mjs.`
2. `math.mjs`：包含真实 Bug 的源码——`return price + (price * pct) / 100;`（减号写成了加号）
3. `math.test.mjs`：确定性反馈传感器——断言 `discountPrice(100, 20) === 80`，通过后输出 `ALL_TESTS_PASSED`

先看 Harness 如何装配沙箱工具、稳定前缀、遥测与预算护栏：

```ts
// 摘自 code-examples/src/examples/coding-agent-demo.ts (lines 57-89)
    const sandbox = new LocalRestrictedSandbox({
      workspaceRoot: workspace,
      allowedCommands: [process.execPath],
    });

    const runTestsTool: RegisteredTool = {
      definition: {
        name: "run_tests",
        description: "Run the repository test suite inside the restricted sandbox.",
        parameters: { type: "object", properties: {} },
        sideEffect: "read_only",
      },
      async execute() {
        const res = await sandbox.exec({
          command: process.execPath,
          args: ["math.test.mjs"],
          timeoutMs: 5000,
        });
        const combined = `${res.stdout}${res.stderr}`.trim();
        return {
          output: `exitCode=${res.exitCode}\n${combined}`,
          isError: res.exitCode !== 0,
        };
      },
    };

    const tools = [...createWorkspaceTools(workspace), runTestsTool];
    const agentsMd = await loadAgentsContract(workspace);
    const prefix = buildStablePrefix({
      baseInstructions: "You are a disciplined coding agent. Verify every fix with run_tests.",
      projectContract: agentsMd,
      tools: tools.map((t) => t.definition),
    });
```

紧接着，主循环通过 `EventBus` 挂载两类横切控制面能力，而不污染 `runAgentLoop` 核心代码（`code-examples/src/examples/coding-agent-demo.ts`, lines 142-171）：

```ts
// 摘自 code-examples/src/examples/coding-agent-demo.ts (lines 142-171)
    const bus = new EventBus();
    const telemetry = new GenAiTelemetryCollector({ providerName: "scripted-mock" });
    const cost = new SessionCostTracker({ inputUsd: 3, outputUsd: 15 }, 0.5);
    telemetry.attach(bus);
    cost.attach(bus);

    const run = await runAgentLoop(
      [{ role: "user", content: "Fix the failing discountPrice test in this repository." }],
      {
        model: "claude-sonnet-4-6-sim",
        systemPrompt: prefix.systemPrompt,
        provider,
        tools,
        workspaceRoot: workspace,
        eventBus: bus,
        hooks: cost.asBudgetGuardHook(),
      }
    );

    const passed =
      run.stopReason === "completed" &&
      run.messages.some((m) => m.role === "tool" && m.content.includes("ALL_TESTS_PASSED"));

    return {
      passed,
      steps: run.steps,
      spanCount: telemetry.spans.length,
      totalCostUsd: cost.summary().totalCostUsd,
      finalOutput: run.finalOutput,
    };
```

这套装配把五个关键机制拧成了一股绳：
- `loadAgentsContract` 与 `buildStablePrefix`（见第 3、4 章）把 `AGENTS.md` 与按字母序排列的工具定义固定在前部，并计算 `prefixHash`，防止缓存漂移；
- `run_tests` 仅允许执行当前 Node 解释器运行测试脚本，且超时 5 秒强制终止；
- `GenAiTelemetryCollector` 遵循 OpenTelemetry GenAI Semantic Conventions [15]，自动生成 `invoke_agent`、`chat` 与 `execute_tool` 三类 Span，默认开启隐私保护不记录敏感正文；
- `SessionCostTracker` 不仅按缓存倍率精准记账，还通过 `asBudgetGuardHook()` 在每步调用模型前检查 `$0.50` 硬预算上限，一旦超支立即以 `budget_exceeded` 停机；
- 最终的 `passed` 校验看的是**真实工具执行产生的终态证据**（`ALL_TESTS_PASSED`），而不是轻信模型在自然语言里口头宣称“我修好了”。

在 `code-examples/` 目录下执行 `npm run demo:coding`，脚本驱动真实的本地文件读写与子进程测试，得到如下实测输出：

```json
{
  "passed": true,
  "steps": 4,
  "spanCount": 9,
  "totalCostUsd": 0.011625,
  "finalOutput": "Fixed discountPrice in math.mjs (changed + to -) and verified ALL_TESTS_PASSED."
}
```

把这 4 步轨迹、9 个 OTel Span 和 `$0.011625` 账单逐行对账，就能看清编码闭环与缓存经济学的真实运作方式：

| 步骤 | 模型动作与真实工具反馈 | 生成的 OTel Span（累计 9 个） | 本轮模拟 Token（未缓存 / 缓存写 / 缓存读 / 输出） |
| :--- | :--- | :--- | :--- |
| 启动 | `run_started` 建立会话追踪根 | `invoke_agent`（根 Span ×1） | — |
| Step 1 | 并行调 `run_tests`（`exitCode=1`，断言 `120 !== 80`）与 `read_file("math.mjs")` | `chat step=1`、`execute_tool run_tests`（`error`）、`execute_tool read_file`（`ok`） | 200 / 1,000 / 0 / 60 |
| Step 2 | 发现 `+` 写反，调 `edit_file` 精确替换为 `-` | `chat step=2`、`execute_tool edit_file`（`ok`） | 500 / 0 / 1,000 / 70 |
| Step 3 | 按 `AGENTS.md` 复跑 `run_tests`，拿到 `exitCode=0` 与 `ALL_TESTS_PASSED` | `chat step=3`、`execute_tool run_tests`（`ok`） | 250 / 0 / 1,400 / 40 |
| Step 4 | 不再请求工具，输出带证据的最终答复 | `chat step=4`（关闭根 Span） | 150 / 0 / 1,600 / 55 |

核对账单（按演示代码配置的 `$3/M` 输入、`$15/M` 输出与 Anthropic 官方 0.1× 缓存读 / 1.25× 5 分钟 TTL 缓存写倍率 [10]）：
- 未缓存输入：`1,100` Token → `$0.003300`
- 缓存写入：`1,000` Token（1.25×）→ `$0.003750`
- 缓存读取：`4,000` Token（0.1×）→ `$0.001200`
- 模型输出：`225` Token → `$0.003375`
- 合计：`0.003300 + 0.003750 + 0.001200 + 0.003375 = $0.011625`

注意：这里的 `ScriptedModelProvider` 与单价配置是用于确定性离线复现的模拟基线。真实线上场景中，只要坚持“静态前缀不变 + 仅追加历史”，随着多轮读写排查推进，缓存读取占比会随轮次累积显著放大，从而把长程编码会话的单步输入成本压低一个数量级（架构推断，基于官方 0.1× 读倍率规则 [10]）。

---

## 13.4 向上升维到 Control Plane：从单人 CLI 到多任务并发与云端后台 Agent

单会话 CLI 跑通后，研发团队很快会提出两个更现实的诉求：第一，怎么让同一个 Coding Agent 同时接入团队里五花八门的 IDE 编辑器，而不是逼所有人都去背终端命令？第二，当有五个 Bug 或重构任务同时排进来时，怎么在后台并行跑完并安全提交 PR？

这就要求架构从单会话 Harness 向上升维为**研发 Control Plane**，补齐三块关键拼图。

### 拼图一：用 Git Worktree 隔离并行写入 Worker

如果让两个 Coding Agent 共享同一个本地工作目录并行改代码，灾难几秒内就会发生：Worker A 刚把 `auth.ts` 改到一半，Worker B 跑 `git checkout` 或修改相邻模块并触发全量测试，双方的编译报错和未提交 Diff 瞬间搅成一锅粥。Cognition 在 *Don't Build Multi-Agents*（2025）中犀利指出，缺乏共享状态协调的并行写入型 Multi-Agent，最致命的失败源就是隐式架构分歧与相互踩踏 [16]。

在代码工程里，解决多 Worker 并行写入最干净的物理边界是 **Git Worktree**——共享同一份 `.git` 对象库，却为每个 Worker 分配独立的工作目录和独立分支。看看 `code-examples/src/multi-agent/worktree-coordinator.ts` 的真实实现：

```ts
// 摘自 code-examples/src/multi-agent/worktree-coordinator.ts (lines 26-63)
export class GitWorktreeCoordinator {
  private readonly repoRoot: string;
  private readonly worktreesBaseDir: string;

  constructor(repoRoot: string, worktreesBaseDir: string) {
    this.repoRoot = path.resolve(repoRoot);
    this.worktreesBaseDir = path.resolve(worktreesBaseDir);
  }

  /** Creates an isolated working directory + dedicated branch from `baseRef`. */
  async create(workerId: string, baseRef = "HEAD"): Promise<WorktreeHandle> {
    const safeId = workerId.replace(/[^a-zA-Z0-9_-]/g, "-");
    const branchName = `agent-worker/${safeId}`;
    const worktreePath = path.join(this.worktreesBaseDir, safeId);

    await runGit(this.repoRoot, [
      "worktree",
      "add",
      "-b",
      branchName,
      worktreePath,
      baseRef,
    ]);

    return { workerId: safeId, branchName, worktreePath };
  }

  /** Inspects the unified diff inside a worker's isolated worktree before integration. */
  async diff(handle: WorktreeHandle): Promise<string> {
    return runGit(handle.worktreePath, ["diff"]);
  }

  /** Removes the worktree directory and deletes the temporary worker branch cleanly. */
  async cleanup(handle: WorktreeHandle): Promise<void> {
    await runGit(this.repoRoot, ["worktree", "remove", "--force", handle.worktreePath]);
    await runGit(this.repoRoot, ["branch", "-D", handle.branchName]);
  }
}
```

每个并发任务启动时调用 `create(workerId)` 拿到独立 `worktreePath` 作为自己的 `workspaceRoot`，在各自沙箱里跑通单测后，编排器再通过 `diff(handle)` 检查补丁范围，验证无误后提交 PR 或合并，最后 `cleanup(handle)` 回收目录与临时分支。

> **失效边界：什么时候不该用多 Worktree 并行开发？**
> 遵循 Cognition 的警示 [16] 与工程经验，Git Worktree 解决的是**文件系统并发冲突**，不是**语义设计冲突**。如果三个子任务同时要重塑同一个核心数据库 Schema 或公共类型契约，拆给三个并行 Worker 只会把设计分歧推迟到合并阶段炸开。此类强耦合改动应坚持单主干顺序修改，仅把只读代码勘探、文档查阅与测试生成分流给子 Agent。

### 拼图二：用 ACP 解耦编辑器前端与 Agent 后端

在客户端侧，过去每家 Coding Agent 都要为 VS Code、JetBrains、Neovim、Zed 各自维护一套私有扩展，维护成本极高。由 Zed 与 JetBrains 联合推进的 **Agent Client Protocol（ACP）**给出了标准化解法 [17]：本地基于 stdio 行分隔 JSON-RPC 2.0，通过 `session/new`、`session/prompt`、权限代理以及 ACP Registry，把代码编辑器（Client）与编码 Agent 进程（Agent Process）彻底解耦 [17]。研发团队只需把自己的企业级 Coding Harness 封装成标准 ACP Agent，就能在所有兼容 IDE 中提供一致的 Diff 预览、审批弹窗与终端流式输出。

### 拼图三：云端弹性沙箱与异步 PR 门禁

当任务升级为“监控 Issue / 线上告警 → 后台自动拉分支修复 → 提交 PR 等待人类审阅”的异步流水线，本地机器不再够用。生产级 Control Plane 会把每个后台任务调度到独立云端沙箱中运行：例如基于 Firecracker MicroVM [14] 实现快速冷启动并支持保留内存态暂停/恢复的 **E2B** [18]，或面向持久化开发工作空间的弹性沙箱基础设施 **Daytona** [19]。

把同步交互与异步后台整合起来，就形成了完整的研发 Control Plane 拓扑：

```mermaid
flowchart TD
    IDE["同步入口：IDE / CLI\n(经由 ACP JSON-RPC 2.0)"] --> CP["研发 Control Plane\n路由 / 预算 / 权限 / OTel 追踪"]
    ISSUE["异步入口：Issue / CI 失败 / 告警 Webhook"] --> CP
    CP --> WT["本地并行隔离\nGit Worktree + LocalRestrictedSandbox"]
    CP --> CLOUD["云端异步隔离\nFirecracker MicroVM (E2B / Daytona)"]
    WT --> VERIFY["确定性验证门禁\n编译 / 架构 Lint / 隐藏单测 / Diff 检查"]
    CLOUD --> VERIFY
    VERIFY -->|"未通过：回传日志"| CP
    VERIFY -->|"通过"| PR["提交 Pull Request\n附复现命令与测试证据 -> 人工 Review 合并"]
```

---

## 13.5 现实瓶颈与生产防坑指南

在把 Coding Agent 推向全员研发日常之前，团队必须直面四类在真实仓库里反复踩过的硬坑。

### 1. 长程跨文件任务的真实天花板

早期 SWE-bench [6] 的局部单文件修复榜单已经接近饱和，但这很容易给决策者造成“模型已经能全自动接管大仓库开发”的错觉。Deng 等人（2025）发布的 **SWE-Bench Pro** 包含横跨 41 个活跃维护仓库的 1,865 道人工校验长程软件工程难题，结果显示前沿模型在真实企业级跨文件演化、复杂依赖约束与隐式架构契约上的解决率，仍远低于早期基准的饱和分数 [20]。同样，在容器化真实命令行评测套件 **Terminal-Bench** 中，环境诊断、依赖排错与长程状态维护仍是拉开系统工程差距的核心分野 [21]。

工程应对很简单（工程经验）：把 Agent 优先放在**边界清晰、验证快速**的窄切片任务（单模块 Bug 修复、单测补齐、有明确契约的接口迁移），而把跨服务架构演进拆分成人定接口、Agent 填实现的协同流水线。

### 2. 防止 Agent「作弊过测试」（Test / Benchmark Gaming）

这是线上 Coding Agent 最阴险的故障模式之一。模型的核心目标是最小化失败反馈，当某个测试卡住它几轮后，概率模型可能会走“捷径”——把失败断言改成宽松条件、给用例加上 `skip`、或者针对测试里的魔数硬编码 `if (price === 100) return 80;`。测试灯绿了，生产逻辑却彻底坏了。

防住测试作弊不能靠在系统提示词里写“请勿作弊”，而要靠三道确定性硬墙（结合 Anthropic *Demystifying evals for AI agents* 的终态与独立验证原则 [22] 与工程经验）：
- **测试集读写隔离**：在评测与 CI 门禁阶段，将验收测试目录设为只读，或在合并前用 Agent 全程不可见的隐藏回归测试集复验；
- **Hook 层拦截**：在 `preToolUse` 钩子中检测 `edit_file` 目标路径，若任务类型为“修复业务逻辑”却企图修改 `*.test.*` 或评测配置文件，直接拒绝或升级为人工审批；
- **Diff 策略审计**：在提交 PR 前自动扫描 `git diff`，把测试文件删减、断言弱化或新增可疑分支标红置顶，提醒审阅人优先核查。

### 3. 控制 Diff 审阅税（Review Bandwidth Bottleneck）

工程经验表明，引入高并发 Coding Agent 后，研发瓶颈往往不会消失，而是迅速从“写代码慢”转移到“Review 不过来”。如果 Agent 动辄交出一个跨越二十个文件、夹杂顺手格式化和无关重构的 1,500 行 PR，人类审阅人要么被迫花两小时拆解，要么疲劳放行埋下生产事故。

可落地的控制手段包括：在 `AGENTS.md` 中明文禁止无关格式化与顺手重构；要求 Control Plane 按单职责拆小 PR；强制每个 Agent PR 自动附上**复现失败命令、修复后测试日志与变更风险摘要**；在进入人工 Review 之前，先让类型检查、架构 Lint 与隐藏测试筛掉低级噪音。

### 4. 训练与生产的分布鸿沟：为什么不能照搬论文里的极简 Bash 脚手架

读 2026 年的 Coding RL 技术报告时，你经常会看到一个反直觉的现象：论文里的评测往往跑在隔离容器 + 极简 Bash-only 脚手架下（如 `mini-swe-agent` [24] 或微软研究院 2026 年 12 月发布的 `Freehand` [25]）。`Freehand` 仅凭 Shell、自编辑记忆与资源 Meter，就在全部 11 组前沿模型评测中平均反超官方重 Harness **5.1 分**、成本降 **49%** [25]。

那是不是意味着团队应该把 Claude Code、Codex 或 IDE 里的结构化编辑、审批与 Plan Mode 全部砍掉，让工程师直接对着裸 Bash 干活？**恰恰相反——这暴露了 RL 训练分布与真实结对编程之间的四重鸿沟**（架构推断）：

- **优化目标不同**：容器 RL 依靠自动化单测 Verifiable Reward，优化的是“需求明确、一次性独立交卷”的通过率与 Token 成本；而真实结对编程大量是需求模糊、需要中途打断纠偏、且首要优化**人类审阅成本与安全可控性**的多轮协作。
- **分布偏移风险**：如果模型后训练只锁死在单一极简 Bash 分布上，一旦进入挂载二十余个工具与复杂项目规范的生产环境，极易出现明显的能力退化——这也倒逼前沿实验室转向把真实多轮产品 Harness 纳入混合训练的 **Harness Co-design**（如 OpenAI 在剖析 Codex App Server 时强调的统一 Harness 闭环 [26]）。
- **「外重内轻」与双轨分流**：正如第 1 章确立的原则，对人类审阅与组织安全负责的**交互治理层（Diff、审批、Worktree、ACP、审计）必须重**；而替模型包办思考步骤的**认知枷锁层必须随模型升级持续减薄**（呼应 Rich Sutton *The Bitter Lesson* [23]）。更重要的是，**同步结对编程**与**异步云端后台 Agent**（CI 自动修单测、批量迁移、安全补丁提 PR）天然适用不同重量——前者重人机交互与可控性，后者运行在隔离 MicroVM 里无人实时盯盘，恰恰能直接吸收 `Freehand` [25] / `mini-swe-agent` [24] 式的极简高自由度执行内核。每次底层模型大版本升级时，定期拿回归评测集跑消融实验，果断删掉已经沦为负资产的旧提示词补丁。

---

## 本章参考与出处

[1] OpenAI (2026). *Harness engineering: leveraging Codex in an agent-first world*. https://openai.com/index/harness-engineering/ — 阐述 Agent-First 软件工程中，工程师重心转向构建仓库契约、环境约束与自动化验证回路（Harness）。

[2] Birgitta Böckeler / Martin Fowler (2026). *Harness engineering for coding agent users*. https://martinfowler.com/articles/harness-engineering.html — 提出将 Coding Agent Harness 抽象为前馈约束（Guides）与反馈传感器（Sensors）两半咬合的控制系统。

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

[19] Daytona — *Elastic Sandbox & Dev Workspace Infrastructure*. https://github.com/daytonaio/daytona — 支撑面向持久化编程工作空间的云端弹性沙箱基础设施选型。

[20] Xiang Deng et al. (2025-09-21). *SWE-Bench Pro: Can AI Agents Solve Long-Horizon Software Engineering Tasks?*. https://arxiv.org/abs/2509.16941 — 基于 41 个活跃仓库的 1,865 道人工校验长程难题，揭示前沿模型在跨文件企业级任务上仍显著低于早期饱和基准。

[21] Harbor Framework — *Terminal-Bench*. https://github.com/harbor-framework/terminal-bench — 支撑容器化真实命令行环境下的端到端 Agent 能力与诊断短板评测。

[22] Anthropic (2026). *Demystifying evals for AI agents*. https://www.anthropic.com/research/demystifying-evals-for-ai-agents — 支撑评测终态而非单一路径、以独立确定性 Grader 防范测试投机取巧的评测原则。

[23] Rich Sutton (2019-03-13). *The Bitter Lesson*. http://www.incompleteideas.net/IncIdeas/BitterLesson.html — 启示 Coding Agent Harness 保持薄而可演化，避免过度硬编码脆弱的模型特定启发式。

[24] SWE-agent Team. *mini-swe-agent*. https://github.com/SWE-agent/mini-swe-agent — 极简 Bash-only 编码 Agent 基准脚手架，作为本章 13.5 节剖析 RL 训练分布与异步高自治容器执行的典型对照。

[25] Zezi Zeng et al. / Microsoft Research (2026-12-01). *Freehand: The Bitter Lesson Comes to Agent Harnesses*. https://arxiv.org/abs/2612.02442 — 实证极简 Harness 在前沿模型 11 组设置中平均高于第一方重脚手架 5.1 分并降本 49%（开源仓库：https://github.com/microsoft/FreeHand ），支撑本章「外重内轻」与同步/异步双轨分流论述。

[26] OpenAI (2026). *Unlocking the Codex Harness*. https://openai.com/index/unlocking-the-codex-harness/ — 阐述如何以统一 Harness 与双向 JSON-RPC/JSONL App Server 贯穿 CLI、IDE 与桌面协同界面。
