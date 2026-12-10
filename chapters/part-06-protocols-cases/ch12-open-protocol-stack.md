# 第 12 章 2026 Agent 开放协议栈（MCP / A2A / ACP / AG-UI）

周五下午四点，基础设施团队对部署在 Kubernetes 上的内部 MCP 工具集群做了一次常规滚动发布。短短三十秒内，正在运行中的数十个代码与运维 Agent 集体报错中断——不是业务接口挂了，而是旧版有状态 MCP 服务端把 `Mcp-Session-Id` 存在进程内存里，Pod 一重启，所有粘性会话瞬间作废。更让团队头疼的是另一边：Web 前端为了画工具进度条和人工审批弹窗，自己发明了一套私有 WebSocket 字段；IDE 插件组又给三款编码 Agent 各写了一套命令行封装。每换一次底层运行时，整条链路都要推倒重来。

这类集成泥潭在 2026 年终于迎来清晰答案。Agent 生态并没有陷入“谁消灭谁”的协议混战，而是像 Web 世界的 TCP / HTTP / HTML 一样，自然分化出了**四层职责正交、彼此互补的开放协议栈**，并逐步汇聚到 Linux Foundation 旗下的 **AAIF（Agentic AI Foundation）** [1] 等厂商中立治理框架下。看懂这四层各自的边界——以及什么时候根本不该上协议——是搭建可演化生产系统的必修课。

---

## 12.1 四层互补协议栈：从“协议混战”到分层治理

理解 2026 年的 Agent 协议生态，最好的办法是把 **Agent Harness 控制面** 放在圆心，顺着四个方向看它分别与谁对话：向下连接工具与数据，横向连接外部对等 Agent，向开发工具连接代码编辑器/IDE，向上连接最终用户的交互界面。

```mermaid
flowchart TD
    User["用户前端 (Web / Mobile / Desktop)"] <-->|"AG-UI (SSE / WebSocket 状态与交互流)"| Harness["Agent Harness 控制面"]
    IDE["代码编辑器 / IDE (Zed / JetBrains 等)"] <-->|"ACP (本地 stdio JSON-RPC 2.0)"| CodingAgent["编码 Agent 进程"]
    CodingAgent -.->|"复用同一套 Harness 运行时"| Harness
    Harness <-->|"A2A (Agent Card + 跨系统任务委派)"| Peer["外部对等 Agent (跨团队 / 跨组织)"]
    Harness <-->|"MCP 2026-07-28 (无状态 Streamable HTTP)"| Tools["工具 / 数据库 / SaaS API"]
```

这四份协议各守一条边界，互不替代：

| 协议 | 连接边界 | 核心定位 | 典型传输与载荷 | 关键原语 | 生态与治理 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **MCP** [2] | Agent ↔ 工具 / 数据源 | 工具发现、调用与上下文接入 | 无状态 Streamable HTTP / 本地 stdio（JSON-RPC 2.0） | `server/discover`、`tools/list`、`tools/call`、OAuth 2.1、扩展插件 | Linux Foundation **AAIF** [1] |
| **A2A** [5] | Agent ↔ 对等 Agent | 跨框架、跨组织任务委派与协同 | HTTP / JSON-RPC + 流式推送 | Agent Card、Task、Artifact | Linux Foundation（已吸收原 IBM ACP）[5] |
| **ACP** [6] | 代码编辑器 / IDE ↔ 编码 Agent | AI 编程 Agent 界的 LSP | 本地 stdio 行分隔 JSON-RPC 2.0 | `session/new`、`session/prompt`、编辑器权限代理、ACP Registry | Zed 与 JetBrains 主导 [6] |
| **AG-UI** [7] | Agent 后端 ↔ 用户前端 | 实时状态流、增量补丁与人机纠偏 | SSE / WebSocket 双向事件流 | `RUN_STARTED`、`TOOL_CALL_*`、`STATE_DELTA` | 开放协议社区 [7] |

