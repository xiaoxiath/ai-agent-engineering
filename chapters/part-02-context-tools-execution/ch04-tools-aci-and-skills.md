# 第 4 章 工具系统、ACI、Code Mode 与 Agent Skills

一家 SaaS 团队决定用周末给内部平台套上一个“全能运维 Agent”。他们写了个 30 行的转换脚本，把公司 OpenAPI 文档里的 180 个后端 REST 接口一键转成 Function Calling 工具塞进了模型请求。周一刚一灰度，灾难立刻爆发：光是静态工具定义就把上下文窗口吃掉了一大截，模型在 `get_user`、`fetch_user_profile`、`list_account_members` 这类近义接口之间频频抓阄；好不容易选对了文件编辑工具，传错一个相对路径，服务端只冷冰冰地甩回一句 `500 Internal Server Error`，于是模型在原地连撞三回南墙，触发死循环强制中止。

问题不在模型“不够聪明”，而在团队把**给确定性程序调用的后端 API** 原封不动地扔给了**靠概率分布做决策的语言模型**。本章的核心命题非常清晰：**工具不是把后端 REST API 包一层 JSON Schema，而是专门面向概率推理引擎设计的 Agent-Computer Interface（ACI）；当工具和领域规范走向规模化时，2026 年的标准工程答案是延迟发现、Code Mode 与基于 `SKILL.md` 的标准化渐进披露。**

---

## 4.1 从 API 到 ACI：面向概率推理引擎设计接口

人类使用软件需要 HCI（人机交互界面），后端服务之间调用需要 REST/gRPC API，而大语言模型操作数字世界需要的是第三种界面——**ACI（Agent-Computer Interface，智能体-计算机接口）**。

2024 年，Yang 等人在 *SWE-agent* [1] 中首次系统提出并验证了 ACI 的威力。他们发现，给同一个底层大模型接上裸 Bash 终端，模型在编辑大文件、计算行号偏移、解析冗长输出时错漏百出；而一旦换上专为模型打磨的窄工具界面——例如自带行号窗口的文件查看器、带语法即时检查的局部编辑器和受控搜索命令——代码修复成功率显著跃升。这一发现随后被 Anthropic 在 *Writing effective tools for AI agents* [2] 中提炼为一套普适的工具工程方法论：**工具本质上是确定性代码与非确定性模型之间的一份软件契约。**

类似的思想也贯穿了多模态交互领域：例如 Microsoft 的 Playwright MCP [10] 并没有让模型只靠像素截屏去“猜坐标点击”，而是把页面翻译成结构化的无障碍树（Accessibility Tree）快照供模型读写——本质上同样是把“给人眼看的 GUI”重塑成“给模型读的 ACI”。

落到日常工程里，一个顺手、耐造的 ACI 工具必须守住四条硬标准：

1. **高内聚、少而精，按“任务意图”而非“数据库表”划分边界**
   后端微服务常按资源拆成 `get_order`、`get_shipment`、`get_customer_address` 三个原子端点。让确定性代码顺序调用三次毫无压力，但让模型调三次就意味着三轮推理延迟、三次把重叠字段塞进上下文。Anthropic [2] 明确建议将高频连续调用合并为高内聚的复合工具，宁可给模型 10 个意图清晰、边界互不重叠的利器，也不要给 100 个含义暧昧的碎片端点。
2. **防错设计（Poka-Yoke）**
   Poka-Yoke（防呆设计）源自精益制造：好界面不会指望操作者靠记忆“别犯错”，而是**在结构上让常见错误根本无法发生**。落到工具设计上，就是用工作区相对路径加路径越狱校验取代容易拼错的绝对路径，用 `enum` 枚举锁死离散参数，用“目标片段必须在文件内唯一存在”取代极易算偏的行号补丁。
3. **带坐标的局部视图与强制有界输出**
   永远不要假设文件只有 50 行、正则搜索只会命中 3 条。读取文件必须自带 1-based 行号并支持 `startLine`/`endLine` 切片；全文检索必须跳过依赖目录、过滤超大文件并硬性截断结果条数；任何工具的最终输出都必须经过全局有界截断，防止单次调用把第 3 章辛苦守护的上下文预算一夜冲垮。
4. **可行动错误提示（Actionable Errors）**
   面对人类开发者，报错码 `ERR_4002` 还能去翻文档；面对正在循环里自主推理的模型，一句光秃秃的 `Invalid args` 或抛出未捕获异常只会诱发盲目重试。好的错误返回必须像一位耐心的结对工程师，明确指出**错在哪、合法范围是什么、下一步该调哪个工具纠偏** [2]。

### 真实代码解剖：防越狱工作区工具与防错注册表

下面来看本书配套代码库中两组完整遵循 ACI 原则的真实实现。第一组来自 `code-examples/src/tools/workspace-tools.ts`，先看它的路径牢笼与 `read_file`、`edit_file` 实现：

