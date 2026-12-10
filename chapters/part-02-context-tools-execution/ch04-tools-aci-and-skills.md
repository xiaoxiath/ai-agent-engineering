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
   后端微服务常按资源拆成 `get_order`、`get_shipment`、`get_customer_address` 三个原子端点。让确定性代码顺序调用三次毫无压力，但让模型调三次就意味着三轮推理延迟、三次把重叠字段塞进上下文。Anthropic [2] 在实践总结中建议将高频连续操作合并为高内聚的复合工具，避免将所有底层 API 端点机械直译为职责重叠的工具集；用一句直观的工程类比来说，宁可给模型 10 个意图清晰、边界互不重叠的利器，也不要给 100 个含义暧昧的碎片端点。
2. **防错设计（Poka-Yoke）**
   Poka-Yoke（防呆设计）源自精益制造：好界面不会指望操作者靠记忆“别犯错”，而是**在结构上让常见错误根本无法发生**。落到工具设计上，就是用工作区相对路径加路径越狱校验取代容易拼错的绝对路径，用 `enum` 枚举锁死离散参数，用“目标片段必须在文件内唯一存在”取代极易算偏的行号补丁。
3. **带坐标的局部视图与强制有界输出**
   永远不要假设文件只有 50 行、正则搜索只会命中 3 条。读取文件必须自带 1-based 行号并支持 `startLine`/`endLine` 切片；全文检索必须跳过依赖目录、过滤超大文件并硬性截断结果条数；任何工具的最终输出都必须经过全局有界截断，防止单次调用把第 3 章辛苦守护的上下文预算一夜冲垮。
4. **可行动错误提示（Actionable Errors）**
   面对人类开发者，报错码 `ERR_4002` 还能去翻文档；面对正在循环里自主推理的模型，一句光秃秃的 `Invalid args` 或抛出未捕获异常只会诱发盲目重试。好的错误返回必须像一位耐心的结对工程师，明确指出**错在哪、合法范围是什么、下一步该调哪个工具纠偏** [2]。

### 真实代码解剖：防越狱工作区工具与防错注册表

下面来看本书配套代码库中两组完整遵循 ACI 原则的真实实现。第一组来自 `code-examples/src/tools/workspace-tools.ts`，先看它的路径牢笼与 `read_file`、`edit_file` 实现：

```ts
// 来源：code-examples/src/tools/workspace-tools.ts (L18-L61)
function isWithinRoot(canonicalRoot: string, canonicalTarget: string): boolean {
  return canonicalTarget === canonicalRoot || canonicalTarget.startsWith(canonicalRoot + path.sep);
}

/**
 * Resolves `relPath` against `workspaceRoot` using both lexical resolution AND `fs.realpath`
 * so symlinks inside the workspace cannot escape to host files (e.g., `/etc/passwd`).
 */
export async function resolveSafeWorkspacePath(
  workspaceRoot: string,
  relPath: string
): Promise<string> {
  const canonicalRoot = await realpath(path.resolve(workspaceRoot));
  const lexicalTarget = path.resolve(canonicalRoot, relPath);
  if (!isWithinRoot(canonicalRoot, lexicalTarget)) {
    throw new Error(`Path escape blocked: "${relPath}" resolves outside workspace root.`);
  }

  try {
    const canonicalTarget = await realpath(lexicalTarget);
    if (!isWithinRoot(canonicalRoot, canonicalTarget)) {
      throw new Error(`Symlink escape blocked: "${relPath}" resolves outside workspace root.`);
    }
    return canonicalTarget;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
    // Reject dangling symlinks (lstat succeeds on broken symlink while realpath returns ENOENT).
    try {
      const linkStat = await lstat(lexicalTarget);
      if (linkStat.isSymbolicLink()) {
        throw new Error(`Symlink escape blocked: "${relPath}" is a dangling symbolic link.`);
      }
    } catch (lstatErr) {
      if ((lstatErr as NodeJS.ErrnoException).code !== "ENOENT") throw lstatErr;
    }
    // Target does not exist yet: verify its parent directory realpath stays inside root.
    const parentReal = await realpath(path.dirname(lexicalTarget));
    if (!isWithinRoot(canonicalRoot, parentReal)) {
      throw new Error(`Symlink parent escape blocked: "${relPath}" resolves outside workspace root.`);
    }
    return path.join(parentReal, path.basename(lexicalTarget));
  }
}
```

```ts
// 来源：code-examples/src/tools/workspace-tools.ts (L80-L108, read_file 核心执行体)
    async execute(args) {
      const rel = String(args.path ?? "");
      const abs = await resolveSafeWorkspacePath(workspaceRoot, rel);
      const raw = await readFile(abs, "utf8");
      const lines = raw.split(/\r?\n/);
      const start = Math.max(1, typeof args.startLine === "number" ? Math.floor(args.startLine) : 1);
      if (start > lines.length) {
        return {
          output: `[READ_OUT_OF_RANGE] startLine ${start} exceeds file length (${lines.length} lines) in ${rel}.`,
          isError: true,
        };
      }
      const end = Math.min(
        lines.length,
        typeof args.endLine === "number" ? Math.floor(args.endLine) : start + 199
      );
      if (end < start) {
        return {
          output: `[INVALID_RANGE] endLine (${end}) must be >= startLine (${start}).`,
          isError: true,
        };
      }
      const numbered = lines
        .slice(start - 1, end)
        .map((line, i) => `${String(start + i).padStart(4, " ")} | ${line}`)
        .join("\n");
      const header = `File: ${rel} (lines ${start}-${end} of ${lines.length})\n`;
      return { output: truncateToolOutput(header + numbered, 8000) };
    },
```

