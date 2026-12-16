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

本书配套的 [workspace-tools.ts](../../code-examples/src/tools/workspace-tools.ts) 完整落地了上述四条 ACI 准则。其中最容易写漏的安全暗礁藏在 `resolveSafeWorkspacePath`（L26–L61）：前半段先对根目录做 `fs.realpath`，用 `path.resolve` 拦住 `../` 词法穿越，再对已存在目标执行 `realpath` 阻止软链接逃逸；而真正决定防线是否稳固的，是目标尚不存在触发 `ENOENT` 时的**悬空软链接（dangling symlink）与父目录真实路径校验**：

```ts
// 来源：code-examples/src/tools/workspace-tools.ts (L45-L59)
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
```

把 [workspace-tools.ts](../../code-examples/src/tools/workspace-tools.ts) 的三个工作区工具与 [registry.ts](../../code-examples/src/tools/registry.ts) 的统一防错注册层放在一起看，每一处工程约束都在回应真实故障：

- **路径牢笼与 TOCTOU 安全边界**（`workspace-tools.ts`, L18–L61）：断链会让 `realpath` 返回 `ENOENT`，若直接放行去查父目录，就可能让写操作顺着悬空软链接落到宿主机越界路径；先调用 `lstat` 显式拦断软链接，再配合 `grep_files` 遍历时用 `lstat` 跳过符号链接（L199–L200），彻底堵死静态软链接逃逸。**但必须坦诚标明它的安全边界**：用户态 `realpath`/`lstat` 校验仍无法消除面对并发不可信写入者时的 **TOCTOU（Time-of-Check to Time-of-Use）目录切换竞态**——因此只要执行不可信代码或开放多租户工作区，必须在操作系统层叠加 Mount Namespace、容器或 MicroVM 沙箱隔离（详见第 6 章）。
- **带坐标头与严格越界校验的切片读取**（`read_file`, L64–L109）：默认最多返回 200 行（`start + 199`），顶部标明 `lines ${start}-${end} of ${lines.length}`，对 `startLine > lines.length` 显式返回 `[READ_OUT_OF_RANGE]`、对 `endLine < startLine` 返回 `[INVALID_RANGE]`，再由 `truncateToolOutput(..., 8000)` 兜底，避免静默返回空内容误导模型以为文件为空。
- **宁可拒改也不盲改的唯一片段替换**（`edit_file`, L111–L158）：先拒绝空字符串 `oldText`（防止 `indexOf("") === 0` 导致静默往文件头部错插内容），再同时校验未命中（`firstIdx === -1`）与多处歧义命中（`indexOf(oldText, firstIdx + 1) !== -1`）；失败时文件毫发无损，并直接告诉模型调用 `read_file` 或补充上下文重新定位。
- **零 ReDoS 与防爆仓的线性字面量搜索**（`grep_files`, L160–L229）：刻意采用**纯线性时间的字面量精确子串匹配**（`line.includes(pattern)`），完全不暴露主线程同步 JavaScript `RegExp` 入口，从根源上杜绝模型生成的灾难性回溯正则（ReDoS）把 Node.js 单线程事件循环直接冻死（生产环境若确需正则检索，应交由保证线性时间复杂度的 RE2 引擎或受控 `ripgrep` 子进程执行）；遍历时自动跳过符号链接与 `.git`/`node_modules`/`dist`、忽略超过 256KB 的大文件、响应 `ctx.signal?.aborted` 取消信号，并将总命中硬限在 30 条（单行预览限 140 字符）。
- **全路径一致的参数校验与严格有界截断**（[registry.ts](../../code-examples/src/tools/registry.ts), L24–L84）：`validateToolArgs` 在校验必填项与基本类型之外，显式拒绝**未知键名**（防止拼错参数名被静默吞掉）、拒绝 `NaN`/`Infinity`（`!Number.isFinite(val)`）并要求 `object` 参数必须是纯对象（非 `null`、非数组）；`truncateToolOutput` 将截断横幅长度一并计入预算，严格守住 `result.length <= maxChars`（预算充裕时按 **70% 头部 + 省略提示 + 30% 尾部**切分，因为单测异常堆栈与汇总结论往往落在末尾几十行，工程经验）。第 2 章的 [agent-loop.ts](../../code-examples/src/core/agent-loop.ts)（L646–L661、L693）同样在所有**直接工具调用**路径上统一执行了这两道不变量，确保直接调用与延迟调用共享同一套防错底线。

### 生产代码编辑引擎：匹配回退、格式保真与并发写锁

上面的 `edit_file` 立住了“宁可拒改也不盲改”的最小安全底线，但真实代码仓库里还有四个高频坑会让朴素精确匹配频频卡壳：模型输出的智能引号/全角字符或尾随空白导致命中失败、Windows CRLF 文件被静默改写成 LF 引发整文件 Diff 污染、UTF-8 BOM 丢失，以及同轮多处编辑或并行工具同时写同一个文件造成丢更新。

2026 年主流 Coding Agent 在编辑引擎上沉淀出三类成熟机制（工程对照可参考开源 `pi` 的 `edit-diff.ts` / `file-mutation-queue.ts` 与 Codex `apply_patch`）：

