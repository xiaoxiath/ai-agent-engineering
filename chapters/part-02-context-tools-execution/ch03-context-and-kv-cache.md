# 第 3 章 Context Engineering 与 KV Cache 经济性

一个编码 Agent 上线刚满两周，团队就撞上了两堵墙：第一，Token 账单涨得比预估快了一个数量级，首 Token 响应时间（TTFT）在长任务后半段拖到十几秒；第二，任务只要跑到第 15 轮左右，模型就开始频频“失忆”——刚刚在第 4 轮确认过的文件路径会改错，刚修好的测试报错又被重新改坏。

打开全量请求日志，罪魁祸首却寒酸得令人苦笑：两行看起来人畜无害的“贴心代码”。一行是在 System Prompt 最顶部拼了 `Current time: ${new Date().toISOString()}`，另一行是把每轮几百上千行的测试日志与文件内容原封不动地一直留在消息数组里。前者让每轮从系统提示词起的大段 KV Cache 前缀反复击穿，后者把模型的注意力淹没在了过期噪音里。

这就是生产级 Agent 最常踩的两个认知误区：把上下文窗口当成免费且无限的“垃圾桶”，以及把多轮调用当成彼此孤立的单次请求。本章的核心命题只有两句话：**上下文不是越大越好的存储池，而是会持续腐化的稀缺工作内存；在多轮执行循环中，KV Cache 前缀命中率是决定成本与延迟的第一工程杠杆。**

---

## 3.1 为什么“塞满窗口”反而让模型变笨：Context Rot 的实证真相

操作系统工程师从来不会把 100GB 的日志文件全部直接塞进 CPU 的 L1 缓存——缓存越小、越干净，命中与调度才越快。在 Agent 系统里，大语言模型的上下文窗口扮演的正是计算架构中的**高速工作内存（Working Memory）**，而不是持久化磁盘。早在 2023 年，Packer 等人在 *MemGPT* [7] 中就借用操作系统的虚拟内存分层隐喻指出：主上下文窗口容量有限且昂贵，超长历史必须像内存分页一样，在“主上下文”与“外部存储”之间按需换入与换出。

很多团队看到新一代模型标称支持数十万乃至百万级上下文窗口，便误以为“以后不用做上下文管理了，全部塞进去就行”。两项里程碑式的实证研究彻底粉碎了这种幻想：

1. **任务准确率随关键信息位置呈 U 型曲线（*Lost in the Middle*）**：Liu 等人（2023）[1] 在多文档问答与键值检索实验中发现，模型对上下文**开头**和**结尾**的信息提取准确率最高，而当关键事实被埋在长上下文的**中间段**时，准确率会显著塌陷，呈现典型的 U 型曲线。基于这一实证结果的工程推断是：在多轮 Agent 轨迹中，静态系统规则留在最前面，最新一轮报错落在最后面，而任务中途查清的架构约束、已验证假设和关键接口定义，会随着源源不断的工具输出被一步步推向“中间失忆带”，从而诱发中段规则遗忘。
2. **远未满窗即开始腐化（*Context Rot*）**：Chroma Research（2025-07）[2] 对 18 个主流前沿模型进行了系统评测，测试它们在不同输入长度、干扰项语义相似度及文本结构下的表现。结果证实，即使输入长度远未触及模型标称的上下文窗口上限，随着无关文本、历史噪音与语义近似干扰项的堆积，模型的检索和推理准确率仍会出现明显的非均匀退化——这种现象被称为 **Context Rot（上下文腐化）**。

理解了这两项实证，就能看懂 2025–2026 年行业最关键的一次范式迁移：**从 Prompt Engineering 走向 Context Engineering。**

| 维度 | Prompt Engineering（提示词工程） | Context Engineering（上下文工程） |
| :--- | :--- | :--- |
| **优化对象** | 单次静态指令的措辞、角色设定、Few-shot 示例 | 多轮循环中整个动态窗口内的全部 Token 构成 |
| **核心矛盾** | 如何把一件事表述清楚 | 如何在有限注意力与预算内持续维持高信噪比 |
| **主要内容来源** | 人工手写的 System Prompt | 系统指令 + 工具 Schema + 历史轨迹 + 工具输出 + 外部检索 |
| **典型失效表现** | 输出格式不稳、理解偏差 | 长任务中段遗忘、重复犯错、延迟飙升、账单失控 |

Anthropic 在 *Effective context engineering for AI agents* [3] 中给出了最凝练的定义：上下文是一种有边际递减效应的有限注意力资源，上下文工程的目标不是“多给信息”，而是**在每一个推理步骤，都只为模型找到最小的高信噪比 Token 集合**。Manus 团队的实战复盘 [4] 也印证了同一点：决定真实线上 Agent 稳不稳定、省不省钱的，往往不是换一套更华丽的 Prompt 模板，而是如何围绕注意力衰减和推理缓存来精细调度上下文的进与出。

---

## 3.2 KV Cache 优先架构：多轮 Agent 的第一经济铁律

如果说 Context Rot 决定 Agent **能不能做对**，那么 KV Cache 前缀命中率就决定 Agent **能不能用得起、跑得快**。Manus 在总结生产经验时，甚至直接把 KV Cache 命中率列为生产级 Agent 最重要的单一工程指标 [4]。

### 前缀缓存为什么能把账单砍掉一大截