```ts
// 来源：code-examples/src/tools/workspace-tools.ts (L111-L158, edit_file 完整定义与执行体)
  const editFileTool: RegisteredTool = {
    definition: {
      name: "edit_file",
      description:
        "Replace an exact unique substring in a workspace file. Fails safely if target is empty, missing, or ambiguous.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path" },
          oldText: { type: "string", description: "Exact existing non-empty text to replace (must be unique)" },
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
      if (oldText.length === 0) {
        return {
          output: `[EDIT_FAILED] oldText must be non-empty. Call read_file to copy exact lines to replace.`,
          isError: true,
        };
      }
      const abs = await resolveSafeWorkspacePath(workspaceRoot, rel);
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

把这段代码连同同一文件中的 `grep_files`（`code-examples/src/tools/workspace-tools.ts`, L160–L229）一起拆开看，每一处细节都在回应真实踩坑：

- **基于 `realpath` 与 `lstat` 的路径牢笼与安全边界**：`resolveSafeWorkspacePath` 改为异步实现，不仅用 `path.resolve` 拦住 `../` 词法穿越，还通过 `fs.realpath` 校验工作区根目录、目标文件以及待新建文件的父目录；更关键的是，在目标不存在触发 `ENOENT` 分支时，先调用 `lstat(lexicalTarget)` 显式拦截**悬空软链接（dangling / broken symlink）**（L46–L53——因为断链会让 `realpath` 返回 `ENOENT`，若直接检查父目录就会放行写入宿主机越界目标），随后才校验父目录的 `realpath`；同时 `grep_files` 在递归遍历时通过 `lstat(full)` 跳过所有符号链接（L199–L200），彻底堵死工作区内恶意软链接指向 `/etc/passwd` 等宿主机文件的逃逸路径。**但必须坦诚标明它的安全边界**：用户态 `realpath`/`lstat` 校验仍然无法彻底消除面对并发不可信写入者时的 **TOCTOU（Time-of-Check to Time-of-Use）目录切换竞态**——因此只要执行不可信代码或开放多租户工作区，就必须在操作系统层叠加 Mount Namespace、容器或 MicroVM 沙箱隔离（详见第 6 章）。
- **带坐标头与严格越界校验的切片读取**：`read_file` 默认最多返回 200 行（`start + 199`），顶部标明 `lines ${start}-${end} of ${lines.length}`，并对 `startLine > lines.length` 显式返回 `[READ_OUT_OF_RANGE]`、对 `endLine < startLine` 返回 `[INVALID_RANGE]`，再由 `truncateToolOutput(..., 8000)` 兜底，避免静默返回空内容误导模型以为文件为空。
- **宁可拒改也不盲改**：`edit_file` 先拒绝空字符串 `oldText`（防止 `indexOf("") === 0` 导致静默往文件头部错插内容），再同时校验未命中（`firstIdx === -1`）与多处歧义命中（`indexOf(oldText, firstIdx + 1) !== -1`）。失败时文件毫发无损，且模型立刻拿到可行动的纠偏线索。
- **零 ReDoS 与防爆仓的搜索设计**：`grep_files`（L160–L229）刻意只采用**纯线性时间的字面量精确子串匹配**（`line.includes(pattern)`），完全不暴露在主线程执行同步 JavaScript `RegExp` 的入口，从根源上杜绝模型生成的灾难性回溯正则（ReDoS）把 Node.js 单线程事件循环直接冻死（生产环境若确需正则检索，应交由保证线性时间复杂度的 RE2 引擎或受控 `ripgrep` 子进程执行）；遍历时自动跳过符号链接与 `.git`/`node_modules`/`dist`、忽略超过 256KB 的大文件、响应 `ctx.signal?.aborted` 取消信号，并将总命中硬限在 30 条（单行预览限 140 字符）。

再看统一承载参数校验与输出截断的注册层 `code-examples/src/tools/registry.ts`（L24–L84）：

```ts
// 来源：code-examples/src/tools/registry.ts (L24-L84)
export function validateToolArgs(
  def: ToolDefinition,
  args: Record<string, unknown>
): string | null {
  const allowedKeys = Object.keys(def.parameters.properties);
  const allowedSet = new Set(allowedKeys);
  const required = def.parameters.required ?? [];

  for (const reqKey of required) {
    if (args[reqKey] === undefined || args[reqKey] === null) {
      return `Missing required parameter "${reqKey}". Allowed parameters: ${
        allowedKeys.join(", ") || "(none)"
      }.`;
    }
  }

  for (const [key, val] of Object.entries(args)) {
    if (!allowedSet.has(key)) {
      return `Unknown parameter "${key}". Allowed parameters: ${allowedKeys.join(", ") || "(none)"}.`;
    }
    const prop = def.parameters.properties[key];
    if (!prop) continue;
    if (prop.type === "string" && typeof val !== "string") {
      return `Parameter "${key}" must be a string, got ${typeof val}.`;
    }
    if (prop.type === "number" && (typeof val !== "number" || !Number.isFinite(val))) {
      return `Parameter "${key}" must be a finite number, got ${String(val)}.`;
    }
    if (prop.type === "boolean" && typeof val !== "boolean") {
      return `Parameter "${key}" must be a boolean, got ${typeof val}.`;
    }
    if (prop.type === "array" && !Array.isArray(val)) {
      return `Parameter "${key}" must be an array, got ${typeof val}.`;
    }
    if (prop.type === "object" && (val === null || typeof val !== "object" || Array.isArray(val))) {
      return `Parameter "${key}" must be a plain object, got ${Array.isArray(val) ? "array" : typeof val}.`;
    }
    if (prop.enum && typeof val === "string" && !prop.enum.includes(val)) {
      return `Parameter "${key}" must be one of [${prop.enum.join(", ")}], got "${val}".`;
    }
  }

  return null;
}

