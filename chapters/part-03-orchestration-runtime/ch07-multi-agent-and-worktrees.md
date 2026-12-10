# 第 7 章 Multi-Agent、Subagent 与 Worktree 隔离

周五深夜，一支工程团队上线了一套“三人协作编码 Agent 战队”：前端 Agent、后端 Agent、测试 Agent 共享同一个 Git 仓库，并行开发订单导出功能。周六清晨打开仓库，构建全线飘红：后端 Agent 半路把接口字段从 `createdAt` 改成了 `created_at`，前端 Agent 根本不知道这次变更，照旧按驼峰写了渲染逻辑；测试 Agent 在后端 Agent 写到一半的 `routes.ts` 上直接覆盖提交，把刚修好的鉴权中间件冲得干干净净。一晚上烧掉三倍 Token，产出的代码连编译都过不了。

这不是个别提示词写差了的偶发事故，而是过去两年无数“九种 Multi-Agent 架构图”留下的通病：**让多个互相看不见推理过程的写手，共用同一张草稿纸。** 到 2026 年，经过真实生产流量大浪淘沙，活下来的多 Agent 工程其实只靠两根硬柱子——**上下文隔离的只读 Subagent**，以及 **Git Worktree 文件系统写隔离**。

---

## 7.1 经典之争的真相：Cognition 说“别建”，Anthropic 说“提升 90.2%”

2025 年年中，AI 工程界连续出现两篇立场针锋相对的重量级文章，让不少团队无所适从：

- **Cognition 泼冷水**：Walden Yan 在 2025 年 6 月发表 *Don't Build Multi-Agents*，直接拆穿了并行写代码 Multi-Agent 的两大死穴——**共享上下文断裂**与**隐式架构决策分歧** [1]。当两个子 Agent 各自拿着半截上下文并行改动同一套系统时，它们在命名、数据结构、边界假设上一定会暗中分叉；最后合并时，主 Agent 面对的是两份彼此矛盾的成品，根本无法靠一句“请解决冲突”修好。Cognition 的结论很干脆：只要动作间存在紧密的隐式假设依赖，就该坚持单线程主干决策 [1]。
- **Anthropic 报喜讯**：几乎同期，Anthropic 在 *How we built our multi-agent research system* 中披露了自研深度研究系统的实测数据，三个关键数字各自对应不同的基线，工程选型时切勿混为一谈 [2]：其一，以 Claude Opus 4 担任主编排（Orchestrator）、动态派发多个 Claude Sonnet 4 子 Agent（Workers）并行检索，在 Anthropic 内部研究评测中相比**单个 Claude Opus 4 基线**相对提升 **90.2%**；其二，在其针对 **BrowseComp** 基准的方差分析中，约 **80%** 的性能方差可由 Token 用量解释（因为多个独立窗口相当于把阅读与推理算力横向摊开）；其三，代价同样赤裸——该多 Agent 系统的 Token 消耗约为**普通聊天交互**的 **15×**（而非相比单个研究 Agent 的倍数）[2]。

两家顶级工程团队谁说错了？**谁都没错，它们讲的根本不是同一种任务。**

理解这场分歧，只需要把目光从“要不要用多个 Agent”移到**两个工程变量**上：**任务能否干净分片（Decomposability）**，以及**子任务间是否存在共享写入状态（Shared Mutable State）**。

| 评估维度 | 广度调研 / 只读探索（Anthropic 研究系统场景 [2]） | 强耦合代码修改 / 事务编排（Cognition 警告场景 [1]） |
|---|---|---|
| 任务分片特征 | 可按主题、数据源、代码目录天然切成互不重叠的独立子问题 | 模块间共享接口契约、类型定义与隐藏假设，一处改动牵连全局 |
| 写入状态冲突 | 无共享写状态，子任务只产出一页精炼摘要供主干汇总 | 多方同时改写同一仓库、同一数据库或同一架构蓝图，极易静默覆盖 |
| 为什么单 Agent 吃力 | 海量搜索结果塞爆单窗口，触发注意力稀释与 Context Rot [4][5] | 单 Agent 反而有全局连续轨迹优势，不会在自己和自己之间产生理解断层 |
| 经济账与容错 | 约 15× 普通聊天交互的 Token 消耗，换取高价值研究任务的显著质量跃升 [2] | 多倍 Token 开销叠加合并冲突返工，往往比单 Agent 更慢、更贵、更烂 |

Chroma Research 在 2025 年 7 月对 18 个前沿模型进行的 *Context Rot* 实证评测，恰好为左边这一栏提供了底层注脚：即便输入长度远未触及标称上下文上限，随着无关文本和中间噪音不断堆积，模型的检索与推理准确率也会呈非均匀退化 [5]。Anthropic 在上下文工程总结中也把 Subagent 架构明确定位为**“用干净上下文窗口隔离海量检索噪音”的注意力保护手段** [4]。

把这两条线索拧到一起，多 Agent 的架构分水岭就一目了然了：

```mermaid
flowchart LR
    Task["收到复杂任务"] --> Q1{"能否拆成独立<br/>无重叠子任务?"}
    Q1 -- "否 (强上下文依赖)" --> Single["单 Agent 主干循环<br/>+ 上下文压缩"]
    Q1 -- "是" --> Q2{"子任务需要<br/>修改共享状态吗?"}
    Q2 -- "否 (纯检索/分析)" --> ReadOnly["只读 Subagent 扇出<br/>隔离上下文, 只回传简报"]
    Q2 -- "是 (并发改代码)" --> Q3{"改动是否落在<br/>低耦合独立模块?"}
    Q3 -- "是" --> Worktree["Git Worktree 写隔离<br/>独立分支 → Diff 与测试 → 合入"]
    Q3 -- "否 (改同一核心契约)" --> Single
```

