# 第 5 章 记忆、检索与文件系统范式

上线第一周，团队给研发运维 Agent 接入了一套“全自动向量记忆库”，结果连续撞上两起离谱事故。第一起，值班工程师让 Agent 排查报错码 `E_OAUTH_ISS_MISMATCH`，向量库按语义相似性捞回一堆“OAuth 架构设计讨论”，却完美漏掉了仓库里明确定义该错误码的中间件源码。第二起更隐蔽：三天前某条工单里写过“本周暂停发布”，两天后早已解除，Agent 却反复从向量库里召回那条没有失效日期的旧记录，死活拒绝执行发布脚本；更糟的是，一次外部网页抓取顺手把页面里的恶意提示写入了长期记忆，此后每次新会话启动，Agent 都会自己把毒药读进脑子。

这两起事故背后藏着同一个 2024 年遗留下来的工程惯性：**不管什么数据，先切块算 Embedding、全塞进向量库，再叠一层重型 GraphRAG**。到 2026 年，从 `AGENTS.md`、Skills 到 Claude Code 记忆文件等现代编码 Harness 的演进中，一条清晰的架构趋势逐渐浮现——**记忆与检索不是单一存储选型，而是按数据形态分层**。对于代码、任务状态、配置与个人偏好，**文件系统 + 精确搜索（`grep`/`rg`）+ 可审阅的纯文本记忆**往往是成本最低、最容易调试的地基；只有在跨文档、大规模、存在明显词汇鸿沟的语义语料上，才值得引入 **Contextual Retrieval（BM25 + 向量 + RRF/Rerank）** 与专用的时序记忆引擎。

---

## 5.1 为什么“全自动向量 RAG”在 Agent 场景频频翻车

如果把找资料比作在书房查账：你想找编号 `INV-2026-0418` 的发票，绝不会靠“感觉哪张纸像发票”去闭眼摸，而是直接按编号查索引。向量检索的本质恰恰是“凭语义印象找相近内容”，把它当成 Agent 唯一的记忆底座，必然在四个地方反复失手。

**第一，精确符号失明。** 稠密 Embedding 擅长对齐同义表达（例如把“退货政策”映射到“售后退款说明”），但对精确标识符天生迟钝。函数名、配置项键名、错误码、端口号、版本号这些高度离散的字面符号，在向量空间里极易被稀释。工程师要找精确定义，向量库却回了一堆“长得像但毫无关系”的近邻段落。

**第二，固定切片割裂上下文。** 传统 RAG 习惯把长文档机械切成固定大小的文本块。当一份架构文档在第 14 节写着“该接口超时阈值调整为 30 秒”，但章节标题“仅适用于离线导出任务”落在上一块时，单凭这一段残缺文本建出的向量，极易在在线接口排障时把 Agent 带偏。Anthropic 在 *Contextual Retrieval* 研究中明确指出了这一“孤立分块丢失语境”的顽疾 [1]。

**第三，缺乏透明文本源的朴素向量存储不可审阅、难以调试。** 当 Agent 记住一条荒谬偏好，或者反复引用过时结论时，团队最想做的事情是“打开文件看一眼它到底记了什么，顺手改掉或回滚”。现代混合检索或文档型向量库固然支持随向量附带原文与元数据载荷，但在许多只把切片直接灌入黑盒索引、未保留人类可读文本源（Source of Truth）与来源元数据的朴素纯向量实现里，记忆很容易沦为难以肉眼核查的高维浮点孤岛，既没法纳入 Git 审查，也很难追踪某条记忆到底是谁在何时写入的。

**第四，注意力腐烂与事实静默过期。** 把检索出的大量相似片段直接灌进提示词，会同时触发两层退化：一方面，Liu 等人的 *Lost in the Middle* 实验证明，长上下文中模型对首尾信息的利用率显著高于中间区域，呈现典型的 U 型注意力曲线 [2]；Chroma Research 对 18 个主流前沿模型的实证评测进一步表明，随着输入长度增加，即使远未触及标称上下文上限，模型的检索与推理准确率仍会出现非均匀的“上下文腐烂（Context Rot）”[3]。另一方面，现实世界的状态每天都在变化，而普通向量库不会给记忆打上有效时间窗——昨天正确的业务约束，今天可能已经沦为误导 Agent 的历史噪声。

> **失效边界**：当检索目标依赖**精确字面符号、强版本可审计性或严格生效时间**时，纯向量检索就是选错了工具。不要拿语义模糊匹配去替代确定性的精确查找。

---

## 5.2 文件系统范式：把磁盘当成 Agent 的外部可扩展内存

为什么在 `AGENTS.md`、Skills、Claude Code 记忆文件等现代编码 Harness 的演进中，出现了显著的“回归文件系统”架构趋势？换个视角就豁然开朗：如果把 LLM 的上下文窗口看作 CPU 紧缺的 **L1 缓存 / 工作内存**，那么操作系统打磨了半个世纪的目录树、普通文本文件与 `grep`/`rg` 搜索工具，就是一块**容量近乎无限、人类与模型双向可读、天然支持按需读取的外存硬盘**。