Transformer 处理一次请求分两个阶段：**Prefill（预填充）** 与 **Decode（逐 Token 解码）**。在 Prefill 阶段，模型需要为输入的每一个 Token 计算注意力机制中的 Key 和 Value 矩阵（即 KV 状态）。在多轮 Agent 循环里，第 1 轮发出 `A`，第 2 轮发出 `A + B`，第 3 轮发出 `A + B + C`——如果不加复用，输入 Token 总量会随轮数 $N$ 呈 $O(N^2)$ 增长，同样的系统指令、工具定义和早期对话会被重复算几十遍。

Prompt Caching（前缀缓存）的机制非常朴素：**只要本次请求从头开始的连续前缀与近期请求精确一致（并满足模型平台的最小 Token 门槛、缓存断点布局与 TTL 要求），推理服务就可以直接命中并复用已算好的 KV 矩阵，只对末尾新增的那一小段做 Prefill。**

两家主流模型平台都把这条底层物理规律写进了计费与 API 架构中，但**前缀匹配的层级细节略有不同**：

- **Anthropic Prompt Caching** [5]：按固定的 **`tools → system → messages`** 层级顺序校验缓存前缀（且需满足平台最小缓存 Token 门槛并在断点处写入或启用自动缓存）。命中缓存读取（Cache Read）的单价仅为基准输入单价的 **0.1×**（直接省去 90% 的输入费用）；首次写入缓存时，5 分钟 TTL 的 Cache Write 为 **1.25×**，1 小时 TTL 的 Cache Write 为 **2×**。由于 `tools` 排在 `system` 之前，若在 `tools` 处设置了有效缓存断点且满足最小门槛，改动 `system` 仍可保住上游 `tools` 前缀缓存，但一旦改动 `tools`，其后的 `system` 与 `messages` 缓存会级联失效。
- **OpenAI Prompt Caching** [6]：采用针对完整序列化输入前缀的自动匹配（raw-prefix caching），超过平台最小长度门槛（如 1,024 tokens）后按模型代际对应的块步长自动复用。只要把静态不变的内容放在 Prompt 最前面、易变内容放在后面，即可自动命中前缀缓存，同时压低输入费用和首 Token 延迟（TTFT）。

光看倍率不够直观，我们用一组严格基于 Anthropic 官方倍率 [5] 的纯理论算例，算一笔 20 轮编码任务的账（简化假设：静态前缀含系统指令与工具 Schema 共 10,000 Token，每轮追加 1,000 Token 新消息；**每一轮均在累计前缀与上一轮消息末尾正确设置缓存断点、满足最小 Token 门槛并实现完整前缀复用**；所有轮次在 5 分钟 TTL 内连续完成，以下仅统计输入等效成本，忽略输出 Token）：

- **20 轮累计原始输入总量**：第 $k$ 轮输入 $10{,}000 + 1{,}000k$ Token，20 轮合计 $410{,}000$ Token。
- **场景 A（前缀每轮彻底失活，如顶部含动态时间戳或每次切换全新冷上游）**：每次都无法命中前缀。按无缓存 $1.0\times$ 计，等效成本为 **410,000** 基准输入单位；若开了显式缓存标记却每轮击穿（按 $1.25\times$ 重复写入），等效成本膨胀到 **512,500** 基准输入单位（极端最坏值，约粘性命中的 **6.8×**）。
- **场景 B（两池轮询且缓存未过期——最常见的「以为省钱其实加价」中间态）**：中转网关在 A/B 两个独立缓存域间来回轮询（TTL 内未逐出）。第 1 轮在 A 写 $11{,}000$、第 2 轮在 B 写 $12{,}000$；第 3–20 轮每次虽然能蹭到两轮前同一域的历史，却多交了一轮 $2{,}000$ Token 的冷写费。算下来累计 Cache Write $= 59{,}000$、Cache Read $= 351{,}000$，等效成本为 $59{,}000 \times 1.25 + 351{,}000 \times 0.1 =$ **108,850** 基准输入单位（比单池粘性平白贵 **44%**）。一旦账号池变大、缓存被挤出或轮间距超 5 分钟，账单会一路滑向 $3\times$–$6.8\times$ 的重灾区。
- **场景 C（前缀稳定 + 粘性路由 + 仅追加历史）**：第 1 轮写入 $11{,}000$ Token；第 2 至第 20 轮每轮命中上一轮全部前缀（累计 Cache Read $= 380{,}000$ Token），仅新增写入 $1{,}000$ Token（累计 Cache Write $= 30{,}000$ Token）。等效成本为 $30{,}000 \times 1.25 + 380{,}000 \times 0.1 = 37{,}500 + 38{,}000 =$ **75,500** 基准输入单位。

同样是 20 轮任务、一字未删，守住前缀稳定性、断点布局与同槽粘性路由，就能把输入等效成本从无缓存的 410,000 压到 75,500（省下 81.6%）；即便只是 2 池轮询也会白白多花 44% 账单，而一旦叠加缓存逐出、TTL 过期或顶部注入动态时间戳，账单就会直冲近 7 倍。

> **工程经验（TTL 选型）**：连续自动化执行循环（轮间距只有几秒到几十秒）优先使用 5 分钟 TTL（1.25× 写入成本更低，每次命中都会刷新有效期）；只有当会话包含人工审批等待、用户长时间思考回复，且前缀体量足够大时，才值得为 1 小时 TTL 支付 2× 的写入溢价 [5]。