> **正本清源：澄清行业里“两个 ACP”的历史混淆**
> 2025 年前后的技术资料中经常同时出现两个缩写为 “ACP” 的协议，极易把工程师绕晕。必须明确区分：
> 1. **原 IBM 提出的 Agent Communication Protocol**：面向服务端多 Agent 通信，现已正式并入 Linux Foundation 下的 **A2A（Agent2Agent）** 协议体系 [5]，不再作为独立竞争标准分叉。
> 2. **Zed 与 JetBrains 推进的 Agent Client Protocol（当前语境下的 ACP）**：专为代码编辑器/IDE 与编码 Agent 之间设计的客户端协议 [6]。本书及 2026 年工程实践中提及 ACP，统一指代后者。

在治理层面，Linux Foundation 设立的 **Agentic AI Foundation（AAIF）**（由 Anthropic、Block、OpenAI 等联合发起）标志着核心标准正式走出单一商业公司背书 [1]：它以厂商中立模式托管 **MCP**、`AGENTS.md`、goose，并在 2026 年 10 月 22 日接收了 Anthropic 捐赠的 **Agent Skills（`SKILL.md`）** 开放规范 [1][12]。对企业架构师而言，这意味着押注这套协议栈不必再担心某家模型厂商单方面修改游戏规则。

---

## 12.2 深度解析 MCP 2026-07-28：走向云原生无状态与安全加固

MCP（Model Context Protocol）是四层协议中落地最广的一层，负责把五花八门的数据库、代码托管、工单系统与 SaaS API 统一包装成 Agent 可发现、可调用的标准工具契约 [2]。

### 从有状态 HTTP+SSE 迈向无状态 Streamable HTTP

早期远程 MCP 服务脱胎于本机 stdio 交互模型，把长连接 HTTP+SSE 搬到了公网与内网集群，并要求客户端先执行有状态的 `initialize` 握手、拿到 `Mcp-Session-Id` 后再持续绑定到同一台后端实例。这套设计在笔记本电脑上跑得很顺，一上 Kubernetes、Serverless 或多区域 API 网关就漏洞百出：负载均衡器被迫开启粘性会话，滚动发版直接打断正在运行的 Agent，且网关面对一团不透明的 JSON-RPC 请求体根本没法按工具名做独立限流与审计。

**MCP `2026-07-28` 规范** [2] 对云端传输层动了一次彻底的外科手术，转向真正的**无状态 Streamable HTTP**：
1. **彻底移除 `Mcp-Session-Id` 与强制有状态 `initialize` 握手**：每一次 HTTP POST 请求都是完整自洽的无状态调用，可以由负载均衡器自由调度到任意健康副本，零粘性路由依赖，天然适配 Serverless 与弹性伸缩 [2]。
2. **每请求携带 `_meta` 元数据**：协议版本与客户端能力声明随每次请求在 `_meta` 中显式传递，服务端无需靠内存维持连接上下文 [2]。
3. **显式路由头 `Mcp-Method` 与 `Mcp-Name`**：客户端与服务端通过标准 HTTP 头暴露当前调用的方法名与工具名，让 L7 API 网关、WAF、限流器与 Prometheus/OTel 采集器无需反序列化 JSON Body，就能直接针对 `tools/call` 里的特定高危工具施加精细配额与审计策略 [2]。
4. **新增 `server/discover` 发现端点**：取代过去混杂在连接建立阶段的能力协商，客户端可按需无状态探测服务端的版本支持与扩展清单 [2]。

### OAuth 2.1 企业级安全加固

