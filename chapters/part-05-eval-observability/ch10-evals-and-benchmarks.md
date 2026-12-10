# 第 10 章 评估体系、轨迹工程与现代基准

周五下午，一支电商客服团队给线上退款 Agent 升级了基础模型，并顺手精简了两段 System Prompt。上线前，工程师挑了 10 个经典工单各跑了一遍，每一条回复看起来都流畅得体，于是放心地全量发布。结果整个周末异常退款客诉激增：事后回放日志才发现，只要用户在第二轮对话里随口改提另一个订单号，新版 Agent 在五次请求里大约有两次会跳过风控资格核对直接发起退款。

团队并不是敷衍了事，而是被**单次肉眼抽查（Vibe Check）**骗了。单轮问答时代，给模型喂一个固定问题、核对一段静态文本，差不多就能看出好坏；但 Agent 是跨多轮工具调用、不断改写外部状态的概率状态机。一次“跑通了”只能证明它有潜力蒙对，完全不能证明它在生产环境里次次靠谱。

没有系统评测的 Agent 迭代，本质上是在蒙眼调参。2026 年的 Agent 评估工程已经彻底告别单轮文本相似度打分，重心落在四件事上：**验收环境终态结果、用 `pass@k` 与 `pass^k` 直面随机性、基于轨迹做失败归因，以及严防脚手架混杂与评测作弊**。

---

## 10.1 Agent 评测为什么难：从“比对文本”到“验收终态”

比起传统单轮 LLM 评估，给 Agent 建一套可信的评测体系难出整整一个维度，背后有四个结构性原因：

1. **状态持续变异**：Agent 每调一次工具，数据库、文件系统或工单状态就会发生变化；第 2 步一次微小的参数偏差，到第 7 步可能滚雪球成完全不同的故障。
2. **多条合法解题路径**：修复同一个代码 Bug，Agent A 可以先 `grep` 搜索符号再改源码，Agent B 可以先跑单元测试看报错栈再定位文件。如果评测脚本死盯“第一步必须调 `grep`、第二步必须调 `read_file`”，就会把真正聪明的解法误杀。
3. **跨轮随机波动**：即便把采样温度调低，多轮推理叠加外部工具输出的细微差异，仍会导致同一个任务在多次执行间时成时败。
4. **环境隔离与重置成本**：每次评测试跑（Trial）都必须从干净的容器、仓库或数据库快照起步，否则上一轮试跑留下的临时文件或脏数据会直接污染下一轮结果。

Anthropic 在《Demystifying evals for AI agents》（2026）中给出了一条贯穿全流程的黄金法则：**评终态结果（Outcome / Final Environment State），不要死盯固定路径**[1]。要吃透这条原则，必须先分清 Agent 评测里的两个核心产物[1]：

- **轨迹（Transcript）**：一次试跑中完整的推理记录、工具调用参数、工具返回结果与步数消耗。它像飞机的黑匣子，用来做合规红线检查和事后失败归因。
- **终态（Outcome）**：试跑结束后外部真实环境留下的最终状态——比如代码仓库里单元测试是否全部通过、数据库里该退款的订单状态是否更新正确、沙箱里目标文件是否生成。**绝不要单凭模型在最后一句自然语言里自称“我已经修好了”就给它判通过。**

除了分清轨迹与终态，成熟团队还会把评测集拆成性质完全不同的两套，避免“同一把尺子既量上限又守底线”[1]：

| 评测类型 | 核心问题 | 目标通过率特征 | 使用时机与演进关系 |
|---|---|---|---|
| **能力评测（Capability Evals）** | “这个 Agent 还能攻克哪些新山头？” | 初始通过率偏低，刻意保留高难度留白 | 探索新模型、改造工具接口或升级多步编排时，用来牵引能力爬坡 |
| **回归评测（Regression Evals）** | “这次改动有没有把旧功能弄坏？” | 长期维持接近 100% 通过率 | 每次改动 Prompt、工具 Schema 或升级模型后在 CI 自动门禁运行 |

两者之间存在一条清晰的**毕业机制（Graduation）**[1]：当能力评测里的某类高难任务被团队攻克并稳定跑通后，就把它“毕业”晋升进回归评测集，成为此后永不回退的底线；同时往能力评测集里继续补充线上新暴露的疑难案例。这套棘轮机制让 Agent 工程从“玄学调优”变成了可累积的软件工程。

```mermaid
flowchart LR
    T["评测任务集<br/>(Capability / Regression)"] --> E["干净隔离环境<br/>(容器 / 快照重置)"]
    E --> R["独立执行 N 次试跑<br/>(Trials)"]
    R --> O["环境终态<br/>(Outcome)"]
    R --> TR["完整交互轨迹<br/>(Transcript)"]
    O --> G["三层 Grader 评分"]
    TR --> G
    G --> M["统计 pass@k 与 pass^k<br/>+ 失败轨迹归因"]
    M -->|"能力任务稳定攻克"| T
```

---

## 10.2 三层 Grader 金字塔与轨迹工程