### 四大隐形缓存杀手与排雷指南

前缀缓存遵循极其严苛的**精确前缀匹配**，实际命中率同时受限于各平台的**最小缓存 Token 门槛、缓存断点位置、TTL 有效期以及前缀层级规则**（如 Claude 的 `tools → system → messages` vs OpenAI 的原始前缀匹配）——只要前导序列里改了一个字符、挪了一个键的顺序，从变动点往后的整段下游缓存就会级联失效。**工程经验**表明，生产环境中绝大多数非预期的缓存失效都来自以下四个隐蔽写法：

| 缓存杀手 | 典型错误代码 | 后果 | 正确写法 |
| :--- | :--- | :--- | :--- |
| **1. 静态前缀塞入易变字段** | 在 System Prompt 拼入精确到秒的时间戳、随机 `requestId`、实时用户状态 | 在原始前缀缓存下整段前缀失效；在 Claude `tools → system → messages` 层级下，`system` 及后续全部 `messages` 缓存级联失效（仅上游达标的 `tools` 断点可幸存） | 系统前缀只放静态内容；时间或轮次信息下沉到最新一条 `user`/`tool` 消息末尾 |
| **2. 工具定义每轮重排或增删** | 按非确定性 Map 顺序序列化 `tools`，或在运行中途往 `tools` 数组动态插拔工具 | 工具定义位于最前端缓存层（如 Claude 的 `tools → system → messages` 首层），顺序或成员一变立刻击穿其后系统提示与全部历史缓存 | 注册后按确定性码点序稳定排序；大规模工具集改用延迟发现（见第 4 章）或状态掩码，不动静态工具表 [4] |
| **3. 篡改历史消息中间内容** | 原地编辑前几轮的 `assistant` 或 `tool` 消息、重排 JSON 字段顺序 | 从被改写的那条消息开始，后面所有历史轮次缓存全部重算 | 严格遵守 **Append-Only（仅追加）** 与确定性序列化原则 [4]，只在批量压缩断点处统一重写 |
| **4. 易变检索置顶于静态前缀前** | 每轮先做 RAG 召回，把动态检索片段直接拼接到 System Prompt 开头 | 每次检索结果微调，都连带把其后原本稳定的系统规则与对话历史一并击穿 | 严格按「静态置顶、易变沉底」排布，动态检索结果放在对话尾部 |

下面这张对比架构图直观展示了健康上下文与“顶部污染导致下游瀑布失效”的本质区别（图 3-1）：

![图 3-1：KV-Cache 静态置顶布局与缓存雪崩反模式](../../assets/diagrams/ch03-kv-cache-prefix-layout.svg)

### 确定性前缀与缓存漂移守卫（`context-manager.ts`）

光靠口头提醒团队“别往 System Prompt 里加时间戳”靠不住——需求一迭代，迟早有人在某个中间件里顺手塞进去一个动态字段。工程上必须把前缀稳定性变成**可校验、可单测、可监控的确定性不变量**。

本书配套实现 [context-manager.ts](../../code-examples/src/context/context-manager.ts)（`L10–L113`）由三个紧扣的确定性部件组成：

| 核心部件 | 源码位置 | 核心机制 | 工程职责 |
|---|---|---|---|
| `estimateTokens` / `estimateMessagesTokens` | `L22–L52` | CJK 及全角标点按约 1 Token/字计，拉丁/代码按约 3.5 字符/Token 计，每条消息加 6 Token 封装开销 | 零开销本地启发式体积估算，避免英文比例低估中文上下文 |
| `buildStablePrefix` | `L65–L90` | 固定顺序拼接基础指令、`AGENTS.md` 契约与技能索引；用 `compareCodePoint`（`L13–L15`）排序 `tools` 并生成 SHA-256 `prefixHash` | 保证跨节点、跨 Locale 静态前缀逐字节一致 |
| `PrefixStabilityGuard` | `L97–L113` | 跨轮记录 `prefixHash`，一旦漂移即返回 `cacheStable: false` 并递增 `invalidationCount` | 在单测与运行时第一时间捕获意外注入动态字段或重排工具 |

这套实现里有四个值得直接照搬到生产环境的细节：

1. **三段式稳定分层**：`buildStablePrefix` 把基础系统指令、仓库级契约（`AGENTS.md`）和技能轻量索引（仅名称与简介，见第 4 章）按固定顺序与分隔符拼接，天然把高稳定性的全局配置锁在最前面。
2. **基于确定性码点排序消除工具抖动**：无论外部插件或 MCP Server 以什么顺序注册工具，`compareCodePoint`（`L13–L15`，直接比较码点 `a < b ? -1 : a > b ? 1 : 0`）都会将其归一化为严格且与操作系统区域设置（Locale）无关的字节序；前两章核心执行循环 [agent-loop.ts](../../code-examples/src/core/agent-loop.ts)（`L48–L50`、`L90–L93`）在过滤非延迟工具时也采用了完全一致的码点排序契约，避免因跨节点 `localeCompare` 差异或注册顺序抖动导致缓存击穿。
3. **`prefixHash` 只管查「发出去变没变」，真命中得看服务端回执和路由亲和**：`prefixHash` 用 `"\0"` 拼起 `systemPrompt` 和 `sortedTools` 算出 SHA-256，供 `PrefixStabilityGuard` 当场揪出「谁又往系统提示里偷塞了时间戳」。但别高兴太早：**本地 `cacheStable: true` 不等于服务端真的命中了缓存**——除了最小 Token 门槛、断点位置和 TTL 过期之外，只要外层中转站把第 1 轮扔给账号 A、第 2 轮扔给账号 B，即便前缀逐字节一致，命中率照样归零（详见[第 12 章 §12.2](../part-05-eval-observability/ch12-production-platform.md)）。
   真实命中率只能以模型服务端返回的 `cacheReadTokens` 为准。这里还有一个极易踩中的计费陷阱：本书 [types.ts](../../code-examples/src/core/types.ts)（`L17–L32`）把 `TokenUsage.inputTokens` 统一定义为**含缓存读写的总输入 Token**（对齐 OpenAI `prompt_tokens` 与 OpenTelemetry GenAI 规范）；但 Anthropic 原生 API 返回的 `input_tokens` **并不含** `cache_read_input_tokens` 和 `cache_creation_input_tokens`，适配器里必须把三者加总，否则命中率统计与成本账单都会严重失真。