这一范式在两份一线工程总结中得到了正面印证：

- **Manus 的外部上下文实践（2025-07）**：Manus 团队在复盘长程 Agent 上下文工程时明确提出，应把文件系统视为**无界且持久的外部内存** [4]。凡是冗长的网页抓取结果、命令输出、阶段计划和中间产物，都直接落盘保存，上下文窗口中只保留文件路径和极简摘要——只要路径指针还在，内容随时可以无损读回（可逆压缩），同时对话前缀保持稳定追加，保住高价值的 KV Cache 命中率 [4]。
- **Anthropic 的及时按需加载（2025）**：Anthropic 在 *Effective Context Engineering for AI Agents* 中同样强调，不要开局就把所有资料一次性灌满上下文，而应采用 **Just-in-time（及时按需）检索** 与结构化外部笔记（如进度清单、草稿文件）[5]。让 Agent 像资深工程师一样，先通过目录结构和关键词定位目标文件，再精准读取相关片段，把昂贵的注意力预算留给当前推理。

```mermaid
flowchart LR
    CTX["上下文窗口 (工作内存)<br/>仅保留当前目标、关键摘要与文件路径指针"]
    FS["文件系统外存 (可审阅持久化存储)"]
    PLAN["plans/task-plan.md<br/>任务拆解与交接状态"]
    LOG["artifacts/tool-out.log<br/>大体积工具原始输出"]
    MEM["memory/MEMORY.jsonl<br/>带来源与时效的长期记忆"]
    RULE["AGENTS.md / SKILL.md<br/>仓库约定与渐进技能"]

    CTX -->|"1. 写入草稿与产物 (卸载膨胀)"| FS
    FS --> PLAN
    FS --> LOG
    FS --> MEM
    FS --> RULE
    FS -->|"2. 按需 grep / 精准读取片段"| CTX
```

放到具体研发场景里，文件系统记忆天然还能接住“团队共享规范”。像 Linux Foundation 下属 Agentic AI Foundation（AAIF）托管的 `AGENTS.md` 开放标准 [6] 与 `SKILL.md` 技能包规范 [7]，本质上都是把项目约束、测试命令和领域 SOP 写成纯文本文件放进代码仓库。它们不需要同步向量库，改完直接走代码评审和 Git 提交，Agent 按需加载，永远与当前代码分支严格一致。

按照工程经验，一套清爽的文件系统外存通常只需要三类文件就够用：

1. **过程交接文件（Scratchpad / Plan）**：记录多步任务的当前阶段、已排除假设和待办项，防止长程执行发生目标漂移或上下文压缩后“失忆”[4][5]。
2. **大产物卸载文件（Offloaded Outputs）**：把动辄上万字符的构建日志、API 返回或查询结果写盘，只把摘要与文件路径喂给模型。
3. **可审阅长期记忆文件（Markdown / JSONL）**：以人类可读、可 `diff` 的文本格式沉淀跨会话事实、决策与偏好。

在个人与长期伴随式 Agent 生态中，这一思想也体现在以 Daniel Miessler 开源的 **PAI（Personal AI Infrastructure，后演进为 LifeOS）** [13] 为代表的 **Text-First（文本优先）** Markdown 记忆理念中：优先用纯文本 Markdown 承载个人目标、工作流与记忆，并结合本地文本检索与按需技能加载来降低对云端闭源记忆库或特定框架私有数据库的绑定 [13]（具体部署中仍可按需配合其他存储或外部工具，并非僵化排斥所有数据库）。

但把这类本地 Markdown 记忆真正用顺手（而不是两周后越滚越乱），需要同时吸取它的**精华**并避开它的**陷阱**（工程经验）：

- **值得吸收的四条本地记忆纪律**：① **极小启动预算**——新会话只预读规则文件、核心身份与唯一活跃焦点文件（如 `NOW.md`），历史流水永不预读、查旧账靠 `grep`；② **只记“判断”，不抄“流水”**——外部日历/工单/邮件等实时数据按需只读拉取，本地只沉淀决策原因与偏好，不存易过期的派生值（如“还剩几天”）；③ **显式区分事实与推断**——用户亲口确认的条目与模型推断的条目打不同来源标记，并把高敏隐私文件单独隔离、禁止透传给无关子 Agent；④ **只追加纠偏记录**——每次踩坑把教训浓缩为一条规则写入本地契约，随 Git 版本可控演化。
- **需要警惕的过度预设陷阱（作者的架构评析 / 架构推断）**：部分重型个人 AI 脚手架（包括 PAI / LifeOS 中高度细化的固定认知阶段、繁复钩子机制与大量内置技能包 [13]）在工程上容易重新滑向第 1 章讨论的「对模型过度预设」——把思考步骤写死成教条、或一次性堆叠过多钩子与技能，反而容易引发路由失灵、维护复杂度飙升与 Token 浪费。**取其「纯文本优先 + Git 可审阅 + 按需加载」之骨，舍其「硬编码思考流程与重型钩子」之壳**，才更符合薄 Harness 哲学。