把 MCP Server 暴露到企业内网乃至公网后，鉴权成了头号短板。`2026-07-28` 规范把安全底座全面对齐 OAuth 2.1，并强制落地三项关键机制 [2]：
- **强制 RFC 9207（`iss` 校验）** [3]：要求授权响应显式校验授权服务器发行者标识（Issuer Identification），堵死多授权源场景下的 Mix-Up（授权服务器混用）劫持攻击。
- **强制 RFC 8707（Resource Indicators）** [4]：客户端申请令牌时必须声明目标受众资源服务器，把 Access Token 死死绑定到单一 MCP Server，防止某台被攻破或恶意的 MCP Server 截获令牌后拿去横向重放访问财务或代码库 MCP Server。
- **以 CIMD 取代已弃用的 DCR** [2]：过去依赖动态客户端注册（Dynamic Client Registration）时，成千上万个临时 Agent 实例不断向企业 IdP 写入匿名客户端记录，极易造成注册表膨胀与治理失控；新规范改用 **CIMD（Client ID Metadata Documents）**，让客户端通过可托管、可缓存的元数据文档声明自身身份，大幅降低授权服务器的状态负担。

### 插件化扩展、新攻击面与工具上下文治理

为了防止核心规范无限膨胀，MCP `2026-07-28` 把高阶能力收口为显式声明的插件化扩展 [2]：
- **`io.modelcontextprotocol/tasks`**：异步长任务扩展。面对编译构建、全库扫描、跨源深度研究等无法在单次 HTTP 请求内返回的耗时工具，服务端返回任务句柄，支持标准化的状态轮询与进度更新，告别同步 HTTP 网关的请求超时断连。
- **`io.modelcontextprotocol/ui`（MCP Apps）**：允许 MCP Server 向宿主客户端返回内联交互式 UI（如参数表单、图表卡片、局部确认界面）。但交互能力增强也同步放大了安全风险：**OWASP MCP Top 10** [8] 明确列出的 **Tool Poisoning**（工具描述或返回中暗藏诱导指令）与 **Rug Pull**（上线审核后静默篡改工具定义或 UI 载荷）会直接威胁宿主环境。上线外部 MCP Server 前，务必结合第 9 章实现的 `ToolPinRegistry`（`code-examples/src/security/tool-pinning.ts`）对工具名、描述与 Schema 做 SHA-256 哈希钉扎，同时把 MCP Apps 渲染严格关在无宿主凭证权限的沙箱 iframe 中。

另一个高频生产陷阱是“工具越多越聪明”的幻觉：直接把几十台 MCP Server 的 `tools/list` 全量注入模型上下文，不仅迅速撑爆输入 Token 账单，还会稀释模型对关键工具的选择准确率。Anthropic 的 **Code execution with MCP** [9] 与 Cloudflare 的 **Code Mode** [10]（将超过 2,500 个 API 端点折叠为 `search()` 与 `execute()` 约 1,000 tokens，通过动态沙箱执行 TypeScript 代码按需编排）已经给出了清晰答案——面对高基数远程工具，应当在代码执行环境里按需检索与组合，而不是一次性塞满上下文窗口。

### 代码剖析：实现无状态 Streamable HTTP MCP 处理器

查看本书配套代码 `code-examples/src/protocols/mcp-stateless-http.ts`，可以看到 `StatelessMcpHandler` 如何在零会话内存、零粘性路由的前提下完整支撑 MCP `2026-07-28` 核心路径：