记住一条简单的**工程经验**：只要你还没想清楚“如果两个子 Agent 同时失败或意见相左，靠哪段确定性代码裁决”，就先别急着拆多 Agent。

---

## 7.2 2026 生产跑得稳的四种编排原语

市面上的 Agent 框架喜欢把编排画成九宫格甚至十二生肖：辩论模式、群体智能、层级议会、黑板架构……但在真实线上服务里，多数花哨拓扑既难调试、又难估算成本。结合 Anthropic *Building effective AI agents* [3] 与 OpenAI *A Practical Guide to Building Agents* [6] 的生产归纳，以及 2026 年编码与企业级 Agent 的一线实践，真正值得放进工具箱的编排原语只有四种。

### 原语一：上下文隔离的只读 Subagent

想象一支抢修队进老旧厂房排查故障。总工程师不需要自己钻进每一条电缆沟把五十箱图纸全背回办公室——他会派三名侦察兵分头去查配电室、泵房和控制柜，每人只带手电筒和笔记本，不许碰任何闸刀。哪怕侦察兵在现场翻了三十份报错日志、走了五次死胡同，回到指挥部时只递上一张写清故障位置与文件路径的简报。总工程师的桌面始终清爽，注意力全花在最终决策上 [4]。

这就是只读 Subagent 的本质：**把“高噪音、低风险的脏活”关进一次性上下文窗口，只让提炼后的结论跨过边界回流主干。**

更重要的是，**只读约束绝对不能靠提示词祈祷，必须在 Harness 代码层硬裁剪工具集，并补齐并发上限、故障隔离、治理透传与污点传播**。下面直接看本书配套工程 `code-examples/src/multi-agent/subagent-runner.ts`（第 11–139 行）的完整核心实现：

```ts
// 来源: code-examples/src/multi-agent/subagent-runner.ts (L11–L139)
import { runAgentLoop } from "../core/agent-loop.js";
import type { EventBus } from "../core/events.js";
import type { HarnessHooks } from "../core/hooks.js";
import type { ModelProvider, RegisteredTool } from "../core/types.js";
import { truncateToolOutput } from "../tools/registry.js";

export interface SubagentBrief {
  readonly role: string;
  readonly task: string;
  readonly maxSteps?: number;
}

export interface SubagentReport {
  readonly role: string;
  readonly stopReason: string;
  readonly summary: string;
  readonly steps: number;
  readonly totalTokens: number;
  readonly provenance: "tool_output" | "untrusted_external";
  readonly errorMessage?: string;
}

export interface SubagentDispatcherConfig {
  readonly model: string;
  readonly provider: ModelProvider;
  /** Only tools explicitly marked `sideEffect === "read_only"` are granted by default. */
  readonly tools: readonly RegisteredTool[];
  readonly workspaceRoot?: string;
  /** Caps simultaneous subagent executions (default 4). */
  readonly maxConcurrency?: number;
  /** Caps returned summary size per subagent so noisy reports never bloat parent context. */
  readonly maxSummaryChars?: number;
  /** Set true if parent context already ingested untrusted external inputs. */
  readonly parentTainted?: boolean;
  readonly hooks?: HarnessHooks;
  readonly eventBus?: EventBus;
  readonly signal?: AbortSignal;
}

export async function runReadOnlySubagents(
  briefs: readonly SubagentBrief[],
  config: SubagentDispatcherConfig
): Promise<SubagentReport[]> {
  const safeTools = config.tools.filter((t) => t.definition.sideEffect === "read_only");
  const maxConcurrency = Math.max(1, config.maxConcurrency ?? 4);
  const maxSummaryChars = config.maxSummaryChars ?? 4000;
  const results = new Array<SubagentReport>(briefs.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = nextIndex++;
      if (idx >= briefs.length) return;
      const brief = briefs[idx]!;

      if (config.signal?.aborted) {
        results[idx] = {
          role: brief.role,
          stopReason: "aborted",
          summary: "",
          steps: 0,
          totalTokens: 0,
          provenance: config.parentTainted ? "untrusted_external" : "tool_output",
          errorMessage: "Cancelled before subagent start",
        };
        continue;
      }

      const systemPrompt = [
        `You are a focused read-only subagent acting as: ${brief.role}.`,
        "Investigate strictly within your assigned task and return a concise, factual summary with file paths.",
        "Explicitly list any unverified assumptions under `not_verified`.",
        "Never attempt to modify files or execute external side effects.",
      ].join("\n");

      try {
        const result = await runAgentLoop(
          [
            {
              role: "user",
              content: brief.task,
              provenance: config.parentTainted ? "untrusted_external" : "trusted_user",
            },
          ],
          {
            model: config.model,
            systemPrompt,
            provider: config.provider,
            tools: safeTools,
            maxSteps: brief.maxSteps ?? 6,
            isRoot: false,
            workspaceRoot: config.workspaceRoot,
            hooks: config.hooks,
            eventBus: config.eventBus,
            signal: config.signal,
          }
        );

        const sawUntrusted =
          config.parentTainted ||
          result.messages.some((m) => m.provenance === "untrusted_external");

        results[idx] = {
          role: brief.role,
          stopReason: result.stopReason,
          summary: truncateToolOutput(result.finalOutput, maxSummaryChars),
          steps: result.steps,
          totalTokens: result.totalUsage.inputTokens + result.totalUsage.outputTokens,
          provenance: sawUntrusted ? "untrusted_external" : "tool_output",
          errorMessage: result.errorMessage,
        };
      } catch (err) {
        results[idx] = {
          role: brief.role,
          stopReason: "error",
          summary: "",
          steps: 0,
          totalTokens: 0,
          provenance: config.parentTainted ? "untrusted_external" : "tool_output",
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  const poolSize = Math.min(maxConcurrency, briefs.length);
  await Promise.all(Array.from({ length: poolSize }, () => worker()));
  return results;
}
```