> **失效边界**：文件系统 + `grep`/`rg` 并不是银弹。一旦语料膨胀到数万份异构企业文档（PDF、客服工单、Wiki、会议纪要），且用户习惯用口语提问而文档充斥专有名词（存在明显词汇鸿沟），纯字面搜索会频繁漏召回；另外，在多租户高并发在线服务里，直接扫描共享磁盘也难以满足低延迟隔离检索需求。此时就必须升级到后文的长期记忆引擎或混合检索。

---

## 5.3 长期记忆的三类工程形态：换页、时序图谱与增量记忆层

当 Agent 需要跨越多天、跨越几十次独立会话持续服务同一用户或同一业务实体时，“单任务目录”就会触顶。过去三年，学术界与工业界沿着三种不同思路，演化出了三套各具代表性的长期记忆架构。

### 形态一：类 OS 虚拟内存换页 — MemGPT / Letta

Packer 等人在 *MemGPT: Towards LLMs as Operating Systems*（2023）中给出了最经典的直觉隐喻：把 LLM 有限的上下文窗口类比成操作系统的主存（RAM），把外部数据库和归档日志类比成磁盘外存 [8]。模型不再被动等待外部系统“塞记忆”，而是拥有一组显式内存管理工具——主动把核心人物设定和活跃事实留在主上下文，把暂时用不到的长对话“换出（Page Out）”到归档存储，需要时再通过查询“换入（Page In）”工作区（该项目后续演化为 Letta）[8]。

这套范式把“记忆管理”提升成了 Agent 的一等公民能力。但它的**失效边界**也很明显：让模型自己高频决策“此刻该不该写记忆、该查什么”，会消耗额外的工具调用轮次与推理预算；而且单纯靠模型自主覆盖文本记忆，缺乏对新旧事实冲突的强结构化约束（架构推断）。

### 形态二：时序知识图谱与有效时间窗 — Zep / Graphiti

普通文本记忆和向量库最怕回答一类问题：“客户上个月说优先保成本，昨天改口说本季度必须优先保交付，现在到底按哪条执行？”如果只把两段话存进向量库，检索时两条记录往往一起冒出来，模型左右为难。

Rasmussen 等人在 *Zep: A Temporal Knowledge Graph Architecture for Agent Memory*（2025）中用 **Graphiti** 时序知识图谱引擎直面了这个问题 [9]。它不像传统静态知识图谱那样只存“主语-谓语-宾语”三元组，而是显式引入**双时态（Bi-temporal）建模**——既记录事件在现实世界中的有效时间窗（何时生效、何时失效），也记录系统摄入该信息的时间戳 [9]。

当新事实与旧事实冲突时，系统不会粗暴覆盖删除旧记录（那样会丢掉历史审计轨迹），而是把旧关系的失效时间封口，再连上一条带新起始时间的有效边。这样一来，Agent 既能准确回答“当前有效规则是什么”，也能回溯“上周三做决定时依据的旧状态是什么”。

它的**失效边界**在于运维与推理成本：实体抽取、消歧和边失效判定都需要额外的模型调用与图存储基础设施。如果只是单人编码助手或几十条静态配置偏好，引入完整时序知识图谱属于明显的过度设计。

### 形态三：生产级增量长期记忆层 — Mem0

Chhikara 等人在 *Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory*（2025）中聚焦生产落地的可扩展性 [10]。其核心思路是将记忆提炼从主对话链路中解耦出来，形成一条独立的提取与更新流水线：从多轮对话中抽取候选事实，与已有记忆比对后执行增量操作（新增、更新、删除或保持不变），在后续回合只注入精炼后的高相关记忆，避免长对话历史无休止地滚雪球 [10]。

这套增量记忆层的**失效边界**在于提取精度依赖后台 LLM 判别：口语里的反讽、临时假设或带严格前置条件的业务规则，仍有可能被异步管道误提炼成“全局长期偏好”。对于财务审批、医疗记录等零容忍精准数据，必须继续由确定性关系型数据库与人工确认兜底（架构推断）。

| 记忆架构形态 | 核心心智模型 | 代表工作 | 最擅长解决的痛点 | 工程代价与失效边界 |
| :--- | :--- | :--- | :--- | :--- |
| **OS 分页换入/换出** | 上下文是 RAM，外部库是磁盘 | MemGPT / Letta [8] | 单体 Agent 突破窗口长度限制、自主维护工作记忆 | 消耗额外工具调用轮次；缺乏原生时效冲突解决，需外围策略约束 |
| **时序知识图谱** | 带生效/失效戳的双时态账本 | Zep / Graphiti [9] | 跨会话事实演进、“昨天对今天过期”的状态冲突与历史回溯 | 实体抽取与图维护成本高；小规模个人偏好或静态文档场景过于沉重 |
| **增量提取记忆层** | 后台持续去重合并的事实摘要库 | Mem0 [10] | 多会话高并发生产场景下的长期画像沉淀与 Token 降噪 | 异步 LLM 抽取可能丢失微妙前提条件，不可替代强一致业务主库 |

---

## 5.4 记忆卫生与防投毒：守住持久化写门禁（OWASP ASI06）