```ts
// 文件路径：code-examples/src/protocols/mcp-stateless-http.ts
export const MCP_PROTOCOL_VERSION = "2026-07-28";

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: string | number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface StatelessMcpResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

export class StatelessMcpHandler {
  private readonly serverName: string;
  private readonly serverVersion: string;
  private readonly tools = new Map<string, RegisteredTool>();

  constructor(serverName: string, serverVersion: string, tools: readonly RegisteredTool[]) {
    this.serverName = serverName;
    this.serverVersion = serverVersion;
    for (const t of tools) this.tools.set(t.definition.name, t);
  }

  async handlePost(req: JsonRpcRequest): Promise<StatelessMcpResponse> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      "mcp-method": req.method,
    };

    if (req.jsonrpc !== "2.0") {
      return {
        status: 400,
        headers,
        body: {
          jsonrpc: "2.0",
          id: req.id ?? null,
          error: { code: -32600, message: "Invalid JSON-RPC version; expected 2.0" },
        },
      };
    }

    if (req.method === "server/discover") {
      return {
        status: 200,
        headers,
        body: {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            serverInfo: { name: this.serverName, version: this.serverVersion },
            supportedProtocolVersions: [MCP_PROTOCOL_VERSION],
            capabilities: {
              tools: { listChanged: false },
              extensions: {
                "io.modelcontextprotocol/tasks": false,
                "io.modelcontextprotocol/ui": false,
              },
            },
          },
        },
      };
    }

    if (req.method === "tools/list") {
      const list = [...this.tools.values()]
        .sort((a, b) => a.definition.name.localeCompare(b.definition.name))
        .map((t) => ({
          name: t.definition.name,
          description: t.definition.description,
          inputSchema: t.definition.parameters,
        }));
      return {
        status: 200,
        headers,
        body: { jsonrpc: "2.0", id: req.id, result: { tools: list } },
      };
    }

    if (req.method === "tools/call") {
      const name = String(req.params?.name ?? "");
      headers["mcp-name"] = name;
      const tool = this.tools.get(name);
      if (!tool) {
        return {
          status: 404,
          headers,
          body: {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32602, message: `Unknown tool "${name}"` },
          },
        };
      }
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      const result = await tool.execute(args, {
        sessionId: `stateless-${req.id}`,
        step: 1,
      });
      return {
        status: 200,
        headers,
        body: {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: result.output }],
            isError: Boolean(result.isError),
          },
        },
      };
    }

    return {
      status: 404,
      headers,
      body: {
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `Unsupported MCP method "${req.method}"` },
      },
    };
  }
}
```

留意四处与生产运维直接相关的设计细节：
- **零连接状态**：类字段里没有任何 `sessions` 字典，请求落到哪台容器都能立刻执行；配合 `code-examples/tests/security-eval-obs-proto.test.ts` 验证，单次 `server/discover` 或 `tools/call` 无需任何前置握手即可返回 `200`。
- **网关友好路由头**：所有响应自动带上 `mcp-protocol-version` 与 `mcp-method`，`tools/call` 额外写入 `mcp-name`，上游网关直接按 Header 切分限流桶与监控维度。
- **保护调用方 KV Cache**：`tools/list` 输出前刻意按工具名 `localeCompare` 稳定排序——还记得第 11 章的教训吗？工具列表顺序只要跨副本抖动一次，上游 Agent 的 Prompt Caching 前缀就会瞬间失效。
- **显式扩展开关**：`server/discover` 明确声明 `io.modelcontextprotocol/tasks` 与 `io.modelcontextprotocol/ui` 的支持状态，方便客户端做优雅降级。

> **失效边界：什么时候不该强行把工具做成远程 MCP？**
> 如果某个工具只给当前单个 Agent 进程内部使用，且需要微秒级高频访问本地内存数据结构或文件句柄（例如编码 Agent 的本地正则检索、AST 解析），硬套一层 HTTP + JSON-RPC MCP 服务端只会平白增加序列化开销、网络超时与运维进程数。MCP 的真正价值在于**跨进程、跨团队、跨权限域的工具复用**。

---

## 12.3 A2A、Zed ACP 与 AG-UI：补齐协同、IDE 与前端交互三块拼图

有了 MCP 管住“Agent 如何用工具”，另外三条边界同样需要各自精准的开放标准。

### A2A（Agent2Agent）：跨系统委派与不透明上下文边界

当企业内部开始出现多个异构专业 Agent——比如销售 CRM Agent、法务合同审查 Agent、基础设施变更 Agent，它们往往由不同团队使用不同技术栈（TypeScript、Python、LangGraph、ADK 等）构建——彼此协作时并不适合直接共享底层工具。法务团队绝不希望销售 Agent 直接拿着 MCP 令牌去查法务私有条款库，他们只愿意对外暴露一个受控的“合同合规审查”能力边界。