这段实现里藏着六个决定线上成败的工程细节：

1. **物理级工具剥离与只读边界提醒**：第 54 行 `config.tools.filter((t) => t.definition.sideEffect === "read_only")` 在请求发给模型前就把一切本地写、外网写和不可逆工具彻底剔除。配套测试 `code-examples/tests/sandbox-multiagent-runtime.test.ts` 专门校验了一个标记为 `irreversible` 的 `delete_all` 工具——子 Agent 的模型请求里 `tools.length` 为 `0`，模型连这个工具的存在都无从得知。同时需要清醒认识：`read_only` 只是工具注册时声明的元数据，本身并不约束“能读哪些数据”，线上仍必须为只读工具显式限定允许访问的数据根（例如 `workspaceRoot` 路径白名单或租户只读视图），避免“只读”侦察兵顺手读出宿主私钥或跨租户敏感表。
2. **有界并发池（`maxConcurrency`，默认 4）**：第 55、60–137 行不再对任意长度的 `briefs` 直接无节制 `Promise.all`，而是通过固定并发工作池把同时在跑的子 Agent 数量限制在默认 4 个（严格兑现后文单轮 3–6 个的并发预算），防止突发扇出打爆模型 API 限流或本机文件句柄。
3. **父级治理信号全量透传**：第 101–105 行把父会话的 `signal`（`AbortSignal`）、`hooks`、`eventBus` 原样传入每个子循环，并显式标记 `isRoot: false`。这意味着用户点下“停止”时未启动或运行中的子 Agent 会同步中止，子 Agent 触发的每一次模型调用与工具执行依然受第 9 章策略门禁和第 11 章成本追踪管辖，不会沦为绕开监控的“法外飞地”。
4. **单任务错误隔离（Per-Brief Error Isolation）**：第 86–132 行的独立 `try/catch` 确保某个子任务因上游超时或模型错误抛出异常时，仅在对应槽位产出 `stopReason: "error"` 与 `errorMessage`，绝不会让整个 `Promise.all` 整体 reject 而白白丢弃其余健康兄弟的调查报告（`sandbox-multiagent-runtime.test.ts` 已对一成功一失败的兄弟组合做过显式断言）。
5. **全新窗口、步数封顶与回传截断**：每个 Subagent 用单条初始消息启动独立 `runAgentLoop`，默认 `maxSteps ?? 6` 封顶，并在第 116 行用 `truncateToolOutput(result.finalOutput, maxSummaryChars)`（默认 4000 字符）强制截断回传摘要，防止话痨型子 Agent 把原始日志倾倒回父窗口；同时第 82 行系统提示词直接要求显式列出 `not_verified` 未验证项。
6. **污点溯源传播（`parentTainted`）与高低模型混搭**：如果父会话已经接触过不可信外部输入（`parentTainted: true`），第 92 行绝不把主 Agent 生成的任务书盲目标记为 `trusted_user`，而是继承 `untrusted_external`；并且只要父级已受污染或子 Agent 自身读取了 `untrusted_external` 数据，第 109–119 行也会让返回的 `SubagentReport.provenance` 继续携带 `untrusted_external`，堵住“借子 Agent 洗白提示注入污点”的旁路（详见第 9 章）。此外 `SubagentDispatcherConfig` 独立接收 `model` 参数，参考 Anthropic 研究系统的实践（强推理模型做主编排、性价比更高的模型做平行子检索 [2]），可以把大批量只读侦察下放给更轻快便宜的模型（架构推断）。

**什么时候不该用只读 Subagent**：目标路径已经明确、只需读 1 到 2 个文件就能回答的问题，硬拉起子 Agent 只会白白多付一遍完整 System Prompt 与网络往返延迟（工程经验）；或者子问题彼此强依赖前一步结论时，并行扇出反而会重复做无用功。

写好只读 Subagent 还有一条极易被忽略的**工程经验**：**派发任务时的 `SubagentBrief` 必须写清四项边界，否则多个只读侦察兵依然会把 Token 烧在互相踩脚上**：

1. **负责范围（Scope）**：明确划定目录、服务名或问题维度（例如“只排查 `src/auth/` 下的 Token 校验逻辑”），避免三个子 Agent 各自把整个仓库搜一遍。
2. **明确排除项（Non-Goals）**：声明哪些模块交给了兄弟子 Agent，防止越界重复阅读。
3. **返回格式与篇幅上限**：约束子 Agent 用结构化要点输出结论并控制字数，避免它把原始日志原封不动贴回 `summary`，把刚刚省下来的父窗口重新撑爆。
4. **可验证证据锚点**：要求每条结论必须附带确切的文件路径、符号名或查询条件，让主 Agent 在做最终写入决策前可以按需精准复核，而不必盲信摘要。