4. **CJK 感知的本地启发式估算与生产预算边界**：中文字符在主流 BPE 分词器中往往远密于英文，简单按“字符数 / 3.5”会严重低估中文上下文体积。`estimateTokens`（`L22–L40`）将常见 CJK 及全角标点区间保守按约 **1 Token/字**计、其余拉丁字符与代码按约 **3.5 字符/Token**计，再给每条消息加上 6 Token 的角色封装开销。它明确定位为**发起调用前的零开销本地启发式估算**；在生产预算控制中，还必须把系统提示词、工具 Schema 体积以及输出 Token 预留（`maxTokens`）一并纳入总预算，或直接调用模型厂商提供的服务端 Token 计数接口（如 Anthropic `count_tokens`）做精确校验。

> **一线手记（Keith）：启动只读 3 个文件，把上下文预算锁在 3.5K Token 内**
>
> 我自己在本地跑零框架个人工程助理时，最痛的一次教训不是模型推理太弱，而是我一开始太“勤快”——把工作偏好、历史方案、长期决策和每天的流水笔记一股脑全塞进启动上下文。头两天它表现得无所不知，用到第二周就开始明显“上下文串台与遗忘”：拿着十天前已经否掉的旧方案一本正经往下推导，还把过期两周的待办当成今天要交的承诺，同时每次新会话起步就要吃掉一两万输入 Token，前缀还天天随流水变动把缓存打碎。
>
> 后来我狠下心给上下文立了三条硬预算，把整个本地工作区劈成三层（完整脱敏模板见 [AGENTS.md](../../code-examples/templates/local-first-assistant/AGENTS.md)）：
> - **启动必读层（仅 3 个文件，严控在约 3.5K Token 内）**：每次新开会话只预读 [AGENTS.md](../../code-examples/templates/local-first-assistant/AGENTS.md)（静态守则与纠偏日志）、[NOW.md](../../code-examples/templates/local-first-assistant/NOW.md)（当周活跃焦点，做完即删）和 [knowledge/profile.md](../../code-examples/templates/local-first-assistant/knowledge/profile.md)（长期稳定的沟通与工程偏好）。
> - **按需主题层（`memory/`）**：项目背景、历史架构取舍这类专题文档绝不默认预读，只有聊到对应主题时才由模型现读。
> - **永不预读检索层（`daily/`）**：按日归档的原始记录永远不进启动窗口，真要回查某件事，直接让模型用 `grep` 按关键词精准捞取。
>
> 这套笨办法跑下来立竿见影：启动体积小而稳，多轮对话几乎全程稳吃 KV Cache 前缀命中；更关键的是，没有了过时流水在上下文中段制造干扰，Context Rot 引发的上下文串台与遗忘明显缓解。

---

## 3.3 两级上下文压缩与外部卸载：在不丢信息的前提下瘦身

前缀稳住了，但只要任务足够长，仅追加的消息历史终究会持续膨胀，逐步滑入 Context Rot 区间甚至撞上窗口上限。这时候必须给上下文做减法。

但做减法最忌讳“一上来就让模型重写全部历史”——那不仅要花一笔额外的推理费用，而且自由摘要极易丢掉精确的文件路径、行号、变量名和报错码。结合 Anthropic [3] 与 Manus [4] 的生产实践，最稳健的方案是把**外部存储卸载**与**两级渐进压缩（Two-Tier Compaction）**结合起来：先用廉价、可逆的手术刀切除过期噪音，万不得已再动用有损的结构化交接。

### Tier 1：可逆微压缩（Reversible Micro-Compaction）

在绝大多数编码或运维 Agent 轨迹里，真正把上下文撑爆的并不是模型自己的思考语句，而是几轮之前 `run_tests`、`grep_files`、读取长日志或查询大 JSON 吐出来的原始工具输出（工程经验）。一旦模型在下一轮已经根据报错定位到了具体函数，那些留在 8 轮以前的几千行堆栈输出就彻底变成了负资产。