export function truncateToolOutput(output: string, maxChars = 6000): string {
  if (maxChars <= 0) return "";
  if (output.length <= maxChars) return output;
  const markerTemplate = (omitted: number) =>
    `\n\n... [TRUNCATED ${omitted} chars; narrow your query or inspect by line range] ...\n\n`;
  const maxMarkerLen = markerTemplate(output.length).length;
  if (maxChars <= maxMarkerLen + 10) {
    return output.slice(0, maxChars);
  }
  const budget = maxChars - maxMarkerLen;
  const headSize = Math.floor(budget * 0.7);
  const tailSize = budget - headSize;
  const omitted = output.length - headSize - tailSize;
  const result = output.slice(0, headSize) + markerTemplate(omitted) + output.slice(-tailSize);
  return result.length <= maxChars ? result : result.slice(0, maxChars);
}
```

请留意这两段防错实现里的三个细节：第一，`validateToolArgs` 不仅检查必填项与基本类型，还显式拒绝**未知键名**（防止模型拼错参数名被静默吞掉）、拒绝 `NaN`/`Infinity`（`!Number.isFinite(val)`）并校验 `object` 参数必须是纯对象（非 `null`、非数组）；第二，`truncateToolOutput` 将截断提示横幅本身的长度一并扣减在预算之内，严格保证返回值永远满足 `result.length <= maxChars`（即使 `maxChars` 极小也不会超限），在预算充裕时则采用**70% 头部 + 省略提示 + 30% 尾部**切分，因为命令或单测报错的异常堆栈与汇总结果往往落在末尾几十行（工程经验）；第三，第 2 章的 `code-examples/src/core/agent-loop.ts`（L393–L404、L435）同样在所有**直接工具调用**路径上统一执行了 `validateToolArgs` 与 `truncateToolOutput`，确保直接调用与延迟调用共享同一套防错与有界不变量。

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

来看 `code-examples/src/tools/registry.ts` 中 `ToolRegistry` 的核心延迟检索、代理鉴权与受检执行实现（其上游 `getActiveTools()`，L113–L117，仅过滤非 `deferred` 工具并按确定性码点序 `compareCodePoint` 排序，直接守护第 3 章的前缀缓存稳定性；配置项 `DeferredMetaToolOptions` 定义于 L86–L96，只读元工具 `tool_search` 定义于 L150–L174）：

```ts
// 来源：code-examples/src/tools/registry.ts (L126-L144)
  /** Keyword search over deferred tool names & descriptions (Deferred Tool Discovery). */
  searchDeferred(query: string, limit = 5): ToolDefinition[] {
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 20);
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
      .sort((a, b) => b.score - a.score || compareCodePoint(a.def.name, b.def.name));

    return scored.slice(0, safeLimit).map((x) => x.def);
  }
```

```ts
// 来源：code-examples/src/tools/registry.ts (L176-L241, createDeferredMetaTools 中的 tool_invoke 代理鉴权)
    const invokeTool: RegisteredTool = {
      definition: {
        name: "tool_invoke",
        description:
          "Invoke a discovered deferred tool by exact name and JSON arguments object.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Exact deferred tool name from tool_search" },
            arguments: { type: "object", description: "Arguments object matching tool schema" },
          },
          required: ["name", "arguments"],
        },
        sideEffect: "write_local",
      },
      execute: async (args, ctx) => {
        const name = String(args.name ?? "");
        if (name === "tool_invoke" || name === "tool_search") {
          return {
            output: `[POLICY_DENIED] Meta-tool "${name}" cannot be invoked recursively via tool_invoke.`,
            isError: true,
          };
        }
        const tool = this.tools.get(name);
        if (!tool || !tool.definition.deferred) {
          return {
            output: `[TOOL_NOT_FOUND] Unknown or non-deferred tool "${name}". Call tool_search first.`,
            isError: true,
          };
        }
        const rawArgs = args.arguments;
        if (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
          return {
            output: `[INVALID_ARGUMENTS] Parameter "arguments" must be a plain object.`,
            isError: true,
          };
        }

        let targetArgs = rawArgs as Record<string, unknown>;
        if (typeof options.authorizeTarget !== "function") {
          return {
            output: `[POLICY_DENIED] Deferred tool "${name}" blocked: authorizeTarget hook is required.`,
            isError: true,
          };
        }
        const decision = await options.authorizeTarget(
          { id: `deferred:${ctx.step}:${name}`, name, arguments: targetArgs },
          ctx
        );
        if (decision.action === "deny") {
          return { output: `[POLICY_DENIED] ${decision.reason}`, isError: true };
        }
        if (decision.action === "ask_human") {
          return {
            output: `[APPROVAL_REQUIRED] ${decision.reason}`,
            isError: true,
            metadata: { requiresApproval: true, targetTool: name },
          };
        }
        if (decision.modifiedArgs) {
          targetArgs = decision.modifiedArgs;
        }

        return this.executeChecked(name, targetArgs, ctx, maxOutputChars);
      },
    };
```

```ts
// 来源：code-examples/src/tools/registry.ts (L246-L262)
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

请重点留意 `createDeferredMetaTools(options: DeferredMetaToolOptions)`（L147–L244）补齐的一项 **P0 级安全边界**：外层循环看到的调用工具名只是 `tool_invoke`（`sideEffect: "write_local"`），如果没有内层解包鉴权，模型就能把不可逆的 `stripe_create_invoice` 或外网发送工具塞进 `tool_invoke` 参数里，轻松绕过 `preToolUse` 审批与污点阻断！为此，`DeferredMetaToolOptions`（L86–L96）将 `authorizeTarget` 设为 **TypeScript 编译期必填项**，同时 `invokeTool` 在运行时再次校验 `typeof options.authorizeTarget !== "function"`——一旦缺失直接 **Fail-Closed** 返回 `[POLICY_DENIED]`，彻底杜绝调用方漏配策略回调；在此基础上，`invokeTool` 先显式封死对元工具自身的递归调用（`tool_search` / `tool_invoke` 一律返回 `[POLICY_DENIED]`），校验目标确实是已注册的 `deferred` 工具且 `arguments` 为纯对象，随后将**解包后的真实目标工具名与最终参数**重新送入与主循环完全一致的 `authorizeTarget` / `preToolUse` 策略门禁（完整支持 `deny`、`ask_human` 返回 `[APPROVAL_REQUIRED]` 与 `modifiedArgs` 参数改写），最后才交由 `executeChecked` 执行 `validateToolArgs` 校验与 `truncateToolOutput` 截断。此外，`searchDeferred` 将 `limit` 钳制在 `1–20` 之间，并与 `getActiveTools()` 一样使用与 Locale 无关的 `compareCodePoint` 排序。