---

### 原语二：Git Worktree 并行写隔离

只读侦察解决不了所有问题。当编码 Agent 需要同时重构三个独立微服务的日志库、为五个互不重叠的模块补齐单元测试，或者对同一道棘手 Bug 生成两套候选补丁择优录取时，并行写入就成了刚需。

此时千万别让多个 Worker 挤在同一个工作目录里“凭自觉不碰对方的文件”。只要共享工作区，一个 Worker 刚执行完 `npm test` 生成的临时产物，或者一次越界 `sed` 替换，就足以把另一个 Worker 的现场毁于一旦。

2026 年编码 Agent 阵营形成共识的解法朴素得令人拍案叫绝——**`git worktree`**。与其把整个代码仓库连同 `.git` 历史对象库完整克隆五份，不如利用 Git 原生支持的多工作树机制：所有 Worker 共享底层同一份 `.git` 对象库（省去了对象存储的重复复制），各自拥有**独立的工作目录与独立临时分支**；不过每个 worktree 仍需完整检出一份工作树文件，因此创建耗时与工作区磁盘开销会随仓库工作树文件数量增长（中小型仓库通常在亚秒到数秒级，超大型仓库则需配合稀疏检出控制成本）。每个 Worker 在自己的隔间里放心改代码、跑测试；全部完工后，主协调器逐一审查相对于基线提交的完整变更并在沙箱里验证，只有干净通过的分支才合入主干，失败的分支在归档 Diff 后整间销毁，主工作区一尘不染。

> **安全边界警告**：**Git Worktree 只用于隔离并行编辑的工作目录，绝不是安全边界（Security Boundary）！** 同一仓库派生的所有 worktree 都共享父仓库的 `.git` 目录（包含 `hooks/`、`config`、`refs/` 与对象库）。如果某个写 Worker 遭到提示注入或执行了恶意构建脚本，它完全可以通过共享 `.git` 植入恶意 Git Hook（污染后续宿主执行的所有 `git` 命令）或直接改写主仓库 `refs/`。只要写 Worker 会执行不可信代码、安装第三方依赖或运行外部测试，就**必须在第 6 章的沙箱（容器 / MicroVM）内运行并隔离或保护共享 `.git` 目录，或者直接使用完全独立的仓库克隆（isolated clone）**。

下面看 `code-examples/src/multi-agent/worktree-coordinator.ts`（第 10–107 行）的真实可执行实现（已在 `code-examples/tests/sandbox-multiagent-runtime.test.ts` 中对真实 `git` 仓库完成创建、提交、新建未追踪文件、Diff 与清理全链路测试）：

```ts
// 来源: code-examples/src/multi-agent/worktree-coordinator.ts (L10–L107)
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

export interface WorktreeHandle {
  readonly workerId: string;
  readonly branchName: string;
  readonly worktreePath: string;
  /** Exact base commit SHA captured when the worktree was created. */
  readonly baseSha: string;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    maxBuffer: GIT_MAX_BUFFER,
  });
  return stdout;
}

function makeUniqueSlug(workerId: string): string {
  const trimmed = workerId.trim();
  if (!trimmed) throw new Error("workerId must be non-empty");
  const slug = trimmed.replace(/[^a-zA-Z0-9_-]/g, "-");
  if (slug === trimmed) return slug;
  const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
  return `${slug}-${hash}`;
}

export class GitWorktreeCoordinator {
  private readonly repoRoot: string;
  private readonly worktreesBaseDir: string;

  constructor(repoRoot: string, worktreesBaseDir: string) {
    this.repoRoot = path.resolve(repoRoot);
    this.worktreesBaseDir = path.resolve(worktreesBaseDir);
  }

  /** Creates an isolated working directory + dedicated branch from exact `baseRef` SHA. */
  async create(workerId: string, baseRef = "HEAD"): Promise<WorktreeHandle> {
    const safeId = makeUniqueSlug(workerId);
    const branchName = `agent-worker/${safeId}`;
    const worktreePath = path.join(this.worktreesBaseDir, safeId);
    const baseSha = (await runGit(this.repoRoot, ["rev-parse", "--verify", baseRef])).trim();

    await runGit(this.repoRoot, [
      "worktree",
      "add",
      "-b",
      branchName,
      worktreePath,
      baseSha,
    ]);

    return { workerId: safeId, branchName, worktreePath, baseSha };
  }

  /**
   * Returns the complete candidate diff relative to `handle.baseSha`, capturing
   * committed, staged, AND unstaged changes (plus listing any untracked files so
   * newly created tests or modules are never silently missed).
   */
  async diff(handle: WorktreeHandle): Promise<string> {
    const trackedDiff = await runGit(handle.worktreePath, ["diff", handle.baseSha]);
    const untrackedRaw = (
      await runGit(handle.worktreePath, ["ls-files", "--others", "--exclude-standard"])
    ).trim();
    if (!untrackedRaw) return trackedDiff;
    const untrackedHeader = untrackedRaw
      .split(/\r?\n/)
      .map((f) => `+++ untracked: ${f}`)
      .join("\n");
    return `${trackedDiff}${trackedDiff && !trackedDiff.endsWith("\n") ? "\n" : ""}${untrackedHeader}\n`;
  }

  /**
   * Removes the worktree directory and deletes the temporary worker branch cleanly.
   * Each step runs independently so partial prior cleanup does not orphan the branch.
   */
  async cleanup(handle: WorktreeHandle): Promise<void> {
    let removeErr: unknown;
    try {
      await runGit(this.repoRoot, ["worktree", "remove", "--force", handle.worktreePath]);
    } catch (err) {
      removeErr = err;
    }
    try {
      await runGit(this.repoRoot, ["branch", "-D", handle.branchName]);
    } catch (branchErr) {
      if (removeErr) throw removeErr;
      throw branchErr;
    }
  }
}
```