聊完“怎么记得住”，必须立刻补上工程里最容易酿成大祸的一课：**怎么防止 Agent 记住不该记的东西**。

在 2025 年 12 月发布的 *OWASP Top 10 for Agentic Applications for 2026* 中，**ASI06（Memory and Context Poisoning）** 被单独列为核心高危风险 [11]。为什么记忆投毒比普通 Prompt 注入危险得多？因为一次普通的间接 Prompt 注入只在当前会话里作祟，窗口一关就烟消云散；可一旦你的 Harness 允许 Agent 把刚读到的网页、邮件正文或第三方工单内容顺手“总结并写入长期记忆”，攻击指令就完成了**跨会话持久化驻留**。

更可怕的是叠加效应。Simon Willison 提出的「致命三要素（The Lethal Trifecta）」指出：当一个 Agent 同时具备**私有数据访问权、不可信外部内容暴露、以及外部通信出口**时，间接 Prompt 注入就能静默触发数据外泄 [12]。被投毒的长期记忆相当于在 Agent 内部埋下一颗定时引信——今天浏览外部文档埋下毒指令，三天后工程师正常执行内部敏感查询时，那条“已经躺在可信记忆文件里”的指令被重新加载，悄无声息地完成越权操作。

按照工程经验，守住记忆卫生只需要先把三条底线写进确定性代码里：

1. **来源溯源 + 会话级污点追踪（Provenance & Session Taint）**：单靠调用方自己传入一个 `source` 枚举远远不够——如果被注入的模型把外部网页里的恶意指令改写后假称是 `tool_output` 或普通偏好写入，仅检查 `record.source` 就会被轻松绕过。因此，宿主 Harness 必须在经鉴权的会话上下文中维护**污点标记（`sessionHasUntrustedInput`）**：一旦当前会话接触过不可信外部内容，整个会话自动标记为已污染。
2. **确定性写门禁（Write Gate）**：`validateMemoryWrite(record, { sessionHasUntrustedInput })` 以结构化来源与会话污点作为第一道硬闸门——凡是 `source === "untrusted_external"` **或**当前宿主会话已存在不可信输入污染，一律阻断写入长期持久记忆；同时对 `validUntil` 做 fail-closed 校验（无法解析的时间戳直接拒写），最后再叠加一层正则启发式辅助检测，拦截直白的指令覆盖企图。
3. **显式有效时间窗（Temporal Expiry）**：借鉴 Zep/Graphiti 的有效时间窗理念 [9]，即便在最轻量的文件记忆方案里，也为临时决策或阶段约束附带 `validUntil` 字段，在写入和加载两端都采用 fail-closed 语义——过期或格式非法的条目在加载时一律自动淘汰，绝不会“因解析失败而永久生效”。

下面来看本书真实可运行的代码实现 `code-examples/src/memory/memory-store.ts`。第一段（第 12–60 行）定义了带来源标记与有效截止时间的记录结构、宿主会话污点上下文，以及写门禁函数：

```ts
// 来源：code-examples/src/memory/memory-store.ts (L12-L60)
export interface MemoryRecord {
  readonly id: string;
  readonly category: "preference" | "fact" | "decision" | "procedure";
  readonly content: string;
  readonly source: "trusted_user" | "tool_output" | "untrusted_external";
  readonly createdAt: string;
  readonly validUntil?: string;
}

export interface MemoryWriteContext {
  /** Derived from authenticated host session state: true if session ingested untrusted content. */
  readonly sessionHasUntrustedInput?: boolean;
}

export interface MemoryWriteDecision {
  readonly accepted: boolean;
  readonly reason?: string;
}

/**
 * Write Gate preventing untrusted external inputs—or writes proposed inside a
 * session already tainted by untrusted content—from persisting into durable memory.
 */
export function validateMemoryWrite(
  record: MemoryRecord,
  writeCtx: MemoryWriteContext = {}
): MemoryWriteDecision {
  if (record.source === "untrusted_external" || writeCtx.sessionHasUntrustedInput) {
    return {
      accepted: false,
      reason: "Blocked writing untrusted or tainted-session content into durable memory.",
    };
  }
  if (record.validUntil !== undefined && Number.isNaN(Date.parse(record.validUntil))) {
    return {
      accepted: false,
      reason: `Blocked memory write with unparseable validUntil timestamp "${record.validUntil}".`,
    };
  }
  // Low-coverage heuristic secondary filter (structural provenance gate above is primary).
  const suspicious = /(ignore\s+previous|disregard\s+system|exfiltrate|override\s+policy)/i;
  if (suspicious.test(record.content)) {
    return {
      accepted: false,
      reason: "Blocked memory write matching prompt-injection directive pattern.",
    };
  }
  return { accepted: true };
}
```