```ts
// 来源：code-examples/src/tools/workspace-tools.ts (L16-L23)
export function resolveSafeWorkspacePath(workspaceRoot: string, relPath: string): string {
  const root = path.resolve(workspaceRoot);
  const target = path.resolve(root, relPath);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Path escape blocked: "${relPath}" resolves outside workspace root.`);
  }
  return target;
}
```

```ts
// 来源：code-examples/src/tools/workspace-tools.ts (L42-L58, read_file 核心执行体)
    async execute(args) {
      const rel = String(args.path ?? "");
      const abs = resolveSafeWorkspacePath(workspaceRoot, rel);
      const raw = await readFile(abs, "utf8");
      const lines = raw.split(/\r?\n/);
      const start = Math.max(1, typeof args.startLine === "number" ? args.startLine : 1);
      const end = Math.min(
        lines.length,
        typeof args.endLine === "number" ? args.endLine : start + 199
      );
      const numbered = lines
        .slice(start - 1, end)
        .map((line, i) => `${String(start + i).padStart(4, " ")} | ${line}`)
        .join("\n");
      const header = `File: ${rel} (lines ${start}-${end} of ${lines.length})\n`;
      return { output: truncateToolOutput(header + numbered, 8000) };
    },
```

```ts
// 来源：code-examples/src/tools/workspace-tools.ts (L61-L102, edit_file 完整定义与执行体)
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

把这段代码连同同一文件中的 `grep_files`（`code-examples/src/tools/workspace-tools.ts`, L104–L162）一起拆开看，每一处细节都在回应真实踩坑：

- **路径牢笼防逃逸**：`resolveSafeWorkspacePath` 先用 `path.resolve` 归一化路径，再严格校验 `target === root || target.startsWith(root + path.sep)`，直接拦截 `../etc/passwd` 等路径穿越（若工作区存在符号链接，生产实现需叠加 `realpath` 校验）。
- **默认切片与坐标头**：`read_file` 默认最多返回 200 行（`start + 199`），顶部直接标明 `lines ${start}-${end} of ${lines.length}`，行号统一 4 位对齐，并由 `truncateToolOutput(..., 8000)` 二次兜底，让模型一眼看清全长并能按行翻页。
- **宁可拒改也不盲改**：`edit_file` 同时检查未命中（`firstIdx === -1`，指引先调 `read_file` 核对原文）与多处歧义命中（`indexOf(oldText, firstIdx + 1) !== -1`，指引补充前后上下文使其唯一）。失败时文件毫发无损，且模型立刻拿到准确的纠偏线索。
- **搜索防爆仓**：同文件的 `grep_files` 在递归遍历工作区时自动跳过 `.git`、`node_modules`、`dist`，忽略超过 256KB 的大文件，每条命中按 `file:line` 格式输出且单行预览限 140 字符，总匹配硬限 30 条，避免一次宽泛正则把整座仓库灌进上下文。

再看统一承载参数校验与输出截断的注册层 `code-examples/src/tools/registry.ts`：

```ts
// 来源：code-examples/src/tools/registry.ts (L17-L63)
export function validateToolArgs(
  def: ToolDefinition,
  args: Record<string, unknown>
): string | null {
  const required = def.parameters.required ?? [];
  for (const reqKey of required) {
    if (args[reqKey] === undefined || args[reqKey] === null) {
      return `Missing required parameter "${reqKey}". Expected schema properties: ${Object.keys(
        def.parameters.properties
      ).join(", ")}.`;
    }
  }

  for (const [key, val] of Object.entries(args)) {
    const prop = def.parameters.properties[key];
    if (!prop) continue;
    if (prop.type === "string" && typeof val !== "string") {
      return `Parameter "${key}" must be a string, got ${typeof val}.`;
    }
    if (prop.type === "number" && typeof val !== "number") {
      return `Parameter "${key}" must be a number, got ${typeof val}.`;
    }
    if (prop.type === "boolean" && typeof val !== "boolean") {
      return `Parameter "${key}" must be a boolean, got ${typeof val}.`;
    }
    if (prop.type === "array" && !Array.isArray(val)) {
      return `Parameter "${key}" must be an array, got ${typeof val}.`;
    }
    if (prop.enum && typeof val === "string" && !prop.enum.includes(val)) {
      return `Parameter "${key}" must be one of [${prop.enum.join(", ")}], got "${val}".`;
    }
  }

  return null;
}

export function truncateToolOutput(output: string, maxChars = 6000): string {
  if (output.length <= maxChars) return output;
  const headSize = Math.floor(maxChars * 0.7);
  const tailSize = maxChars - headSize;
  const omitted = output.length - maxChars;
  return (
    output.slice(0, headSize) +
    `\n\n... [TRUNCATED ${omitted} chars; narrow your query or inspect by line range] ...\n\n` +
    output.slice(-tailSize)
  );
}
```