把这段协调器接入多写手流水线，完整的隔离—验证—合入（含失败与冲突回退分支）时序如下：

```mermaid
sequenceDiagram
    participant Orch as Orchestrator 主控
    participant Coord as GitWorktreeCoordinator
    participant WA as Write Worker A
    participant WB as Write Worker B
    participant Sbx as Sandbox Verifier

    Orch->>Coord: create worker-a and worker-b from baseSha
    par 并行隔离开发
        Orch->>WA: 在 worktrees/worker-a 修改模块 A
        WA-->>Orch: 提交完成报告
    and
        Orch->>WB: 在 worktrees/worker-b 修改模块 B
        WB-->>Orch: 提交完成报告
    end
    Orch->>Coord: diff handleA and diff handleB against baseSha
    Orch->>Sbx: 分别在独立沙箱运行类型检查与单测
    alt 任一候选验证失败
        Sbx-->>Orch: 返回非零退出码与错误日志
        Orch->>Orch: 归档失败候选 Diff 供重试或人工排查
    else 全部候选验证通过
        Sbx-->>Orch: 全部通过 退出码 0
        Orch->>Orch: 顺序合入主干分支
        alt 合入出现冲突
            Orch->>Orch: 中止合并并保持主干洁净<br/>回退为单线程主干重做或人工裁决
        else 合入无冲突
            Orch->>Sbx: 在主干复跑全量集成测试
            alt 集成测试失败
                Sbx-->>Orch: 检测到跨模块语义回归
                Orch->>Orch: 回滚合并提交并归档失败报告
            else 集成测试通过
                Sbx-->>Orch: 集成验证通过 发布候选变更
            end
        end
    end
    Orch->>Coord: cleanup handleA and handleB
```

落地 Worktree 隔离时还有五条容易踩坑的**工程经验**：

- **精确锁定 `baseSha` 并审查全量变更面**：`create()` 在创建瞬间就用 `git rev-parse --verify` 记下确切的 `baseSha`（第 57 行）；`diff(handle)` 随后执行 `git diff <baseSha>` 同时覆盖 Worker 已提交、已暂存与未暂存改动，再通过 `git ls-files --others --exclude-standard` 揪出未追踪新建文件（例如新补的单元测试，第 76–87 行），绝不因 Worker 自行 `git commit` 或漏 `git add` 而产生审查盲区。底层 `runGit` 还把 `maxBuffer` 调大到 **16MB** 且不调用 `.trim()`，防止大补丁触发缓冲区溢出或破坏补丁尾部换行符。
- **用 `execFile` 与无碰撞 Slug 杜绝注入与覆写**：上述代码用 `execFile("git", [...args])` 传参数组避免 shell 注入；第 34–41 行的 `makeUniqueSlug` 在发生字符替换时自动拼接 8 位 SHA-256 短哈希后缀，防止 `"a b"` 与 `"a-b"` 两个 Worker 撞成同一个目录和分支。
- **依赖目录不要盲目重装**：Node/Python 项目的 `node_modules` 或虚拟环境如果每个 worktree 全量重装，磁盘与冷启动时间会瞬间爆炸；生产环境通常结合包管理器全局硬链接缓存（如 pnpm store / uv cache）或把第 6 章的轻量容器/MicroVM 镜像直接挂载到对应 `worktreePath`。
- **独立容错清理、先归档后 `--force`、再配孤儿对账**：第 93–106 行的 `cleanup(handle)` 把 `worktree remove --force` 与 `branch -D` 拆成两个独立 `try/catch`，避免前一步失败就把临时分支遗留成孤儿。不过要认清两个线上故障边界：第一，调用 `--force` 销毁失败候选前，生产编排器应先归档该候选的 `diff` 与测试日志，否则排障现场一去不复返；第二，`finally` 块无法扛住进程被 `SIGKILL` / OOMKill 强杀，而 `git worktree prune` 只会清理“工作目录已被删除”的孤立元数据，因此线上必须配合定期孤儿 worktree 对账任务（按租约/TTL 扫描并回收残留目录与过期 `agent-worker/*` 分支）。
- **切勿把 Worktree 当成权限沙箱**：再次呼应上文警告——任何涉及执行模型生成代码或不可信测试脚本的 Worker，必须叠加第 6 章沙箱隔离并防止其篡改共享 `.git` 元数据。

**什么时候不该用 Git Worktree 并行写**：当两个子任务注定要修改同一个共享核心接口、同一张数据库迁移表或全局状态定义时，Worktree 只是把“写入时的文件互相覆盖”推迟到了“合入时的语义冲突”。Git 能帮你做行级三方合并，但管不了两段逻辑在业务语义上互相打架——这类强耦合改动，老老实实回归 Cognition 强调的单线程主干 [1]。

---

### 原语三：Orchestrator-Worker 与 Handoff 路由