| 维度 | 最小精确替换（本书 `edit_file`） | 生产级增强编辑引擎（Pi / Claude Code / Codex 实践） |
|---|---|---|
| **匹配策略** | 严格精确唯一子串匹配 | **两级回退**：先精确匹配，未命中再对引号/破折号/NFKC 与尾随空白做归一模糊匹配；Codex 采用带上下文锚点的 `apply_patch`（`*** Begin Patch`）格式 |
| **编码与换行保真** | 原样读写 UTF-8 | 匹配前剥离 BOM 与归一化换行，写回时**精确恢复原始 BOM 与 CRLF 偏移**，杜绝制造整文件脏 Diff |
| **过期与并发防线** | 单次串行执行 | Claude Code 强制**先 `Read` 后 `Edit`** 校验防基于过期内容盲改；多处 `edits[]` 校验区间互不重叠；按 `realpath` 建立进程内写锁队列，**同文件串行、不同文件并行** |

> **一线手记（Keith）：面向消费者契约开放能力，以及 222 GB 清理的四道防误删闸门**
>
> 干工具层久了，最容易栽进两个坑：一个是“给系统开放能力动辄先造平台”，另一个是“把破坏性清理当成普通文件工具交给模型”。
>
> **先说第一个：面向消费者契约开放能力，别动辄造大平台。** 给 Agent 开放已有系统能力时，动工前先拿一张白纸回答五个问题：**能力到底是什么 → 前后端谁提供 → Agent 怎么消费（只读 CLI、MCP 还是薄 API）→ 背后藏着哪些隐含上下文（租户、鉴权态、工作目录）→ 最小改动是什么。** 见过太多团队一接到“接入 Agent”，第一反应就是立项造统一门户、大网关、大注册中心，半年过去连第一个高频闭环都没跑顺。对模型这个消费者来说，它不在乎你的平台图画得多气派，它只要一份意图清晰、参数防呆、报错能指路的薄契约——先按消费者视角交付最小闭环，痛点真长出来再做平台收口。
>
> **再说第二个：清理 222 GB 磁盘零误删，靠的不是模型胆大心细，而是四道硬闸门。** 我曾让 Agent 协助给一台塞满历史仓库和缓存的开发机做深度瘦身，最终清出 **222 GB** 真实可用空间且全程零误删。真正兜底的不是“请务必小心”的提示词，而是写进工具契约的四步流水线：
> 1. **先只读体检，识破文件系统假账**：在 macOS APFS 上，写时复制（Copy-on-Write）会让常规目录统计报出夸张的账面虚高——其中一批构建产物目录账面足足 **60 GB**，一查底层真实物理块才发现实际可释放空间只有 **6.4 GB**。不先做只读物理块体检，很容易对着假大头白忙活。
> 2. **按 Git 脏状态自动分流**：面对上百个历史分支与工作树目录，先跑只读状态巡检——**137 个干净分支目录**放行进清理候选，**25 个带未提交改动（dirty）的目录**自动拉入保护区保源码，根本不给模型碰它的机会。
> 3. **静态扫描脚本硬编码引用防误伤**：清理前自动扫描工作区脚本与配置文件，凡被代码路径硬编码引用的日志、缓存或资产直接升格为 `protected`，避免“看着像临时文件、一删脚本就炸”。
> 4. **严禁直接 `rm`，统一进 `_to-clean/` 暂存区人眼复核**：工具层压根不暴露删除原语，只允许经审批后 `rename` 移入 `_to-clean/` 隔离区；等日常构建与服务跑过一轮、人眼二次确认无异常后再由人类手动清空。
>
> 其中第 3、4 道防线（静态引用保护与 `_to-clean/` 暂存区隔离，并叠加符号链接跳过、写前意图恢复与 `operationId` 幂等）的零 Mock 可运行实现，可以直接在配套源码 [local-hygiene-mcp-demo.ts](../../code-examples/src/examples/local-hygiene-mcp-demo.ts) 中看到并本地实跑（`npm run demo:mcp-lab`）。

---

## 4.2 破解工具膨胀（Tool Bloat）：延迟发现与 Code Mode

单个工具设计得再精良，只要企业接入的系统超过三四个——GitHub、Jira、Slack、账单系统、内部监控、云厂商 API——工具总数很快就会膨胀到数百甚至上千个。如果把全部 JSON Schema 照单全收塞进每轮 Prompt，三重灾难立刻同时发生：静态前缀瞬间肿胀、第 3 章的 Context Rot 提前爆发、相似工具过多导致模型选型准确率下滑。

2026 年的工程实践沉淀出两条互补的破局路径——**延迟工具发现（Deferred Tool Search）**与 **Code Mode / Programmatic Tool Calling（PTC）**。图 4-1 直观呈现了三代工具调用架构在静态前缀占用、中间数据路径与宿主鉴权边界上的演进差异：

![图 4-1：工具调用三代演进：静态加载 vs 延迟发现 vs PTC / Code Mode](../../assets/diagrams/ch04-tool-calling-evolution.svg)

### 路径一：延迟工具发现（Deferred Tool Search）与代理鉴权

延迟发现的思路和浏览器的“按需加载（Lazy Loading）”如出一辙：

