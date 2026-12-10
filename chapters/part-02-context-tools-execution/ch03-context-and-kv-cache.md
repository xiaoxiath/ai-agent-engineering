# 第 3 章 Context Engineering 与 KV Cache 经济性

一个编码 Agent 上线刚满两周，团队就撞上了两堵墙：第一，Token 账单涨得比预估快了一个数量级，首 Token 响应时间（TTFT）在长任务后半段拖到十几秒；第二，任务只要跑到第 15 轮左右，模型就开始频频“失忆”——刚刚在第 4 轮确认过的文件路径会改错，刚修好的测试报错又被重新改坏。

打开全量请求日志，罪魁祸首却寒酸得令人苦笑：两行看起来人畜无害的“贴心代码”。一行是在 System Prompt 最顶部拼了 `Current time: ${new Date().toISOString()}`，另一行是把每轮几百上千行的测试日志与文件内容原封不动地一直留在消息数组里。前者让每一轮的 KV Cache 缓存从第一个字节起全线作废，后者把模型的注意力淹没在了过期噪音里。

这就是生产级 Agent 最常踩的两个认知误区：把上下文窗口当成免费且无限的“垃圾桶”，以及把多轮调用当成彼此孤立的单次请求。本章的核心命题只有两句话：**上下文不是越大越好的存储池，而是会持续腐化的稀缺工作内存；在多轮执行循环中，KV Cache 前缀命中率是决定成本与延迟的第一工程杠杆。**

---

## 3.1 为什么“塞满窗口”反而让模型变笨：Context Rot 的实证真相

操作系统工程师从来不会把 100GB 的日志文件全部直接塞进 CPU 的 L1 缓存——缓存越小、越干净，命中与调度才越快。在 Agent 系统里，大语言模型的上下文窗口扮演的正是计算架构中的**高速工作内存（Working Memory）**，而不是持久化磁盘。早在 2023 年，Packer 等人在 *MemGPT* [7] 中就借用操作系统的虚拟内存分层隐喻指出：主上下文窗口容量有限且昂贵，超长历史必须像内存分页一样，在“主上下文”与“外部存储”之间按需换入与换出。

很多团队看到新一代模型标称支持数十万乃至百万级上下文窗口，便误以为“以后不用做上下文管理了，全部塞进去就行”。两项里程碑式的实证研究彻底粉碎了这种幻想：

1. **U 型注意力曲线（*Lost in the Middle*）**：Liu 等人（2023）[1] 在多文档问答与键值检索实验中发现，模型对上下文**开头**和**结尾**的信息提取准确率最高，而当关键事实被埋在长上下文的**中间段**时，准确率会显著塌陷，呈现典型的 U 型曲线。多轮 Agent 的消息排布恰好踩中了最致命的位置：静态系统规则在最前面，最新一轮报错在最后面，而任务中途好不容易查清的架构约束、已验证假设和关键接口定义，正被源源不断的工具输出一步步推向“中间失忆带”。
2. **远未满窗即开始腐化（*Context Rot*）**：Chroma Research（2025-07）[2] 对 18 个主流前沿模型进行了系统评测，测试它们在不同输入长度、干扰项语义相似度及文本结构下的表现。结果证实，即使输入长度远未触及模型标称的上下文窗口上限，随着无关文本、历史噪音与语义近似干扰项的堆积，模型的检索和推理准确率仍会出现明显的非均匀退化——这种现象被称为 **Context Rot（上下文腐化）**。

理解了这两项实证，就能看懂 2025–2026 年行业最关键的一次范式迁移：**从 Prompt Engineering 走向 Context Engineering。**

| 维度 | Prompt Engineering（提示词工程） | Context Engineering（上下文工程） |
| :--- | :--- | :--- |
| **优化对象** | 单次静态指令的措辞、角色设定、Few-shot 示例 | 多轮循环中整个动态窗口内的全部 Token 构成 |
| **核心矛盾** | 如何把一件事表述清楚 | 如何在有限注意力与预算内持续维持高信噪比 |
| **主要内容来源** | 人工手写的 System Prompt | 系统指令 + 工具 Schema + 历史轨迹 + 工具输出 + 外部检索 |
| **典型失效表现** | 输出格式不稳、理解偏差 | 长任务中段遗忘、重复踩坑、延迟飙升、账单失控 |