请留意 `truncateToolOutput` 的切分策略：**保留 70% 头部 + 明确省略提示 + 保留 30% 尾部**，而不是粗暴地只切尾部。原因很现实：命令执行或单测报错时，前面是环境与上下文头，而**真正的异常堆栈和最终汇总结果往往落在输出的最后几十行**（工程经验）。保头又保尾，外加一句告诉模型“缩小查询或按行号分段查看”的截断提示，才能既护住 Token 预算又不切掉关键线索。

---

## 4.2 破解工具膨胀（Tool Bloat）：延迟发现与 Code Mode

单个工具设计得再精良，只要企业接入的系统超过三四个——GitHub、Jira、Slack、账单系统、内部监控、云厂商 API——工具总数很快就会膨胀到数百甚至上千个。如果把全部 JSON Schema 照单全收塞进每轮 Prompt，三重灾难立刻同时发生：静态前缀瞬间肿胀、第 3 章的 Context Rot 提前爆发、相似工具过多导致模型选型准确率下滑。

2026 年的工程实践沉淀出两条互补的破局路径：**延迟工具发现（Deferred Tool Search）**与 **Code Mode（程序化工具调用）**。

### 路径一：延迟工具发现（Deferred Tool Search）

延迟发现的思路和浏览器的“按需加载（Lazy Loading）”如出一辙：

- 只把高频核心工具（例如文件读写、搜索）以及一对极简元工具 **`tool_search` + `tool_invoke`** 放进每轮固定的静态前缀；
- 其余几百个长尾业务工具（如 `stripe_create_invoice`、`jira_transition_issue`）在注册时全部标上 `deferred: true`，平时**完全不出现在模型的 `tools` 参数中**；
- 当任务真的需要开具账单时，模型先调用 `tool_search({ query: "stripe invoice" })` 查回匹配工具的精确 JSON Schema，再调用 `tool_invoke` 传参执行。

更妙的是它与第 3 章 KV Cache 经济性的完美契合：`tool_search` 查回的 Schema 是作为普通 `tool` 消息追加到**对话尾部**的，整个过程**丝毫没有修改顶部的静态 `tools` 前缀**！这样既把前缀体积压到最低，又保住了多轮 KV Cache 命中率。

来看 `code-examples/src/tools/registry.ts` 中 `ToolRegistry` 的核心延迟检索与受检执行实现（其上游 `getActiveTools()`，L77–L81，仅过滤非 `deferred` 工具并按 `localeCompare` 确定性排序，直接守护第 3 章的前缀缓存稳定性）：

```ts
// 来源：code-examples/src/tools/registry.ts (L90-L107)
  /** Keyword search over deferred tool names & descriptions (Deferred Tool Discovery). */
  searchDeferred(query: string, limit = 5): ToolDefinition[] {
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    const scored = [...this.tools.values()]
      .filter((t) => t.definition.deferred)
      .map((t) => {
        const hay = `${t.definition.name} ${t.definition.description}`.toLowerCase();
        const score = terms.reduce((acc, term) => acc + (hay.includes(term) ? 1 : 0), 0);
        return { def: t.definition, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.def.name.localeCompare(b.def.name));

    return scored.slice(0, limit).map((x) => x.def);
  }
```

```ts
// 来源：code-examples/src/tools/registry.ts (L162-L178)
  async executeChecked(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
    maxOutputChars = 6000
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { output: `[TOOL_NOT_FOUND] Unknown tool "${name}".`, isError: true };
    }
    const validationError = validateToolArgs(tool.definition, args);
    if (validationError) {
      return { output: `[INVALID_ARGUMENTS] ${validationError}`, isError: true };
    }
    const res = await tool.execute(args, ctx);
    return { ...res, output: truncateToolOutput(res.output, maxOutputChars) };
  }
```

在同一个类中，`createDeferredMetaTools(maxOutputChars)`（L110–L160）把上述能力封装为一对常驻元工具：只读的 `tool_search` 调用 `searchDeferred(query, limit)` 返回匹配工具的完整 JSON Schema，而 `tool_invoke` 接收 `{ name, arguments }` 并统一路由进 `executeChecked`。注意 `getActiveTools()` 与 `searchDeferred()` 的双重确定性排序（`localeCompare`），以及 `executeChecked` 统一的防错出口：任何通过 `tool_invoke` 调起的长尾工具都会自动经过 `validateToolArgs` 校验与 `truncateToolOutput` 截断，缺参或类型不符时直接回传带合法属性清单的 `[INVALID_ARGUMENTS]`，不会让脏请求穿透到底层业务接口。

### 路径二：Code Mode 与 Programmatic Tool Calling（PTC）

延迟发现解决了“工具定义太多塞不下”的问题，但还有另一类痛点它治不了：**多步数据编排与巨型中间结果穿行上下文**。