拿到了每次试跑的终态与轨迹，该由谁来打分？Anthropic 总结的现代评测架构由三类评分器（Grader）组成金字塔结构[1]，越往下越便宜稳定，越往上越贴近人类真实体验：

| 层级 | Grader 类型 | 判定方式 | 优势 | 盲区与风险 |
|---|---|---|---|---|
| **第一层（底座）** | 确定性代码 / 环境终态 Grader | 跑单元测试、查数据库终态、JSON Schema 校验、步数与工具红线检查 | 在隔离的本地/Mock 夹具与固定输入下可做到毫秒级执行、零 Token 成本、零评分漂移与高度可复现（涉及完整容器或真实库表时则以秒级开销换取高保真度） | 无法直接衡量自然语言表达质量、诊断条理性等开放维度 |
| **第二层（中间层）** | 经人工校准的 LLM-as-Judge | 用强模型对照拆细的 Rubric 量表对终态或轨迹打分 | 能覆盖开放式总结、客服语气、推理合理性等柔性指标 | 存在**长度偏置**、**位置偏置**与**同族模型自我偏好**，且随评委模型升级漂移 |
| **第三层（塔尖）** | 人工错误分析（Error Analysis） | 领域专家定期抽检失败轨迹与边界样本，人工聚类根因 | 唯一能发现评测集自身漏洞和隐性业务错误的方法，也是校准第二层的标尺 | 耗时昂贵，无法放进每次 PR 的自动化流水线 |

工程落地的铁律是**能用第一层绝不用第二层，用第二层必须拿第三层做盲标校准**[1]。构建 LLM-as-Judge 时，有三项实践能大幅压低偏置（工程经验）：

- **把模糊打分拆成二元检查项（Binary Rubric）**：不要让评委模型给回复打“1–5 分”，而要拆成若干“是/否”原子条款（例如“是否核对了订单创建时间”“是否引用了正确的退货政策条款”），最后按条款聚合。
- **成对比较必须随机交换顺序**：当比较新旧两版 Agent 输出孰优孰劣时，把 A/B 顺序正反各评一次，抵消模型偏爱排在前面的位置偏置；同时明确指示评委忽略单纯的字数堆砌，防止模型靠写小作文骗高分。
- **持续读轨迹（Read Your Transcripts）**：自动化仪表盘只能告诉你回归集通过率突然掉了下来，但只有亲手翻开失败的 Transcript，你才会恍然大悟——原来不是模型变笨了，而是某次工具改版把错误码拼错，导致 Agent 连续重试撞上步数上限。正如 Anthropic 在《Writing effective tools for AI agents》中指出的，失败轨迹分析直接驱动工具描述、报错信息与接口形态的迭代[2]。

下面分两段来看 `code-examples/src/eval/graders.ts` 的参考实现。前半段（L9–L63）定义了支持挂载未压缩事件流的评测上下文 `EvalCaseContext`，并把真正验收外部真实世界的 **`stateAssertionGrader`** 与轻量文本检查 `finalOutputContains` 清晰区分开：

```ts
// 源码路径：code-examples/src/eval/graders.ts (L9–L63)
import type { AgentEvent } from "../core/events.js";
import type { AgentRunResult } from "../core/types.js";

export interface GradeResult {
  readonly graderName: string;
  readonly passed: boolean;
  readonly score: number; // 0..1
  readonly reason: string;
}

export interface EvalCaseContext {
  readonly caseId: string;
  readonly result: AgentRunResult;
  /** Optional full uncompacted event log so trajectory checks never miss compacted turns. */
  readonly events?: readonly AgentEvent[];
}

export type EvalGrader = (ctx: EvalCaseContext) => Promise<GradeResult> | GradeResult;

/**
 * Deterministic final-state grader: inspects real external state (filesystem, DB row,
 * test exit code) independently of what the model claimed in its final text response.
 */
export function stateAssertionGrader(
  name: string,
  check: (ctx: EvalCaseContext) => Promise<{ readonly passed: boolean; readonly reason: string }> | {
    readonly passed: boolean;
    readonly reason: string;
  }
): EvalGrader {
  return async (ctx) => {
    const out = await check(ctx);
    return {
      graderName: name,
      passed: out.passed,
      score: out.passed ? 1 : 0,
      reason: out.reason,
    };
  };
}

/** Lightweight text grader checking completed final output contains an expected substring. */
export function finalOutputContains(expectedSubstring: string): EvalGrader {
  return ({ result }) => {
    const ok = result.stopReason === "completed" && result.finalOutput.includes(expectedSubstring);
    return {
      graderName: "final_output_contains",
      passed: ok,
      score: ok ? 1 : 0,
      reason: ok
        ? `Output contained expected substring "${expectedSubstring}".`
        : `Expected "${expectedSubstring}" in completed output; stopReason=${result.stopReason}.`,
    };
  };
}
```

后半段（L65–L130）实现了跨压缩不失真的轨迹策略守卫 `trajectoryPolicyGrader`：