Anthropic 在 *Effective context engineering for AI agents* [3] 中给出了最凝练的定义：上下文是一种有边际递减效应的有限注意力资源，上下文工程的目标不是“多给信息”，而是**在每一个推理步骤，都只为模型找到最小的高信噪比 Token 集合**。Manus 团队的实战复盘 [4] 也印证了同一点：决定真实线上 Agent 稳不稳定、省不省钱的，往往不是换一套更华丽的 Prompt 模板，而是如何围绕注意力衰减和推理缓存来精细调度上下文的进与出。

---

## 3.2 KV Cache 优先架构：多轮 Agent 的第一经济铁律

如果说 Context Rot 决定 Agent **能不能做对**，那么 KV Cache 前缀命中率就决定 Agent **能不能用得起、跑得快**。Manus 在总结生产经验时，甚至直接把 KV Cache 命中率列为生产级 Agent 最重要的单一工程指标 [4]。

### 前缀缓存为什么能把账单砍掉一大截

Transformer 处理一次请求分两个阶段：**Prefill（预填充）** 与 **Decode（逐 Token 解码）**。在 Prefill 阶段，模型需要为输入的每一个 Token 计算注意力机制中的 Key 和 Value 矩阵（即 KV 状态）。在多轮 Agent 循环里，第 1 轮发出 `A`，第 2 轮发出 `A + B`，第 3 轮发出 `A + B + C`——如果不加复用，输入 Token 总量会随轮数 $N$ 呈 $O(N^2)$ 增长，同样的系统指令、工具定义和早期对话会被重复算几十遍。

Prompt Caching（前缀缓存）的机制非常朴素：**只要本次请求从头开始的连续 Token 序列与最近一次请求逐字节完全一致，推理服务就可以直接命中并复用显存/缓存里算好的 KV 矩阵，只对末尾新增的那一小段做 Prefill。**

两家主流模型平台都把这条底层物理规律直接写进了计费与 API 架构中：

- **Anthropic Prompt Caching** [5]：命中缓存读取（Cache Read）的单价仅为基准输入单价的 **0.1×**（直接省去 90% 的输入费用）；首次写入缓存时，5 分钟 TTL 的 Cache Write 为 **1.25×**，1 小时 TTL 的 Cache Write 为 **2×**。
- **OpenAI Prompt Caching** [6]：采用自动前缀匹配机制，只要把静态不变的内容放在 Prompt 最前面、易变内容放在后面，即可自动命中前缀缓存，同时压低输入费用和首 Token 延迟（TTFT）。

光看倍率不够直观，我们用一组严格基于 Anthropic 官方倍率 [5] 的纯理论算例，算一笔 20 轮编码任务的账（假设静态前缀含系统指令与工具 Schema 共 10,000 Token，每轮追加 1,000 Token 新消息，所有轮次在 5 分钟 TTL 内连续完成，以下仅统计输入等效成本，省略输出 Token 与平台最小缓存门槛等细节）：

- **20 轮累计原始输入总量**：第 $k$ 轮输入 $10{,}000 + 1{,}000k$ Token，20 轮合计 $410{,}000$ Token。
- **场景 A（前缀每轮失活，如顶部含动态时间戳）**：每次都无法命中前缀。按无缓存 $1.0\times$ 计，等效成本为 **410,000** 基准输入单位；若开了显式缓存标记却每轮击穿（按 $1.25\times$ 重复写入），等效成本反而膨胀到 **512,500** 基准输入单位。
- **场景 B（前缀稳定 + 仅追加历史）**：第 1 轮写入 $11{,}000$ Token；第 2 至第 20 轮每轮命中上一轮全部前缀（累计 Cache Read = $380{,}000$ Token），仅新增写入 $1{,}000$ Token（累计 Cache Write = $30{,}000$ Token）。等效成本为 $30{,}000 \times 1.25 + 380{,}000 \times 0.1 = 37{,}500 + 38{,}000 =$ **75,500** 基准输入单位。