想象一个常见的企业或云运维请求：“拉出 20 名员工的报销明细找出超预算异常项”，或“筛选账号下开启了某项 WAF 规则的 12 个站点并统计过去 24 小时前 5 个高频来源 IP”。如果用传统的逐次 Tool Calling，模型要往返推理十几到二十轮，而且每一份原始 JSON 都要原封不动地穿过模型的上下文窗口——既贵又慢，还极易在中间某一步数错数字。

**Programmatic Tool Calling（PTC，编程式工具调用）**与 **Code Mode** 抓住了一个被长期忽视的事实：现代前沿大模型在预训练中读过海量 TypeScript 和 Python 代码，**让模型写一段 20 行的并发循环与过滤脚本，往往比让它通过 20 轮 JSON Tool Call 手工搬运数据更稳、更省、更快。**

业界已经跑通两条互为印证的落地形态：

- **Anthropic Advanced Tool Use —— PTC 托管容器模式** [12][13]：Anthropic 将 **Tool Search（延迟发现）、Programmatic Tool Calling（PTC）与 Tool Use Examples（调用示例）** 组合为高阶工具三件套 [12]。在 PTC 模式下，开发者在工具定义中通过 `allowed_callers` 显式声明某工具允许被代码执行容器调用（例如 `["code_execution_20260120"]` 而非仅限 `["direct"]`）[13]；模型编写包含循环与异步并发（如 `asyncio.gather`）的脚本在隔离容器内运行，每当脚本调用外部工具时，容器暂停并向宿主发出标准工具调用请求，**宿主返回的原始大对象直接回填进暂停的脚本内存、彻底旁路模型上下文窗口**，只有脚本最终打印的浓缩结果才会进入模型上下文 [12][13]。
- **Cloudflare Code Mode & Anthropic *Code execution with MCP*** [3][4][5]：面对覆盖 **2,500+ 端点**的庞大 Cloudflare API，Cloudflare 没有把几千个接口做成庞大的 MCP 工具列表，而是把整个 API 折叠成区区两个入口——`search()`（检索类型化 API 规范）与 `execute()`（在动态隔离沙箱中执行模型编写的 TypeScript 代码），向模型暴露的总上下文开销被压缩到约 **1,000 tokens** [3][4]。Anthropic 同样论证了在代码执行环境中按需加载和组合 MCP 工具、在本地沙箱就地过滤聚合的结构性优势 [5]。

下面这段经过测试验证的 `code-examples/src/tools/ptc-runner.ts` 精准复现了 PTC 的两条核心机制——`allowedCallers` 权限闸门（防止不可逆高危工具被脚本静默批量调用）与原始中间字节旁路统计：

```ts
// 来源：code-examples/src/tools/ptc-runner.ts (L35-L84)
export class ProgrammaticToolBridge {
  private readonly tools = new Map<string, PtcCapableTool>();

  register(tool: PtcCapableTool): void {
    this.tools.set(tool.definition.name, tool);
  }

  async runProgram(
    program: PtcProgram,
    ctx: ToolExecutionContext,
    maxFinalOutputChars = 4000
  ): Promise<PtcRunReport> {
    let toolCallsExecuted = 0;
    let rawIntermediateBytes = 0;

    const callTool = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const tool = this.tools.get(name);
      if (!tool) {
        throw new Error(`[PTC_TOOL_NOT_FOUND] Unknown tool "${name}".`);
      }
      const callers = tool.allowedCallers ?? ["direct"];
      if (!callers.includes("code_execution")) {
        throw new Error(
          `[PTC_CALLER_DENIED] Tool "${name}" does not allow "code_execution" caller (allowed: ${callers.join(", ")}).`
        );
      }
      const err = validateToolArgs(tool.definition, args);
      if (err) {
        throw new Error(`[PTC_INVALID_ARGUMENTS] ${err}`);
      }

      toolCallsExecuted++;
      const res = await tool.execute(args, ctx);
      rawIntermediateBytes += Buffer.byteLength(res.output, "utf8");
      if (res.isError) {
        throw new Error(res.output);
      }
      return res.output;
    };

    const rawFinal = await program(callTool);
    const output = truncateToolOutput(rawFinal, maxFinalOutputChars);

    return {
      output,
      toolCallsExecuted,
      rawIntermediateBytes,
      contextBytesReturned: Buffer.byteLength(output, "utf8"),
    };
  }
}
```

在配套单测 `code-examples/tests/tools-skills-memory.test.ts` 中，脚本通过 `Promise.all` 并发查询 20 名员工的报销明细并就地过滤：超过 **10,000 字节**的原始明细全部在脚本内消化（彻底旁路上下文），最终仅把不到 **120 字节**的 2 条超预算异常汇报回传模型；而标记为 `allowedCallers: ["direct"]` 的不可逆转账工具 `approve_wire_transfer` 一旦在 PTC 脚本内被试图调用，立刻触发 `[PTC_CALLER_DENIED]` 阻断——把高危动作严格留给受人工审批门禁保护的直接对话轮次。