### 路径二：Code Mode 与 Programmatic Tool Calling（PTC）

延迟发现解决了“工具定义太多塞不下”的问题，但还有另一类痛点它治不了：**多步数据编排与巨型中间结果穿行上下文**。

想象一个常见的企业或云运维请求：“拉出 20 名员工的报销明细找出超预算异常项”，或“筛选账号下开启了某项 WAF 规则的 12 个站点并统计过去 24 小时前 5 个高频来源 IP”。如果用传统的逐次 Tool Calling，模型要往返推理十几到二十轮，而且每一份原始 JSON 都要原封不动地穿过模型的上下文窗口——既贵又慢，还极易在中间某一步数错数字。

**Programmatic Tool Calling（PTC，编程式工具调用）**与 **Code Mode** 抓住了一个被长期忽视的事实：现代前沿大模型在预训练中读过海量 TypeScript 和 Python 代码，**让模型写一段 20 行的并发循环与过滤脚本，往往比让它通过 20 轮 JSON Tool Call 手工搬运数据更稳、更省、更快。**

业界已经跑通两条互为印证的落地形态：

- **Anthropic Advanced Tool Use —— PTC 托管容器模式** [12][13]：Anthropic 将 **Tool Search（延迟发现）、Programmatic Tool Calling（PTC）与 Tool Use Examples（调用示例）** 组合为高阶工具三件套 [12]。在 PTC 模式下，开发者在工具定义中通过 `allowed_callers` 显式声明某工具允许被代码执行容器调用（例如 `["code_execution_20260120"]` 而非仅限 `["direct"]`）[13]；模型编写包含循环与异步并发（如 `asyncio.gather`）的脚本在隔离容器内运行，每当脚本调用外部工具时，容器暂停并向宿主发出标准工具调用请求，**宿主返回的原始大对象直接回填进暂停的脚本内存、彻底旁路模型上下文窗口**，只有脚本最终打印的浓缩结果才会进入模型上下文 [12][13]。值得特别强调的是，Anthropic 官方 PTC 文档 [13] 明确指出：**`allowed_callers` 只是调用路径路由属性，绝不是独立的安全授权边界**——宿主仍必须对容器发出的每一次内部工具调用执行完整的安全策略校验与人工审批控制。
- **Cloudflare Code Mode & Anthropic *Code execution with MCP*** [3][4][5]：面对覆盖 **2,500+ 端点**的庞大 Cloudflare API，Cloudflare 没有把几千个接口做成庞大的 MCP 工具列表，而是把整个 API 折叠成区区两个入口——`search()`（面向类型化 OpenAPI 规范检索接口）与 `execute()`（在动态隔离沙箱中针对类型化 OpenAPI 规范执行模型编写的 **JavaScript** 代码），向模型暴露工具的固定上下文开销被压缩到约 **1,000 tokens** [3][4]。Anthropic 同样论证了在代码执行环境中按需加载和组合 MCP 工具、在本地沙箱就地过滤聚合的结构性优势 [5]。

下面这段 `code-examples/src/tools/ptc-runner.ts`（L46–L201）用**进程内可信回调模拟**展示了 PTC 宿主桥接层的协议模式（注意其类注释中的硬性警示：生产多租户环境中，模型生成的代码**绝不能在宿主进程内直接执行**，必须放进独立 MicroVM、容器或 V8 Isolate 沙箱并通过 RPC 与该宿主桥接层通信，详见第 6 章）。这段实现同时覆盖了 `allowedCallers` 路由闸门、首个 `await` 前的同步配额与审计 ID 预留（`maxToolCalls`）、`AbortSignal` 取消传播、程序内污点影子历史（`workingMessages`）、完整的宿主 `hooks`（`preToolUse`/`postToolUse`）与 `EventBus` 全链路审计，以及原始中间字节旁路统计：