- 只把高频核心工具（如文件读写、搜索）以及一对极简元工具 **`tool_search` + `tool_invoke`** 放进每轮固定的静态前缀；
- 其余几百个长尾业务工具（如 `stripe_create_invoice`、`jira_transition_issue`）在注册时全部标上 `deferred: true`，平时**完全不出现在模型的 `tools` 参数中**；
- 当任务真的需要开具账单时，模型先调用 `tool_search({ query: "stripe invoice" })` 查回匹配工具的精确 JSON Schema，再调用 `tool_invoke` 传参执行。

> **进阶变体：尾部增量工具声明（不改写已缓存前缀的动态工具切换）**。当系统需要在会话中途按模式切换可用工具集（例如进出 Plan Mode）时，直接删改请求顶部的 `tools` 列表会立刻击穿 KV Cache。开源内核 `pi` 的 `declareToolChanges` 给出了另一条折中路径：运行时可执行工具集允许变化，但不在顶部重写工具表，而是把变更差量（`toolsAdded` / `toolsRemoved`）作为系统消息**追加到对话尾部**，在支持增量声明的 Anthropic / OpenAI Responses 路径下既改变模型可见工具又保住早期缓存前缀，而实际权限边界仍由执行层 Hook 强把关。

更妙的是它与第 3 章 KV Cache 经济性的完美契合：`tool_search` 查回的 Schema 是作为普通 `tool` 消息追加到**对话尾部**的，整个过程**丝毫没有修改顶部的静态 `tools` 前缀**！在 [registry.ts](../../code-examples/src/tools/registry.ts) 中，`getActiveTools()`（L113–L117）仅过滤非 `deferred` 工具并按与 Locale 无关的确定性码点序 `compareCodePoint` 排序，直接守护前缀缓存稳定；`searchDeferred()`（L127–L144）则将返回条数钳制在 `1–20` 之间，同样按得分与码点序稳定输出。

但延迟代理模式暗藏一个极易失守的 **P0 级安全漏洞**：外层循环看到的调用名只是 `tool_invoke`（`sideEffect: "write_local"`），如果没有内层解包鉴权，模型就能把不可逆的 `stripe_create_invoice` 或外网发送工具塞进参数里，绕过 `preToolUse` 审批与污点阻断！为此，`DeferredMetaToolOptions`（`registry.ts`, L86–L96）将 `authorizeTarget` 设为 **TypeScript 编译期必填项**，而 `tool_invoke` 在封死元工具递归（L193–L198）并校验目标确为已注册延迟工具后，于运行时再次执行 Fail-Closed 鉴权：

```ts
// 来源：code-examples/src/tools/registry.ts (L215-L234)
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
```

如果策略层改写了参数（`decision.modifiedArgs`），`tool_invoke`（L235–L239）会使用改写后的最终参数交由 `executeChecked`（L246–L262）统一完成 `validateToolArgs` 校验与 `truncateToolOutput` 截断，让延迟工具与直接工具处于完全同等级别的安全监管之下。

### 路径二：Code Mode 与 Programmatic Tool Calling（PTC）

延迟发现解决了“工具定义太多塞不下”的问题，但还有另一类痛点它治不了：**多步数据编排与巨型中间结果穿行上下文**。

想象一个常见的企业或云运维请求：“拉出 20 名员工的报销明细找出超预算异常项”，或“筛选账号下开启了某项 WAF 规则的 12 个站点并统计过去 24 小时前 5 个高频来源 IP”。如果用传统的逐次 Tool Calling，模型要往返推理十几到二十轮，而且每一份原始 JSON 都要原封不动地穿过模型的上下文窗口——既贵又慢，还极易在中间某一步数错数字。

**Programmatic Tool Calling（PTC，编程式工具调用）**与 **Code Mode** 抓住了一个被长期忽视的事实：现代前沿大模型在预训练中读过海量 TypeScript 和 Python 代码，**让模型写一段 20 行的并发循环与过滤脚本，往往比让它通过 20 轮 JSON Tool Call 手工搬运数据更稳、更省、更快。**

业界已经跑通两条互为印证的落地形态：

- **Anthropic Advanced Tool Use —— PTC 托管容器模式** [12][13]：Anthropic 将 **Tool Search（延迟发现）、Programmatic Tool Calling（PTC）与 Tool Use Examples（调用示例）** 组合为高阶工具三件套 [12]。在 PTC 模式下，开发者在工具定义中通过 `allowed_callers` 显式声明某工具允许被代码执行容器调用（例如 `["code_execution_20260120"]` 而非仅限 `["direct"]`）[13]；模型编写包含循环与异步并发（如 `asyncio.gather`）的脚本在隔离容器内运行，每当脚本调用外部工具时，容器暂停并向宿主发出标准工具调用请求，**宿主返回的原始大对象直接回填进暂停的脚本内存、彻底旁路模型上下文窗口**，只有脚本最终打印的浓缩结果才会进入模型上下文 [12][13]。值得特别强调的是，Anthropic 官方 PTC 文档 [13] 明确指出：**`allowed_callers` 只是调用路径路由属性，绝不是独立的安全授权边界**——宿主仍必须对容器发出的每一次内部工具调用执行完整的安全策略校验与人工审批控制。
- **Cloudflare Code Mode & Anthropic *Code execution with MCP*** [3][4][5]：面对覆盖 **2,500+ 端点**的庞大 Cloudflare API，Cloudflare 没有把几千个接口做成庞大的 MCP 工具列表，而是把整个 API 折叠成区区两个入口——`search()`（面向类型化 OpenAPI 规范检索接口）与 `execute()`（在动态隔离沙箱中针对类型化 OpenAPI 规范执行模型编写的 **JavaScript** 代码），向模型暴露工具的固定上下文开销被压缩到约 **1,000 tokens** [3][4]。Anthropic 同样论证了在代码执行环境中按需加载和组合 MCP 工具、在本地沙箱就地过滤聚合的结构性优势 [5]。