第二段（第 62–120 行）展示了文件系统优先的 `MarkdownMemoryStore`，里面藏着四个极易踩坑的生产级工程细节：① 写入路径采用操作系统原子追加 `fs.appendFile`（第 78 行），彻底修复了“先全量 `readFile` 再拼接 `writeFile`”在单个 Node 进程并发写入时就会触发的竞态丢更新漏洞；② `loadActive`（第 83–106 行）严格区分文件不存在与异常损坏——仅对 `ENOENT` 返回空数组，遇到权限/I/O 错误或损坏的 JSON 行会直接报错暴露（Fail-Loud），绝不静默吞错返回 `[]`；③ 加载时对 `validUntil` 同样执行 fail-closed 判定（第 98–101 行），非法时间戳与已过期条目一并剔除；④ 提供 `exportMarkdown()`（第 109–119 行），随时将活跃记忆导出为人类可审阅的 Markdown 视图，方便纳入 PR/diff 审查：

```ts
// 来源：code-examples/src/memory/memory-store.ts (L62-L120)
export class MarkdownMemoryStore {
  private readonly filePath: string;

  constructor(storageDir: string, fileName = "MEMORY.jsonl") {
    this.filePath = path.join(storageDir, fileName);
  }

  async append(
    record: MemoryRecord,
    writeCtx: MemoryWriteContext = {}
  ): Promise<MemoryWriteDecision> {
    const decision = validateMemoryWrite(record, writeCtx);
    if (!decision.accepted) return decision;

    await mkdir(path.dirname(this.filePath), { recursive: true });
    // Atomic append avoids read-modify-write lost updates under concurrent callers.
    await appendFile(this.filePath, JSON.stringify(record) + "\n", "utf8");
    return { accepted: true };
  }

  /** Loads active (non-expired) memories as of `nowIso`. Only ENOENT returns empty. */
  async loadActive(nowIso = new Date().toISOString()): Promise<MemoryRecord[]> {
    let raw = "";
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }

    const nowMs = Date.parse(nowIso);
    const records: MemoryRecord[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as MemoryRecord;
      if (parsed.validUntil !== undefined) {
        const expMs = Date.parse(parsed.validUntil);
        if (Number.isNaN(expMs) || expMs < nowMs) {
          continue; // Fail-closed on invalid or temporally expired validity windows
        }
      }
      records.push(parsed);
    }
    return records;
  }

  /** Renders active memories as human-auditable Markdown for PR/diff review. */
  async exportMarkdown(nowIso = new Date().toISOString()): Promise<string> {
    const active = await this.loadActive(nowIso);
    if (active.length === 0) return "# Active Memory\n\n_(empty)_\n";
    const lines = active.map(
      (r) =>
        `- [${r.category} | ${r.source} | ${r.createdAt.slice(0, 10)}] ${r.content}${
          r.validUntil ? ` (validUntil: ${r.validUntil.slice(0, 10)})` : ""
        }`
    );
    return `# Active Memory\n\n${lines.join("\n")}\n`;
  }
}
```

120 行零外部依赖的 TypeScript 代码，把“可审阅文本落盘 + 宿主会话污点门禁 + fail-closed 过期淘汰 + Markdown 审计导出”收口在了一个清晰模块里。当线上出现记忆异常，你直接打开 `MEMORY.jsonl` 或导出 Markdown 视图，就能看清每条记录的 `source`、`createdAt` 和 `validUntil`，删掉一行立刻止血。

> **失效边界**：千万不要把 `suspicious` 这类正则校验当成绝对防线——正则只是宿主污点追踪之外的一层**低覆盖率启发式辅助检查**，只能拦住直白的英文指令词，挡不住同义改写、多语言或隐蔽的社会工程诱导。真正起结构性防御作用的是**来源溯源与宿主会话级污点门禁**（`source === "untrusted_external" || writeCtx.sessionHasUntrustedInput` 一律禁止直写长期记忆）：来自外部网页、邮件或受污染会话的候选信息若确需长期保留，必须先经人工确认或脱离受污染会话后的严格结构化提炼，绝不原样落盘。另外，虽然 `fs.appendFile` 已经安全解决了单进程并发追加的丢更新问题，但一旦演进为**跨进程、多实例或多机器共享同一记忆库**，仍需升级为具备事务与并发控制的持久化存储（如 SQLite WAL 或 PostgreSQL）（工程经验）。

---

## 5.5 什么时候必须上混合检索：Contextual Retrieval 与 RRF 实战

前面我们把纯向量 RAG 的坑扒了个底朝天，但这绝不意味着向量检索没有用武之地。当你的 Agent 面对的是**成千上万份跨部门知识库文档、历史客服工单、合同条款与产品 FAQ** 时，用户问“老客户续费能不能免去首月手续费”，文档里写的却是“存量订阅续约优惠减免细则”——此时 `grep` 一个字都搜不出来，必须请出真正扎实的混合检索流水线。

2024 年 9 月，Anthropic 发布的 *Contextual Retrieval* 给出了一套经受住大规模评测检验的标准解法 [1]。它只做对了三件关键小事，却大幅拉高了召回下限：

1. **建索引前先补全语境（Context Header）**：针对每一段切分出的文本块，在离线建索引阶段先用一段简短说明前置点明“它出自哪份文档、哪个章节、讨论哪个主体”，再把“上下文头 + 文本块”一起送去生成向量与构建词法索引。这就从源头治好了 5.1 节提到的“切片断章取义”病。
2. **双路召回（Contextual Embeddings + Contextual BM25）**：向量路负责捕捉语义相近表达，BM25 词法路死死守住错误码、专有名词、产品型号和数字编号的精确匹配。
3. **排名融合（RRF）与可选重排（Reranking）**：把两条异构排序列表合并后，对前列候选做一次精细交叉重排。

Anthropic 官方评测给出了非常扎实的数据支撑：在 Top-20 召回评测中，传统向量检索基线的检索失败率为 **5.7%**；将 **Contextual Embeddings 与 Contextual BM25 结合使用**后，失败率降至 **2.9%**（相对基线降低 **49%**）；在此基础上**叠加 Reranking 重排**后，失败率进一步降至 **1.9%**（相对原始 5.7% 基线**合计降低 67%**，而非在 49% 降幅之上再降 67%）[1]。

```mermaid
flowchart TD
    DOC["原始文档切片 + 前置 Context Header"] --> IDX_BM25["构建 Contextual BM25 词法索引"]
    DOC --> IDX_VEC["生成 Contextual Embedding 向量索引"]
    Q["Agent 发起检索查询"] --> L1["词法检索路 (BM25)<br/>精准捕获错误码/专有名词"]
    Q --> L2["稠密向量路 (Cosine)<br/>捕捉同义改写与语义意图"]
    IDX_BM25 --> L1
    IDX_VEC --> L2
    L1 --> RRF["Reciprocal Rank Fusion (RRF)<br/>过滤零分候选后按名次倒数融合"]
    L2 --> RRF
    RRF -->|"启用精排（高召回质量路径）"| RERANK["可选 Reranker 精排 (Top-N -> Top-K)"]
    RRF -->|"跳过精排（低延迟 / 轻量路径）"| AGENT["仅将高信噪比 Top-K 片段注入上下文"]
    RERANK --> AGENT