这正是 **A2A（Agent2Agent）协议** [5] 的主战场：
- **Agent Card 能力发现**：每个对等 Agent 通过标准元数据卡片声明自己能接什么任务、接受什么输入格式、要求什么鉴权机制。
- **任务委派与产物交换**：调用方提交高层任务（Task），支持异步流式进度回传，最终交付结构化产物（Artifact）。
- **不透明安全边界**：被调用 Agent 的内部系统提示词、私密记忆、工具列表与多步思考轨迹全部封装在自身控制面内部，对外只暴露任务契约与验收结果 [5]。

> **失效边界**：同一代码仓库、同一安全域内需要高频共享细粒度上下文的子任务，直接用进程内 Subagent 或确定性 Workflow 即可。把强耦合步骤拆成跨网络 A2A 调用，不仅引入网络抖动，还容易因上下文隔离造成决策分歧。

### ACP（Agent Client Protocol — Zed & JetBrains）：AI 编程 Agent 界的 LSP

在编码 Agent 领域，过去一直存在令人沮丧的 $M \times N$ 集成死结：每家模型或工具团队都想做一款编码 Agent，每家编辑器厂商（Zed、JetBrains、Neovim、VS Code 等）都想把它们接入自己的工作台。如果没有统一协议，$M$ 款编辑器对接 $N$ 个 Agent 就要维护 $M \times N$ 套互不兼容的插件。

**Zed 与 JetBrains 推动的 ACP（Agent Client Protocol）** [6] 复刻了当年 LSP（Language Server Protocol）统一编程语言工具链的经典解法：
- **本地轻量通信**：面向开发者本机环境，基于 **stdio 行分隔 JSON-RPC 2.0** 通信，由编辑器作为父进程拉起编码 Agent 子进程，零端口冲突、极低延迟 [6]。
- **会话原语与生态注册表**：定义 `session/new`、`session/prompt` 等清晰会话接口，并配套 **ACP Registry**，让兼容的编码 Agent 可以像语言服务器一样被任意支持 ACP 的编辑器即插即用 [6]。
- **编辑器充当可信宿主与权限代理**：这是 ACP 最具工程含金量的设计——编码 Agent 不再偷偷在后台绕过编辑器改磁盘、跑 Shell，而是把文件读写、Diff 展示与终端执行请求委托给编辑器客户端。编辑器掌握着未保存的内存缓冲区、LSP 诊断报错和原生审批弹窗，天然成为开发者的可信权限守门员。

> **失效边界**：ACP 是为“人机结对编程 + 本地 IDE 宿主”量身打造的。如果你的编码 Agent 运行在无头 CI/CD 容器、后台 Issue 自动修复流水线或纯浏览器工作台里，没有本地 IDE 需要代理权限，就无需引入 ACP。

### AG-UI（Agent-User Interaction）：实时状态流与人机协同管道

回到用户侧前端：普通问答应用靠 SSE 吐纯文本就够了，但生产级 Agent 往往要跑几十秒甚至几分钟，期间穿插多次工具调用、中间结构化状态更新、高危操作审批弹窗，以及用户在看到 Agent 跑偏时的**运行中实时纠偏**。如果每个团队都为前后端自造一套私有流协议，前端组件就和后端 Harness 死死绑在一起。