```ts
// 来源：code-examples/src/tools/ptc-runner.ts (L46-L201)
export class ProgrammaticToolBridge {
  private readonly tools = new Map<string, PtcCapableTool>();

  register(tool: PtcCapableTool): void {
    this.tools.set(tool.definition.name, tool);
  }

  /**
   * Runs a programmatic orchestration routine with `allowedCallers` gating,
   * call-count quota, optional host `HarnessHooks` policy enforcement, and `EventBus` auditing.
   * Note: This in-process callback runner simulates the host bridge for offline tests.
   * In multi-tenant production, `program` MUST execute inside an isolated MicroVM / container
   * sandbox (Ch06) communicating with this host bridge over RPC.
   */
  async runProgram(
    program: PtcProgram,
    ctx: ToolExecutionContext,
    options: number | PtcRunOptions = {}
  ): Promise<PtcRunReport> {
    const opts: PtcRunOptions =
      typeof options === "number" ? { maxFinalOutputChars: options } : options;
    const maxFinalOutputChars = opts.maxFinalOutputChars ?? 4000;
    const maxToolCalls = opts.maxToolCalls ?? 50;

    let reservedCalls = 0;
    let toolCallsExecuted = 0;
    let rawIntermediateBytes = 0;
    // Running taint shadow history so intra-program reads (e.g. read_crm -> send_email)
    // immediately update Lethal Trifecta exposure without leaking raw payloads to LLM context.
    const workingMessages: Message[] = [...(opts.messages ?? [])];

    const callTool = async (name: string, args: Record<string, unknown>): Promise<string> => {
      if (ctx.signal?.aborted) {
        throw new Error("[PTC_ABORTED] Programmatic execution aborted by caller signal.");
      }

      // Reserve quota and unique call ID synchronously BEFORE any `await` so concurrent
      // `Promise.all` calls cannot bypass `maxToolCalls` or reuse audit IDs.
      const callIndex = reservedCalls + 1;
      if (callIndex > maxToolCalls) {
        throw new Error(`[PTC_QUOTA_EXCEEDED] Exceeded maxToolCalls (${maxToolCalls}).`);
      }
      reservedCalls = callIndex;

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

      let effectiveCall: ToolCall = {
        id: `ptc:${ctx.step}:${callIndex}:${name}`,
        name,
        arguments: args,
      };

      if (opts.hooks?.preToolUse) {
        const decision = await opts.hooks.preToolUse({
          sessionId: ctx.sessionId,
          step: ctx.step,
          toolCall: effectiveCall,
          messages: workingMessages,
          phase: "execute",
        });
        if (decision.action !== "allow") {
          await opts.eventBus?.emit({
            type: "tool_call_blocked",
            sessionId: ctx.sessionId,
            step: ctx.step,
            timestamp: Date.now(),
            toolCall: effectiveCall,
            reason: decision.reason,
            requiresApproval: decision.action === "ask_human",
          });
          throw new Error(
            decision.action === "ask_human"
              ? `[PTC_APPROVAL_REQUIRED] ${decision.reason}`
              : `[PTC_POLICY_DENIED] ${decision.reason}`
          );
        }
        if (decision.modifiedArgs) {
          effectiveCall = { ...effectiveCall, arguments: decision.modifiedArgs };
        }
      }

      const err = validateToolArgs(tool.definition, effectiveCall.arguments);
      if (err) {
        throw new Error(`[PTC_INVALID_ARGUMENTS] ${err}`);
      }

      toolCallsExecuted++;
      await opts.eventBus?.emit({
        type: "tool_call_started",
        sessionId: ctx.sessionId,
        step: ctx.step,
        timestamp: Date.now(),
        toolCall: effectiveCall,
      });

      const startedAt = Date.now();
      let res = await tool.execute(effectiveCall.arguments, ctx);
      const durationMs = Date.now() - startedAt;

      if (opts.hooks?.postToolUse) {
        res = await opts.hooks.postToolUse({
          sessionId: ctx.sessionId,
          step: ctx.step,
          toolCall: effectiveCall,
          result: res,
          durationMs,
        });
      }

      await opts.eventBus?.emit({
        type: "tool_call_completed",
        sessionId: ctx.sessionId,
        step: ctx.step,
        timestamp: Date.now(),
        toolCall: effectiveCall,
        result: res,
        durationMs,
      });

      // Record tool name & provenance (empty content) for subsequent intra-program policy checks
      workingMessages.push({
        role: "tool",
        toolCallId: effectiveCall.id,
        toolName: effectiveCall.name,
        content: "",
        isError: res.isError,
        provenance: res.provenance ?? "tool_output",
      });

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

在配套单测 `code-examples/tests/tools-skills-memory.test.ts`（L205–L372）中，脚本通过 `Promise.all` 并发查询 20 名员工的报销明细并就地过滤，同时挂载了 `createPolicyHook` 与 `EventBus`：超过 **10,000 字节**的原始明细全部在脚本内消化（彻底旁路上下文），最终仅把不到 **120 字节**的 2 条超预算异常汇报回传模型，同时事件总线完整记录下全部 20 次 `tool_call_completed` 审计事件；而标记为 `allowedCallers: ["direct"]` 的不可逆转账工具 `approve_wire_transfer` 一旦在 PTC 脚本内被试图调用，立刻触发 `[PTC_CALLER_DENIED]` 阻断；即便某工具开放了 `code_execution`，也依然要过 `maxToolCalls` 配额、`AbortSignal` 与 `hooks.preToolUse` 策略门禁（若需人工确认则抛出 `[PTC_APPROVAL_REQUIRED]` 并上报 `tool_call_blocked` 事件）。更进一步，`ProgrammaticToolBridge.runProgram` 专门补齐了两条容易在并发与多步编排中失守的生产不变量：

- **首个 `await` 之前的同步配额与审计 ID 预留（L84–L88）**：`callTool` 在触发任何异步 `await`（尤其是异步 `preToolUse` Hook）之前，就同步递增并校验 `callIndex = reservedCalls + 1` 是否超出 `maxToolCalls`，随即写回 `reservedCalls`。因此即使脚本通过 `Promise.all` 并发发出多路工具调用、且 `preToolUse` 含异步网络延迟，也绝不可能绕过 `maxToolCalls` 上限或生成重复的 `ptc:${step}:${callIndex}:${name}` 审计 ID（单测 L338–L371 实证 `maxToolCalls: 1` 下并发发起两路调用仅放行 1 次，第二路被 `[PTC_QUOTA_EXCEEDED]` 拦下）。
- **程序内污点影子历史（`workingMessages`，L75、L112、L175–L182）**：PTC 刻意把工具原始返回值留在沙箱内存中以节省上下文，但若不向策略引擎同步“本次程序已经读过哪些敏感数据源”，攻击者就能在同一段脚本里先调 `read_crm` 再调 `send_email` 绕过致命三要素（Lethal Trifecta，第 9 章）防线。为此，`runProgram` 维护了一份仅包含 `toolName`、`provenance` 与空字符串 `content: ""` 的轻量污点影子历史 `workingMessages`：每次工具返回后立即追加一条零载荷记录并喂给下一次 `preToolUse`，从而在**不向大模型上下文泄漏半个原始数据字节**的前提下，让程序内的 `read_crm` → `send_email` 瞬间触发 `[PTC_POLICY_DENIED]` 阻断（单测 L283–L336 验证）。

下面这张数据流对比图直观呈现了三种工具架构在上下文占用与数据路径上的本质差异：

```mermaid
flowchart LR
    subgraph Classic["1. 传统静态 Tool Calling"]
        C1["全量 N 个工具 Schema 驻留前缀"] --> C2["每步单次调用<br/>全量中间 JSON 穿过上下文"]
    end

    subgraph Deferred["2. Deferred Tool Search"]
        D1["仅核心工具 + tool_search/invoke 驻留前缀"] --> D2["按需搜索返回匹配 Schema 到尾部"]
        D2 --> D3["tool_invoke 解包鉴权后受检执行<br/>(仍按单次调用返回结果)"]
    end

    subgraph CodeMode["3. PTC / Code Mode"]
        M1["极简执行容器或 search() + execute() 前缀"] --> M2["模型编写 JavaScript/Python 并发编排脚本"]
        M2 --> M3["隔离沙箱内暂停调用、经宿主策略校验后回填过滤<br/>原始中间数据旁路上下文，仅回传浓缩结果"]
    end