下面这张数据流对比图直观呈现了三种工具架构在上下文占用与数据路径上的本质差异：

```mermaid
flowchart LR
    subgraph Classic["1. 传统静态 Tool Calling"]
        C1["全量 N 个工具 Schema 驻留前缀"] --> C2["每步单次调用\n全量中间 JSON 穿过上下文"]
    end

    subgraph Deferred["2. Deferred Tool Search"]
        D1["仅核心工具 + tool_search/invoke 驻留前缀"] --> D2["按需搜索返回匹配 Schema 到尾部"]
        D2 --> D3["tool_invoke 受检执行\n(仍按单次调用返回结果)"]
    end

    subgraph CodeMode["3. PTC / Code Mode"]
        M1["极简执行容器或 search() + execute() 前缀"] --> M2["模型编写 TypeScript/Python 并发编排脚本"]
        M2 --> M3["隔离沙箱内暂停调用、回填并本地过滤\n原始中间数据旁路上下文，仅回传浓缩结果"]
    end
```

三者并不是“谁取代谁”的线性替代，而是各守清晰的能力边界：

| 维度 | 普通静态 Tool Calling | Deferred Tool Search | PTC / Code Mode（编程式调用） |
| :--- | :--- | :--- | :--- |
| **适用工具规模** | 少量高频核心工具（工程经验：通常 5–20 个） | 数十至数百个低频长尾工具 | 庞大开放 API（如数百至 2,500+ 端点 [4]）或复杂批处理 |
| **编排与中间数据** | 单步直观；但多步循环与大列表结果会撑爆上下文 | 解决 Schema 膨胀；但仍需逐轮往返搬运数据 | 在沙箱内并发调用、循环分支与本地过滤，原始数据旁路上下文 [5][12][13] |
| **KV Cache 表现** | 工具少且排序固定时最优 | 静态前缀极小且不变，搜索结果沉底追加 | 前缀固定在极简执行入口级别（如约 1,000 tokens [4]） |
| **安全与审批门槛** | 逐次调用天然易于对接 `preToolUse` 细粒度审批 | 需在 `tool_invoke` 内按目标工具名二次鉴权 | **强依赖隔离沙箱与 `allowed_callers` 显式白名单** [13]，不可逆动作保持 `direct` 审批 |
| **典型失效边界** | 工具超过数十个后选型退化、前缀暴涨 | 关键词检索召回不全时模型找不到工具（可升级混合检索） | 简单单次操作反而多出写代码与沙箱冷启动开销 |

---

## 4.3 Agent Skills（`SKILL.md`）与 `AGENTS.md`：标准化渐进披露

把工具和 API 接好之后，团队很快会遇到第二层膨胀：**操作套路（Procedural Knowledge）的膨胀**。

光有 `read_file`、`edit_file` 和数据库只读工具，并不代表 Agent 知道“我们团队审计 PostgreSQL 迁移脚本时必须检查哪些锁表语句”，也不代表它知道“线上告警排查先查哪三个指标、回滚前必须核对哪份清单”。如果把几十份领域 SOP 全塞进 System Prompt，第 3 章的 Context Rot 立刻死灰复燃；如果把每条业务流程硬编码成固定的编排代码，Agent 又退回到了僵化的传统工作流。

2026 年，社区围绕这一难题完成了一次关键的开放标准化收敛：

- **Linux Foundation 开放治理（AAIF）**：由 Anthropic、Block、OpenAI 等联合发起的 **Agentic AI Foundation（AAIF）** [6] 成为厂商中立的开放治理基座，统一托管 MCP、`AGENTS.md`、goose 等核心开放规范。
- **Agent Skills 正式捐赠**：**2026 年 10 月 22 日**，Anthropic 将 **Agent Skills（`SKILL.md`）开放规范** [7] 正式捐赠给 Linux Foundation AAIF [6]。至此，“外部能力连接（MCP）+ 仓库级常驻契约（`AGENTS.md`）+ 跨任务可复用技能包（`SKILL.md`）”构成了跨模型、跨 IDE、跨运行时的三足开放基座。

### `SKILL.md` 的三级渐进披露机制

Agent Skills 规范 [7] 的核心美学极其克制——每个技能就是一个标准文件夹，核心文件是一份带 YAML Frontmatter 的 `SKILL.md`，可选附带 `references/` 参考文档和 `scripts/` 确定性脚本。运行时严格按**三级渐进披露（Progressive Disclosure）**加载，绝不提前把无关文字塞进上下文：