**AG-UI（Agent-User Interaction Protocol）** [7] 专门标准化“Agent 后端 ↔ 用户前端”的双向交互通道：
- **基于 SSE / WebSocket 的标准事件流**：统一定义运行起止（`RUN_STARTED` / `RUN_FINISHED`）、步骤推进（`STEP_STARTED`）、工具调用起止与结果（`TOOL_CALL_START` / `TOOL_CALL_RESULT`）等语义事件。
- **增量状态同步（`STATE_DELTA`）**：通过轻量级增量补丁持续同步共享 UI 状态，前端无需反复全量拉取会话快照，就能实时渲染执行面板、待审批队列和中间产物。
- **与 MCP Apps / 生成式 UI 的协作分工**：MCP Apps（`io.modelcontextprotocol/ui`）[2] 解决的是“远端某个具体工具需要自带一块交互微界面”，而 AG-UI [7] 负责整条 Agent 会话的主干生命线、全局状态同步以及人机中断与恢复，两者在宿主前端内天然互补。

下面这条时序图展示了本书 Harness 如何把 `preToolUse` 安全审批中断，经由 `EventBus` 与 AG-UI 适配器无损推送到前端界面：

```mermaid
sequenceDiagram
    participant U as 前端界面 AG-UI Client
    participant H as Agent Harness
    participant B as EventBus 与 AG-UI 适配器
    participant P as Policy Hook preToolUse

    U->>H: 发起业务任务请求
    H->>B: emit run_started / step_started
    B-->>U: SSE 帧 RUN_STARTED / STEP_STARTED
    H->>P: preToolUse 检查高危工具调用
    P-->>H: 返回 ask_human 要求人工审批
    H->>B: emit tool_call_blocked requiresApproval=true
    B-->>U: SSE 帧 STATE_DELTA 写入 /pendingApproval
    U->>U: 渲染审批确认卡片并等待人工决策
    U->>H: 用户批准后携带决策恢复执行
```

### 代码剖析：把内部 Harness 事件映射为标准 AG-UI SSE 流

直接看 `code-examples/src/protocols/ag-ui-stream.ts` 的完整实现。因为第 2 章已经把所有运行期事实收口到了 `AgentEvent`，AG-UI 适配层薄得像一层透明玻璃——不含任何业务逻辑，只做纯粹的事件翻译与 SSE 帧编码：