Tier 1 的核心思路极其克制：**划出一个最近尾窗（如最近 6 条消息，并对齐到合法的对话轮次边界）完全不动，仅对尾窗之外、篇幅过长的历史 `tool` 消息进行裁剪**，只保留工具名、原始字符数与短预览。如果在工具返回阶段已经把完整原始输出落盘（例如写入本地工作区临时文件，并在 `ToolResult.offloadedPath` 中记录路径），[agent-loop.ts](../../code-examples/src/core/agent-loop.ts)（`L721`）会把该路径透传到 `Message.offloadedPath`；Tier 1 裁剪时会显式保留这一磁盘指针（`offloaded=<path>`），使本次压缩**信息无损且完全可逆** [4]——模型后续真要回溯细节，只需凭路径再去按行读取原文件。反之，若工具输出未曾落盘，Tier 1 会诚实地打上 `lossy=true` 标记，提醒调用方与模型这是一次有损截断。

### Tier 2：结构化交接摘要（Structured Handoff Summary）

如果任务持续几十轮，连 Tier 1 裁完历史工具输出后总 Token 依然高于低水位目标（`targetTokens`），就必须升级到 Tier 2：把尾窗之前的远期历史整体折叠为一份**结构化交接快照**，明确保留任务目标、历史失败痕迹、落盘文件指针与已执行动作轨迹，再拼接上原封不动的最近尾窗，就像值班工程师交接班一样，把“接手这份工作必须知道的状态”清晰交到下一棒手里 [3]。

完整算法见 [compactor.ts](../../code-examples/src/context/compactor.ts)（配套回归测试见 [core-and-context.test.ts](../../code-examples/tests/core-and-context.test.ts) 与 [hardening-regression.test.ts](../../code-examples/tests/hardening-regression.test.ts)）。其输入契约 `CompactionOptions`（`L18–L27`）由高水位线 `maxContextTokens`、低水位目标 `targetTokens`（默认 70%）、保留尾窗条数 `keepRecentMessages`（默认 6）与 Tier-1 预览长度 `prunedToolPreviewChars`（默认 160）组成，输出 `CompactionOutcome`（`L29–L36`）则显式报告 `compacted`、`overBudget`、`strategy`（`"none"` / `"tier1_tool_pruning"` / `"tier2_structured_summary"`）及压缩前后估算 Token 数。

全文件最不能写错的两段核心不变量，分别是防止 HTTP 400 的**轮次边界对齐**与防止污点洗白和多次压缩退化的**Tier-2 结构化合并与单调污点继承**：

```ts
// code-examples/src/context/compactor.ts (L38-L48)
/**
 * Finds a split index that never starts the kept tail on an orphan `role: "tool"`
 * message, preserving provider-required assistant(toolCalls) -> tool pairing.
 */
function alignSplitIndex(messages: readonly Message[], desiredSplit: number): number {
  let idx = Math.max(0, Math.min(desiredSplit, messages.length));
  while (idx > 0 && messages[idx]?.role === "tool") {
    idx--;
  }
  return idx;
}
```

```ts
// code-examples/src/context/compactor.ts (L175-L191)
  const tier2: Message[] = [
    {
      role: "user",
      content: summaryBlock,
      // Never launder untrusted_external inputs into "system" provenance (Ch09 defense).
      provenance: hasUntrusted ? "untrusted_external" : "system",
      taintedPrivateData: inheritedPrivate || undefined,
      compactedToolNames: absorbedTools.size > 0 ? [...absorbedTools] : undefined,
      compactionSummary: {
        objectives: keptObjectives,
        recentFailures: keptFailures,
        offloadedPointers: keptPointers,
        completedActions: keptActions,
      },
    },
    ...tail,
  ];
```

结合这两段核心守卫，请仔细留意 [compactor.ts](../../code-examples/src/context/compactor.ts) 中六个极具工程含金量的设计决策：