1. **Stage 1（Discovery / 元数据发现）**：Agent 启动时扫描技能目录，**只解析每个 `SKILL.md` 顶部的 `name` 与 `description`**，拼成一份极短的技能目录索引注入静态前缀。哪怕装了 50 个技能，常驻前缀也只增加几十行纯文本，且排序固定、对 KV Cache 极其友好。
2. **Stage 2（Activation / 指令激活）**：当模型看到用户请求与某个技能的 `description` 高度匹配时，按需加载该 `SKILL.md` 完整的 Markdown 操作步骤，将其拉入当前对话尾部。
3. **Stage 3（Execution / 随附资源执行）**：仅当指令明确要求查某个具体规范表或跑某个校验脚本时，再去读取该技能目录下的 `references/` 或在受控环境中执行 `scripts/`，把大段参考手册和确定性计算留在主上下文之外。

### `AGENTS.md` 与 `SKILL.md` 的清晰分工

很多团队刚接触这两个开放标准时容易混用，把所有东西都堆进 `AGENTS.md`。其实两者的边界一刀就能切清：

| 维度 | `AGENTS.md` [8] | Agent Skills（`SKILL.md`） [7] |
| :--- | :--- | :--- |
| **定位** | **仓库级常驻契约**（面向当前代码库的“入职必读”） | **任务级按需技能包**（跨仓库复用的专业 SOP 与工具脚本） |
| **加载时机** | 进入仓库即全量载入静态系统前缀 | Stage 1 仅载入目录摘要，命中任务才激活正文（Stage 2/3） |
| **典型内容** | 构建/单测/Lint 命令、目录结构、代码风格、提交禁忌 | SQL 锁表审计流程、安全巡检清单、PDF 报表生成脚本 |
| **演进原则** | 短小精炼、与代码库同提交演进，落实 Agent-First 仓库可读性 [9] | 模块化独立打包，按能力复用和版本治理 |

下面用一张时序图串起 `AGENTS.md` 与 `SKILL.md` 三级渐进披露的完整生命周期：

```mermaid
sequenceDiagram
    participant Loader as SkillLoader 与 PrefixBuilder
    participant LLM as 模型推理引擎
    participant FS as 技能目录与工作区

    Loader->>FS: 读取 AGENTS.md 与所有技能 Frontmatter (Stage 1)
    FS-->>Loader: 返回仓库契约 + 轻量技能目录索引
    Loader->>LLM: 发送固定静态前缀 + 用户任务「审计本次 SQL 迁移」
    LLM->>Loader: 匹配到 sql-audit 技能，请求激活 (Stage 2)
    Loader->>FS: 读取 skills/sql-audit/SKILL.md 正文
    FS-->>Loader: 返回完整审计步骤指令
    Loader->>LLM: 将技能正文追加至对话尾部 (不破坏静态前缀缓存)
    LLM->>FS: 按步骤查阅 references/ 或执行 scripts/ 校验 (Stage 3)
    FS-->>LLM: 返回结构化校验结果并完成审计报告
```

### 真实代码解剖：`SKILL.md` 渐进加载器如何无缝衔接第 3 章前缀构建

来看本书配套实现 `code-examples/src/skills/skill-loader.ts` 中负责 Stage 1 扫描、索引格式化、Stage 2 按需激活与 `AGENTS.md` 加载的核心函数（其上游 `parseSkillFrontmatter`，L25–L51，负责校验并解析以 `---` 包裹的 YAML Frontmatter 与 Markdown 正文）：

```ts
// 来源：code-examples/src/skills/skill-loader.ts (L53-L101)
/** Stage 1: Scan a skills root directory and collect only name/description metadata. */
export async function discoverSkills(skillsRoot: string): Promise<SkillMetadata[]> {
  const entries = await readdir(skillsRoot, { withFileTypes: true });
  const discovered: SkillMetadata[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirPath = path.join(skillsRoot, entry.name);
    const skillFilePath = path.join(dirPath, "SKILL.md");
    try {
      const raw = await readFile(skillFilePath, "utf8");
      const { frontmatter } = parseSkillFrontmatter(raw);
      if (frontmatter.name && frontmatter.description) {
        discovered.push({
          name: frontmatter.name,
          description: frontmatter.description,
          dirPath,
          skillFilePath,
        });
      }
    } catch {
      // Ignore directories without valid SKILL.md
    }
  }

  return discovered.sort((a, b) => a.name.localeCompare(b.name));
}

/** Formats minimal Stage-1 skill catalog for injection into the cache-stable system prefix. */
export function formatSkillDiscoveryIndex(skills: readonly SkillMetadata[]): string {
  if (skills.length === 0) return "";
  return skills.map((s) => `- ${s.name}: ${s.description}`).join("\n");
}

/** Stage 2: Load full procedural instructions only when a specific skill is activated. */
export async function activateSkill(skill: SkillMetadata): Promise<LoadedSkill> {
  const raw = await readFile(skill.skillFilePath, "utf8");
  const { body } = parseSkillFrontmatter(raw);
  return { ...skill, instructions: body };
}

/** Reads optional repository-level AGENTS.md contract if present. */
export async function loadAgentsContract(workspaceRoot: string): Promise<string | undefined> {
  try {
    return await readFile(path.join(workspaceRoot, "AGENTS.md"), "utf8");
  } catch {
    return undefined;
  }
}
```