```ts
// 文件路径：code-examples/src/protocols/ag-ui-stream.ts
export type AgUiEvent =
  | { readonly type: "RUN_STARTED"; readonly threadId: string; readonly timestamp: number }
  | { readonly type: "STEP_STARTED"; readonly stepName: string; readonly timestamp: number }
  | {
      readonly type: "TOOL_CALL_START";
      readonly toolCallId: string;
      readonly toolCallName: string;
      readonly timestamp: number;
    }
  | {
      readonly type: "TOOL_CALL_RESULT";
      readonly toolCallId: string;
      readonly content: string;
      readonly isError: boolean;
      readonly timestamp: number;
    }
  | {
      readonly type: "STATE_DELTA";
      readonly delta: readonly { readonly op: "replace" | "add"; readonly path: string; readonly value: unknown }[];
      readonly timestamp: number;
    }
  | { readonly type: "RUN_FINISHED"; readonly threadId: string; readonly stopReason: string; readonly timestamp: number };

export function translateToAgUiEvent(event: AgentEvent): AgUiEvent | null {
  switch (event.type) {
    case "run_started":
      return { type: "RUN_STARTED", threadId: event.sessionId, timestamp: event.timestamp };
    case "step_started":
      return { type: "STEP_STARTED", stepName: `step-${event.step}`, timestamp: event.timestamp };
    case "tool_call_started":
      return {
        type: "TOOL_CALL_START",
        toolCallId: event.toolCall.id,
        toolCallName: event.toolCall.name,
        timestamp: event.timestamp,
      };
    case "tool_call_completed":
      return {
        type: "TOOL_CALL_RESULT",
        toolCallId: event.toolCall.id,
        content: event.result.output,
        isError: Boolean(event.result.isError),
        timestamp: event.timestamp,
      };
    case "tool_call_blocked":
      return {
        type: "STATE_DELTA",
        timestamp: event.timestamp,
        delta: [
          {
            op: "replace",
            path: "/pendingApproval",
            value: {
              toolCallId: event.toolCall.id,
              toolName: event.toolCall.name,
              reason: event.reason,
              requiresApproval: event.requiresApproval,
            },
          },
        ],
      };
    case "run_finished":
      return {
        type: "RUN_FINISHED",
        threadId: event.sessionId,
        stopReason: event.stopReason,
        timestamp: event.timestamp,
      };
    default:
      return null;
  }
}

export function encodeSseFrame(ev: AgUiEvent): string {
  return `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
}
```

看看 `tool_call_blocked` 分支的巧妙之处：Harness 内核压根不知道前端用的是 React、Swift 还是终端 TUI，它只管发射 `tool_call_blocked`；AG-UI 适配器自动把它折算成一条指向 `/pendingApproval` 路径的 `STATE_DELTA` 增量补丁，再经 `encodeSseFrame` 封装为标准 SSE 帧推送给客户端。前端只需监听状态树里 `/pendingApproval` 的变化，就能自动弹出审批卡片——彻底消除了前后端互相耦合的私有字段。

> **失效边界**：对于无 UI 界面的后台定时巡检、Webhook 自动工单分拣或离线批处理 Agent，引入 AG-UI 毫无收益，直接把事件写进 OTel Trace 与 `JsonlEventStore` 即可。

---

## 12.4 工程落地决策：别为了“协议齐全”增加无谓跳数

理解了四层协议栈之后，最考验架构师定力的反而是**克制**。Anthropic 在 *Building effective AI agents* 中提醒过一个朴素原则：始终从最简单、最直接的可组合原语起步，只有当复杂度确实带来可验证收益时才引入额外抽象 [11]。下面这份决策表总结了生产落地的选型边界（属于**架构推断与工程经验**）：

| 实际业务场景 | 推荐方案 | 是否需要上开放协议 | 核心工程理由 |
| :--- | :--- | :--- | :--- |
| 单体 Agent 内部专用工具（本地读文件、内存计算） | 进程内函数（`RegisteredTool`） | **不需要** | 零网络跳数、零序列化开销、类型检查和调试最直接 |
| 跨团队 / 跨语言共享工具、接入第三方 SaaS 或需 OAuth 2.1 细粒度鉴权 | **MCP `2026-07-28`**（无状态 HTTP 或本地 stdio） | **需要 MCP** | 一次封装多 Agent 复用；无状态路由头与 RFC 8707 令牌绑定满足企业治理要求 [2][4] |
| 跨部门、跨组织、不同框架构建的独立 Agent 协同委派 | **A2A** | **需要 A2A** | 通过 Agent Card 发现与不透明任务边界，守住各自提示词、数据与责任边界 [5] |
| 打造或接入面向开发者的本地编码 Agent 与 IDE 插件生态 | **Zed/JetBrains ACP** | **需要 ACP** | 用 $M + N$ 替代 $M \times N$ 适配；把 IDE 变成可信文件/Diff/终端权限代理 [6] |
| 面向人类用户的多步骤交互产品（含实时进度、审批卡片、运行中纠偏） | **AG-UI** | **需要 AG-UI** | 标准化前后端事件流与 `STATE_DELTA`，摆脱手写私有流协议 [7] |

一句话收束全章的演进哲学（工程经验）：**先用进程内本地函数把核心 Harness 和评测跑稳，再只在真正出现“跨进程、跨安全域、跨团队、跨宿主”的物理边界处，精准铺上对应的那一层开放协议。** 协议是用来守住清晰边界的护栏，绝不是用来给单机脚本叠床架屋的装饰品。下一章，我们将把全书从第 1 章到第 12 章的所有组件——循环、上下文、工具、沙箱、安全策略、持久执行、可观测性与协议适配——装进两个端到端的真实生产级案例里完整跑通。

---

## 本章参考与出处

[1] Linux Foundation — Agentic AI Foundation (AAIF). *AAIF Official Site*. https://aaif.io — 支撑本章 Linux Foundation 旗下厂商中立治理组织 AAIF（由 Anthropic、Block、OpenAI 等联合发起）托管 MCP、`AGENTS.md`、goose 及 Agent Skills 的事实依据。

[2] Model Context Protocol (`2026-07-28`). *Model Context Protocol Specification (2026-07-28)*. https://modelcontextprotocol.io/specification/2026-07-28 — 支撑本章无状态 Streamable HTTP（移除 `Mcp-Session-Id` 与有状态 `initialize` 握手、每请求 `_meta` 声明、`Mcp-Method`/`Mcp-Name` 路由头、`server/discover`）、OAuth 2.1 加固（CIMD 取代 DCR）以及 `io.modelcontextprotocol/tasks` 与 `io.modelcontextprotocol/ui` 插件化扩展的规范细节。

[3] IETF. *RFC 9207: OAuth 2.0 Authorization Server Issuer Identification*. https://datatracker.ietf.org/doc/html/rfc9207 — 支撑本章 MCP OAuth 2.1 强制校验 `iss` 以防范授权服务器混用（Mix-Up）攻击的安全依据。

[4] IETF. *RFC 8707: Resource Indicators for OAuth 2.0*. https://datatracker.ietf.org/doc/html/rfc8707 — 支撑本章将访问令牌严格绑定目标受众资源服务器、防止跨 MCP Server 令牌重用的安全依据。

[5] Agent2Agent Protocol. *Agent2Agent (A2A) Protocol Specification*. https://a2a-protocol.org/latest/ — 支撑本章 A2A 的 Agent Card 能力发现、跨栈任务委派、不透明上下文边界，以及原 IBM ACP 已并入 Linux Foundation 下 A2A 体系的事实说明。

[6] Zed & JetBrains. *Agent Client Protocol (ACP) — Introduction*. https://agentclientprotocol.com/get-started/introduction — 支撑本章面向代码编辑器/IDE 与编码 Agent 解耦的本地 stdio 行分隔 JSON-RPC 2.0、`session/new`、`session/prompt`、编辑器权限代理与 ACP Registry 机制说明。

[7] AG-UI Protocol. *Agent-User Interaction (AG-UI) Protocol Documentation*. https://docs.ag-ui.com/introduction — 支撑本章面向 Agent 后端与用户前端的 SSE/WebSocket 双向事件流、状态增量同步（`STATE_DELTA`）与运行中人机纠偏机制。

[8] OWASP Foundation. *OWASP MCP Top 10*. https://owasp.org/projects/mcp-top-10 — 支撑本章对 MCP 生态 Tool Poisoning、Rug Pull 与权限越权风险及 MCP Apps 信任治理边界的分析。

[9] Anthropic (2025). *Code execution with MCP for efficient agents*. https://www.anthropic.com/research/code-execution-with-mcp — 支撑本章在代码执行环境中按需加载组合 MCP 工具、避免海量工具 Schema 撑爆上下文的架构建议。

[10] Cloudflare (2025/2026). *Code Mode: the better way to use MCP* & *Code Mode: give agents an entire API in 1,000 tokens*. https://blog.cloudflare.com/code-mode/ & https://blog.cloudflare.com/code-mode-mcp/ — 支撑本章将 2,500+ API 端点折叠为 `search()` 与 `execute()` 约 1,000 tokens 的高基数工具上下文压缩实践。

[11] Anthropic (2024-12). *Building effective AI agents*. https://www.anthropic.com/research/building-effective-agents — 支撑本章从最简单可组合原语起步、避免为“协议齐全”引入不必要抽象层的工程选型原则。

[12] Agent Skills Specification. *Agent Skills Open Specification (`SKILL.md`)*. https://agentskills.io/specification — 支撑本章 2026 年 10 月 22 日捐赠至 Linux Foundation AAIF 的开放技能包标准说明。