同样是 20 轮任务、一字未删，仅仅是守住了前缀稳定性，输入成本就从 410,000 单位直降到 75,500 单位——省下了超过 81%；如果对比“开了缓存却每轮击穿”的事故现场，成本差距更是接近 7 倍。

> **工程经验（TTL 选型）**：连续自动化执行循环（轮间距只有几秒到几十秒）优先使用 5 分钟 TTL（1.25× 写入成本更低，每次命中都会刷新有效期）；只有当会话包含人工审批等待、用户长时间思考回复，且前缀体量足够大时，才值得为 1 小时 TTL 支付 2× 的写入溢价 [5]。

### 四大隐形缓存杀手与排雷指南

前缀缓存遵循极其严苛的**精确前缀匹配**——只要前导序列里改了一个字符、挪了一个键的顺序，从那个字节往后的整段缓存就会像多米诺骨牌一样全线失效。生产环境中，90% 以上的缓存雪崩都来自以下四个隐蔽写法：

| 缓存杀手 | 典型错误代码 | 后果 | 正确写法 |
| :--- | :--- | :--- | :--- |
| **1. 静态前缀塞入易变字段** | 在 System Prompt 拼入精确到秒的时间戳、随机 `requestId`、实时用户状态 | 第 1 行即变更，后续全部指令、工具与历史缓存 100% 失效 | 系统前缀只放静态内容；时间或轮次信息下沉到最新一条 `user`/`tool` 消息末尾 |
| **2. 工具定义每轮重排或增删** | 按非确定性 Map 顺序序列化 `tools`，或在运行中途往 `tools` 数组动态插拔工具 | 工具定义位于系统前缀区，顺序或成员一变立刻击穿全部历史缓存 | 注册后按工具名稳定排序；大规模工具集改用延迟发现（见第 4 章）或状态掩码，不动静态工具表 [4] |
| **3. 篡改历史消息中间内容** | 原地编辑前几轮的 `assistant` 或 `tool` 消息、重排 JSON 字段顺序 | 从被改写的那条消息开始，后面所有历史轮次缓存全部重算 | 严格遵守 **Append-Only（仅追加）** 与确定性序列化原则 [4]，只在批量压缩断点处统一重写 |
| **4. 易变检索置顶于静态前缀前** | 每轮先做 RAG 召回，把动态检索片段直接拼接到 System Prompt 开头 | 每次检索结果微调，都连带把原本稳定的系统规则与工具定义一并炸穿 | 严格按「静态置顶、易变沉底」排布，动态检索结果放在对话尾部 |

下面这张内存分层图直观展示了健康上下文与“顶部污染导致瀑布失效”的本质区别：

```mermaid
flowchart TD
    subgraph Healthy["KV-Cache-Friendly 静态置顶布局"]
        S1["1. 核心系统指令 (跨会话稳定)"] --> S2["2. 仓库契约 AGENTS.md 与技能目录索引 (会话级稳定)"]
        S2 --> S3["3. 按名称稳定排序的核心工具 Schema (会话级稳定)"]
        S3 --> S4["4. 仅追加的历史消息前缀 (逐轮增量复用)"]
        S4 --> S5["5. 本轮最新动态输入 / 时间戳 / 检索片段 (末尾追加)"]
    end

    subgraph Broken["缓存杀手: 顶部注入易变字段"]
        B1["顶部含秒级时间戳或随机 UUID"] --> B2["系统指令与工具 Schema 全部重算"]
        B2 --> B3["后续所有历史轮次 KV Cache 全线击穿"]
    end
```

### 真实代码解剖：确定性前缀与缓存漂移守卫

光靠口头提醒团队“别往 System Prompt 里加时间戳”靠不住——需求一迭代，迟早有人在某个中间件里顺手塞进去一个动态字段。工程上必须把前缀稳定性变成**可校验、可单测、可监控的确定性不变量**。