把这段代码和第 3 章的 `code-examples/src/context/context-manager.ts` 拼在一起看，整条工程主线瞬间严丝合缝：

1. 启动时调用 `loadAgentsContract(workspaceRoot)` 拿到仓库契约，调用 `discoverSkills(skillsRoot)` 并用 `formatSkillDiscoveryIndex` 生成**严格按名称排序**的 Stage 1 技能索引；
2. 把这两份产物连同 `registry.getActiveTools()`（仅含核心工具 + `tool_search`/`tool_invoke`）一起喂进第 3 章的 `buildStablePrefix({ baseInstructions, projectContract, skillIndexBlock, tools })`——生成的静态前缀精简、确定、跨轮零抖动；
3. 任务运行中，无论模型通过 `tool_search` 拉取长尾工具 Schema，还是通过 `activateSkill` 激活某份 `SKILL.md` 正文，新内容一律追加到对话尾部，绝不触碰静态前缀半个字节。这套组合拳一次性打通了**上下文经济性、KV Cache 命中率、海量工具扩展性与领域知识模块化**四个看似互相打架的目标。

在跨 Harness 落地 `SKILL.md` 时，开源极简编码 Agent **Pi**（`earendil-works/pi`）[11] 的真实演进史还暴露了四条极有价值的工程细节：

- **`description` 缺失是唯一的硬阻断**：`name` 超长或格式瑕疵可以告警放行，但缺少 `description` 意味着模型在 Stage 1 完全无从判断何时触发它，必须直接跳过不加载 [7][11]；
- **辅助目录是惯例而非强制**：规范核心只是一个包含 `SKILL.md` 的目录，`scripts/`、`references/`、`assets/` 只是便于协作的目录约定，内部引用一律采用相对于 `SKILL.md` 所在目录的**相对路径**（避免依赖早已在生态中淘汰的自定义模板占位符）[7][11]；
- **跨 Harness 共享目录的命名取舍**：上游规范建议 `name` 与父目录名一致，但实际多工具共享同一份技能库时，强制校验目录名一致容易破坏软链接或版本化目录命名，因此像 Pi 这样的运行时会有意放宽为告警而非阻断 [11]；
- **警惕过宽的根级 `*.md` 扫描**：如果发现器除了扫描 `<dir>/SKILL.md` 外还把技能根目录下的任意裸 `*.md` 文件当成独立 Skill，就会把同目录里的 `README.md`、`AGENTS.md` 误注入成噪声技能——坚持“一目录一 `SKILL.md`”的收敛规则更稳健 [11]。

---

## 4.4 失效边界与生产反模式

工具与技能系统是 Agent 接触真实世界的双手；手越强，失控面越大。上线前请对照以下四条红线逐一排雷：

1. **反模式一：无沙箱裸奔 Code Mode**
   把 `execute()` 直接接到宿主机的 `eval`、未隔离的 `node -e` 或带着全量管理员环境变量的 `child_process`，相当于把服务器的 Root Shell 交给了一个可能被外部网页内容诱导的概率模型。Code Mode 必须运行在独立内核或强隔离沙箱（详见后续沙箱执行章节）中，且只注入当前任务最小范围的受限令牌。
2. **反模式二：`SKILL.md` 的 `description` 含糊不清引发“路由失灵”**
   在 Stage 1，模型手里只有 `name` 和 `description` 两句话。如果团队给五个技能都写了类似“协助排查后端问题”的宽泛描述，模型要么该激活时不激活，要么一次激活三个无关技能白白污染上下文。写好 `description` 的要诀（工程经验）是写明**精确触发条件与排除边界**——例如“仅当检查 PostgreSQL DDL 迁移脚本的锁表与索引风险时使用，不用于普通业务查询优化”。
3. **反模式三：把硬安全红线写进 `SKILL.md` 或工具描述，而非确定性 Hook**
   在 `AGENTS.md` 或 `SKILL.md` 里写“严禁执行 `DROP TABLE` 或读取 `.env` 密钥”，只能作为正常情况下的协作提示，绝对不是安全边界——一旦遇到藏在外部 Issue、PR 评论或网页里的间接 Prompt 注入，纯自然语言指令很容易被覆盖。真正的硬约束必须落在确定性代码层（如 `resolveSafeWorkspacePath`、`sideEffect` 分级与 `runAgentLoop` 的 `preToolUse` 策略拦截，详见后续安全与信任架构章节）。
4. **反模式四：工具描述上线后从不基于失败日志迭代**
   很多团队写完工具 JSON Schema 就扔进仓库再也不看。Anthropic [2] 强调，工具描述和参数命名应当像面向用户的产品文档一样**由评测驱动持续打磨**：统计线上或离线评测中 `[INVALID_ARGUMENTS]`、`[EDIT_FAILED]` 和重复调用的高频来源，往往改掉一个有歧义的参数名、在描述里补一句格式示例，就能比堆砌 500 字 System Prompt 更直接地抬升成功率。