```

三者并不是“谁取代谁”的线性替代，而是各守清晰的能力边界：

| 维度 | 普通静态 Tool Calling | Deferred Tool Search | PTC / Code Mode（编程式调用） |
| :--- | :--- | :--- | :--- |
| **适用工具规模** | 少量高频核心工具（工程经验：通常 5–20 个） | 数十至数百个低频长尾工具 | 庞大开放 API（如数百至 2,500+ 端点 [4]）或复杂批处理 |
| **编排与中间数据** | 单步直观；但多步循环与大列表结果会撑爆上下文 | 解决 Schema 膨胀；但仍需逐轮往返搬运数据 | 在沙箱内并发调用、循环分支与本地过滤，原始数据旁路上下文 [5][12][13] |
| **KV Cache 表现** | 工具少且排序固定时最优 | 静态前缀极小且不变，搜索结果沉底追加 | 前缀固定在极简执行入口级别（如工具暴露开销约 1,000 tokens [4]） |
| **安全与审批门槛** | 逐次调用天然易于对接 `preToolUse` 细粒度审批 | `tool_invoke` 内解包目标工具走 `authorizeTarget` / `preToolUse` 二次鉴权 | **强依赖隔离沙箱、`allowed_callers` 路由限制与宿主策略 Hook 协同拦截** [13]，不可逆动作保持 `direct` 审批 |
| **典型失效边界** | 工具超过数十个后选型退化、前缀暴涨 | 关键词检索召回不全时模型找不到工具（可升级混合检索） | 简单单次操作反而多出写代码与沙箱冷启动开销 |

---

## 4.3 Agent Skills（`SKILL.md`）与 `AGENTS.md`：标准化渐进披露

把工具和 API 接好之后，团队很快会遇到第二层膨胀：**操作套路（Procedural Knowledge）的膨胀**。

光有 `read_file`、`edit_file` 和数据库只读工具，并不代表 Agent 知道“我们团队审计 PostgreSQL 迁移脚本时必须检查哪些锁表语句”，也不代表它知道“线上告警排查先查哪三个指标、回滚前必须核对哪份清单”。如果把几十份领域 SOP 全塞进 System Prompt，第 3 章的 Context Rot 立刻死灰复燃；如果把每条业务流程硬编码成固定的编排代码，Agent 又退回到了僵化的传统工作流。

2025–2026 年，社区围绕这一难题完成了一次关键的开放标准化收敛：

- **Linux Foundation 开放治理（AAIF）**：由 Anthropic、Block、OpenAI 等联合于 **2025 年 12 月**发起成立的 **Agentic AI Foundation（AAIF）** [6] 成为厂商中立的开放治理基座，托管 MCP、`AGENTS.md`、goose 等核心开放项目。
- **Agent Skills 正式加入 AAIF**：**2026 年 10 月 22 日**，Linux Foundation AAIF 官方宣布接纳包括 Anthropic 捐赠的 **Agent Skills（`SKILL.md`）开放规范** [7] 在内的四个新项目 [14]。至此，“外部能力连接（MCP）+ 仓库级契约（`AGENTS.md`）+ 跨任务可复用技能包（`SKILL.md`）”构成了跨模型、跨 IDE、跨运行时的三足开放基座。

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
| **加载时机** | 支持仓库根目录与子目录级分层规则（就近生效）；本书参考实现将根目录 `AGENTS.md` 载入静态系统前缀 | Stage 1 仅载入目录摘要，命中任务才激活正文（Stage 2/3） |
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

来看本书配套实现 `code-examples/src/skills/skill-loader.ts`（L82–L145）中负责 Stage 1 扫描、索引格式化、Stage 2 按需激活与根目录 `AGENTS.md` 加载的核心函数（其上游 `parseSkillFrontmatter`，L35–L80，负责解析以 `---` 包裹的 YAML Frontmatter 与 Markdown 正文，并原生支持常见的 YAML 折叠与字面块标量 `>`、`>-`、`|`、`|-`；若生产技能使用任意嵌套 YAML 结构，可无缝替换为完整 YAML 1.2 解析器）：

```ts
// 来源：code-examples/src/skills/skill-loader.ts (L82-L145)
/**
 * Stage 1: Scan a skills root directory and collect only name/description metadata.
 * Hard block: missing `description` skips the skill (the model cannot route without it).
 * Missing `name` falls back to directory name with a non-fatal warning.
 */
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
      if (!frontmatter.description) continue;

      const warnings: string[] = [];
      const resolvedName = frontmatter.name || entry.name;
      if (!frontmatter.name) {
        warnings.push(`Missing frontmatter "name"; fell back to directory "${entry.name}".`);
      } else if (frontmatter.name !== entry.name) {
        warnings.push(
          `Frontmatter name "${frontmatter.name}" differs from directory "${entry.name}" (spec requires match).`
        );
      }

      discovered.push({
        name: resolvedName,
        description: frontmatter.description,
        dirPath,
        skillFilePath,
        warnings: warnings.length > 0 ? warnings : undefined,
      });
    } catch {
      // Directory has no valid SKILL.md
    }
  }

  return discovered.sort((a, b) => compareCodePoint(a.name, b.name));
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

把这段代码和第 3 章的 `code-examples/src/context/context-manager.ts`、本章的 `ToolRegistry` 拼在一起看，整条工程主线的装配清晰且类型严密：