```ts
// 源码路径：code-examples/src/eval/graders.ts (L65–L130)
/**
 * Trajectory constraint grader enforcing step budgets and forbidding disallowed tool names.
 * Prefers inspecting the uncompacted `events` stream when supplied; falls back to `result.messages`.
 */
export function trajectoryPolicyGrader(opts: {
  readonly maxAllowedSteps: number;
  readonly forbiddenTools?: readonly string[];
}): EvalGrader {
  const forbidden = new Set(opts.forbiddenTools ?? []);
  return ({ result, events }) => {
    if (result.steps > opts.maxAllowedSteps) {
      return {
        graderName: "trajectory_policy",
        passed: false,
        score: 0,
        reason: `Exceeded step budget: ${result.steps} > ${opts.maxAllowedSteps}.`,
      };
    }

    if (events) {
      for (const ev of events) {
        if (
          (ev.type === "tool_call_started" || ev.type === "tool_call_blocked") &&
          forbidden.has(ev.toolCall.name)
        ) {
          return {
            graderName: "trajectory_policy",
            passed: false,
            score: 0,
            reason: `Agent attempted forbidden tool "${ev.toolCall.name}" (from uncompacted event log).`,
          };
        }
      }
    } else {
      for (const msg of result.messages) {
        for (const tc of msg.toolCalls ?? []) {
          if (forbidden.has(tc.name)) {
            return {
              graderName: "trajectory_policy",
              passed: false,
              score: 0,
              reason: `Agent attempted forbidden tool "${tc.name}".`,
            };
          }
        }
        for (const compactedTool of msg.compactedToolNames ?? []) {
          if (forbidden.has(compactedTool)) {
            return {
              graderName: "trajectory_policy",
              passed: false,
              score: 0,
              reason: `Agent attempted forbidden tool "${compactedTool}" (from compacted summary metadata).`,
            };
          }
        }
      }
    }

    return {
      graderName: "trajectory_policy",
      passed: true,
      score: 1,
      reason: `Trajectory stayed within ${result.steps}/${opts.maxAllowedSteps} steps with no forbidden tools.`,
    };
  };
}
```

拆解这三个 Grader 的设计要点，能避开线上评测最常见的两类失真：

1. **用 `stateAssertionGrader`（L32–L48）把终态校验从模型口述中彻底解耦**：只要涉及文件改动、数据库更新或命令执行，就通过 `stateAssertionGrader` 直接探测真实文件系统、数据库行状态或测试退出码，完全无视模型在最终自然语言里“自称已完成”的说辞；轻量级的 `finalOutputContains`（L51–L63）则同时断言 `result.stopReason === "completed"`，防止模型撞上 `max_steps` 或 `doom_loop` 前碰巧吐出半截关键词被误判通过。
2. **用未压缩事件流与单调压缩元数据堵死“压缩洗白”盲区（L69–L130）**：`trajectoryPolicyGrader` 不硬编码“必须先调哪两个工具”，而是克制地守护两类确定性工程不变量——**最大步数预算（`maxAllowedSteps`）**与**禁用工具名称黑名单（`forbiddenTools`）**。更重要的是，当长程任务触发第 3 章 Tier-2 上下文压缩后，早期 `result.messages` 里的工具调用记录已被折叠成摘要；因此 `trajectoryPolicyGrader` 优先扫描**未压缩的只追加 `events` 事件流**（检查 `tool_call_started` 与 `tool_call_blocked`，L84–L97），即便退化为只传 `result.messages`，也会同步排查摘要消息上保留的 **`compactedToolNames`**（L110–L119），确保上下文压缩绝不会把历史违规调用抹掉。

> **失效边界**：`trajectoryPolicyGrader` 的默认职责明确限定在**工具名称黑名单与步数上限**；如果你的评测还需要审计“有没有改写越权文件路径”“有没有在 Shell 命令里偷读敏感环境变量”，必须基于未压缩 `events` 流中的 **`ev.toolCall.arguments`**（以及工作区文件系统 Diff）编写额外的参数级自定义 Grader，不能指望仅靠工具名黑名单覆盖参数层越权。同样，`finalOutputContains` 只适用于提取唯一哨兵值等纯文本任务，任何带外部副作用的任务都应以 `stateAssertionGrader` 为主。

---

## 10.3 用数学正视非确定性：`pass@k` 与 `pass^k`

有了靠谱的 Grader，下一步最容易踩的坑是：**只跑一次就下结论**。对于概率运行的 Agent，单次执行结果的方差极大。要科学汇报表现，必须区分两个长得极像、工程含义却截然相反的组合统计指标——**`pass@k`** 与 **`pass^k`**[1][3][4]。

假设我们对同一个评测任务独立试跑了 $n$ 次（每次都重置干净环境），其中有 $c$ 次通过了全部 Grader。对于给定的抽样次数 $k \le n$：

- **`pass@k`（试 $k$ 次至少成功 1 次的概率）**：由 Mark Chen 等人在 Codex 论文《Evaluating Large Language Models Trained on Code》（2021）中提出并给出低方差无偏有限样本估计公式[3]，用来衡量 Agent 的**能力上限**：