除了编码场景，业务型 Agent 往往面对跨领域编排。OpenAI 的实战指南 [6] 与 Anthropic 的模式梳理 [3] 把多 Agent 控制权拓扑收敛为两类清晰结构：

1. **Orchestrator-Worker（中心调度）**：主编排 Agent 始终握紧方向盘，根据输入动态拆解子任务、把具体片段分发给专业 Worker，收回全部结果后再由自己统一综合并答复用户 [2][3][6]。它非常适合深度分析、竞品调研、跨库故障定位——用户只需要面对一个口吻一致的主脑，所有子调用对用户透明。
2. **Handoff（去中心化交棒路由）**：前置分诊 Agent 不自己干重活，也不强行汇总，而是识别意图后把会话控制权一次性交棒（Handoff）给对应的专业 Agent（如“账单退款专员”“物流理赔专员”“技术支持专员”），由后者直接接管后续对话 [6][9]。Handoff 默认会传递当前对话历史，同时主流实现通常支持可配置的输入过滤器（input filters）按需裁剪或脱敏透传给专员的历史消息；OpenAI Agents SDK 直接把 `handoff` 做成了一等原语 [9]。

这里顺便划清一条极易混淆的架构红线：**进程内多 Agent 编排 vs 跨系统 A2A 协议**。同一应用、同一代码库内部的 Subagent 派发与 Handoff，本质上是函数调用与状态传递，延迟以毫秒计，切忌为了赶时髦把每个子 Agent 拆成独立微服务走 HTTP 互调。只有当你对接的是**跨组织、跨团队、不同语言栈的黑盒异构 Agent**（需要通过 Agent Card 声明能力、跨越信任边界委派任务与交换产物）时，才应该引入 Linux Foundation 托管的 **Agent2Agent（A2A）协议** [15]（第 12 章将深入拆解协议细节）。

**什么时候不该用 Handoff**：用户问题经常跨越两个领域边界（例如“帮我查物流顺便修改开票抬头”）时，纯 Handoff 容易在两个专员之间来回踢皮球、丢失上下文。此时与其拆成一堆微服务式专员，不如用一个主 Agent 配上第 4 章的延迟工具搜索（Tool Search）和 `SKILL.md` 渐进技能包，边界更清爽、成本也更低（架构推断）。

---

### 原语四：Generator-Verifier（独立验证器回路）

人类写代码和写合同都不会写完直接发出去，总会自己或请同事复核一遍。Anthropic 把这种结构称为 Evaluator-Optimizer [3]，在生产工程里更直白的叫法是 **Generator-Verifier（生成—验证回路）**：由生成者产出一版方案或代码补丁，再由完全独立的验证者对照明确约束给出通过与否和结构化修改意见。

用好这一原语有两条铁律：

- **确定性验证器永远优先于 LLM 裁判**（架构推断）：能用编译器、TypeScript 类型检查、单元测试、SQL EXPLAIN、JSON Schema 校验拦截的问题，绝不要花钱请第二个大模型来“看一看感觉对不对”。第 10 章的评测体系会反复印证这一点。
- **独立上下文 + 硬性迭代上限**：只有在安全审计、风格合规、复杂业务规则核对等无法纯靠规则覆盖的维度，才引入 LLM Verifier。Verifier 必须使用**全新上下文窗口**（看不到 Generator 写代码时的自我合理化心理独白），同时在代码里写死最大往返次数（通常 2 到 3 轮，工程经验）；超过上限仍未通过，直接降级交给人审，绝不允许两个模型互相挑刺把账单烧穿。

**什么时候不该用 Generator-Verifier**：验收标准本身模糊主观（比如“文案不够有网感”），此时 Verifier 每次打分都在随机漂移，来回改三轮不仅不会收敛，反而会把原本通顺的初稿改得支离破碎。

---

### 概念纠偏与治理纪律：别把五种模式混为一谈

工程团队在画架构图时，最常把 **Subagent、Handoff、Agent Team、Skill、Router** 五个概念混着叫，导致该用轻量工具的地方硬拆了一堆 Agent。下表给出清晰的分界尺（架构推断）：

| 模式 | 核心用途 | 控制权归属 | 上下文关系 | 是否直接与用户对话 |
|---|---|---|---|---|
| **Subagent** | 主 Agent 委派局部任务并汇总回收 | 主 Agent | 子上下文严格隔离 | 否（只向主 Agent 汇报） |
| **Handoff** | 领域专员接管整段后续会话 | 被交棒的专员 Agent | 默认传递对话历史（可按实现配置输入过滤器裁剪） | 是 |
| **Agent Team / Swarm** | 多 Agent 在共享任务板或消息流中协作/辩论 | 协调者 + 成员协同 | 各自独立上下文 | 视交互模式而定 |
| **Skill（`SKILL.md`）** | 单 Agent 按需加载领域规范与流程 | 单 Agent | 按需注入主上下文 | 是（仍在单 Agent 内） |
| **Router** | 分类意图后分发给单一或并行下游 | 确定性路由 / 工作流 | 按路由裁剪透传 | 通常由上游统一合成 |

真正落地 Subagent 时，再补上四条血泪换来的治理纪律（工程经验）：