本书的 [ptc-runner.ts](../../code-examples/src/tools/ptc-runner.ts)（`ProgrammaticToolBridge`, L46–L201）用**进程内可信回调模拟**展示了 PTC 宿主桥接层的完整协议与安全不变量（**严正边界**：生产多租户环境中，模型生成的代码绝不能在宿主进程内直接执行，必须放进独立 MicroVM、容器或 V8 Isolate 沙箱并通过 RPC 与该宿主桥接层通信，详见第 6 章）。图 4-2 完整串起了 `tool_invoke` 与 `ProgrammaticToolBridge` 在宿主桥接层的并发配额、策略门禁与程序内动态污点拦截时序：

![图 4-2：Deferred Tool 鉴权与 PTC 隔离执行及动态污点拦截时序](../../assets/diagrams/ch04-ptc-and-deferred-flow.svg)

结合图 4-2 与 [ptc-runner.ts](../../code-examples/src/tools/ptc-runner.ts) 及配套单测 [tools-skills-memory.test.ts](../../code-examples/tests/tools-skills-memory.test.ts)（L205–L372），生产级 PTC 桥接层必须死守四条硬不变量：

- **原始载荷旁路上下文与全链路审计**（`ptc-runner.ts`, L141–L199）：在单测中，脚本通过 `Promise.all` 并发查询 20 名员工报销明细并就地过滤，超过 **10,000 字节**的原始明细全部在脚本内消化，最终仅把不到 **120 字节**的 2 条超预算异常汇报经 `truncateToolOutput` 回传模型，同时 `EventBus` 完整记录下全部 20 次 `tool_call_completed` 审计事件。
- **`allowedCallers` 路由闸门叠加宿主策略 Hook**（L94–L134）：标记为 `allowedCallers: ["direct"]` 的不可逆转账工具 `approve_wire_transfer` 一旦在 PTC 脚本内被试图调用，立刻抛出 `[PTC_CALLER_DENIED]`；即便某工具开放了 `code_execution`，每次内部 RPC 调用依然要响应 `ctx.signal?.aborted` 并过 `hooks.preToolUse` 策略门禁（若需人工确认则抛出 `[PTC_APPROVAL_REQUIRED]` 并发射 `tool_call_blocked` 事件）与 `validateToolArgs` 参数校验。
- **首个 `await` 之前的同步配额与审计 ID 预留**（L84–L88）：`callTool` 在触发任何异步 `await`（尤其是含网络延迟的异步 `preToolUse` Hook）之前，就同步递增并校验 `callIndex = reservedCalls + 1` 是否超过 `maxToolCalls` 并写回 `reservedCalls`。因此即使脚本用 `Promise.all` 并发发出多路调用，也绝不会突破配额上限或生成重复的 `ptc:${step}:${callIndex}:${name}` 审计 ID（单测 L338–L371 实证 `maxToolCalls: 1` 下两路并发调用仅放行 1 次，第二路被 `[PTC_QUOTA_EXCEEDED]` 拦下）。
- **零载荷程序内污点影子历史 `workingMessages`**（L75、L112、L175–L182）：PTC 刻意把工具原始返回值留在沙箱内存中，但若不向策略引擎同步“本次程序已经读过哪些私有数据源”，攻击者就能在同一段脚本里先调 `read_crm` 再调 `send_email` 绕过致命三要素（Lethal Trifecta，第 9 章）防线。`runProgram` 维护了一份仅包含 `toolName`、`provenance` 与空字符串 `content: ""` 的轻量影子历史 `workingMessages`，每次返回后立即追加并喂给后续 `preToolUse`，在**不向模型上下文泄漏半个原始数据字节**的前提下，让程序内 `read_crm` → `send_email` 瞬间触发 `[PTC_POLICY_DENIED]` 阻断（单测 L283–L336 验证）。

三种工具架构并不是“谁取代谁”的线性替代，而是各守清晰的能力边界：