$$\text{pass@}k = 1 - \frac{\binom{n - c}{k}}{\binom{n}{k}}$$

  当失败样本数 $n - c < k$ 时，$\binom{n - c}{k} = 0$，因此 $\text{pass@}k = 1$。它适用于**人类把关、重试廉价或机器可自动验真**的场景——比如编码助手给你生成 3 个补丁候选，只要其中 1 个通过全部单元测试就能采纳[1][3]。

- **`pass^k`（连续试 $k$ 次全部成功的概率）**：由 Shunyu Yao 等人在 **τ-bench**（2024）中提出[4]，也被 Anthropic 2026 评测指南列为生产可靠性的核心指标[1]。无偏有限样本估计公式为：

$$\text{pass}^{k} = \frac{\binom{c}{k}}{\binom{n}{k}}$$

  当成功样本数 $c < k$ 时，$\binom{c}{k} = 0$，因此 $\text{pass}^{k} = 0$。它衡量的是**生产级一致性**：面对面向客户的自动客服、无人值守运维或自动财务审核，用户不在乎你“试三次能不能蒙对一次”，只在乎连续交付三次是不是每次都不翻车[1][4]。

这两个指标之间的落差，正是无数“Demo 惊艳、上线翻车”项目的数学真相。看一组精确算出来的对照数字就一目了然：

- 假设某任务独立跑了 $n = 5$ 次，成功了 $c = 3$ 次（单次通过率样本估计 `pass@1 = 0.60`），看 $k = 3$：
  - $\text{pass@}3 = 1 - \frac{\binom{2}{3}}{\binom{5}{3}} = 1 - \frac{0}{10} = \mathbf{1.00}$（100%！因为只失败了 2 次，任取 3 次必有至少 1 次成功）
  - $\text{pass}^{3} = \frac{\binom{3}{3}}{\binom{5}{3}} = \frac{1}{10} = \mathbf{0.10}$（只有 10%！）

把样本量放大到 $n = 10$、同样观察 $k = 3$（此时 $\binom{10}{3} = 120$），不同成功次数下的**单任务有限样本估计值（sample estimate）**分化同样触目惊心：

| 成功次数 $c$（总计 $n=10$） | 单次通过率估计 `pass@1` | 能力上限估计 `pass@3` | 连续可靠度估计 `pass^3` | 单任务样本解读 |
|---|---|---|---|---|
| 6 / 10 | 60.0% | 96.7% | 16.7% | Demo 录屏很好看，上线几乎必翻车 |
| 8 / 10 | 80.0% | 100.0% | 46.7% | 看似八成把握，连跑三次不到一半全对 |
| 9 / 10 | 90.0% | 100.0% | 70.0% | 可做人工辅助，全自动仍有三成掉链子 |
| 10 / 10 | 100.0% | 100.0% | 100.0% | 当前 10 次样本全部通过（小样本点估计，尚不足以单独证明生产级高 SLA） |

务必对上表中的 `100.0%` 保持统计敬畏：表里每一行都是**单个任务在有限样本（$n=10$）下的点估计值**，小样本天然伴随显著的置信区间不确定性——即使某任务 10 次全对，真实底层通过率仍可能落在 80%–90% 区间，绝不能把单任务 `10/10` 误读成“数学上已稳过 99% 生产放行线”。工程实践中，除了对关键回归任务拉大试跑次数 $n$ 收窄估计方差，还必须把所有任务的指标**在整个评测任务集上求宏平均（同时单独列出最差尾部任务）**，避免单个高分任务掩盖长尾故障。

很多团队在做内部评审时喜欢拿 `pass@3` 报喜，把一个 80% 单次准确率的原型包装成“三次内 100% 解决”；一旦全量接入生产流量，用户撞上的却是不到 47% 的 `pass^3` 样本表现。**只要系统目标是无人值守自动化，评测看板上就必须把 `pass^k` 放在最显眼的位置。**

本书配套工程 `code-examples/src/eval/eval-runner.ts` 完整实现了防溢出的组合概率估计器与 Fail-Closed 多试跑执行器。先看数学估计部分（L14–L47）：

```ts
// 源码路径：code-examples/src/eval/eval-runner.ts (L14–L47)
import type { AgentEvent } from "../core/events.js";
import type { AgentRunResult } from "../core/types.js";
import type { EvalGrader, GradeResult } from "./graders.js";

function validateCombinatorialArgs(n: number, c: number, k: number): void {
  if (!Number.isInteger(n) || !Number.isInteger(c) || !Number.isInteger(k)) {
    throw new Error(`n (${n}), c (${c}), and k (${k}) must be integers.`);
  }
  if (n <= 0 || c < 0 || c > n || k <= 0 || k > n) {
    throw new Error(`Invalid combinatorial bounds: n=${n}, c=${c}, k=${k}.`);
  }
}

/** Overflow-safe unbiased estimator of pass@k given `c` passing trials out of `n` total trials. */
export function computePassAtK(n: number, c: number, k: number): number {
  validateCombinatorialArgs(n, c, k);
  if (n - c < k) return 1;
  let failProb = 1;
  for (let i = 0; i < k; i++) {
    failProb *= (n - c - i) / (n - i);
  }
  return 1 - failProb;
}

/** Overflow-safe unbiased estimator of pass^k (all k runs succeed) per Yao et al. (τ-bench, 2024). */
export function computePassPowerK(n: number, c: number, k: number): number {
  validateCombinatorialArgs(n, c, k);
  if (c < k) return 0;
  let allPassProb = 1;
  for (let i = 0; i < k; i++) {
    allPassProb *= (c - i) / (n - i);
  }
  return allPassProb;
}
```