来看本书配套代码库 `code-examples/src/context/context-manager.ts` 的真实实现。它由三个紧扣的部件组成：本地 Token 估算器、确定性前缀构建器 `buildStablePrefix`，以及跨轮漂移守卫 `PrefixStabilityGuard`：

```ts
// 来源：code-examples/src/context/context-manager.ts
import { createHash } from "node:crypto";
import type { Message, ToolDefinition } from "../core/types.js";

/** Conservative char-to-token estimator (~3.5 chars/token across mixed EN/ZH/code). */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.5);
}

export function estimateMessagesTokens(messages: readonly Message[]): number {
  let total = 0;
  for (const m of messages) {
    total += 6; // role & framing overhead
    total += estimateTokens(m.content);
    if (m.toolCalls) {
      total += estimateTokens(JSON.stringify(m.toolCalls));
    }
  }
  return total;
}

export interface StablePrefix {
  readonly systemPrompt: string;
  readonly tools: readonly ToolDefinition[];
  readonly prefixHash: string;
}

/**
 * Builds a deterministic, cache-stable prefix from static sections and tool schemas.
 * Any unexpected change in prefixHash across turns signals a KV Cache bust bug.
 */
export function buildStablePrefix(params: {
  readonly baseInstructions: string;
  readonly projectContract?: string; // e.g., AGENTS.md contents
  readonly skillIndexBlock?: string; // progressive-disclosure metadata only
  readonly tools: readonly ToolDefinition[];
}): StablePrefix {
  const sections = [params.baseInstructions.trim()];
  if (params.projectContract?.trim()) {
    sections.push(`# Repository Contract (AGENTS.md)\n${params.projectContract.trim()}`);
  }
  if (params.skillIndexBlock?.trim()) {
    sections.push(`# Available Skills (Metadata Only)\n${params.skillIndexBlock.trim()}`);
  }

  const systemPrompt = sections.join("\n\n---\n\n");
  const sortedTools = [...params.tools].sort((a, b) => a.name.localeCompare(b.name));

  const prefixHash = createHash("sha256")
    .update(systemPrompt)
    .update("\0")
    .update(JSON.stringify(sortedTools))
    .digest("hex")
    .slice(0, 16);

  return { systemPrompt, tools: sortedTools, prefixHash };
}

/**
 * Tracks prefix stability across turns to detect accidental prompt-cache invalidation
 * (e.g., someone inserting `new Date().toISOString()` into the system prompt).
 */
export class PrefixStabilityGuard {
  private lastHash: string | null = null;
  private invalidationCount = 0;