| 维度 | 普通静态 Tool Calling | Deferred Tool Search | PTC / Code Mode（编程式调用） |
| :--- | :--- | :--- | :--- |
| **适用工具规模** | 少量高频核心工具（工程经验：通常 5–20 个） | 数十至数百个低频长尾工具 | 庞大开放 API（如数百至 2,500+ 端点 [4]）或复杂批处理 |
| **编排与中间数据** | 单步直观；但多步循环与大列表结果会撑爆上下文 | 解决 Schema 膨胀；但仍需逐轮往返搬运数据 | 在沙箱内并发调用、循环分支与本地过滤，原始数据旁路上下文 [5][12][13] |
| **KV Cache 表现** | 工具少且排序固定时最优 | 静态前缀极小且不变，搜索结果沉底追加 | 前缀固定在极简执行入口级别（如工具暴露开销约 1,000 tokens [4]） |
| **安全与审批门槛** | 逐次调用天然易于对接 `preToolUse` 细粒度审批 | `tool_invoke` 内解包目标工具走 `authorizeTarget` / `preToolUse` 二次鉴权 | **强依赖隔离沙箱、`allowed_callers` 路由限制与宿主策略 Hook 协同拦截** [13]，不可逆动作保持 `direct` 审批 |
| **典型失效边界** | 工具超过数十个后选型退化、前缀暴涨 | 关键词检索召回不全时模型找不到工具（可升级混合检索） | 简单单次操作反而多出写代码与沙箱冷启动开销 |

### 补充选型：CLI + 落盘快照 vs MCP（警惕“MCP 上下文税”）

2026 年在编码与浏览器自动化领域还冒出一条非常务实的反潮流经验：**当 Agent 本身已经拥有受控 Shell 与文件系统访问权时，不一定非要把每个本地或浏览器能力都接成常驻 MCP Server。** 以浏览器自动化为例，挂载完整的 Playwright MCP（通常包含 20+ 个工具定义，且将完整无障碍树直接回传进对话历史）会持续吞噬可观的上下文与输入 Token；而面向编码 Agent 优化的轻量命令行工具——如 Vercel Labs 的 **`agent-browser`**（Rust CLI，以紧凑的 `@e1`/`@e2` 元素引用做单步快照循环 [15]）与 Microsoft 官方的 **`playwright-cli`**（通过简短子命令驱动浏览器并把大体积快照落盘供按需检索，配合 `SKILL.md` 教授用法 [16]）——能把固定工具前缀压缩到几乎为零。

选型界线很干脆：**无 Shell 的远程托管/多租户 Web Agent 优先走 MCP（或 Code Mode）以获得标准鉴权与结构化契约；自带受控终端的 Coding Agent 做偶发性 CLI/浏览器自检时，优先用“薄 CLI + 落盘快照 + `SKILL.md`”避开 MCP 上下文税**（与第 13 章 MCP 协议边界、第 16 章浏览器蓝图呼应）。

---

## 4.3 Agent Skills（`SKILL.md`）与 `AGENTS.md`：标准化渐进披露

把工具和 API 接好之后，团队很快会遇到第二层膨胀：**操作套路（Procedural Knowledge）的膨胀**。

光有 `read_file`、`edit_file` 和数据库只读工具，并不代表 Agent 知道“我们团队审计 PostgreSQL 迁移脚本时必须检查哪些锁表语句”，也不代表它知道“线上告警排查先查哪三个指标、回滚前必须核对哪份清单”。如果把几十份领域 SOP 全塞进 System Prompt，第 3 章的 Context Rot 立刻死灰复燃；如果把每条业务流程硬编码成固定的编排代码，Agent 又退回到了僵化的传统工作流。

2025–2026 年，社区围绕这一难题完成了一次关键的开放标准化收敛：

- **Linux Foundation 开放治理（AAIF）**：由 Anthropic、Block、OpenAI 等联合于 **2025 年 12 月**发起成立的 **Agentic AI Foundation（AAIF）** [6] 成为厂商中立的开放治理基座，托管 MCP、`AGENTS.md`、goose 等核心开放项目。
- **Agent Skills 正式加入 AAIF**：**2026 年 10 月 22 日**，Linux Foundation AAIF 官方宣布接纳包括 Anthropic 捐赠的 **Agent Skills（`SKILL.md`）开放规范** [7] 在内的四个新项目 [14]。至此，“外部能力连接（MCP）+ 仓库级契约（`AGENTS.md`）+ 跨任务可复用技能包（`SKILL.md`）”构成了跨模型、跨 IDE、跨运行时的三足开放基座。

### `SKILL.md` 的三级渐进披露与 `AGENTS.md` 分工

Agent Skills 规范 [7] 的核心美学极其克制——每个技能就是一个标准文件夹，核心文件是一份带 YAML Frontmatter 的 `SKILL.md`，可选附带 `references/` 参考文档和 `scripts/` 确定性脚本。运行时严格按**三级渐进披露（Progressive Disclosure）**加载，绝不提前把无关文字塞进上下文：

1. **Stage 1（Discovery / 元数据发现）**：Agent 启动时扫描技能目录，**只解析每个 `SKILL.md` 顶部的 `name` 与 `description`**，拼成一份极短的技能目录索引注入静态前缀。哪怕装了 50 个技能，常驻前缀也只增加几十行纯文本，且排序固定、对 KV Cache 极其友好。
2. **Stage 2（Activation / 指令激活）**：当模型看到用户请求与某个技能的 `description` 高度匹配时，按需加载该 `SKILL.md` 完整的 Markdown 操作步骤，将其拉入当前对话尾部。
3. **Stage 3（Execution / 随附资源执行）**：仅当指令明确要求查某个具体规范表或跑某个校验脚本时，再去读取该技能目录下的 `references/` 或在受控环境中执行 `scripts/`，把大段参考手册和确定性计算留在主上下文之外。

很多团队刚接触这两个开放标准时容易混用，把所有东西都堆进 `AGENTS.md`。其实两者的边界一刀就能切清：