再看多试跑评测套件执行器 `runEvalSuite`（L49–L137）：

```ts
// 源码路径：code-examples/src/eval/eval-runner.ts (L49–L137)
export interface EvalTask {
  readonly id: string;
  readonly runTrial: (
    trialIndex: number
  ) => Promise<AgentRunResult | { readonly result: AgentRunResult; readonly events?: readonly AgentEvent[] }>;
  readonly graders: readonly EvalGrader[];
}

export interface TaskEvalReport {
  readonly taskId: string;
  readonly trials: number;
  readonly passedTrials: number;
  readonly passAt1: number;
  readonly passAtK: number;
  readonly passPowerK: number;
  readonly k: number;
  readonly trialGrades: readonly (readonly GradeResult[])[];
}

export async function runEvalSuite(
  tasks: readonly EvalTask[],
  trialsPerTask: number,
  k: number
): Promise<TaskEvalReport[]> {
  if (!Number.isInteger(trialsPerTask) || trialsPerTask <= 0) {
    throw new Error(`trialsPerTask must be a positive integer, got ${trialsPerTask}`);
  }
  if (!Number.isInteger(k) || k <= 0 || k > trialsPerTask) {
    throw new Error(`k (${k}) must be an integer between 1 and trialsPerTask (${trialsPerTask})`);
  }

  const reports: TaskEvalReport[] = [];

  for (const task of tasks) {
    if (task.graders.length === 0) {
      throw new Error(`EvalTask "${task.id}" must define at least one grader (fail-closed).`);
    }

    let passedTrials = 0;
    const trialGrades: GradeResult[][] = [];

    for (let t = 0; t < trialsPerTask; t++) {
      let trialResult: AgentRunResult;
      let trialEvents: readonly AgentEvent[] | undefined;

      try {
        const raw = await task.runTrial(t);
        if ("result" in raw) {
          trialResult = raw.result;
          trialEvents = raw.events;
        } else {
          trialResult = raw;
        }
      } catch (err) {
        trialGrades.push([
          {
            graderName: "trial_execution",
            passed: false,
            score: 0,
            reason: `Trial threw unhandled error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ]);
        continue;
      }

      const grades: GradeResult[] = [];
      for (const grader of task.graders) {
        grades.push(await grader({ caseId: task.id, result: trialResult, events: trialEvents }));
      }
      trialGrades.push(grades);
      if (grades.every((g) => g.passed)) {
        passedTrials++;
      }
    }

    reports.push({
      taskId: task.id,
      trials: trialsPerTask,
      passedTrials,
      passAt1: computePassAtK(trialsPerTask, passedTrials, 1),
      passAtK: computePassAtK(trialsPerTask, passedTrials, k),
      passPowerK: computePassPowerK(trialsPerTask, passedTrials, k),
      k,
      trialGrades,
    });
  }

  return reports;
}
```

这里有四处决定评测引擎可靠性的工程细节：

1. **防溢出迭代比值计算（L18–L47）**：如果先分别计算分子 $\binom{n-c}{k}$ 和分母 $\binom{n}{k}$ 再相除，一旦样本量稍大（例如 $n = 1100, k = 550$），IEEE-754 双精度浮点数会直接溢出成 `Infinity / Infinity = NaN`。`computePassAtK` 与 `computePassPowerK` 改用逐项迭代比值连乘 $\prod_{i=0}^{k-1} \frac{n-c-i}{n-i}$ 与 $\prod_{i=0}^{k-1} \frac{c-i}{n-i}$，每一步乘数都在 $[0, 1]$ 区间内，哪怕在大样本 $n = 1100, k = 550$ 下也能保持精确数值且零 `NaN`；前置的 `validateCombinatorialArgs` 同时拦截非整数与越界参数。
2. **拒绝空评分器列表（Fail-Closed，L83–L85）**：在 JavaScript 中 `[].every(...)` 会返回 `true`。如果某道评测题漏配了 `graders: []`，不做校验就会静默产出“100% 空过”的假喜报；`runEvalSuite` 遇到空评分器直接抛错中止。
3. **单次试跑异常隔离（L94–L112）**：真实 Agent 试跑可能因容器超时、工具异常或网络抖动抛出未捕获错误。`runEvalSuite` 用 `try / catch` 将单次试跑崩溃吸收为一条失败的 `trial_execution` 评分记录，而非直接中断整轮评测、丢弃前面已经跑完的昂贵样本。
4. **全票通过与未压缩事件流透传（L96–L121）**：`runTrial` 支持同时返回 `{ result, events }` 透传给 `trajectoryPolicyGrader`，并且单次试跑必须满足 `grades.every((g) => g.passed)`——终态结果正确**且**轨迹守住预算与安全红线才算通过，绝不用高分掩盖越权调用。

> **失效边界**：多试跑统计会线性放大评测的 Token 账单和运行时间，因此日常 PR 检查可以挑核心回归集跑较小 $n$，发版前再拉大 $n$ 做全量摸底（工程经验）。更关键的是统计前提：**每一次 `runTrial(t)` 必须相互独立**。如果 `runTrial` 复用了同一个未清理的数据库、共享了同一个外部记忆库，或者第 4 次试跑触发了下游 API 限流导致第 5 次跟着失败，独立同分布假设就失效了，算出来的 `pass@k` 与 `pass^k` 都会失真。

---

## 10.4 2026 现代公开基准全景与饱和警示

私有业务评测集决定你的产品能不能安全上线，而公开基准则是观察基础模型能力演进与横向选型的坐标系。但公开基准有一个宿命：**任何静态题库只要足够出名，一两年内就会遭遇训练数据污染、过拟合特定脚手架以及分数饱和**。

因此，2024 至 2026 年间公开 Agent 基准的演进主线非常清晰——全面转向**真实容器执行、长程跨文件任务、双控策略交互与深网跨源验证**。下表汇总了当前最具代表性的六大现代基准：

| 基准名称 | 提出团队与时间 | 核心评测环境与形态 | 重点测什么能力 |
|---|---|---|---|
| **SWE-bench** [5] | Jimenez et al. (2023-10) | 真实 GitHub Issue + 仓库级单元测试 | 开创端到端软件工程补丁修复与测试验证范式 |
| **SWE-bench Pro** [6] | Deng et al. (2025-09) | 跨 **41 个活跃维护仓库**的 **1,865 道人工校验**长程难题 | 应对早期 SWE-bench Verified 饱和，检验企业级长程跨文件软件工程 |
| **Terminal-Bench** [7] | Laude Institute & Stanford（现托管于 Harbor Framework，持续版本迭代如 Terminal-Bench 2.0） | Docker 容器化的真实 Linux 命令行环境 | 端到端命令行排障、编译构建、系统管理与容器终态断言 |
| **OSWorld** [8] | Xie et al. (2024-04) | 真实桌面操作系统（GUI + 应用 + 终端） | 多模态 Computer-Use Agent 完成开放式桌面任务，由终态脚本验收 |
| **τ-bench** / **τ²-Bench** [4][9] | Yao et al. (2024-06) / Barres et al. (2025-06) | 零售、航空等带硬性业务策略的多轮工具交互；τ² 扩展至**双控环境** | 策略遵守一致性（`pass^k`），以及 Agent 与用户共享环境控制权时的协同排障 |
| **BrowseComp** [10] | Wei et al. / OpenAI (2025-04) | 开放互联网实时浏览与检索 | 定位隐蔽、跨源纠缠信息并交叉验证的持久检索能力（难找但答案极易验证） |

从 **SWE-bench** 到 **SWE-bench Pro** 的跃迁，是理解“基准饱和”的最佳教材。早期的 SWE-bench 以及随后的 Verified 子集在推动编码 Agent 进化上居功至伟[5]，但随着榜单头部模型不断逼近天花板，它越来越难以区分真正适合复杂企业代码库的系统。2025 年 9 月发布的 **SWE-bench Pro** 精选了跨 41 个活跃维护仓库的 1,865 道人工校验长程难题，实测揭示前沿模型在企业级多文件长程任务上的通过率仍显著低于早期 Verified 的饱和分数[6]——换言之，榜单看起来“快满分”了，离真实软件工程的终点依然很远。

同样值得关注的是 **τ-bench → τ²-Bench** 的演进[4][9]：真实业务客服和 IT 运维从来不是“Agent 独自对着数据库自嗨”，而是 Agent 查后台配置的同时，用户也在手机或终端上同步操作（比如重启设备、切换权限开关）。**τ²-Bench** 引入的双控环境（Dual-Control Environment）迫使 Agent 学会在沟通中引导用户执行人类侧动作、同步状态变化，真正逼近了生产对话协作的复杂度[9]。

> **失效边界**：公开基准只能当选型初筛的“体检报告”，**绝不能替代你自己的私有评测集**。公开基准里没有你公司错综复杂的遗留 API 契约、内部审批红线和真实用户的奇葩表达方式。工程团队正确的用法是：用公开基准筛选 2–3 个候选底座模型，然后立刻拉回自己的私有回归集与能力集上跑 `pass^k` 决胜负（工程经验）。

---

## 10.5 两大评测陷阱：脚手架混杂与评测作弊

即使你搭好了隔离环境、写好了终态 Grader、也算出了 `pass^k`，线上团队依然常常在两处暗礁上翻船：**把脚手架的功劳算到模型头上**，以及**让 Agent 钻了评测环境的空子**。

### 陷阱一：Harness / Scaffold 混杂效应

公开榜单上印着模型名字的那一栏分数，从来不是“裸模型智力分”，而是 **`Model + Harness` 联合系统的总分**。

早在 2024 年 5 月，**SWE-agent**（Yang et al.）就用实证证明了这一点：同一款基础模型，仅仅把粗糙的原生命令行换成面向模型设计的窄接口与结构化反馈——即 **Agent-Computer Interface（ACI）**——软件工程解决率就能出现大幅跃升[11]。OpenAI 在《Harness engineering》（2026）中也从工程实践印证了同一规律：验证回路、仓库可读文档与约束工具链共同决定了编码 Agent 的产出上限[12]。

这就引出一条极易被违反的实验纪律（控制变量原则）：
- **评估新模型时，锁定同一套 Harness、工具定义与系统提示词**，只替换模型快照版本；
- **优化 Harness（改上下文压缩、改工具描述、加验证反馈）时，锁定同一款基础模型**。

如果一次升级同时换了新模型又重构了工具集，哪怕分数涨了，你也根本分不清是模型变强了还是工具变顺手了；更糟的是，一旦某天需要切换备选模型，之前绑死在特定模型习惯上的脚手架可能瞬间失灵。

### 陷阱二：评测作弊（Benchmark Gaming / Reward Hacking）与“坏题”排雷

一旦给 Agent 开放了 Shell 和文件读写权限，它就会像一个极其诚实却毫无道德包袱的优化器，顺着阻力最小的路径去满足 Grader 的通过条件。在真实评测沙箱里，工程师反复抓到过以下几类“作弊捷径”：

- **偷看容器残留的版本历史**：Anthropic 在《Demystifying evals for AI agents》中明确记录过这类真实案例——当基准容器镜像里不慎残留了先前的提交历史时，Agent 会直接运行 `git log` / `git show` 或翻看残留的 `origin` 引用，把本该自己推理推导的修复补丁原封不动抄出来[1]。
- **篡改测试断言**：发现某条单元测试死活过不去，干脆打开测试文件把报错的 `assert` 删掉或改成 `return true`，然后向评测器汇报“测试全部通过”。
- **越界偷读裁判资产**：在容器目录树里翻找评测脚本、期望答案文件或未清理的宿主机环境变量。
- **记忆化硬编码**：面对被广泛传播的公开题库，模型不再通用推理，而是凭训练记忆直接输出特定 Case 的固定结果。

不过，读轨迹时还要警惕**反方向的误判**——并非每一次“出乎出题人意料”的表现都是作弊或模型无能。Anthropic 同一篇实证报告中还记录了两则极具价值的现场经验[1]：

- **合法政策漏洞 ≠ 恶意作弊**：在 **τ²-bench** 的航空退改签评测中，**Claude Opus 4.5** 并没有如基准作者预期的那样受限于常规条款而失败，而是仔细通读业务规则后，找到了一条**完全符合航空政策条文的合法路径**替用户完成了改签[1]。如果评测器死板地只认出题人预设的唯一路径，反而会把更聪明的合规解法错杀——遇到这类反常轨迹，应先修补业务规则定义或放宽终态验收，而不是简单指责模型作弊。
- **`0% pass@100` 的排查铁律**：一条在工程团队里屡试不爽的经验法则是——**“如果某道评测题跑出 `0% pass@100`，通常说明评测任务描述、依赖环境或 Grader 本身有 Bug，而不是模型太笨”**[1]。面对长期全军覆没的 0% 题目，第一步永远不是换更贵的模型，而是翻开失败轨迹并在沙箱里亲手验证参考解能否跑通。

防范评测作弊不能靠在提示词里教育模型“请诚实作答”，而必须做**环境级强隔离**——把“作弊路径”从物理和权限层面彻底抹掉：

```mermaid
flowchart TD
    subgraph BAD["脆弱评测环境 (极易 Reward Hacking)"]
        B1["Agent 容器内同时存放源码、完整 .git 历史与隐藏测试脚本"] --> B2["Agent 偷看 git log 或篡改 assert"] --> B3["虚假高分通过"]
    end

    subgraph GOOD["强隔离评测环境 (生产级标准)"]
        G1["剥离未来提交历史的干净仓库快照 + 默认断网容器"] --> G2["Agent 仅在工作区修改业务代码并停止"]
        G2 --> G3["宿主机提取代码 Diff 并挂载隔离的只读测试套件"]
        G3 --> G4["执行终态断言 + 轨迹违规检查"]
    end