  record(prefixHash: string): { readonly cacheStable: boolean; readonly invalidations: number } {
    if (this.lastHash === null) {
      this.lastHash = prefixHash;
      return { cacheStable: true, invalidations: 0 };
    }
    if (this.lastHash !== prefixHash) {
      this.invalidationCount++;
      this.lastHash = prefixHash;
      return { cacheStable: false, invalidations: this.invalidationCount };
    }
    return { cacheStable: true, invalidations: this.invalidationCount };
  }
}
```

这段 88 行代码里有四个值得直接照搬到生产环境的细节：

1. **三段式稳定分层**：`buildStablePrefix` 把基础系统指令、仓库级契约（`AGENTS.md`）和技能轻量索引（仅名称与简介，见第 4 章）按固定顺序与分隔符拼接，天然把高稳定性的全局配置锁在最前面。
2. **强制消除工具排序抖动**：无论外部插件或 MCP Server 以什么顺序注册工具，`[...params.tools].sort((a, b) => a.name.localeCompare(b.name))` 都会将其归一化为严格字典序；前两章核心执行循环 `code-examples/src/core/agent-loop.ts` 在过滤非延迟工具时也采用了完全一致的排序契约，从源头杜绝“同集合不同顺序导致缓存击穿”。
3. **把缓存漂移变成可告警信号**：`prefixHash` 用 `"\0"` 分隔符把 `systemPrompt` 与序列化后的 `sortedTools` 一并做 SHA-256 指纹。在每轮发起模型请求前调用 `guard.record(prefix.prefixHash)`——如果在同一个会话内 `cacheStable` 意外变成 `false`，你就能在单元测试里直接拉红，或在线上指标里第一时间定位到哪次发布破坏了前缀稳定性。
4. **轻量估算与服务端真值分工**：`estimateTokens` 按中英文与代码混合场景约 3.5 字符/Token 做保守估算，并给每条消息加上 6 Token 的角色与封装开销（工程经验）。它的职责是在**发起调用前**以近零开销判断是否需要触发预算保护；而最终账单统计与缓存命中率监控，则应读取模型服务端返回的真实 `TokenUsage`（`inputTokens`、`cacheReadTokens`、`cacheWriteTokens`，定义于 `code-examples/src/core/types.ts`）做校准。

---

## 3.3 两级上下文压缩与外部卸载：在不丢信息的前提下瘦身

前缀稳住了，但只要任务足够长，仅追加的消息历史终究会持续膨胀，逐步滑入 Context Rot 区间甚至撞上窗口上限。这时候必须给上下文做减法。

但做减法最忌讳“一上来就让模型重写全部历史”——那不仅要花一笔额外的推理费用，而且自由摘要极易丢掉精确的文件路径、行号、变量名和报错码。结合 Anthropic [3] 与 Manus [4] 的生产实践，最稳健的方案是把**外部存储卸载**与**两级渐进压缩（Two-Tier Compaction）**结合起来：先用廉价、可逆的手术刀切除过期噪音，万不得已再动用有损的结构化交接。

### Tier 1：可逆微压缩（Reversible Micro-Compaction）

在绝大多数编码或运维 Agent 轨迹里，真正把上下文撑爆的并不是模型自己的思考语句，而是几轮之前 `run_tests`、`grep_files`、读取长日志或查询大 JSON 吐出来的原始工具输出（工程经验）。一旦模型在下一轮已经根据报错定位到了具体函数，那些留在 8 轮以前的几千行堆栈输出就彻底变成了负资产。

Tier 1 的核心思路极其克制：**划出一个最近尾窗（如最近 6 条消息）完全不动，仅对尾窗之外、篇幅过长的历史 `tool` 消息进行裁剪**，只保留工具名、原始字符数与短预览。如果在工具返回阶段已经把完整原始输出落盘（例如写入本地工作区临时文件，并在 `ToolResult.offloadedPath` 中记录路径，见 `code-examples/src/core/types.ts`），那么 Tier 1 压缩就是**信息无损且完全可逆的** [4]——模型以后万一真需要回溯细节，只需凭路径再去按行读取原文件即可。

### Tier 2：结构化交接摘要（Structured Handoff Summary）

如果任务持续几十轮，连 Tier 1 裁完历史工具输出后总 Token 依然超标，就必须升级到 Tier 2：把尾窗之前的远期历史整体折叠为一份**结构化交接快照**，明确保留任务目标与已执行动作轨迹，再拼接上原封不动的最近尾窗，就像值班工程师交接班一样，把“接手这份工作必须知道的状态”清晰交到下一棒手里 [3]。

来看 `code-examples/src/context/compactor.ts` 的真实实现，体会这两级压缩是如何逐层兜底的：

```ts
// 来源：code-examples/src/context/compactor.ts
import type { Message } from "../core/types.js";
import { estimateMessagesTokens } from "./context-manager.js";

export interface CompactionOptions {
  /** Trigger compaction when estimated tokens exceed this threshold. */
  readonly maxContextTokens: number;
  /** Number of recent messages kept completely untouched. */
  readonly keepRecentMessages?: number;
  /** Max chars kept for pruned historical tool outputs in Tier 1. */
  readonly prunedToolPreviewChars?: number;
}

export interface CompactionOutcome {
  readonly compacted: boolean;
  readonly strategy: "none" | "tier1_tool_pruning" | "tier2_structured_summary";
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly messages: readonly Message[];
}