```ts
// 启动装配与按需激活示意（严格匹配本仓库真实导出类型）
const registry = new ToolRegistry();
const projectContract = await loadAgentsContract(workspaceRoot);
const skills = await discoverSkills(skillsRoot);
const skillIndexBlock = formatSkillDiscoveryIndex(skills);
const skillByName = new Map(skills.map((s) => [s.name, s]));

// 1. 注册核心工作区工具、长尾延迟工具，以及 Stage-2 技能激活工具
for (const tool of createWorkspaceTools(workspaceRoot)) registry.register(tool);
registry.register({
  definition: {
    name: "activate_skill",
    description: "Load full SKILL.md instructions for a discovered skill by exact name.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "Skill name from index" } },
      required: ["name"],
    },
    sideEffect: "read_only",
  },
  async execute(args) {
    const target = skillByName.get(String(args.name ?? ""));
    if (!target) return { output: `[SKILL_NOT_FOUND] Unknown skill.`, isError: true };
    const loaded = await activateSkill(target);
    return { output: loaded.instructions };
  },
});

// 2. 注册 tool_search / tool_invoke，并将延迟目标工具接入同一套策略门禁
let latestMessages: readonly Message[] = []; // 在 beforeModelCall 中实时同步
let policyHook: HarnessHooks | undefined;
for (const meta of registry.createDeferredMetaTools({
  authorizeTarget: (call, ctx) =>
    policyHook?.preToolUse?.({
      sessionId: ctx.sessionId,
      step: ctx.step,
      toolCall: call,
      messages: latestMessages,
    }) ?? { action: "deny", reason: "Policy hook not initialized" },
})) {
  registry.register(meta);
}
policyHook = createPolicyHook({
  toolDefinitions: registry.getAllTools().map((t) => t.definition),
});

// 3. 将稳定前缀与活跃工具的 ToolDefinition 传给第 3 章 buildStablePrefix
const prefix = buildStablePrefix({
  baseInstructions,
  projectContract,
  skillIndexBlock,
  tools: registry.getActiveTools().map((t) => t.definition),
});
```

留意这三步装配的精妙之处：`discoverSkills` 按确定性码点序 `compareCodePoint` 排序，并在 `name` 缺失时回退到目录名、同时收集非致命 `warnings`；`createDeferredMetaTools` 返回的 `tool_search`/`tool_invoke` 先注册回 `registry`，再通过 `.map((t) => t.definition)` 提取 `ToolDefinition[]` 喂给 `buildStablePrefix`；运行中无论模型通过 `tool_search` 拉取长尾工具 Schema，还是通过 `activate_skill` 触发 `activateSkill` 加载 `SKILL.md` 正文，新内容一律作为普通 `tool` 消息追加到对话尾部，绝不触碰静态前缀半个字节。这套组合拳一次性打通了**上下文经济性、KV Cache 命中率、海量工具扩展性与领域知识模块化**四个看似互相打架的目标。

在跨 Harness 落地 `SKILL.md` 时，对照官方规范 [7] 与开源极简编码 Agent **Pi**（`earendil-works/pi`）[11] 的真实实现，还有四条极具参考价值的工程细节：

- **`description` 缺失是唯一的硬阻断**：缺少 `description` 意味着模型在 Stage 1 完全无从判断何时触发该技能，必须直接跳过不加载 [7][11]；
- **辅助目录是惯例而非强制**：规范核心只是一个包含 `SKILL.md` 的目录，`scripts/`、`references/`、`assets/` 只是便于协作的目录约定，内部引用一律采用相对于 `SKILL.md` 所在目录的**相对路径**（避免依赖早已在生态中淘汰的自定义模板占位符）[7][11]；
- **规范硬性要求 vs 跨 Harness 宽松兼容**：Agent Skills 官方规范**明确要求（`must`）** Frontmatter 中的 `name` 与父目录名保持一致 [7]；但在多工具共享同一份技能库时，强制阻断容易破坏软链接或版本化目录命名，因此像 Pi 这样的运行时会采用**宽松兼容策略**——在 `name` 缺失时回退到目录名、在名称不一致时记录非致命告警而非直接丢弃（本仓库 `discoverSkills` L100–L108 的 `warnings` 字段即复现了这一折中）[11]；
- **关于技能根目录裸 `*.md` 的扫描范围取舍**：在 `earendil-works/pi`（如提交 `cb45898` 的 `packages/coding-agent/src/core/skills.ts`）中，为了兼容轻量单文件技能，**仍保留了技能根目录直属 `*.md` 的加载路径** [11]；而在本书参考实现 `discoverSkills` 中，我们**刻意将扫描规则收敛为仅认 `<dir>/SKILL.md`**，以主动避免同目录下的 `README.md`、`AGENTS.md` 等说明文档被误注入成噪声技能。

---

## 4.4 失效边界与生产反模式

工具与技能系统是 Agent 接触真实世界的双手；手越强，失控面越大。上线前请对照以下四条红线逐一排雷：

1. **反模式一：无沙箱裸奔 Code Mode**
   把 `execute()` 直接接到宿主机的 `eval`、未隔离的 `node -e` 或带着全量管理员环境变量的 `child_process`，相当于把服务器的 Root Shell 交给了一个可能被外部网页内容诱导的概率模型。Code Mode 必须运行在独立内核或强隔离沙箱（详见第 6 章）中，且只注入当前任务最小范围的受限令牌。
2. **反模式二：`SKILL.md` 的 `description` 含糊不清引发“路由失灵”**
   在 Stage 1，模型手里只有 `name` 和 `description` 两句话。如果团队给五个技能都写了类似“协助排查后端问题”的宽泛描述，模型要么该激活时不激活，要么一次激活三个无关技能白白污染上下文。写好 `description` 的要诀（工程经验）是写明**精确触发条件与排除边界**——例如“仅当检查 PostgreSQL DDL 迁移脚本的锁表与索引风险时使用，不用于普通业务查询优化”。
3. **反模式三：把硬安全红线写进 `SKILL.md` 或工具描述，而非确定性 Hook**
   在 `AGENTS.md` 或 `SKILL.md` 里写“严禁执行 `DROP TABLE` 或读取 `.env` 密钥”，只能作为正常情况下的协作提示，绝对不是安全边界——一旦遇到藏在外部 Issue、PR 评论或网页里的间接 Prompt 注入，纯自然语言指令很容易被覆盖。真正的硬约束必须落在确定性代码层（如 `resolveSafeWorkspacePath`、`sideEffect` 分级与 `runAgentLoop` 的 `preToolUse` 策略拦截，详见第 9 章）。