| 维度 | `AGENTS.md` [8] | Agent Skills（`SKILL.md`） [7] |
| :--- | :--- | :--- |
| **定位** | **仓库级常驻契约**（面向当前代码库的“入职必读”） | **任务级按需技能包**（跨仓库复用的专业 SOP 与工具脚本） |
| **加载时机** | 支持仓库根目录与子目录级分层规则（就近生效）；本书参考实现将根目录 `AGENTS.md` 载入静态系统前缀 | Stage 1 仅载入目录摘要，命中任务才激活正文（Stage 2/3） |
| **典型内容** | 构建/单测/Lint 命令、目录结构、代码风格、提交禁忌 | SQL 锁表审计流程、安全巡检清单、PDF 报表生成脚本 |
| **演进原则** | 短小精炼、与代码库同提交演进，落实 Agent-First 仓库可读性 [9] | 模块化独立打包，按能力复用和版本治理 |

图 4-3 展示了 `AGENTS.md` 与 `SKILL.md` 三级渐进披露从目录扫描、前缀装配到尾部按需激活的完整架构与数据流：

![图 4-3：AGENTS.md 与 Agent Skills 三层渐进式披露架构](../../assets/diagrams/ch04-skills-progressive-disclosure.svg)

### 工程装配：将渐进披露无缝接入第 3 章稳定前缀

本书的 [skill-loader.ts](../../code-examples/src/skills/skill-loader.ts) 以不到 150 行零外部依赖的代码实现了这套三层加载器：`parseSkillFrontmatter`（L35–L80）解析以 `---` 包裹的 YAML Frontmatter 并原生支持常见块标量 `>`、`>-`、`|`、`|-`（生产若含任意嵌套 YAML 可无缝换为完整 YAML 1.2 解析器）；`discoverSkills`（L87–L123）仅读取各技能子目录下的 `SKILL.md` 元数据并按 `compareCodePoint` 确定性排序；`formatSkillDiscoveryIndex`（L126–L129）、`activateSkill`（L132–L136）与 `loadAgentsContract`（L139–L145）分别对应索引拼装、Stage 2 正文按需读取与根目录 `AGENTS.md` 加载。

把 [skill-loader.ts](../../code-examples/src/skills/skill-loader.ts)、本章的 [registry.ts](../../code-examples/src/tools/registry.ts) 和第 3 章的 [context-manager.ts](../../code-examples/src/context/context-manager.ts) 拼在一起，启动装配只需三步即可收口：

1. **静态资产扫描与排序**：通过 `loadAgentsContract(workspaceRoot)` 读取仓库契约、`discoverSkills(skillsRoot)` 扫描元数据并用 `formatSkillDiscoveryIndex(skills)` 生成码点有序的 Stage-1 目录索引；
2. **核心工具与 Fail-Closed 代理注册**：向 `ToolRegistry` 注册 `createWorkspaceTools(workspaceRoot)`、只读的 `activate_skill` 激活工具以及 `createDeferredMetaTools({ authorizeTarget })`，将 `authorizeTarget` 绑定到 `createPolicyHook`（涵盖 `registry.getAllTools()` 全部定义，未初始化时默认返回 `deny`）；
3. **稳定前缀构建与尾部按需追加**：仅将 `registry.getActiveTools()` 的定义与 `projectContract`、`skillIndexBlock` 一同传入 `buildStablePrefix()`；运行中无论模型通过 `tool_search` 拉取长尾工具 Schema，还是通过 `activate_skill` 触发 `activateSkill` 加载 `SKILL.md` 正文，新内容一律作为普通 `tool` 消息追加到对话尾部，绝不触碰静态前缀半个字节。这套组合拳一次性打通了**上下文经济性、KV Cache 命中率、海量工具扩展性与领域知识模块化**四个看似互相打架的目标。

在跨 Harness 落地 `SKILL.md` 时，对照官方规范 [7] 与开源极简编码 Agent **Pi**（`earendil-works/pi`）[11] 的真实实现，还有四条极具参考价值的工程细节：