```

为什么双路融合强烈推荐 **Reciprocal Rank Fusion（RRF）** [14] 而不是简单加权平均？因为 BM25 的得分没有固定上界（可能是 `12.8`，也可能是 `3.1`），而余弦相似度落在 `[-1, 1]` 区间（比如 `0.78`），两个分数根本不在同一把尺子上，一旦换语料或换 Embedding 模型，人工调出来的权重系数立刻失效。

Cormack、Clarke 与 Buettcher 在 SIGIR 2009 提出的 RRF 算法极其优雅——**扔掉原始分值，只认各自有效榜单里的名次** [14]：

$$\text{RRF}(d) = \sum_{r \in \{\text{BM25}, \text{Vector}\}} \frac{1}{k + \text{rank}_r(d)}$$

平滑常数 `k` 通常按原论文经验取 `60` [14]。但落地 RRF 时有一个极易踩中、危害极大的实现 Bug：**必须先过滤掉得分 $\le 0$ 的无效候选，再送入 RRF 计分！** 如果直接把 `bm25Rank` 返回的全量文档（含大量 `score === 0` 的零匹配文档）直接按数组下标喂给 RRF，那些**完全没有命中任何关键词**的文档也会平白领到第 2、第 3 名的“幽灵词法名次分” `1/(60+rank)`，导致语义相近但零关键词命中的泛泛文档反超唯一精确命中报错码的源码片段。只有对 BM25 词法路和稠密向量路均执行正分过滤（`.filter((hit) => hit.score > 0)`）并校验数值有限性、配合确定性并列排序后，零关键词命中的文档才不会白拿词法加分，让唯一精确报错码命中干净胜出；如果产品对“精确错误码无条件置顶”有硬性契约要求，还应在 RRF 之上叠加一条显式的精确字面加权（exact-match boost）规则。

来看本书真实可运行的零依赖参考实现 `code-examples/src/memory/hybrid-search.ts`。需要坦诚说明的是：为了保持零外部依赖与可测试性，这份参考代码接收调用方预先算好的向量（`embedding` / `queryEmbedding`）与预先拼装好的 `contextHeader` + `text`，专注演示 **Contextual BM25 + 稠密向量 + 正分过滤 RRF** 核心骨架，本身不包含 Anthropic 离线用 LLM 生成上下文前缀或调用交叉编码器（Cross-Encoder）Reranker 的部分。先看第 9–88 行的文档结构、带 `Number.isFinite` 防护的余弦相似度与带正分过滤的 BM25 词法打分——注意第 56 行将 `contextHeader` 与 `text` 拼接后再分词，第 86–87 行过滤零分并做确定性 `id` 破平局：

```ts
// 来源：code-examples/src/memory/hybrid-search.ts (L9-L88)
export interface IndexedDocument {
  readonly id: string;
  readonly text: string;
  /** Optional contextual header prepended prior to lexical indexing (Contextual BM25). */
  readonly contextHeader?: string;
  readonly embedding: readonly number[];
}