1. **窄职责命名与 Read-Heavy 优先**：给 Subagent 取名用 `code_mapper`、`security_reviewer`、`test_triager` 这类窄而硬的岗位名，彻底戒掉 `smart_engineer` 或 `general_helper`；遵循「多路只读探索收集证据 → 主 Agent 汇总定方案 → 少数隔离 Worker 在明确文件边界内修改 → 独立验证」的节奏。
2. **显式 Ownership 与禁改清单**：一旦并行派发写 Worker，除了 Git Worktree 物理隔离外，任务书还必须写清每个 Worker 的文件归属与**公共禁改清单**（例如 `package.json`、共享类型 `types.ts`、数据库迁移脚本只能由主协调者统一改，避免合并时语义撞车）。
3. **严控 Fan-out 与递归深度**：默认把 Subagent 最大嵌套深度限制在 **1 层**（禁止子 Agent 无限递归再派生子 Agent），单轮并发上限控制在 **3–6 个**；超过这个规模请改用批处理作业或显式 Workflow。
4. **结果验证原则（绝不盲信 Subagent 总结）**：Subagent 的最终汇报本质上是“它宣称自己做了什么”，不等于“客观世界真的变了”。主 Agent 在向用户交付前必须做轻量核验——改了文件就看 `git diff`，查了外部文档就抽检来源，绝不做无脑传话筒；同时要求汇报中显式列出未验证项（`not_verified`），防止主 Agent 把猜测当定论。

---

## 7.3 2026 年底主流框架与 SDK 诚实对比与选型

选编排架构时，最常被问到的问题往往不是“用哪种原语”，而是“到底该上哪个框架”。

先记住两条逆耳忠告。第一条来自 Anthropic *Building effective AI agents*：很多时候几百行透明代码直接调模型 API，远比引入重型抽象层更容易排查线上诡异行为 [3]。第二条借 Rich Sutton 经典的 *The Bitter Lesson*（通用算力与学习方法长期胜过人工硬编码领域启发式 [7]）引申（架构推断）：随着模型基础能力每隔几个月就跨上一级台阶，把大量临时提示词胶水和脆弱的硬编码编排锁死在厚重框架里，长期看极易沦为技术债。

到 2026 年底，生态已经从早期的“百团大战”收敛为定位分明的几大主力。下表按真实工程维度做一次不掺水分的横向对比：

| 方案 / 项目 | 核心定位与特色原语 | 主力语言栈 | 状态机控制粒度 | 供应商锁定度 | 最适合的场景 | 什么时候别选它 |
|---|---|---|---|---|---|---|
| **自建薄 Harness**（如本书 `code-examples/`） | 透明主循环、Hook、事件流与自定义压缩 | 任意 | **最高**（每一行可控） | 极低 | 核心产品差异化就在上下文、缓存、安全与成本极致优化 | 团队缺工程人力，只想两天跑通标准客服或内部小工具 |
| **Claude Agent SDK** [8] | 复用 Claude Code 同源执行 Harness、Hook 与 MCP 能力 | TypeScript（及多语言封装） | 中（偏托管循环） | 高（Claude 生态） | 快速构建编码/仓库操作/文件处理类高自主 Agent | 必须多模型混用或频繁热切换非 Claude 底座 |
| **OpenAI Agents SDK** [9][16] | 轻量级 Agent 循环、原生 Handoff 路由（含可配置输入过滤）、Guardrails 护栏及基于 `RunState` 序列化的审批中断恢复 | JS/TS & Python | 中（轻量显式） | 中高（偏 OpenAI 接口约定） | 清晰的多专员 Handoff 分流、需序列化恢复的人工审批、轻量工具调用与内置追踪 | 需要复杂有向图回环或分布式持久作业自动拉起调度 |
| **LangGraph** [10] | 显式有向状态图、Checkpointer 持久化与 `interrupt()` 人工中断 | Python & JS/TS | **高**（节点/边级可控） | 低（模型无关） | 复杂多分支审批流、需要细粒度状态快照与回放的业务 Agent | 简单单循环任务（画图定义节点和 Reducer 反成样板负担） |
| **Mastra** [11] | TypeScript 原生 Agent、工作流挂起恢复与内置可观测 | TypeScript | 中高 | 低（多模型支持） | Next.js / Node 全栈团队一站式落地生产型 TS Agent | Python 为主的算法与数据科学团队 |
| **Vercel AI SDK** [12] | 统一多模型调用、结构化输出与前后端流式渲染 | TypeScript | 高（底层原语，不强塞编排） | 低 | 当作薄 Harness 的底层模型与流式传输底座 | 期望开箱自带完整多 Agent 编排、记忆和持久调度 |
| **Google ADK** [13] | 代码优先多 Agent 套件，原生贴合 A2A 互操作生态 | Python（及多语言延伸） | 中高 | 中（偏向 Gemini 与 GCP 集成，支持多模型） | 需要深度接入 A2A 跨系统 Agent 生态或 Google 云栈 | 轻量单机脚本或极度抗拒云厂商生态耦合的独立产品 |
| **Pydantic AI** [14] | 强类型 Schema 校验、依赖注入与极简 Pythonic API | Python | 高（贴近裸代码） | 低（模型无关） | 重视类型安全、结构化输出与可测试性的 Python 后端服务 | 需要现成可视化编排画布或复杂图级 Checkpointer |

面对这张表，用四把务实的尺子就能迅速定案（架构推断）：