到这里，我们已经把 Agent 的“工作内存”（第 3 章）和“双手与工具箱”（第 4 章）彻底锻造完毕。但在真实生产中，无论是让模型运行测试脚本、执行 Code Mode 代码，还是挂载 `SKILL.md` 里的 `scripts/`，都绕不开最后一个基础底座：**如何把这双强大的手关进既快又牢的执行隔离环境，并赋予它可靠的跨会话记忆？** 这正是后续章节要解决的问题。

---

## 本章参考与出处

[1] John Yang et al. (2024-05-06). *SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering*. https://arxiv.org/abs/2405.15793 — 提出 Agent-Computer Interface（ACI）概念，证明面向模型定制的窄工具接口、行号视图与明确错误反馈显著提升软件工程任务解决率，支撑本章 4.1 节核心理论。

[2] Anthropic (2025). *Writing effective tools for AI agents*. https://www.anthropic.com/research/writing-tools-for-agents — 将工具视为确定性系统与概率模型间的软件契约，系统总结高内聚工具合并、防错设计、有界截断、可行动报错与评测驱动迭代方法，支撑本章 ACI 设计准则与反模式分析。

[3] Cloudflare (2025). *Code Mode: the better way to use MCP*. https://blog.cloudflare.com/code-mode/ — 提出用沙箱代码执行替代传统逐次 MCP Tool Calling 的 Code Mode 范式，阐明模型编写代码编排 API 的结构性优势，支撑本章 4.2 节 Code Mode 原理分析。

[4] Cloudflare (2026). *Code Mode: give agents an entire API in 1,000 tokens*. https://blog.cloudflare.com/code-mode-mcp/ — 实证将覆盖 2,500+ 端点的完整 Cloudflare API 折叠为 `search()` 与 `execute()` 约 1,000 tokens 的工程落地，支撑本章 4.2 节量化对比与架构边界分析。

[5] Anthropic (2025). *Code execution with MCP for efficient agents*. https://www.anthropic.com/research/code-execution-with-mcp — 阐述在代码执行环境中按需加载和组合 MCP 工具并在本地完成数据过滤与聚合，避免海量 Schema 与巨型中间结果反复穿过模型上下文，支撑本章 4.2 节对比分析。

[6] Linux Foundation — Agentic AI Foundation (AAIF). https://aaif.io — Linux 基金会下设的厂商中立开放治理组织（由 Anthropic、Block、OpenAI 等联合发起），托管 MCP、`AGENTS.md`、goose 及 2026 年 10 月 22 日由 Anthropic 捐赠的 Agent Skills，支撑本章 4.3 节开放标准治理背景。

[7] Agent Skills Open Specification (`SKILL.md`). https://agentskills.io/specification — 定义以 YAML Frontmatter + Markdown 指令 + 可选 `references/`/`scripts/` 目录构成的三级渐进披露技能包开放规范，支撑本章 4.3 节渐进披露机制与代码实现解析。

[8] `AGENTS.md` Open Standard. https://agents.md — 面向编码 Agent 的仓库级指令与工具链契约文件开放标准（AAIF 托管），支撑本章 `AGENTS.md` 与 `SKILL.md` 的职责边界划分。

[9] OpenAI (2026). *Harness engineering: leveraging Codex in an agent-first world*. https://openai.com/index/harness-engineering/ — 强调仓库可读契约文档、清晰工具反馈与机械化验证环境在 Agent-First 工程中的核心地位，支撑本章仓库级契约定位分析。

[10] Microsoft. *Playwright MCP*. https://github.com/microsoft/playwright-mcp — 通过无障碍树（Accessibility Tree）结构化快照而非纯像素截屏驱动浏览器自动化，作为本章 4.1 节面向模型设计 ACI 界面的典型工业实例。

[11] Mario Zechner / Earendil Works. *Pi Coding Agent (`earendil-works/pi`, 原 `badlogic/pi-mono`)*. https://github.com/earendil-works/pi — 开源极简 Agent Harness 仓库，支撑本章 4.3 节关于跨 Harness 落地 `SKILL.md` 时的渐进披露实践、相对路径解析与扫描边界经验。

[12] Anthropic. *Introducing advanced tool use for Claude*. https://www.anthropic.com/research/advanced-tool-use — 正式整合 Tool Search、Programmatic Tool Calling（PTC）与 Tool Use Examples 三大高阶工具调用能力，支撑本章 4.2 节 PTC 架构定位。

[13] Anthropic. *Programmatic tool calling — Claude Platform Docs*. https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling — 官方 PTC 技术文档，定义 `allowed_callers`（`direct` vs `code_execution`）、隔离容器暂停/回填协议及原始工具结果旁路上下文窗口机制，支撑 `ptc-runner.ts` 设计。