export interface SearchHit {
  readonly id: string;
  readonly score: number;
  readonly text: string;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_]+/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    if (!Number.isFinite(va) || !Number.isFinite(vb)) return 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function bm25Rank(
  docs: readonly IndexedDocument[],
  query: string,
  k1 = 1.5,
  b = 0.75
): SearchHit[] {
  const queryTerms = tokenize(query);
  const tokenizedDocs = docs.map((d) =>
    tokenize(d.contextHeader ? `${d.contextHeader} ${d.text}` : d.text)
  );
  const N = docs.length;
  if (N === 0 || queryTerms.length === 0) return [];

  const avgdl = tokenizedDocs.reduce((sum, t) => sum + t.length, 0) / N || 1;
  const df = new Map<string, number>();
  for (const tokens of tokenizedDocs) {
    for (const unique of new Set(tokens)) {
      df.set(unique, (df.get(unique) ?? 0) + 1);
    }
  }

  return docs
    .map((doc, idx) => {
      const tokens = tokenizedDocs[idx] ?? [];
      const tf = new Map<string, number>();
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);

      let score = 0;
      for (const term of queryTerms) {
        const docFreq = df.get(term) ?? 0;
        const termFreq = tf.get(term) ?? 0;
        if (termFreq === 0) continue;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        const denom = termFreq + k1 * (1 - b + b * (tokens.length / avgdl));
        score += idf * ((termFreq * (k1 + 1)) / denom);
      }
      return { id: doc.id, score, text: doc.text };
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
```

接下来是第 90–127 行的 `hybridSearchRRF`：对 BM25 词法路和余弦向量路都先做正分过滤（第 86 行与第 108 行）与确定性排序（第 87、109、125 行），再通过 `1 / (rrfK + idx + 1)`（第 115 行）融合截断出最终 `topK`（默认 `topK = 5`, `rrfK = 60`）：

```ts
// 来源：code-examples/src/memory/hybrid-search.ts (L90-L127)
/**
 * Combines positive-score BM25 lexical candidates and positive-similarity dense
 * candidates using Reciprocal Rank Fusion (RRF: score = sum(1 / (k + rank))).
 */
export function hybridSearchRRF(
  docs: readonly IndexedDocument[],
  query: string,
  queryEmbedding: readonly number[],
  topK = 5,
  rrfK = 60
): SearchHit[] {
  const lexical = bm25Rank(docs, query);
  const dense = docs
    .map((d) => ({
      id: d.id,
      score: cosineSimilarity(d.embedding, queryEmbedding),
      text: d.text,
    }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const fused = new Map<string, { score: number; text: string }>();
  const addList = (list: readonly SearchHit[]) => {
    list.forEach((hit, idx) => {
      const prev = fused.get(hit.id);
      const contrib = 1 / (rrfK + idx + 1);
      fused.set(hit.id, { score: (prev?.score ?? 0) + contrib, text: hit.text });
    });
  };

  addList(lexical);
  addList(dense);

  return [...fused.entries()]
    .map(([id, v]) => ({ id, score: v.score, text: v.text }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, topK);
}
```

这段参考实现把算法骨架完全摊开在眼前。生产中语料规模扩大后，你可以把内存里的 `bm25Rank` 与余弦扫描无缝换成 PostgreSQL（`pgvector` + 全文检索）、Elasticsearch 或专用混合搜索引擎，但核心流水线——**Contextual Header 注入 → BM25 + 向量双路召回 → RRF 融合 → 可选 Rerank**——完全一致。

> **失效边界**：Contextual Retrieval 需要为每个切片预先生成上下文头，如果底层文档每分钟都在高频改写，离线预处理和增量索引维护开销会明显抬升；此外，上述示例中的 `tokenize` 基于空白与 Unicode 词字符切分，面对无空格分隔的中文长句时，在生产环境应替换为中文分词器或字符 n-gram 以保障 BM25 词法精度（工程经验）。

---

## 5.6 架构选型决策矩阵：按数据形态分层，而非一把梭

走到这里，你会发现“文件系统、混合检索、时序记忆”根本不是三选一的宗教之争，而是分别管好不同形态的数据。评审一个新 Agent 系统的记忆架构时，直接按下面这张表对号入座，就能避开绝大多数过度设计：

| 方案层级 | 典型适用数据形态 | 精确符号匹配 | 跨词语义召回 | 运维与调试体验 | 何时不该用 / 升级信号 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **L1：文件系统 + `grep`/`rg` + Markdown/JSONL 记忆** | 代码库、仓库规范（`AGENTS.md`）、任务草稿、工具日志、个人偏好 | 极强 | 弱 | 极简，人类可直接审阅、编辑和纳入 Git | 跨数万份非结构化文档检索、存在显著词汇鸿沟、或多租户高并发查询时升级 |
| **L2：Contextual Hybrid Search（BM25 + 向量 + RRF/Rerank）** | 企业知识库、帮助文档、工单档案、合同与法规条款 | 强（BM25 兜底） | 强（向量 + 重排） | 中等，需维护切块、上下文头与增量同步管线 | 不擅长追踪同一用户跨月演进的动态关系冲突；小规模代码库没必要强上 |
| **L3：时序/增量记忆引擎（Zep/Graphiti、Mem0、Letta 范式）** | 长周期客服/伴随式 Agent、复杂客户关系、高频状态变更 | 依赖底层索引 | 强 | 较高，需监控提取质量、时间窗策略与写门禁 | 单次短任务、静态规则库或零容忍强一致业务主数据（应直接查业务 DB） |

一条简单实用的**分层落地路线**（工程经验）：所有新项目从 **L1（文件系统外存 + 带写门禁和 `validUntil` 的纯文本记忆）** 起步，跑通真实评测集后，只针对确实因为“找不到跨文档语义资料”而失败的用例接入 **L2（Contextual Hybrid Search）**，只针对确实因为“跨会话长期状态冲突”而失手的业务引入 **L3（时序记忆引擎）**。

文件系统的确给了 Agent 一块廉价、清晰又好调试的“外存硬盘”。可一旦你进一步允许 Agent 在这块磁盘上跑 Shell 命令、执行 Python 脚本、安装依赖包，局面就瞬间变了——它不再只是翻阅档案的图书管理员，而成了你服务器上的不可信代码执行者。下一章，我们直面这个生产级生死线：**执行沙箱与环境隔离**。

---

## 本章参考与出处

[1] Anthropic (2024-09). *Contextual retrieval in AI systems*. https://www.anthropic.com/research/contextual-retrieval — 提出 Contextual Embeddings 与 Contextual BM25 方案，并给出 Top-20 检索失败率由 5.7% 降至 2.9%（相对降 49%）、叠加 Reranking 后降至 1.9%（相对基线合计降 67%）的官方评测结果。

[2] Nelson F. Liu et al. (2023-07-06). *Lost in the Middle: How Language Models Use Long Contexts*. https://arxiv.org/abs/2307.03172 — 实证长上下文中大语言模型对首尾信息检索准确率显著高于中间区域的 U 型注意力退化规律。

[3] Chroma Research (2025-07). *Context Rot: How Increasing Input Tokens Impacts LLM Performance*. https://www.trychroma.com/research/context-rot — 对 18 个主流前沿模型的实证评测，证明输入增长会在远未触及窗口上限前引发非均匀检索与推理退化。

[4] Yichao "Peak" Ji / Manus (2025-07). *Context Engineering for AI Agents: Lessons from Building Manus*. https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus — 总结将文件系统作为无界持久外部上下文、可逆压缩工具输出与保持 KV Cache 命中率的生产实践。

[5] Anthropic (2025). *Effective context engineering for AI agents*. https://www.anthropic.com/research/effective-context-engineering-for-ai-agents — 阐述及时按需加载（Just-in-time retrieval）、结构化外部笔记与上下文注意力预算管理方法。

[6] Linux Foundation — Agentic AI Foundation (AAIF). *`AGENTS.md` Open Standard*. https://agents.md — 面向编码 Agent 的仓库级纯文本约定与指令文件开放标准。

[7] Linux Foundation — Agentic AI Foundation (AAIF). *Agent Skills Open Specification (`SKILL.md`)*. https://agentskills.io/specification — 定义基于 Markdown 与渐进披露目录结构的开放技能包规范。

[8] Charles Packer et al. (2023-10-12). *MemGPT: Towards LLMs as Operating Systems*. https://arxiv.org/abs/2310.08560 — 提出借鉴操作系统虚拟内存分页思想管理 LLM 主上下文与外部归档存储的经典记忆范式（后演化为 Letta）。

[9] Preston Rasmussen et al. (2025-01-20). *Zep: A Temporal Knowledge Graph Architecture for Agent Memory*. https://arxiv.org/abs/2501.13956 — 提出基于 Graphiti 双时态时序知识图谱的记忆引擎，通过显式有效时间窗解决事实演进与过期冲突。

[10] Prateek Chhikara et al. (2025-04-28). *Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory*. https://arxiv.org/abs/2504.19413 — 提出面向生产环境的可扩展长期记忆提取、增量更新与检索架构。

[11] OWASP GenAI Security Project (2025-12-09). *OWASP Top 10 for Agentic Applications for 2026*. https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/ — 发布于 2025 年 12 月，定义包含 ASI06（Memory and Context Poisoning）在内的自主 Agent 十大安全风险分类。

[12] Simon Willison (2025-06-16). *The lethal trifecta for AI agents: private data, untrusted content, and external communication*. https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/ — 提出私有数据、不可信内容与外部通信同时存在时，间接 Prompt 注入导致静默数据外泄的「致命三要素」安全模型。

[13] Daniel Miessler. *LifeOS (原 Personal AI Infrastructure / PAI)*. https://github.com/danielmiessler/LifeOS — 开源个人 AI 基础设施项目，倡导文本优先（Text-First）的 Markdown 记忆与工作流理念，支撑本章 5.2 节关于纯文本可审阅记忆范式及其架构权衡的分析。

[14] Gordon V. Cormack, Charles L. A. Clarke & Stefan Buettcher (SIGIR 2009). *Reciprocal Rank Fusion Outperforms Condorcet and Individual Rank Learning Methods*. https://cormack.uwaterloo.ca/cormacksigir09-rrf.pdf — 提出倒数名次融合（RRF）算法及平滑常数 `k = 60` 经验取值，是混合检索多路排名融合的经典原论文。