1. **先问自己需不需要框架**：如果你的核心竞争力在于精细掌控 Prompt Prefix 以保住 KV Cache 命中率（第 3 章）、执行自定义数据污点防外泄策略（第 9 章），或者灵活裁剪多模态工具返回，**用 Vercel AI SDK [12]（或官方原生 HTTP SDK）配 300 行自建薄 Harness** 往往是阻力最小的终点。
2. **明确绑定单家前沿编码/对话生态求快**：直接选 **Claude Agent SDK** [8] 或 **OpenAI Agents SDK** [9]，少造一轮基础工具循环的轮子，把精力留给业务工具契约和评测集。
3. **业务本身就是显式状态机 + 人工审批分支**：Python 栈首选 **LangGraph** [10]，全栈 TypeScript 团队看 **Mastra** [11]；若偏好纯代码与强类型而不爱图 DSL，Python 后端看 **Pydantic AI** [14]。
4. **跨组织异构协作**：需要与其他团队的黑盒 Agent 互通能力时，考虑 **Google ADK** [13] 或在薄 Harness 之外补一层 A2A 协议网关 [15]。

无论最终选了哪一套工具，请始终警惕一个信号：**当你为了改一段系统提示词或排查一次上下文截断，不得不翻阅框架三层继承源码时，说明抽象层已经站到你的对立面去了。**

多 Agent 解决的是“单窗口注意力稀释”和“并行吞吐”，但它解决不了一个更底层的问题：当整个进程在执行到一半时崩溃重启、或者需要休眠 12 小时等待人工批复，内存里所有的消息历史、子任务状态与外部扣款记录该怎么办？下一章，我们从单会话执行循环跨进真正的生产级骨架——Control Plane 与持久执行。

---

## 本章参考与出处

[1] Walden Yan / Cognition (2025-06). *Don't Build Multi-Agents*. https://cognition.com/blog/dont-build-multi-agents — 剖析并行写入型 Multi-Agent 因共享上下文断裂与隐式架构决策分歧而失败的根因，主张强耦合任务优先单线程主干。

[2] Anthropic (2025). *How we built our multi-agent research system*. https://www.anthropic.com/research/multi-agent-research-system — 披露多 Agent 研究系统三组独立基线数据：Claude Opus 4 主编排 + Sonnet 4 子 Agent 在内部研究评测中相比单 Opus 4 提升 90.2%；BrowseComp 方差分析显示约 80% 性能方差可由 Token 用量解释；整体 Token 消耗约为普通聊天交互的 15×。

[3] Anthropic (2024-12). *Building effective AI agents*. https://www.anthropic.com/research/building-effective-agents — 区分确定性代码编排与自主 Agent 循环，归纳 Orchestrator-Workers、Evaluator-Optimizer 等基础模式并提倡优先选择简单透明实现。

[4] Anthropic (2025). *Effective context engineering for AI agents*. https://www.anthropic.com/research/effective-context-engineering-for-ai-agents — 将上下文定义为有限注意资源，阐明子 Agent 架构通过干净独立上下文窗口隔离检索噪音的核心机制。

[5] Chroma Research (2025-07). *Context Rot: How Increasing Input Tokens Impacts LLM Performance*. https://www.trychroma.com/research/context-rot — 对 18 个主流前沿模型的实证评测显示，输入长度增加即使远未触及标称上限仍会导致检索与推理准确率非均匀退化。

[6] OpenAI (2025). *A Practical Guide to Building Agents*. https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf — 系统梳理中心化 Manager（Orchestrator）与去中心化 Handoff 两种多 Agent 编排模型及护栏设计原则。

[7] Rich Sutton (2019-03-13). *The Bitter Lesson*. http://www.incompleteideas.net/IncIdeas/BitterLesson.html — 启示 Agent 框架与编排层保持薄而可演化，避免过度硬编码脆弱的领域启发式。

[8] Anthropic. *Claude Agent SDK (TypeScript)*. https://github.com/anthropics/claude-agent-sdk-typescript — 封装 Claude Code 同源执行 Harness、Hook 与 MCP 支持的官方 TypeScript SDK。

[9] OpenAI. *OpenAI Agents SDK (JS/TS & Python)*. https://github.com/openai/openai-agents-js & https://github.com/openai/openai-agents-python — 提供轻量级 Agent 循环、原生 Handoff 路由与 Guardrails 编排原语的官方 SDK。

[10] LangChain. *LangGraph*. https://github.com/langchain-ai/langgraph — 提供显式有向状态图、Checkpointer 持久化与 `interrupt()` 人机协同控制粒度的主流框架。

[11] Mastra. *TypeScript-first Agent Framework*. https://github.com/mastra-ai/mastra — 面向 TypeScript 生态的 Agent、工作流暂停恢复与可观测性框架。

[12] Vercel. *AI SDK*. https://github.com/vercel/ai — 统一多模型调用、结构化输出与前后端流式集成的 TypeScript 底层 SDK。

[13] Google. *Agent Development Kit (ADK)*. https://github.com/google/adk-python — 代码优先的多 Agent 开发与 A2A 协议集成套件。

[14] Pydantic. *Pydantic AI*. https://github.com/pydantic/pydantic-ai — 强类型校验与依赖注入驱动的 Python Agent 框架。

[15] Agent2Agent (A2A) Protocol Specification. https://a2a-protocol.org/latest/ — 面向跨平台、跨组织异构 Agent 间能力发现（Agent Card）与任务委派的开放互操作协议。

[16] OpenAI. *Human-in-the-loop — OpenAI Agents SDK (JS/TS)*. https://openai.github.io/openai-agents-js/guides/human-in-the-loop/ — 官方文档说明如何通过 `RunState` 序列化挂起工具审批状态并在人工批准或拒绝后恢复执行。