1. **双阈值迟滞与显式 `overBudget` 逃生舱**：`compactContext` 用 `maxContextTokens` 作为**高水位触发线**、用 `targetTokens`（默认为高水位的 70%）作为**低水位回落目标**——只有超过高水位时才触发压缩，且 Tier 1 必须把体积压到低水位以下才算收兵，否则立刻升级 Tier 2，彻底避免“刚好卡在上限附近每轮都触发压缩抖动”。更关键的是返回结构中的 `overBudget: boolean`（`L31`、`L88`、`L101`、`L196`）：无论是在 `splitIndex <= 0` 时安全拒绝拆分活跃工具调用组（`L97–L107`），还是走完 Tier 2 后保留尾窗本身依然超出 `maxContextTokens`（例如单条最新工具输出极大），`overBudget` 都会明确报 `true`，交由上层 `beforeModelCall` 钩子决定进一步截尾、告警或中止，绝不静默把超限请求发给模型 API。
2. **轮次边界对齐（`alignSplitIndex`，`L38–L48`）防止 HTTP 400 崩溃**：OpenAI 与 Anthropic 等主流消息协议都强制要求每一条 `role: "tool"` 结果必须紧跟在发出对应 `toolCalls` 的 `assistant` 消息之后。如果按固定条数硬切 `messages.length - keepRecent`，一旦切在 `assistant(toolCalls)` 与 `tool` 之间，保留尾窗就会以孤立的 `role: "tool"` 开头，下一轮请求直接被 API 以 HTTP 400 拒收。`alignSplitIndex` 允许将切分点一路向前回溯直至索引 `0`——即便消息历史本身直接以 `[assistant(toolCalls), tool]` 开头，也绝不会把索引 `1` 的 `tool` 孤立成尾窗首条；而当 `splitIndex <= 0` 时（说明连索引 `0` 都属于当前活跃工具调用组），Tier 2（`L97–L107`）会安全拒绝拆分该调用组，完整保留配对并返回 `compacted: false`、`strategy: "none"` 与 `overBudget: true`。
3. **可逆卸载指针与有损显式标注（`L72–L82`）**：Tier 1 检查由 `agent-loop.ts` 透传进来的 `msg.offloadedPath`——存在时写入 `offloaded=<path>` 保持可逆回查；未落盘时写入 `lossy=true` 明确告知信息已有损裁剪。
4. **P0 安全底线——单调污点与工具历史继承（`L111–L121`、`L175–L191`）**：如果把早期包含外部不可信网页内容（`provenance: "untrusted_external"`）和读取私密数据工具（如 `read_secrets`）的对话压缩成一条 `provenance: "system"` 的普通摘要，攻击者就能借助长对话触发压缩，把“致命三要素（Lethal Trifecta）”污点彻底“洗白”，绕过第 9 章的外发阻断策略！因此，Tier 2 严格执行**单调污点继承**：只要被折叠的历史里存在任意一条 `untrusted_external` 消息，摘要消息就必须继承 `provenance: "untrusted_external"`；同时向上合并 `taintedPrivateData` 与 `compactedToolNames`（递归合并历次已折叠的工具名），让第 9 章的安全策略引擎在任意多次压缩之后依然能够准确识破并拦截外泄动作。
5. **多次 Tier-2 压缩的结构化合并与信息边界（`L124–L173`）**：如果直接把上一轮 Tier-2 生成的 `role: "user"` 摘要当成普通用户文本再次截成 140 字符，连续压缩两次就会把早期失败原因和磁盘卸载路径彻底压没！因此，[compactor.ts](../../code-examples/src/context/compactor.ts) 在消息上挂载了 `compactionSummary: CompactionHandoffState` 结构化字段，触发第二次及后续 Tier-2 压缩时直接归并前序 `objectives`、`recentFailures`（保留全部 `isError` 报错至多 8 条）、`offloadedPointers`（去重保留至多 12 条）与 `completedActions`（保留最近 12 条），避免“摘要套摘要”退化。但仍需坦诚其信息边界：确定性截断摘要必然丢失精确参数值与完整 Diff；对于跨数十步、状态全在仓库文件与测试里的长程编码任务，甚至不必硬做多次 Tier-2 压缩——可以改用第 2 章对比过的 **外层干净上下文循环（Ralph Wiggum Loop [8]）**，每次重开空白窗口直接读取磁盘规约与 Git 现状，彻底消除累积摘要失真（持久化状态见第 5 章）。
6. **灵活配置与模型原生压缩权衡**：正如第 1 章讨论的 `Freehand` 预印本（未经同行评审，数据为作者自报）消融实验所提示的，在 90% 窗口阈值强制触发自动压缩替换自管理记忆后，前沿强模型的任务分数大致持平，但整体成本上升约 **7%–19%**——硬阈值自动压缩对弱模型是有效的“防爆仓拐杖”，对前沿强模型的主要代价则是频繁打碎上下文缓存与额外压缩开销。生产级 Harness 应将压缩挂载在 `beforeModelCall` Hook 上（无侵入接入 `runAgentLoop`），按模型能力将水位线与触发策略做成可配置项，并为强模型暴露实时 Token 预算表与外部笔记工具（如 Manus 持续更新 `todo.md` 的做法 [4]），让模型能够自主把关键状态写入文件并在尾部复述锚定，正面化解 *Lost in the Middle* [1]。此外，OpenAI Codex 等运行时引入了**模型原生服务端压缩**（如 `/responses/compact`）[9]，由模型服务端将长对话与中间推理折叠为加密的不透明压缩载荷（`encrypted_content`）以降低纯文本摘要的信息损失；其工程权衡也同样清晰——高保真度换来的是强供应商绑定、不可跨模型迁移，且人类难以像审阅 Tier-2 结构化交接那样直接审计压缩内容，因此跨模型生产平台往往将客户端结构化压缩作为基线、把原生压缩作为单供应商长程编码的可选加速通道。

### 核心权衡：压缩与 KV Cache 的天生张力

写到这里，很多读者会敏锐地发现一个矛盾：**第 3.2 节刚说“绝对不能改写历史消息中间内容，否则会打断 KV Cache”，第 3.3 节的 Tier 1 和 Tier 2 压缩却都在改写历史消息！**

没错，这就是上下文工程里最核心的一对张力：**每次触发历史压缩，都会打断被改写位置之后的 KV Cache 前缀命中**（静态系统指令与工具 Schema 前缀仍可复用，但对话历史段需要重新 Prefill 并写入新缓存）。

正因为存在这笔“缓存重算税”，压缩策略绝不能做成**逐轮滑动窗口（每跑一轮就裁掉最老的 1 条消息）**——逐轮滑窗等于每一步都在主动引爆历史段缓存，既吃不到 0.1× 的 Cache Read 折扣，又要反复承担 1.25× 的 Cache Write 开销和 Prefill 延迟。

正确的做法是**迟滞批量触发（Batch Compaction with Hysteresis）**（工程经验）：