export function compactContext(
  messages: readonly Message[],
  options: CompactionOptions
): CompactionOutcome {
  const beforeTokens = estimateMessagesTokens(messages);
  if (beforeTokens <= options.maxContextTokens) {
    return {
      compacted: false,
      strategy: "none",
      beforeTokens,
      afterTokens: beforeTokens,
      messages,
    };
  }

  const keepRecent = options.keepRecentMessages ?? 6;
  const previewChars = options.prunedToolPreviewChars ?? 160;
  const splitIndex = Math.max(1, messages.length - keepRecent);

  // Tier 1: Prune verbose historical tool outputs outside the recent tail
  const tier1 = messages.map((msg, idx): Message => {
    if (idx < splitIndex && msg.role === "tool" && msg.content.length > previewChars * 2) {
      const head = msg.content.slice(0, previewChars).replace(/\s+/g, " ");
      return {
        ...msg,
        content: `[COMPACTED_TOOL_OUTPUT tool=${msg.toolName ?? "unknown"} origChars=${msg.content.length}] ${head}...`,
      };
    }
    return msg;
  });

  const afterTier1 = estimateMessagesTokens(tier1);
  if (afterTier1 <= options.maxContextTokens) {
    return {
      compacted: true,
      strategy: "tier1_tool_pruning",
      beforeTokens,
      afterTokens: afterTier1,
      messages: tier1,
    };
  }

  // Tier 2: Collapse older turns into a structured deterministic handoff block
  const head = tier1.slice(0, splitIndex);
  const tail = tier1.slice(splitIndex);

  const userGoals = head
    .filter((m) => m.role === "user")
    .map((m) => `- ${m.content.slice(0, 140).replace(/\s+/g, " ")}`);

  const toolTrace = head
    .filter((m) => m.role === "tool")
    .map(
      (m) =>
        `- ${m.toolName ?? "tool"} (${m.isError ? "ERROR" : "OK"}): ${m.content
          .slice(0, 100)
          .replace(/\s+/g, " ")}`
    );

  const summaryBlock = [
    "[STRUCTURED_CONTEXT_HANDOFF]",
    `Collapsed ${head.length} earlier messages to stay within ${options.maxContextTokens} token budget.`,
    "User Objectives:",
    ...(userGoals.length > 0 ? userGoals : ["- (see recent messages)"]),
    "Completed Tool Actions:",
    ...(toolTrace.length > 0 ? toolTrace.slice(-12) : ["- none"]),
  ].join("\n");

  const tier2: Message[] = [
    {
      role: "user",
      content: summaryBlock,
      provenance: "system",
    },
    ...tail,
  ];

  return {
    compacted: true,
    strategy: "tier2_structured_summary",
    beforeTokens,
    afterTokens: estimateMessagesTokens(tier2),
    messages: tier2,
  };
}
```

请仔细留意这段实现里三个极具工程含金量的设计决策：

1. **先走纯确定性底线，再按需增强**：`compactContext` 默认完全不依赖额外的模型调用，零成本、毫秒级完成、结果确定且可写单元测试验证（配套用例见 `code-examples/tests/core-and-context.test.ts`）。在超长复杂任务中，你可以把 Tier 2 的摘要生成升级为一次结构化 LLM 交接调用（要求输出固定字段：用户目标、已改动文件、已排除路径、当前阻塞点），同时把 `compactContext` 保留为降级兜底，防止摘要模型超时导致主循环卡死。
2. **显式保留错误标记（`OK / ERROR`）**：在构建 `toolTrace` 时，代码特意把每次历史工具调用是否报错（`m.isError ? "ERROR" : "OK"`）保留进了交接快照。原因我们在 3.4 节会专门展开：删掉失败记录的摘要会让模型立刻重演死循环。
3. **通过 Hook 无侵入接入核心循环**：前两章的 `runAgentLoop`（`code-examples/src/core/agent-loop.ts`）在每轮调用模型前暴露了 `hooks.beforeModelCall({ sessionId, step, messages })`。只需把 `compactContext` 挂进 `beforeModelCall`，就能在不污染主循环主干的前提下实现透明的上下文瘦身；若业务需要更强的长程注意力锚定，还可以在文件系统中维护一份轻量任务清单（如 Manus 持续更新 `todo.md` 的做法 [4]），让模型在任务推进时把最新计划自然复述到上下文尾部，正面化解 *Lost in the Middle* [1]。

### 核心权衡：压缩与 KV Cache 的天生张力

写到这里，很多读者会敏锐地发现一个矛盾：**第 3.2 节刚说“绝对不能改写历史消息中间内容，否则会打断 KV Cache”，第 3.3 节的 Tier 1 和 Tier 2 压缩却都在改写历史消息！**

没错，这就是上下文工程里最核心的一对张力：**每次触发历史压缩，都会打断被改写位置之后的 KV Cache 前缀命中**（静态系统指令与工具 Schema 前缀仍可复用，但对话历史段需要重新 Prefill 并写入新缓存）。

正因为存在这笔“缓存重算税”，压缩策略绝不能做成**逐轮滑动窗口（每跑一轮就裁掉最老的 1 条消息）**——逐轮滑窗等于每一步都在主动引爆历史段缓存，既吃不到 0.1× 的 Cache Read 折扣，又要反复承担 1.25× 的 Cache Write 开销和 Prefill 延迟。

正确的做法是**迟滞批量触发（Batch Compaction with Hysteresis）**（工程经验）：

- 在上下文管理中拉开两个明显分离的水位线——例如当估算长度超过**高水位阈值**（如安全工作预算的 75%–85%）时才触发一次压缩，并一次性把上下文压回到**低水位目标**（如安全预算的 40%–50%）。
- 在两次压缩之间的十几轮里，消息数组严格保持 Append-Only，持续稳吃高比例 KV Cache 命中；等到再次触及高水位，再做下一次批量清理。这种“低频大扫除 + 期间零扰动”的节奏，才能同时拿住 Context Rot 防护与 KV Cache 经济性两头的红利。

```mermaid
flowchart LR
    A["开始本轮推理"] --> B["构建并校验 StablePrefix\n(PrefixStabilityGuard)"]
    B --> C{"估算 Token ≤ 预算高水位?"}
    C -- "是 (绝大多数轮次)" --> D["保持 Append-Only\n直接命中历史 KV Cache"]
    C -- "否 (低频批量触发)" --> E["执行 Tier 1 可逆工具裁剪\n(保留最近尾窗与落盘引用)"]
    E --> F{"裁剪后 ≤ 预算水位?"}
    F -- "是" --> G["历史段缓存重算一次\n后续多轮继续稳定命中"]
    F -- "否" --> H["执行 Tier 2 结构化交接摘要\n(保留目标、动作与 ERROR 痕迹)"]
    H --> G
    D --> I["发起模型调用并记录真实 TokenUsage"]
    G --> I