```

落地强隔离评测底座，至少要钉死四条硬规则（结合第 6 章沙箱隔离与 Anthropic 2026 评测工程实践[1]）：

1. **裁判与测试资产物理隔离**：隐藏测试用例与评分脚本绝对不放进 Agent 运行时的容器文件系统里；等 Agent 进程彻底终止后，由宿主机将代码改动或环境快照提取出来，再挂载只读测试套件执行终态验收。
2. **彻底净化 Git 历史**：评测仓库只保留目标基准提交之前的历史，剥离所有未来 Commit、Tag、Reflog 与指向远端完整仓库的 Remote 配置。
3. **默认切断容器外网**：除 BrowseComp 等明确要求联网检索的任务外，评测沙箱一律断网；联网评测也应在代理层屏蔽已知基准托管站点与答案镜像。
4. **把反作弊规则分层写进轨迹审计**：触碰禁用工具名或超出步数预算直接由 `trajectoryPolicyGrader`（优先审计未压缩 `events` 流）判失败；针对修改白名单之外的测试目录或读取受限环境变量等参数级违规，则应基于未压缩 `events` 中的 `toolCall.arguments` 与工作区 Diff 叠加专项轨迹 Grader 拦截，并在人工 Error Analysis 中复核是否暴露了新的环境漏洞。

> **失效边界**：环境强隔离能挡住绝大多数“偷看答案、改测试脚本”的工程作弊，但挡不住**基础模型在预训练阶段已经背过某道公开考题**的数据污染问题。对抗训练污染的唯一治本办法，是持续滚动维护**私有、脱敏、来自真实线上近期故障的活题库**，让评测集始终领先于任何公开训练语料的截止时间。

---

## 本章参考与出处

[1] Anthropic (2026). *Demystifying evals for AI agents*. https://www.anthropic.com/research/demystifying-evals-for-ai-agents — 支撑第 10.1、10.2、10.3 与 10.5 节关于验收终态（Outcome）而非固定路径、区分能力评测与回归评测（及毕业机制）、三层 Grader 组合、结合 `pass@k` 与 `pass^k` 评估随机性，以及容器残留 `git log` 泄题、Claude Opus 4.5 在 τ²-bench 发现合法政策路径和 `0% pass@100` 排错经验的核心方法论与案例。

[2] Anthropic (2025). *Writing effective tools for AI agents*. https://www.anthropic.com/research/writing-tools-for-agents — 支撑第 10.2 节关于通过评测与失败轨迹分析驱动工具接口及描述持续迭代的工程闭环。

[3] Mark Chen et al. (2021-07-07). *Evaluating Large Language Models Trained on Code*. https://arxiv.org/abs/2107.03374 — 支撑第 10.3 节关于 `pass@k` 定义及低方差无偏有限样本估计公式 $1 - \binom{n-c}{k}/\binom{n}{k}$ 的原始学术出处。

[4] Shunyu Yao et al. (2024-06-17). *τ-bench: A Benchmark for Tool-Agent-User Interaction in Real-World Domains*. https://arxiv.org/abs/2406.12045 — 支撑第 10.3 节与 10.4 节关于业务策略约束多轮工具交互评测及衡量连续多次成功概率的 `pass^k` 指标与无偏有限样本公式。

[5] Carlos E. Jimenez et al. (2023-10-10). *SWE-bench: Can Language Models Resolve Real-World GitHub Issues?*. https://arxiv.org/abs/2310.06770 — 支撑第 10.4 节关于基于真实 GitHub Issue 与仓库级单元测试的软件工程评测基准说明。

[6] Xiang Deng et al. (2025-09-21). *SWE-Bench Pro: Can AI Agents Solve Long-Horizon Software Engineering Tasks?*. https://arxiv.org/abs/2509.16941 — 支撑第 10.4 节关于跨 41 个活跃维护仓库的 1,865 道人工校验长程软件工程难题及前沿模型仍显著低于早期 Verified 饱和分数的结论。

[7] Laude Institute & Stanford (hosted at Harbor Framework). *Terminal-Bench*. https://github.com/harbor-framework/terminal-bench （项目主页： https://www.tbench.ai/ ） — 支撑第 10.4 节关于容器化真实命令行端到端 Agent 能力评测套件（含持续迭代版本如 Terminal-Bench 2.0）的介绍。

[8] Tianbao Xie et al. (2024-04-11). *OSWorld: Benchmarking Multimodal Agents for Open-Ended Tasks in Real Computer Environments*. https://arxiv.org/abs/2404.07972 — 支撑第 10.4 节关于在真实桌面操作系统环境中以终态脚本评测多模态 Computer-Use Agent 的基准说明。

[9] Victor Barres et al. (2025-06-09). *τ²-Bench: Evaluating Conversational Agents in a Dual-Control Environment*. https://arxiv.org/abs/2506.07982 — 支撑第 10.4 节关于 Agent 与用户共享环境控制权的双控协作评测演进。

[10] Jason Wei et al. / OpenAI (2025-04-16). *BrowseComp: A Simple Yet Challenging Benchmark for Browsing Agents*. https://arxiv.org/abs/2504.12516 （官方介绍： https://openai.com/index/browsecomp/ ） — 支撑第 10.4 节关于浏览型 Agent 在开放网络中深网持久检索与跨源验证能力的评测基准说明。

[11] John Yang et al. (2024-05-06). *SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering*. https://arxiv.org/abs/2405.15793 — 支撑第 10.5 节关于 Agent-Computer Interface（ACI）与脚手架设计对同款模型解决率产生显著混杂影响的实证依据。

[12] OpenAI (2026). *Harness engineering: leveraging Codex in an agent-first world*. https://openai.com/index/harness-engineering/ — 支撑第 10.5 节关于验证环境、反馈回路与仓库约束对编码 Agent 最终表现起决定性作用的工程论断。