4. **反模式四：工具描述上线后从不基于失败日志迭代**
   很多团队写完工具 JSON Schema 就扔进仓库再也不看。Anthropic [2] 强调，工具描述和参数命名应当像面向用户的产品文档一样**由评测驱动持续打磨**：统计线上或离线评测中 `[INVALID_ARGUMENTS]`、`[EDIT_FAILED]` 和重复调用的高频来源，往往改掉一个有歧义的参数名、在描述里补一句格式示例，就能比堆砌 500 字 System Prompt 更直接地抬升成功率。

到这里，我们已经把 Agent 的“工作内存”（第 3 章）和“双手与工具箱”（第 4 章）彻底锻造完毕。但在真实生产中，无论是让模型运行测试脚本、执行 Code Mode 代码，还是挂载 `SKILL.md` 里的 `scripts/`，都绕不开另外两个基础底座：**如何赋予 Agent 可靠的跨会话记忆，又如何把这双强大的手关进既快又牢的执行隔离环境？** 这正是第 5 章与第 6 章要解决的问题。

---

## 本章参考与出处

[1] John Yang et al. (2024-05-06). *SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering*. https://arxiv.org/abs/2405.15793 — 提出 Agent-Computer Interface（ACI）概念，证明面向模型定制的窄工具接口、行号视图与明确错误反馈显著提升软件工程任务解决率，支撑本章 4.1 节核心理论。

[2] Anthropic (2025). *Writing effective tools for AI agents*. https://www.anthropic.com/research/writing-tools-for-agents — 将工具视为确定性系统与概率模型间的软件契约，系统总结高内聚工具合并、防错设计、有界截断、可行动报错与评测驱动迭代方法，支撑本章 ACI 设计准则与反模式分析。

[3] Cloudflare (2025). *Code Mode: the better way to use MCP*. https://blog.cloudflare.com/code-mode/ — 提出用沙箱代码执行替代传统逐次 MCP Tool Calling 的 Code Mode 范式，阐明模型编写代码编排 API 的结构性优势，支撑本章 4.2 节 Code Mode 原理分析。

[4] Cloudflare (2026). *Code Mode: give agents an entire API in 1,000 tokens*. https://blog.cloudflare.com/code-mode-mcp/ — 实证通过面向类型化 OpenAPI 规范的 `search()` 与 JavaScript `execute()` 将覆盖 2,500+ 端点的完整 Cloudflare API 工具暴露开销压缩至约 1,000 tokens，支撑本章 4.2 节量化对比与架构边界分析。

[5] Anthropic (2025). *Code execution with MCP for efficient agents*. https://www.anthropic.com/research/code-execution-with-mcp — 阐述在代码执行环境中按需加载和组合 MCP 工具并在本地完成数据过滤与聚合，避免海量 Schema 与巨型中间结果反复穿过模型上下文，支撑本章 4.2 节对比分析。

[6] Linux Foundation — Agentic AI Foundation (AAIF). https://aaif.io — Linux 基金会下设的厂商中立开放治理组织（由 Anthropic、Block、OpenAI 等联合于 2025 年 12 月发起成立），托管 MCP、`AGENTS.md`、goose 等开放项目，支撑本章 4.3 节开放标准治理背景。

[7] Agent Skills Open Specification (`SKILL.md`). https://agentskills.io/specification — 定义以 YAML Frontmatter + Markdown 指令 + 可选 `references/`/`scripts/` 目录构成的三级渐进披露技能包开放规范（明确要求 `name` 与父目录名一致），支撑本章 4.3 节渐进披露机制与代码实现解析。

[8] `AGENTS.md` Open Standard. https://agents.md — 面向编码 Agent 的仓库及目录级指令与工具链契约文件开放标准（AAIF 托管），支撑本章 `AGENTS.md` 与 `SKILL.md` 的职责边界划分。

[9] OpenAI (2026). *Harness engineering: leveraging Codex in an agent-first world*. https://openai.com/index/harness-engineering/ — 强调仓库可读契约文档、清晰工具反馈与机械化验证环境在 Agent-First 工程中的核心地位，支撑本章仓库级契约定位分析。

[10] Microsoft. *Playwright MCP*. https://github.com/microsoft/playwright-mcp — 通过无障碍树（Accessibility Tree）结构化快照而非纯像素截屏驱动浏览器自动化，作为本章 4.1 节面向模型设计 ACI 界面的典型工业实例。

[11] Mario Zechner / Earendil Works. *Pi Coding Agent (`earendil-works/pi`, 原 `badlogic/pi-mono`)*. https://github.com/earendil-works/pi — 开源极简 Agent Harness 仓库（参考提交 `cb45898` 的 `packages/coding-agent/src/core/skills.ts`），支撑本章 4.3 节关于跨 Harness 落地 `SKILL.md` 时的渐进披露、宽松命名告警与根目录 `*.md` 扫描取舍分析。

[12] Anthropic. *Introducing advanced tool use for Claude*. https://www.anthropic.com/research/advanced-tool-use — 正式整合 Tool Search、Programmatic Tool Calling（PTC）与 Tool Use Examples 三大高阶工具调用能力，支撑本章 4.2 节 PTC 架构定位。

[13] Anthropic. *Programmatic tool calling — Claude Platform Docs*. https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling — 官方 PTC 技术文档，定义 `allowed_callers`（明确指出其为调用路由属性而非独立授权边界）、隔离容器暂停/回填协议及原始工具结果旁路上下文窗口机制，支撑 `ptc-runner.ts` 设计。

[14] Linux Foundation / Agentic AI Foundation (2026-10-22). *Agentic AI Foundation Announces Four New Projects*. https://aaif.io/news/agentic-ai-foundation-announces-four-new-projects — 官方公告确认 Anthropic 捐赠的 Agent Skills（`SKILL.md`）正式加入 Linux Foundation AAIF，支撑本章 4.3 节标准化时间线。