- 在上下文管理中拉开两个明显分离的水位线——当估算长度超过**高水位阈值**（`maxContextTokens`，如安全工作预算的 75%–85%）时才触发一次压缩，并一次性压回到**低水位目标**（`targetTokens`，如 `compactor.ts` 默认设为高水位的 70%，或在极长任务中设为安全预算的 40%–50%）。
- 在两次压缩之间的十几轮里，消息数组严格保持 Append-Only，持续稳吃高比例 KV Cache 命中；等到再次触及高水位，再做下一次批量清理。这种“低频大扫除 + 期间零扰动”的节奏，才能同时拿住 Context Rot 防护与 KV Cache 经济性两头的红利（图 3-2）。

![图 3-2：两级滞回上下文压缩与污点单调保留流程](../../assets/diagrams/ch03-two-tier-compaction.svg)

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
   上下文压缩只负责管好一次运行里的“工作内存”。如果你的系统试图把用户过去三个月的所有历史对话全部拼接到前缀里充当“记忆”，既会让缓存失效频繁，又会因为新旧事实冲突引发严重 Context Rot。跨会话的事实演进、时效淘汰与按需检索，应当交由独立的持久化记忆与混合检索层处理（详见第 5 章）。
5. **反模式五：让过时的模型补丁与代码目录树在静态前缀里只增不减（本书称作 Prompt Decay）**
   守住静态前缀稳定，并不意味着把 `AGENTS.md` / `CLAUDE.md` 当成永不清理的垃圾桶。Anthropic 在 2026 年 12 月的实践指南中逐项给出了常见可删减清单的理由 [10]：手工描述目录结构会很快过时（模型可直接读代码）、`"Think hard"` 等表述已交由 effort 档位控制、全大写 `IMPORTANT` / `MUST` 容易被模型过度宽泛套用、过细的分步说明与几个月前旧模型的排错补丁在新模型上往往不再需要，而格式类规范本就应交给 Linter 或 Hook。从本章上下文预算视角看（工程推断），把这些过期指令长期堆在静态前缀里，每一轮都在固定占用有限的注意力预算。应当只在静态前缀中保留代码库里看不出来的硬约束与精确运行命令，把确定性规范移交工具与 CI，并在每次升级底层模型时定期审计裁剪过期指令（如 Claude Code 的 `/doctor prompt-audit`）[10]。

上下文管住了“放进窗口的东西越少越精、前缀越稳越省”，但还有一个巨大的上下文消耗大户尚未拆解：**工具本身**。当一个企业 Agent 要对接上百个内部接口与领域规范时，如果直接把全部工具 Schema 和操作手册塞进静态前缀，前缀再稳定也会先一步把窗口压垮。下一章，我们将直面工具系统的设计与规模化难题——从 ACI 设计哲学，一直走到 2026 年的延迟工具发现、Code Mode 与 `SKILL.md` 渐进披露。

> **2026 生态版本快照**
>
> - **跨代不变的上下文定律**：有限注意力下的高信噪比原则、静态置顶 / 易变沉底的前缀排布、码点确定性工具排序、Append-Only 追加与迟滞批量压缩（严禁逐轮滑窗）、外部卸载指针实现可逆瘦身，以及 Tier-2 摘要时的轮次边界对齐与单调污点继承——只要主流推理仍基于自回归注意力与前缀 KV 复用，这些架构规则就不会过时。
> - **2026 平台参数与费率快照**：本章算例引用的 Anthropic 缓存折扣（读取 0.1×、5 分钟写入 1.25×、1 小时写入 2×）与 `tools → system → messages` 前缀层级、OpenAI 1,024-token 自动前缀缓存门槛、Claude Code 2026 年底的 `/doctor prompt-audit` 指令衰减检查 [10]，以及 2026 年主流前沿模型 200K–1M 级标称上下文窗口，均属于随厂商定价与模型世代演进的快照数据（一手文档索引见 [附录 B](../../appendix/appendix-b-references.md)）；做生产成本模型前请以目标供应商当季计费表和实测 `cacheReadTokens` 遥测为准。

---

## 动手练习

以下练习围绕前缀守卫、两级压缩与安全不变量展开，全部在 `code-examples/` 目录下以 `npm test` 离线验证：