```

---

## 3.4 失效边界与生产反模式

任何架构杠杆一旦用错场景，都会变成新的成本黑洞或质量隐患。落地本章策略时，请务必对照以下四条失效边界逐一自检：

1. **反模式一：把“失败记录”从压缩历史里洗干净**
   许多工程师在写摘要 Prompt 时，会下意识要求“只保留成功的步骤，去掉报错和弯路，保持上下文干净”。Manus 在生产实践里特别警示了这一陷阱 [4]：当模型看不到自己此前试过哪条路、报了什么错时，它的条件概率分布不会自动更新，下一轮有极大概率原封不动地再踩一遍同一个坑。保留简明扼要的报错签名与失败原因，比粉饰太平重要得多。
2. **反模式二：1–2 轮短请求盲目开启长 TTL 缓存**
   缓存写入本身是有溢价的（Anthropic 5 分钟 TTL 写入为 1.25×，1 小时 TTL 写入为 2× [5]）。如果你的业务主要是单轮问答或 2 轮即结束的客服分流，且没有跨用户共享的庞大静态系统前缀，强行开启长 TTL 写入反而会推高单次请求成本。前缀缓存的甜蜜点在于**跨多轮或跨请求的高频前缀复用**。
3. **反模式三：把“高噪音探索”塞进主线程再指望压缩挽救**
   如果 Agent 需要翻查 20 个源码文件或遍历十几页接口文档才能定位一个配置项，把这些原始探索过程全留在主上下文里，哪怕后面做了压缩，也已经平白付出了多轮巨额输入费和缓存重算税。面对高噪音、低信息密度的只读调研，更优解是采用 Anthropic 提倡的**子 Agent 上下文隔离** [3]：把脏活交给独立上下文的只读子 Agent，主线程只接收那几百字的最终结论。
4. **反模式四：混淆“单会话工作上下文”与“跨会话长期记忆”**
   上下文压缩只负责管好一次运行里的“工作内存”。如果你的系统试图把用户过去三个月的所有历史对话全部拼接到前缀里充当“记忆”，既会让缓存失效频繁，又会因为新旧事实冲突引发严重 Context Rot。跨会话的事实演进、时效淘汰与按需检索，应当交由独立的持久化记忆与混合检索层处理（详见后续记忆与知识架构章节）。

上下文管住了“放进窗口的东西越少越精、前缀越稳越省”，但还有一个巨大的上下文消耗大户尚未拆解：**工具本身**。当一个企业 Agent 要对接上百个内部接口与领域规范时，如果直接把全部工具 Schema 和操作手册塞进静态前缀，前缀再稳定也会先一步把窗口压垮。下一章，我们将直面工具系统的设计与规模化难题——从 ACI 设计哲学，一直走到 2026 年的延迟工具发现、Code Mode 与 `SKILL.md` 渐进披露。

---

## 本章参考与出处

[1] Nelson F. Liu et al. (2023-07-06). *Lost in the Middle: How Language Models Use Long Contexts*. https://arxiv.org/abs/2307.03172 — 实证长上下文中模型对首尾信息提取准确率显著高于中间区域（U 型注意力曲线），支撑本章关于多轮历史推挤关键事实进入“中间失忆带”的分析。

[2] Chroma Research (2025-07). *Context Rot: How Increasing Input Tokens Impacts LLM Performance*. https://www.trychroma.com/research/context-rot — 对 18 个主流前沿模型的实证评测显示，即使远未触及标称上下文窗口上限，输入增长仍会导致模型检索与推理准确率非均匀退化，支撑本章 Context Rot 核心论断。

[3] Anthropic (2025). *Effective context engineering for AI agents*. https://www.anthropic.com/research/effective-context-engineering-for-ai-agents — 系统阐述上下文作为有限注意力资源的工程方法（最小高信噪比 Token 集合、压缩、外部笔记与子 Agent 隔离），支撑本章上下文工程定义与压缩分层框架。

[4] Yichao "Peak" Ji / Manus (2025-07). *Context Engineering for AI Agents: Lessons from Building Manus*. https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus — 总结生产级上下文工程经验（KV Cache 命中率优先、Append-Only 仅追加、外部文件系统卸载、可逆压缩、保留错误痕迹与复述锚定），支撑本章前缀架构与反模式分析。

[5] Anthropic. *Prompt caching — Claude Platform Docs*. https://platform.claude.com/docs/en/build-with-claude/prompt-caching — 官方 Prompt Caching 计费规范（Cache Read 为基准输入价的 0.1× 省 90%、5 分钟 TTL 写入为 1.25×、1 小时 TTL 写入为 2×），支撑本章成本算例与 TTL 选型分析。

[6] OpenAI. *Prompt caching — OpenAI API Docs*. https://developers.openai.com/api/docs/guides/prompt-caching — 说明自动前缀 Prompt Caching 机制、静态前缀置顶原则及其对首 Token 延迟与输入成本的优化作用，支撑本章静态置顶分层架构。

[7] Charles Packer et al. (2023-10-12). *MemGPT: Towards LLMs as Operating Systems*. https://arxiv.org/abs/2310.08560 — 借鉴操作系统虚拟内存分层思想管理主上下文与外部存储的换入换出，支撑本章将上下文窗口类比为高速工作内存的心智模型。