- **`description` 缺失是唯一的硬阻断**：缺少 `description` 意味着模型在 Stage 1 完全无从判断何时触发该技能，必须直接跳过不加载 [7][11]；
- **辅助目录是惯例而非强制**：规范核心只是一个包含 `SKILL.md` 的目录，`scripts/`、`references/`、`assets/` 只是便于协作的目录约定，内部引用一律采用相对于 `SKILL.md` 所在目录的**相对路径**（避免依赖早已在生态中淘汰的自定义模板占位符）[7][11]；
- **规范硬性要求 vs 跨 Harness 宽松兼容**：Agent Skills 官方规范**明确要求（`must`）** Frontmatter 中的 `name` 与父目录名保持一致 [7]；但在多工具共享同一份技能库时，强制阻断容易破坏软链接或版本化目录命名，因此像 Pi 这样的运行时会采用**宽松兼容策略**——在 `name` 缺失时回退到目录名、在名称不一致时记录非致命告警而非直接丢弃（`skill-loader.ts` L100–L108 的 `warnings` 字段即复现了这一折中）[11]；
- **关于技能根目录裸 `*.md` 的扫描范围取舍**：在 `earendil-works/pi`（如提交 `cb45898` 的 `packages/coding-agent/src/core/skills.ts`）中，为了兼容轻量单文件技能，**仍保留了技能根目录直属 `*.md` 的加载路径** [11]；而在本书参考实现 `discoverSkills` 中，我们**刻意将扫描规则收敛为仅认 `<dir>/SKILL.md`**，以主动避免同目录下的 `README.md`、`AGENTS.md` 等说明文档被误注入成噪声技能。
- **用可验证工程原则替代空泛“专家人设”**：编写代码评审或架构辅助类 `SKILL.md` 时，写一句“请像资深工程师一样严谨”几乎没有约束力。真正有效的是**把抽象品味翻译成带反模式清单的可验证规则**——例如“优先显式可见的控制流与状态、删除无收益的间接抽象层、先测热路径数据再做性能优化”（工程经验）。把这类具象检查项写进 `SKILL.md` 或 `AGENTS.md`，远比堆砌形容词更能稳定提升模型产出质量。
- **区分动态技能强制读取的三档强度**：当调用方为任务显式绑定了必读技能时，工程上存在三种递进约束——① 仅在提示词里叮嘱模型先读；② 记录读取成功事件并在会话结束时核验（能发现漏读，但无法阻止副作用先于读取发生）；③ 在受保护工具执行前的 `preToolUse` 钩子里验证“已读凭据”，未读直接拒绝执行（工程经验）。对涉及外部写操作或合规契约的技能，应直接落到第三档；同时在生产环境必须物理禁止调用方透传覆写技能正文的参数（详见第 9 章 §9.5）。

---

## 4.4 失效边界与生产反模式

工具与技能系统是 Agent 接触真实世界的双手；手越强，失控面越大。上线前请对照以下五条红线逐一排雷：

1. **反模式一：无沙箱裸奔 Code Mode**
   把 `execute()` 直接接到宿主机的 `eval`、未隔离的 `node -e` 或带着全量管理员环境变量的 `child_process`，相当于把服务器的 Root Shell 交给了一个可能被外部网页内容诱导的概率模型。Code Mode 必须运行在独立内核或强隔离沙箱（详见第 6 章）中，且只注入当前任务最小范围的受限令牌。
2. **反模式二：`SKILL.md` 的 `description` 含糊不清引发“路由失灵”**
   在 Stage 1，模型手里只有 `name` 和 `description` 两句话。如果团队给五个技能都写了类似“协助排查后端问题”的宽泛描述，模型要么该激活时不激活，要么一次激活三个无关技能白白污染上下文。写好 `description` 的要诀（工程经验）是写明**精确触发条件与排除边界**——例如“仅当检查 PostgreSQL DDL 迁移脚本的锁表与索引风险时使用，不用于普通业务查询优化”。
3. **反模式三：把硬安全红线写进 `SKILL.md` 或工具描述，而非确定性 Hook**
   在 `AGENTS.md` 或 `SKILL.md` 里写“严禁执行 `DROP TABLE` 或读取 `.env` 密钥”，只能作为正常情况下的协作提示，绝对不是安全边界——一旦遇到藏在外部 Issue、PR 评论或网页里的间接 Prompt 注入，纯自然语言指令很容易被覆盖。真正的硬约束必须落在确定性代码层（如 `resolveSafeWorkspacePath`、`sideEffect` 分级与 `runAgentLoop` 的 `preToolUse` 策略拦截，详见第 9 章）。
4. **反模式四：工具描述上线后从不基于失败日志迭代**
   很多团队写完工具 JSON Schema 就扔进仓库再也不看。Anthropic [2] 强调，工具描述和参数命名应当像面向用户的产品文档一样**由评测驱动持续打磨**：统计线上或离线评测中 `[INVALID_ARGUMENTS]`、`[EDIT_FAILED]` 和重复调用的高频来源，往往改掉一个有歧义的参数名、在描述里补一句格式示例，就能比堆砌 500 字 System Prompt 更直接地抬升成功率。
5. **反模式五：并行工具缺乏同步预占，或配额耗尽返回 `isError: true` 触发重试死循环**
   当模型开启 `parallel_tool_calls` 并发调用昂贵工具（如多模态生成或外部付费 API）时，若采用“先异步查余额、调用成功后再扣减”的朴素写法，剩余额度为 `1` 时并发涌入的 20 个调用会全部通过检查并严重超发；如果配额挂在单会话而不是跨父/子 Agent 共享的 **`taskId`** 上，拉起多个 Subagent 更会直接把限额乘倍绕过（工程经验）。更隐蔽的坑在于返回值语义：额度耗尽时若返回 `isError: true`，模型往往会将其误判为瞬时故障并陷入反复重试死循环。稳健做法见配套参考守卫 [task-quota-guard.ts](../../code-examples/src/tools/task-quota-guard.ts)（`TaskQuotaGuard`），遵循四态收口：**检查与预占之间零 `await` 同步原子完成**（多进程改用原子计数或条件写），明确失败仅退还一次，超时或结果未知分配唯一 `reservationId` 保留预占并透传 `preservePendingIntent` 等待外部对账（对账确证后凭该 `reservationId` 经 `reconcileUnknown()` 单次核销或释放，防重复通知误释其他预占），额度耗尽则返回 **`isError: false` 的软拒绝**（附“请复用已有产物或改走替代方案”的明确指令）。需要守清两条边界：① 软拒绝仅用于**可预期的业务控制终态**，真实系统错误仍须返回 `isError: true`，且遥测中须单独统计软拒绝次数避免观测失明；② 软拒绝与未知结果均不可写入第 8 章的持久 `"succeeded"` 幂等回执（[durable-runner.ts](../../code-examples/src/runtime/durable-runner.ts) 在首次执行、崩溃恢复与历史回放路径上统一拦截），且任务调用次数配额不能替代第 11 章的精确供应商费用账本。