1. **用 `PrefixStabilityGuard` 抓出隐形缓存杀手**：阅读 [context-manager.ts](../../code-examples/src/context/context-manager.ts)（`L65–L113`），核对 `buildStablePrefix` 如何借助 `compareCodePoint` 消除工具顺序抖动并生成 `prefixHash`。在 [core-and-context.test.ts](../../code-examples/tests/core-and-context.test.ts)（参考 `L261–L276`）中补充一条测试：连续 3 轮保持指令不变但交替打乱 `tools` 数组顺序，断言 `guard.record(...)` 始终返回 `cacheStable === true`、`invalidations === 0`；第 4 轮往 `projectContract` 末尾注入一个动态时间戳或请求编号，断言立刻返回 `cacheStable === false` 且 `invalidations === 1`。**验收目标**：执行 `npm test` 全绿，把“禁塞动态字段”变成一条不可绕过的 CI 回归护栏。
2. **校验 Tier-1 可逆卸载指针、有损标注与 CJK 体积估算**：阅读 [context-manager.ts](../../code-examples/src/context/context-manager.ts)（`L22–L40`）与 [compactor.ts](../../code-examples/src/context/compactor.ts)（`L71–L94`）。在 [core-and-context.test.ts](../../code-examples/tests/core-and-context.test.ts) 中构造包含两条超长历史工具输出（均超过 `prunedToolPreviewChars * 2`）的消息序列：第一条带 `offloadedPath: "/tmp/ci-run.log"`，第二条未落盘（不传 `offloadedPath`）。调用 `compactContext` 触发 `strategy === "tier1_tool_pruning"`，断言第一条裁剪后保留 `offloaded=/tmp/ci-run.log`、第二条显式标记 `lossy=true`；同时对一段含 200 个中文字符与 70 个 ASCII 字符的混合文本断言 `estimateTokens` 精确等于 `220`。**验收目标**：执行 `npm test` 全绿。
3. **压力测试连续两轮 Tier-2 压缩的结构化合并、单调污点继承与 `overBudget` 逃生舱**：打开 [compactor.ts](../../code-examples/src/context/compactor.ts) 与 [hardening-regression.test.ts](../../code-examples/tests/hardening-regression.test.ts)。编写一条多轮压缩回归用例：先触发第一次 Tier-2 压缩得到携带 `provenance: "untrusted_external"`、`compactedToolNames: ["read_secrets"]` 以及 `compactionSummary`（含失败记录与落盘指针）的摘要消息，再往后追加若干新对话轮次并触发**第二次** Tier-2 压缩；断言新摘要依然单调继承 `provenance === "untrusted_external"`、`compactedToolNames` 仍包含 `"read_secrets"`、首轮失败记录与 `offloadedPath` 指针依然完整，且保留尾窗首条消息绝不是孤立的 `role: "tool"`。最后再构造一条“仅含单个极大工具输出、即使回溯到索引 `0` 也无法拆分”的历史，断言返回 `compacted === false` 且 `overBudget === true`。**验收目标**：执行 `npm test` 全绿。

---

## 本章参考与出处

[1] Nelson F. Liu et al. (2023-07-06). *Lost in the Middle: How Language Models Use Long Contexts*. https://arxiv.org/abs/2307.03172 — 实证长上下文中任务准确率随关键信息位置呈 U 型曲线（首尾高、中间低），支撑本章关于多轮历史将关键事实推入“中间失忆带”的工程推断。

[2] Chroma Research (2025-07). *Context Rot: How Increasing Input Tokens Impacts LLM Performance*. https://www.trychroma.com/research/context-rot — 对 18 个主流前沿模型的实证评测显示，即使远未触及标称上下文窗口上限，输入增长仍会导致模型检索与推理准确率非均匀退化，支撑本章 Context Rot 核心论断。

[3] Anthropic (2025). *Effective context engineering for AI agents*. https://www.anthropic.com/research/effective-context-engineering-for-ai-agents — 系统阐述上下文作为有限注意力资源的工程方法（最小高信噪比 Token 集合、压缩、外部笔记与子 Agent 隔离），支撑本章上下文工程定义与压缩分层框架。

[4] Yichao "Peak" Ji / Manus (2025-07). *Context Engineering for AI Agents: Lessons from Building Manus*. https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus — 总结生产级上下文工程经验（KV Cache 命中率优先、Append-Only 仅追加、外部文件系统卸载、可逆压缩、保留错误痕迹与复述锚定），支撑本章前缀架构与反模式分析。

[5] Anthropic. *Prompt caching — Claude Platform Docs*. https://platform.claude.com/docs/en/build-with-claude/prompt-caching — 官方 Prompt Caching 规范，明确 `tools → system → messages` 缓存前缀层级、最小 Token 门槛、断点规则及计费倍率（Cache Read 为基准输入价的 0.1× 省 90%、5 分钟 TTL 写入为 1.25×、1 小时 TTL 写入为 2×），支撑本章成本算例、前缀层级与 TTL 选型分析。

[6] OpenAI. *Prompt caching — OpenAI API Docs*. https://developers.openai.com/api/docs/guides/prompt-caching — 说明自动前缀 Prompt Caching 机制、静态前缀置顶原则及其对首 Token 延迟与输入成本的优化作用，支撑本章静态置顶分层架构。

[7] Charles Packer et al. (2023-10-12). *MemGPT: Towards LLMs as Operating Systems*. https://arxiv.org/abs/2310.08560 — 借鉴操作系统虚拟内存分层思想管理主上下文与外部存储的换入换出，支撑本章将上下文窗口类比为高速工作内存的心智模型。

[8] Geoffrey Huntley (2025/2026). *Ralph Wiggum as a "software engineer"*. https://ghuntley.com/ralph/ — 支撑第 3.3 节关于在具备完整磁盘状态与测试验收的长程编码任务中，以“外层干净上下文重开”替代反复有损压缩的架构对照。

[9] Michael Bolin / OpenAI (2026-01-23). *Unrolling the Codex agent loop*. https://openai.com/index/unrolling-the-codex-agent-loop/ — 剖析 Codex 循环前缀稳定性与 `/responses/compact` 服务端不透明压缩载荷（`encrypted_content`）机制，支撑本章 3.3 节客户端结构化压缩与模型原生压缩的权衡分析。

[10] Lydia Hallie / Anthropic (2026-12-16). *Rethinking Claude Code best practices*. https://claude.dev/blog/rethinking-claude-code-best-practices/ — 支撑第 3.4 节反模式五关于清理过时目录树描述、全大写强调语与旧模型补丁，以及随模型升级使用 `/doctor prompt-audit` 审计仓库指令的一手实践指南。