> **2026 生态版本快照**
>
> 截至 2026 年底，工具与技能栈已完成三项关键收敛：其一，工具接入与编排形成 **延迟发现（Tool Search）+ 编程式调用（Anthropic PTC `code_execution_20260120` / Cloudflare Code Mode 2,500+ 端点折叠至约 1,000 tokens）** 的双引擎格局，GUI 侧以 **Playwright MCP** 的无障碍树快照为代表；其二，开放标准全面汇入 Linux Foundation **AAIF**（2025-12 成立）——涵盖无状态 Streamable HTTP **MCP `2026-07-28`**、仓库契约 **`AGENTS.md`**，以及 **2026-10-22** 正式获接纳的 **Agent Skills（`SKILL.md`）**；其三，各主流规范明确强调 `allowed_callers` 与自然语言约束均非安全边界，硬控制必须下沉到宿主策略 Hook 与隔离沙箱。完整规范与文献版本索引见 [附录 B](../../appendix/appendix-b-references.md)。

到这里，我们已经把 Agent 的“工作内存”（第 3 章）和“双手与工具箱”（第 4 章）彻底锻造完毕。但在真实生产中，无论是让模型运行测试脚本、执行 Code Mode 代码，还是挂载 `SKILL.md` 里的 `scripts/`，都绕不开另外两个基础底座：**如何赋予 Agent 可靠的跨会话记忆，又如何把这双强大的手关进既快又牢的执行隔离环境？** 这正是第 5 章与第 6 章要解决的问题。

---

## 动手练习

1. **演练延迟工具代理的参数改写与防错拦截**：打开 [registry.ts](../../code-examples/src/tools/registry.ts) 阅读 `createDeferredMetaTools` 中 `authorizeTarget` 的 Fail-Closed 鉴权与 `modifiedArgs` 覆盖逻辑（L215–L239），再对照 [tools-skills-memory.test.ts](../../code-examples/tests/tools-skills-memory.test.ts)（L19–L73）新增一条测试：注册一个 `sideEffect: "external_network"` 的延迟工具，让 `authorizeTarget` 通过 `modifiedArgs` 强制改写收件人参数，同时验证当参数对象夹带未声明字段时会被 `validateToolArgs` 拒收。在 `code-examples/` 下运行 `npm test` 确认绿灯。
2. **亲手抓出 PTC 并发配额竞态与跨步污点传递**：阅读 [ptc-runner.ts](../../code-examples/src/tools/ptc-runner.ts) 中首个 `await` 前同步递增 `reservedCalls` 的实现（L84–L88）和零载荷影子历史 `workingMessages`（L75、L175–L182）。先把 `reservedCalls = callIndex` 故意挪到 `await opts.hooks.preToolUse` 之后，运行 `npm test` 看 [tools-skills-memory.test.ts](../../code-examples/tests/tools-skills-memory.test.ts)（L338–L371）的 `ptc-quota` 并发用例如何立刻亮红灯（验证后还原）；再补充一条三步脚本测试（`read_crm` → 经由一个无害格式化工具中转 → `send_email`），确认中间只读调用不会冲淡程序内致命三要素阻断。
3. **跑通并扩展零 Mock 本地磁盘体检 MCP 实验**：在 `code-examples/` 下执行 `npm run demo:mcp-lab`，观察真实本地回环 HTTP 服务器重启、SHA-256 工具指纹验签、`assets/needed.log` 静态引用保护与 `_to-clean/` 暂存审批全过程。接着阅读 [local-hygiene-mcp-demo.ts](../../code-examples/src/examples/local-hygiene-mcp-demo.ts) 的 `collectWorkspaceData`（L512–L633），为它新增一条“若子目录存在 `.dirty-marker` 标记文件则整目录升格为 `protected`”的规则，并在 [zero-mock-mcp-lab.test.ts](../../code-examples/tests/zero-mock-mcp-lab.test.ts) 中补齐对应回归测试。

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

[15] Vercel Labs. *`agent-browser` — Browser Automation CLI for AI Agents*. https://github.com/vercel-labs/agent-browser — 面向 AI Agent 的原生命令行浏览器自动化工具，采用紧凑元素引用（`@eN`）快照循环降低工具 Schema 与上下文开销，支撑本章 4.2 节 CLI vs MCP 选型对比。

[16] Microsoft. *Playwright CLI (`microsoft/playwright-cli`)*. https://github.com/microsoft/playwright-cli — 面向编码 Agent 优化的高 Token 效率浏览器 CLI 与可安装技能包，支撑本章 4.2 节与第 16 章关于 CLI 落盘快照与 MCP 对比的工程依据。
