# 第 12 章 2026 Agent 开放协议栈（MCP / A2A / ACP / AG-UI）

周五下午四点，基础设施团队对部署在 Kubernetes 上的内部 MCP 工具集群做了一次常规滚动发布。短短三十秒内，正在运行中的数十个代码与运维 Agent 集体报错中断——不是业务接口挂了，而是旧版有状态 MCP 服务端把 `Mcp-Session-Id` 存在进程内存里，Pod 一重启，所有粘性会话瞬间作废。更让团队头疼的是另一边：Web 前端为了画工具进度条和人工审批弹窗，自己发明了一套私有 WebSocket 字段；IDE 插件组又给三款编码 Agent 各写了一套命令行封装。每换一次底层运行时，整条链路都要推倒重来。

这类集成泥潭在 2026 年终于迎来清晰答案。Agent 生态并没有陷入“谁消灭谁”的协议混战，而是像 Web 世界的 TCP / HTTP / HTML 一样，自然分化出了**四层职责正交、彼此互补的开放协议栈**，并逐步汇聚到 Linux Foundation 旗下的 **AAIF（Agentic AI Foundation）** [1] 等厂商中立治理框架下。看懂这四层各自的边界——以及什么时候根本不该上协议——是搭建可演化生产系统的必修课。

---

## 12.1 四层互补协议栈：从“协议混战”到分层治理

理解 2026 年的 Agent 协议生态，最好的办法是把 **Agent Harness 控制面** 放在圆心，顺着四个方向看它分别与谁对话：向下连接工具与数据，横向连接外部对等 Agent，向开发工具连接代码编辑器/IDE，向上连接最终用户的交互界面。需要说明的是，下图并非某家标准组织颁布的官方层级模型，而是**本书按连接对象组织的工程分层视图**：

```mermaid
flowchart TD
    User["用户前端 (Web / Mobile / Desktop)"] <-->|"AG-UI (SSE / WebSocket 单向事件流 + HTTP 提交)"| Harness["Agent Harness 控制面"]
    IDE["代码编辑器 / IDE (Zed / JetBrains 等)"] <-->|"ACP (本地 stdio JSON-RPC 2.0)"| CodingAgent["编码 Agent 进程"]
    CodingAgent -.->|"复用同一套 Harness 运行时"| Harness
    Harness <-->|"A2A v1.0 (Agent Card + 跨系统任务委派)"| Peer["外部对等 Agent (跨团队 / 跨组织)"]
    Harness <-->|"MCP 2026-07-28 (无状态 Streamable HTTP)"| Tools["工具 / 数据库 / SaaS API"]
```

这四份协议各守一条边界，互不替代：

| 协议 | 连接边界 | 核心定位 | 典型传输与载荷 | 关键原语 | 生态与治理 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **MCP** [2] | Agent ↔ 工具 / 数据源 | 工具发现、调用与上下文接入 | 默认无状态 Streamable HTTP / 本地 stdio（JSON-RPC 2.0） | `server/discover`、`tools/list`、`tools/call`、可选 OAuth 2.1、扩展插件 | Linux Foundation **AAIF** [1] |
| **A2A v1.0** [6] | Agent ↔ 对等 Agent | 跨框架、跨组织任务委派与协同 | JSON-RPC / gRPC / HTTP+JSON（REST）+ 流式推送 | Agent Card、`SendMessage`（直接 `Message` 或长任务 `Task`）、Artifact | Linux Foundation **AAIF**（已吸收原 IBM ACP）[1][6][7] |
| **ACP** [8] | 代码编辑器 / IDE ↔ 编码 Agent | AI 编程 Agent 界的 LSP | 本地 stdio 行分隔 JSON-RPC 2.0 | `session/new`、`session/prompt`、编辑器能力代理（`fs/*`、`terminal/*`）、ACP Registry | Zed 与 JetBrains 主导 [8] |
| **AG-UI** [9] | Agent 后端 ↔ 用户前端 | 实时状态流、增量补丁与人机纠偏 | Agent→Client 单向事件流（SSE / WebSocket），客户端输入经标准 HTTP 请求提交 | `RUN_STARTED`、`STATE_SNAPSHOT`、`TOOL_CALL_*`、`STATE_DELTA` | **CopilotKit 发起**的开放协议社区 [9] |

> **正本清源：澄清行业里“两个 ACP”的历史混淆**
> 2025 年前后的技术资料中经常同时出现两个缩写为 “ACP” 的协议，极易把工程师绕晕。必须明确区分：
> 1. **原 IBM 提出的 Agent Communication Protocol**：面向服务端多 Agent 通信，现已正式并入 Linux Foundation **AAIF** 下的 **A2A（Agent2Agent）** 协议体系 [1][6][7]，不再作为独立竞争标准分叉。
> 2. **Zed 与 JetBrains 推进的 Agent Client Protocol（当前语境下的 ACP）**：专为代码编辑器/IDE 与编码 Agent 之间设计的客户端协议 [8]。本书及 2026 年工程实践中提及 ACP，统一指代后者。

在治理层面，Linux Foundation 于 2025 年 12 月联合发起设立的 **Agentic AI Foundation（AAIF）**（创始阶段由 MCP、`AGENTS.md`、goose 三个项目起步）标志着核心标准正式走出单一商业公司背书 [1]。截至 **2026 年 10 月 22 日**的扩容公告，AAIF 已在厂商中立治理下汇集 **10 个核心开源项目**——**MCP、A2A、`AGENTS.md`、Agent Skills（`SKILL.md`）、goose、Open Responses、OpenEnv、OpenSandbox、agentgateway 与 Agent Router** [1][14]。对企业架构师而言，这意味着押注这套开放生态不必再担心某家模型厂商单方面修改游戏规则。

---

## 12.2 深度解析 MCP 2026-07-28：走向云原生无状态与安全加固

MCP（Model Context Protocol）是四层协议中落地最广的一层，负责把五花八门的数据库、代码托管、工单系统与 SaaS API 统一包装成 Agent 可发现、可调用的标准工具契约 [2]。

### 从 HTTP+SSE 与可选会话迈向默认无状态 Streamable HTTP

远程 MCP 传输层的演进经历了三代拐点：最早的 **HTTP+SSE** 传输把一条持久 SSE 下行流与独立 POST 请求强耦合，连接天生绑定单台进程；随后引入的早期 **Streamable HTTP** 虽合并了通道，但仍普遍依赖可选的 **`Mcp-Session-Id`** 与有状态 `initialize` 握手来维持会话。一旦服务端把会话信息留在进程内存里，上 Kubernetes、Serverless 或多区域 API 网关就漏洞百出：负载均衡器被迫开启粘性会话，滚动发版直接打断正在运行的 Agent，且网关面对不透明的 JSON-RPC 请求体无法按工具名做独立限流与审计。

**MCP `2026-07-28` 规范** [2] 对云端传输层动了一次彻底的外科手术，确立了**默认无状态（Stateless by Default）的 Streamable HTTP** 模型：
1. **默认无需 `Mcp-Session-Id` 与有状态 `initialize` 握手**：每一次 HTTP POST 请求都是完整自洽的无状态调用，可以由负载均衡器自由调度到任意健康副本，零粘性路由依赖，天然适配 Serverless 与弹性伸缩 [2]。
2. **每请求强制双通道版本声明（`MCP-Protocol-Version` 与 `_meta["io.modelcontextprotocol/protocolVersion"]`）**：在现代无状态模式下，每次 POST 请求都**必须同时携带** `MCP-Protocol-Version` HTTP 请求头与 `params._meta["io.modelcontextprotocol/protocolVersion"]` 且两者完全一致——任一缺失或两者不一致均返回 HTTP `400` + JSON-RPC **`-32020`**（`HeaderMismatch`）；除 `server/discover` 外，若两者匹配但版本号不被服务端支持，则返回 HTTP `400` + JSON-RPC **`-32022`**（`UnsupportedProtocolVersionError`），并在 `error.data` 中附带 `{ supported, requested }` 供客户端协商降级或升级 [2]。
3. **必填入站路由请求头 `Mcp-Method` 与 `Mcp-Name`**：由**客户端在发起 HTTP 请求时写入请求头**——其中 **`Mcp-Method` 在所有请求中均为必填（REQUIRED）**，**`Mcp-Name` 在 `tools/call` 请求中为必填（REQUIRED）**，使前置 L7 API 网关、WAF、限流器与观测代理在**请求转发至 MCP Server 之前**就能免解析 JSON Body，直接针对 `tools/call` 里的特定高危工具施加精细路由、配额与审计策略；与此同时，**MCP Server 收到请求后必须校验这些必填请求头是否完整且与 JSON-RPC Body 一致**，一旦发现**缺失或伪造不匹配**，立即返回 HTTP `400` 与标准 JSON-RPC 错误码 **`-32020`**（`HeaderMismatch`）[2]。
4. **新增 `server/discover` 发现端点**：取代过去混杂在连接建立阶段的能力协商，客户端可按需无状态探测服务端的 `supportedVersions`、`capabilities` 与 `_meta["io.modelcontextprotocol/serverInfo"]` 等发现元数据 [2]。

### 可选 OAuth 2.1 企业级安全加固

MCP 的鉴权机制本身是**可选的（Optional）**——例如本机 stdio 或受控内网只读工具可按需免鉴权。但一旦将 MCP Server 暴露到多租户企业内网或公网，`2026-07-28` 规范在启用 OAuth 2.1 时通过三项关键机制筑牢安全底座 [2]：
- **RFC 9207（`iss` 发行者校验）** [4]：授权服务器在授权响应中 **SHOULD** 返回发行者标识 `iss`，客户端依据授权服务器元数据执行发行者校验，堵死多授权源场景下的 Mix-Up（授权服务器混用）劫持攻击。
- **RFC 8707（Resource Indicators）** [5]：客户端申请令牌时按受众资源标识校验并绑定目标 MCP Server，防止某台被攻破或恶意的 MCP Server 截获 Access Token 后横向重放访问财务或代码库 MCP Server。
- **以 CIMD 替代已弃用的 DCR（保留向后兼容）** [2]：过去依赖动态客户端注册（Dynamic Client Registration）时，成千上万个临时 Agent 实例不断向企业 IdP 写入匿名客户端记录，极易造成注册表膨胀与治理失控；新规范将 DCR 标记为**弃用（Deprecated）但保留向后兼容**，推荐使用 **CIMD（Client ID Metadata Documents）**，让客户端通过可托管、可缓存的元数据文档声明身份，大幅降低授权服务器的状态负担。

### 插件化扩展、新攻击面与工具上下文治理

为了防止核心规范无限膨胀，MCP `2026-07-28` 把高阶能力收口为显式声明的插件化扩展 [2]：
- **`io.modelcontextprotocol/tasks`**：异步长任务扩展。面对编译构建、全库扫描、跨源深度研究等无法在单次 HTTP 请求内返回的耗时工具，服务端返回任务句柄，支持标准化的状态轮询与进度更新，告别同步 HTTP 网关的请求超时断连。
- **`io.modelcontextprotocol/ui`（MCP Apps）**：允许 MCP Server 向宿主客户端返回内联交互式 UI（如参数表单、图表卡片、局部确认界面）。但交互能力增强也同步放大了安全风险：**OWASP MCP Top 10** [10] 明确列出的 **Tool Poisoning**（工具描述或返回中暗藏诱导指令）与 **Rug Pull**（上线审核后静默篡改工具定义或 UI 载荷）会直接威胁宿主环境。上线外部 MCP Server 前，务必结合第 9 章实现的 `ToolPinRegistry`（`code-examples/src/security/tool-pinning.ts`）对工具名、描述与 Schema 做 SHA-256 哈希钉扎，同时把 MCP Apps 渲染严格关在无宿主凭证权限的沙箱 iframe 中。

另一个高频生产陷阱是“工具越多越聪明”的幻觉：直接把几十台 MCP Server 的 `tools/list` 全量注入模型上下文，不仅迅速撑爆输入 Token 账单，还会稀释模型对关键工具的选择准确率。Anthropic 的 **Code execution with MCP** [11] 与 Cloudflare 的 **Code Mode** [12]（将超过 2,500 个 API 端点折叠为 `search()` 与 `execute()` 约 1,000 tokens，通过动态沙箱执行 TypeScript 代码按需编排）已经给出了清晰答案——面对高基数远程工具，应当在代码执行环境里按需检索与组合，而不是一次性塞满上下文窗口。

### 代码剖析：实现无状态 Streamable HTTP MCP 处理器

查看本书配套代码 `code-examples/src/protocols/mcp-stateless-http.ts`（L45–L289；同文件 L18–L43 定义 `MCP_PROTOCOL_VERSION = "2026-07-28"`、请求/响应接口与大小写无关读头辅助函数 `getHeaderCaseInsensitive`）。需要诚实说明定位：**这是一个零外部依赖的进程内分发器（in-process dispatcher）**，目的是把 `2026-07-28` 的无状态线缆契约、必填入站路由头与协议版本校验以及 JSON-RPC 错误语义透明地摊开给读者；真实生产 HTTP 部署应直接使用官方 **`@modelcontextprotocol/sdk` v2** [3] 来承载底层 HTTP 传输、流式响应与 OAuth 集成：

```ts
// 文件路径：code-examples/src/protocols/mcp-stateless-http.ts（L45–L289）
export class StatelessMcpHandler {
  private readonly serverName: string;
  private readonly serverVersion: string;
  private readonly tools = new Map<string, RegisteredTool>();

  constructor(serverName: string, serverVersion: string, tools: readonly RegisteredTool[]) {
    this.serverName = serverName;
    this.serverVersion = serverVersion;
    for (const t of tools) this.tools.set(t.definition.name, t);
  }

  async handlePost(
    req: JsonRpcRequest,
    requestHeaders?: Record<string, string>
  ): Promise<StatelessMcpResponse> {
    const responseHeaders: Record<string, string> = {
      "content-type": "application/json",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    };

    if (req.jsonrpc !== "2.0") {
      return {
        status: 400,
        headers: responseHeaders,
        body: {
          jsonrpc: "2.0",
          id: req.id ?? null,
          error: { code: -32600, message: "Invalid JSON-RPC version; expected 2.0" },
        },
      };
    }

    // 1. Required inbound gateway routing header `Mcp-Method` on all requests (-32020 on missing/mismatch)
    const headerMethod = getHeaderCaseInsensitive(requestHeaders, "mcp-method");
    if (!headerMethod || headerMethod !== req.method) {
      return {
        status: 400,
        headers: responseHeaders,
        body: {
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32020,
            message: !headerMethod
              ? `Missing required header Mcp-Method (expected "${req.method}")`
              : `Header Mcp-Method ("${headerMethod}") does not match body method ("${req.method}")`,
          },
        },
      };
    }

    // 2. Required `MCP-Protocol-Version` header AND `_meta["io.modelcontextprotocol/protocolVersion"]`
    //    MUST both be present and identical on every modern 2026-07-28 POST request (-32020 otherwise).
    const headerVersion = getHeaderCaseInsensitive(requestHeaders, "mcp-protocol-version");
    const meta = req.params?._meta as Record<string, unknown> | undefined;
    const metaVersion =
      typeof meta?.["io.modelcontextprotocol/protocolVersion"] === "string"
        ? (meta["io.modelcontextprotocol/protocolVersion"] as string)
        : undefined;

    if (!headerVersion || !metaVersion || headerVersion !== metaVersion) {
      return {
        status: 400,
        headers: responseHeaders,
        body: {
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32020,
            message:
              !headerVersion || !metaVersion
                ? 'Both MCP-Protocol-Version header and params._meta["io.modelcontextprotocol/protocolVersion"] are required.'
                : `Header MCP-Protocol-Version ("${headerVersion}") does not match _meta version ("${metaVersion}")`,
          },
        },
      };
    }

    // 3. Reject unsupported protocol version on non-discovery requests with -32022 + supported list
    if (req.method !== "server/discover" && headerVersion !== MCP_PROTOCOL_VERSION) {
      return {
        status: 400,
        headers: responseHeaders,
        body: {
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32022,
            message: "Unsupported protocol version",
            data: {
              supported: [MCP_PROTOCOL_VERSION],
              requested: headerVersion,
            },
          },
        },
      };
    }

    if (req.method === "server/discover") {
      return {
        status: 200,
        headers: responseHeaders,
        body: {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            supportedVersions: [MCP_PROTOCOL_VERSION],
            capabilities: {
              tools: { listChanged: false },
            },
            _meta: {
              "io.modelcontextprotocol/serverInfo": {
                name: this.serverName,
                version: this.serverVersion,
              },
            },
          },
        },
      };
    }

    if (req.method === "tools/list") {
      const list = [...this.tools.values()]
        .sort((a, b) => (a.definition.name < b.definition.name ? -1 : a.definition.name > b.definition.name ? 1 : 0))
        .map((t) => ({
          name: t.definition.name,
          description: t.definition.description,
          inputSchema: t.definition.parameters,
        }));
      return {
        status: 200,
        headers: responseHeaders,
        body: { jsonrpc: "2.0", id: req.id, result: { tools: list } },
      };
    }

    if (req.method === "tools/call") {
      const name = String(req.params?.name ?? "");
      const headerToolName = getHeaderCaseInsensitive(requestHeaders, "mcp-name");
      if (!headerToolName || headerToolName !== name) {
        return {
          status: 400,
          headers: responseHeaders,
          body: {
            jsonrpc: "2.0",
            id: req.id,
            error: {
              code: -32020,
              message: !headerToolName
                ? `Missing required header Mcp-Name (expected "${name}")`
                : `Header Mcp-Name ("${headerToolName}") does not match body tool name ("${name}")`,
            },
          },
        };
      }

      const tool = this.tools.get(name);
      if (!tool) {
        return {
          status: 200,
          headers: responseHeaders,
          body: {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32602, message: `Unknown tool "${name}"` },
          },
        };
      }

      const rawArgs = req.params?.arguments ?? {};
      if (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
        return {
          status: 200,
          headers: responseHeaders,
          body: {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32602, message: "Tool arguments must be a JSON object" },
          },
        };
      }

      const args = rawArgs as Record<string, unknown>;
      const validationErr = validateToolArgs(tool.definition, args);
      if (validationErr) {
        return {
          status: 200,
          headers: responseHeaders,
          body: {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32602, message: validationErr },
          },
        };
      }

      try {
        const result = await tool.execute(args, {
          sessionId: `stateless-${req.id}`,
          step: 1,
        });
        return {
          status: 200,
          headers: responseHeaders,
          body: {
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [{ type: "text", text: result.output }],
              isError: Boolean(result.isError),
            },
          },
        };
      } catch (err) {
        return {
          status: 200,
          headers: responseHeaders,
          body: {
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: `[TOOL_EXECUTION_ERROR] ${err instanceof Error ? err.message : String(err)}`,
                },
              ],
              isError: true,
            },
          },
        };
      }
    }

    return {
      status: 404,
      headers: responseHeaders,
      body: {
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `Unsupported MCP method "${req.method}"` },
      },
    };
  }
}
```

留意五处与生产运维和安全直接相关的设计细节：
- **零连接状态（L45–L54、L143–L164）**：类字段里没有任何 `sessions` 字典，单次 `server/discover` 或 `tools/call` 无需前置握手即可落到任意副本返回 `200`；`server/discover` 按规范输出 `supportedVersions` 与 `_meta["io.modelcontextprotocol/serverInfo"]`。
- **必填入站路由头校验，堵死网关绕过（L56–L63、L77–L94、L182–L199）**：`Mcp-Method`（所有请求**必填**）与 `Mcp-Name`（`tools/call` **必填**）是**客户端发送的入站请求头**，供前置 API 网关在转发前按方法或工具名限流与路由；服务端必须在 `handlePost(req, requestHeaders?)` 中强校验这两个请求头存在且与 JSON-RPC Body 一致，一旦**缺失或伪造不匹配**（例如在头里伪装成 `tools/list` 却在 Body 里偷调高危工具，或干脆省略 `Mcp-Name` 绕过按工具名限流），立刻返回 HTTP `400` 与 JSON-RPC 错误码 **`-32020`**（`HeaderMismatch`，配套测试 `code-examples/tests/security-eval-obs-proto.test.ts`，L264–L296）。响应头则只回传 `content-type` 与 `mcp-protocol-version`。
- **每请求必填双通道版本校验与标准错误码 `-32022`（L96–L141）**：同时强校验 `MCP-Protocol-Version` 请求头与 `params._meta["io.modelcontextprotocol/protocolVersion"]`——任一缺失或两者不一致均以 HTTP `400` + JSON-RPC **`-32020`**（`HeaderMismatch`）拒绝；除 `server/discover` 外，若两者匹配但版本号不被服务端支持，则返回 HTTP `400` + JSON-RPC **`-32022`**（`UnsupportedProtocolVersionError`），并在 `error.data` 中附带 `{ supported, requested }`（配套测试 `code-examples/tests/security-eval-obs-proto.test.ts`，L298–L313）。
- **保护调用方 KV Cache（L166–L179）**：`tools/list` 输出前按 UTF-16 码点顺序稳定排序（L168），跨容器、跨区域 locale 字节序完全确定——还记得第 11 章的教训吗？工具列表顺序只要跨副本抖动一次，上游 Agent 的 Prompt Caching 前缀就会瞬间失效。
- **参数校验与规范的 JSON-RPC 错误捕获（L201–L287）**：未知工具、非法参数对象或 `validateToolArgs()` 校验失败统一返回 HTTP 200 载荷内的 JSON-RPC `-32602`，不再对未知工具误返 HTTP 404；而对未实现的 RPC 方法（如未知 `method`），严格按 MCP `2026-07-28` Streamable HTTP 规范返回 HTTP `404` + JSON-RPC `-32601` 载荷（区分不支持方法与旧版无端点 404）；工具内部抛出的运行时异常则通过 `try/catch` 转为 `isError: true` 的结构化文本反馈，避免整个 HTTP 连接崩断。

> **失效边界：什么时候不该强行把工具做成远程 MCP？**
> 如果某个工具只给当前单个 Agent 进程内部使用，且需要微秒级高频访问本地内存数据结构或文件句柄（例如编码 Agent 的本地正则检索、AST 解析），硬套一层 HTTP + JSON-RPC MCP 服务端只会平白增加序列化开销、网络超时与运维进程数。MCP 的真正价值在于**跨进程、跨团队、跨权限域的工具复用**。

---

## 12.3 A2A、Zed ACP 与 AG-UI：补齐协同、IDE 与前端交互三块拼图

有了 MCP 管住“Agent 如何用工具”，另外三条边界同样需要各自精准的开放标准。

### A2A（Agent2Agent v1.0）：跨系统委派与不透明上下文边界

当企业内部开始出现多个异构专业 Agent——比如销售 CRM Agent、法务合同审查 Agent、基础设施变更 Agent，它们往往由不同团队使用不同技术栈（TypeScript、Python、LangGraph、ADK 等）构建——彼此协作时并不适合直接共享底层工具。法务团队绝不希望销售 Agent 直接拿着 MCP 令牌去查法务私有条款库，他们只愿意对外暴露一个受控的“合同合规审查”能力边界。

这正是现由 AAIF 托管的 **A2A v1.0（Agent2Agent）协议** [1][6] 的主战场：
- **三种标准协议绑定与 Agent Card 发现**：A2A v1.0 提供 **JSON-RPC、gRPC 与 HTTP+JSON（REST）** 三种标准传输绑定，适应从浏览器前端到内部高性能微服务的各类基础设施；每个对等 Agent 通过标准 Agent Card 声明自己能接什么任务、接受什么输入格式以及要求什么鉴权机制 [6]。
- **`SendMessage` 双态返回与产物交换**：调用方通过 `SendMessage` 发起请求——对于能即时完成的简单交互，服务端可直接返回同步 **`Message`**；对于需要多轮推理或跨系统协同的长程工作，则返回 **`Task`** 句柄，支持异步流式进度回传并最终交付结构化产物（**`Artifact`**）[6]。
- **不透明安全边界**：被调用 Agent 的内部系统提示词、私密记忆、工具列表与多步思考轨迹全部封装在自身控制面内部，对外只暴露任务契约与验收结果 [6]。

> **失效边界**：同一代码仓库、同一安全域内需要高频共享细粒度上下文的子任务，直接用进程内 Subagent 或确定性 Workflow 即可。把强耦合步骤拆成跨网络 A2A 调用，不仅引入网络抖动，还容易因上下文隔离造成决策分歧。

### ACP（Agent Client Protocol — Zed & JetBrains）：AI 编程 Agent 界的 LSP

在编码 Agent 领域，过去一直存在令人沮丧的 $M \times N$ 集成死结：每家模型或工具团队都想做一款编码 Agent，每家编辑器厂商（Zed、JetBrains、Neovim、VS Code 等）都想把它们接入自己的工作台。如果没有统一协议，$M$ 款编辑器对接 $N$ 个 Agent 就要维护 $M \times N$ 套互不兼容的插件。

**Zed 与 JetBrains 推动的 ACP（Agent Client Protocol）** [8] 复刻了当年 LSP（Language Server Protocol）统一编程语言工具链的经典解法：
- **本地轻量通信**：面向开发者本机环境，基于 **stdio 行分隔 JSON-RPC 2.0** 通信，由编辑器作为父进程拉起编码 Agent 子进程，零端口冲突、极低延迟 [8]。
- **会话原语与生态注册表**：定义 `session/new`、`session/prompt` 等清晰会话接口，并配套 **ACP Registry**，让兼容的编码 Agent 可以像语言服务器一样被任意支持 ACP 的编辑器即插即用 [8]。
- **基于客户端能力声明的宿主代理（与沙箱分工）**：当编辑器客户端在握手能力协商中显式声明支持文件系统（`fs/*`）与终端（`terminal/*`）能力时，编码 Agent 会把文件读写、Diff 展示与终端执行委托给编辑器宿主——编辑器掌握未保存的内存缓冲区、LSP 诊断报错和原生审批弹窗，天然提供流畅的人机协同与权限审核界面 [8]。但必须认清安全边界：**这种委托依赖客户端能力声明与 Agent 自身配合，ACP 协议本身并不是操作系统级强制隔离边界**；若要硬性限制编码 Agent 二进制进程绕过编辑器直接访问 OS 文件系统或拉起子进程，仍必须叠加第 6 章的执行沙箱。

> **失效边界**：ACP 是为“人机结对编程 + 本地 IDE 宿主”量身打造的。如果你的编码 Agent 运行在无头 CI/CD 容器、后台 Issue 自动修复流水线或纯浏览器工作台里，没有本地 IDE 需要代理权限，就无需引入 ACP。

### AG-UI（Agent-User Interaction）：实时状态流与人机协同管道

回到用户侧前端：普通问答应用靠 SSE 吐纯文本就够了，但生产级 Agent 往往要跑几十秒甚至几分钟，期间穿插多次工具调用、中间结构化状态更新、高危操作审批弹窗，以及用户在看到 Agent 跑偏时的**运行中实时纠偏**。如果每个团队都为前后端自造一套私有流协议，前端组件就和后端 Harness 死死绑在一起。

由 **CopilotKit** 发起的 **AG-UI（Agent-User Interaction Protocol）** [9] 专门标准化“Agent 后端 ↔ 用户前端”的交互契约：
- **Agent→Client 单向事件流 + 客户端 HTTP 提交**：服务端通过 **SSE 或 WebSocket** 向前端单向推送标准生命周期与工具事件（如携带 `runId` 的 `RUN_STARTED` 与携带显式 `outcome` 的 `RUN_FINISHED`、`STEP_STARTED`、`TOOL_CALL_START` / `TOOL_CALL_END` / `TOOL_CALL_RESULT`），而客户端的用户新消息、人工审批结果与运行中纠偏指令则通过标准 **HTTP 请求** 提交回宿主后端 [9]。
- **状态基线（`STATE_SNAPSHOT`）与增量补丁（`STATE_DELTA`）**：先以 `STATE_SNAPSHOT` 下发完整状态基线，再用基于 RFC 6902 JSON Patch 的 `STATE_DELTA` 增量同步 UI 状态，前端无需反复全量拉取即可实时渲染执行面板、待审批卡片与阻断记录 [9]。
- **与 MCP Apps / 生成式 UI 的协作分工**：MCP Apps（`io.modelcontextprotocol/ui`）[2] 解决的是“远端某个具体工具需要自带一块交互微界面”，而 AG-UI [9] 负责整条 Agent 会话的主干生命线、全局状态同步以及人机中断与恢复，两者在宿主前端内天然互补。

下面这条时序图展示了本书 Harness 如何把 `preToolUse` 安全审批中断，经由 `EventBus` 与 AG-UI 适配器无损推送到前端界面，并由前端经 HTTP 请求回传人工审批决策：

```mermaid
sequenceDiagram
    participant U as 前端界面 AG-UI Client
    participant H as Agent Harness
    participant B as EventBus 与 AG-UI 适配器
    participant P as Policy Hook preToolUse

    U->>H: HTTP POST 发起业务任务请求
    H->>B: emit run_started / step_started
    B-->>U: SSE 帧 RUN_STARTED + STATE_SNAPSHOT + STEP_STARTED
    H->>P: preToolUse 检查高危工具调用
    P-->>H: 返回 ask_human 要求人工审批
    H->>B: emit tool_call_blocked requiresApproval=true
    B-->>U: SSE 帧 STATE_DELTA (replace /pendingApproval)
    H->>B: emit run_finished stopReason=interrupted_for_approval
    B-->>U: SSE 帧 RUN_FINISHED (outcome: interrupt)
    U->>U: 渲染审批确认卡片并展示结构化参数
    U->>H: HTTP POST 提交人工批准决策以恢复执行
```

### 代码剖析：把内部 Harness 事件映射为 AG-UI 1.0 最小化 SSE 流

直接看 `code-examples/src/protocols/ag-ui-stream.ts`（L16–L220）的完整实现。先划清边界：**这里实现的是对齐 AG-UI 1.0 核心事件契约的最小化子集**，因为第 2 章已经把所有运行期事实收口到了 `AgentEvent`，适配层薄得像一层透明玻璃——不含业务逻辑，只做纯粹的事件翻译、`RunFinishedOutcome` 终态映射与 SSE 帧编码：

```ts
// 文件路径：code-examples/src/protocols/ag-ui-stream.ts（L16–L236）
export interface AgUiInterrupt {
  readonly id: string;
  readonly reason: string;
  readonly message: string;
  readonly toolCallId?: string;
}

export type AgUiRunFinishedOutcome =
  | { readonly type: "success" }
  | { readonly type: "interrupt"; readonly interrupts: readonly AgUiInterrupt[] }
  | { readonly type: "cancelled" };

export type AgUiEvent =
  | {
      readonly type: "RUN_STARTED";
      readonly threadId: string;
      readonly runId: string;
      readonly timestamp: number;
    }
  | {
      readonly type: "STATE_SNAPSHOT";
      readonly snapshot: Record<string, unknown>;
      readonly timestamp: number;
    }
  | { readonly type: "STEP_STARTED"; readonly stepName: string; readonly timestamp: number }
  | {
      readonly type: "TOOL_CALL_START";
      readonly toolCallId: string;
      readonly toolCallName: string;
      readonly timestamp: number;
    }
  | {
      readonly type: "TOOL_CALL_END";
      readonly toolCallId: string;
      readonly timestamp: number;
    }
  | {
      readonly type: "TOOL_CALL_RESULT";
      readonly messageId: string;
      readonly toolCallId: string;
      readonly content: string;
      readonly role: "tool";
      readonly timestamp: number;
    }
  | {
      readonly type: "STATE_DELTA";
      readonly delta: readonly {
        readonly op: "replace" | "add" | "remove";
        readonly path: string;
        readonly value?: unknown;
      }[];
      readonly timestamp: number;
    }
  | {
      readonly type: "RUN_FINISHED";
      readonly threadId: string;
      readonly runId: string;
      readonly outcome: AgUiRunFinishedOutcome;
      readonly result?: Record<string, unknown>;
      readonly timestamp: number;
    }
  | {
      readonly type: "RUN_ERROR";
      readonly message: string;
      readonly code: string;
      readonly timestamp: number;
    };

export function translateToAgUiEvents(
  event: AgentEvent,
  runId = `run-${event.sessionId}`,
  pendingInterrupt?: AgUiInterrupt
): AgUiEvent[] {
  switch (event.type) {
    case "run_started":
      return [
        { type: "RUN_STARTED", threadId: event.sessionId, runId, timestamp: event.timestamp },
        {
          type: "STATE_SNAPSHOT",
          timestamp: event.timestamp,
          snapshot: { pendingApproval: null, blockedToolCalls: [] },
        },
      ];
    case "step_started":
      return [{ type: "STEP_STARTED", stepName: `step-${event.step}`, timestamp: event.timestamp }];
    case "tool_call_started":
      return [
        {
          type: "TOOL_CALL_START",
          toolCallId: event.toolCall.id,
          toolCallName: event.toolCall.name,
          timestamp: event.timestamp,
        },
      ];
    case "tool_call_completed":
      return [
        { type: "TOOL_CALL_END", toolCallId: event.toolCall.id, timestamp: event.timestamp },
        {
          type: "TOOL_CALL_RESULT",
          messageId: `msg-${event.toolCall.id}`,
          toolCallId: event.toolCall.id,
          content: event.result.output,
          role: "tool",
          timestamp: event.timestamp,
        },
      ];
    case "tool_call_blocked":
      if (event.requiresApproval) {
        return [
          {
            type: "STATE_DELTA",
            timestamp: event.timestamp,
            delta: [
              {
                op: "replace",
                path: "/pendingApproval",
                value: {
                  toolCallId: event.toolCall.id,
                  toolName: event.toolCall.name,
                  arguments: event.toolCall.arguments,
                  reason: event.reason,
                },
              },
            ],
          },
        ];
      }
      // Hard denials MUST NOT populate /pendingApproval; append to /blockedToolCalls instead.
      return [
        {
          type: "STATE_DELTA",
          timestamp: event.timestamp,
          delta: [
            {
              op: "add",
              path: "/blockedToolCalls/-",
              value: {
                toolCallId: event.toolCall.id,
                toolName: event.toolCall.name,
                reason: event.reason,
              },
            },
          ],
        },
      ];
    case "run_finished": {
      if (event.stopReason === "interrupted_for_approval") {
        const interrupt: AgUiInterrupt = pendingInterrupt ?? {
          id: `interrupt-${runId}`,
          reason: "human_approval_required",
          message: "Human approval is required before resuming this run.",
        };
        return [
          {
            type: "RUN_FINISHED",
            threadId: event.sessionId,
            runId,
            outcome: { type: "interrupt", interrupts: [interrupt] },
            timestamp: event.timestamp,
          },
        ];
      }
      if (event.stopReason === "aborted") {
        return [
          {
            type: "RUN_FINISHED",
            threadId: event.sessionId,
            runId,
            outcome: { type: "cancelled" },
            timestamp: event.timestamp,
          },
        ];
      }
      if (event.stopReason === "completed") {
        return [
          {
            type: "RUN_FINISHED",
            threadId: event.sessionId,
            runId,
            outcome: { type: "success" },
            result: { stopReason: event.stopReason, steps: event.steps },
            timestamp: event.timestamp,
          },
        ];
      }
      return [
        {
          type: "RUN_ERROR",
          message: `Run terminated with stopReason="${event.stopReason}" after ${event.steps} steps.`,
          code: event.stopReason,
          timestamp: event.timestamp,
        },
      ];
    }
    default:
      return [];
  }
}

/**
 * Stateful per-run AG-UI translator that remembers approval-blocking tool calls
 * so `RUN_FINISHED` emits a conformant AG-UI 1.0 `interrupt` outcome carrying `toolCallId`.
 */
export function createAgUiTranslator(runId: string): (event: AgentEvent) => AgUiEvent[] {
  let lastApprovalInterrupt: AgUiInterrupt | undefined;
  return (event: AgentEvent): AgUiEvent[] => {
    if (event.type === "tool_call_blocked" && event.requiresApproval) {
      lastApprovalInterrupt = {
        id: `interrupt-${runId}-${event.toolCall.id}`,
        reason: "human_approval_required",
        message: event.reason,
        toolCallId: event.toolCall.id,
      };
    }
    return translateToAgUiEvents(event, runId, lastApprovalInterrupt);
  };
}

export function encodeSseFrame(ev: AgUiEvent): string {
  return `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
}
```

留意这段适配器中五项对齐 AG-UI 1.0 规范的关键设计与生产补全要点：
1. **完整生命周期字段与事件成对闭合（L29–L34、L41–L59、L69–L82、L110–L121）**：`RUN_STARTED` 与 `RUN_FINISHED` 均携带必填 **`runId`**；工具返回时，一条内部 `tool_call_completed` 翻译为 **`TOOL_CALL_END`**（关闭调用）加 **`TOOL_CALL_RESULT`**（携带必填 **`messageId`** 与 `role: "tool"`，不再夹带非标准的 `isError` 字段）。
2. **`STATE_SNAPSHOT` 先建立基线再发 `STATE_DELTA`（L90–L98）**：`run_started` 同步发射 `RUN_STARTED` 与 `STATE_SNAPSHOT`（初始化 `{ pendingApproval: null, blockedToolCalls: [] }`），保证后续 RFC 6902 JSON Patch 补丁能干净地作用于确定路径，不会因目标路径不存在而报错。
3. **审批卡片与硬拒绝彻底分流（L122–L160）**：这是最容易踩出安全事故的细节——当 `tool_call_blocked` 的 `requiresApproval === true` 时，`STATE_DELTA` 经 `replace /pendingApproval` 推送待审批记录并附带完整的结构化 **`arguments`** 供人工核验；而当策略引擎判定为硬拒绝（`requiresApproval === false`，如 Lethal Trifecta 外泄阻断）时，改为经 `add /blockedToolCalls/-` 追加到阻断日志数组，**绝不允许硬拒绝调用误渲染成带“批准”按钮的审批卡片**（对应 `code-examples/tests/security-eval-obs-proto.test.ts`，L341–L354 验证）。
4. **AG-UI 1.0 `RunFinishedOutcome` / `RUN_ERROR` 与有状态翻译器 `createAgUiTranslator(runId)`（L16–L26、L69–L82、L161–L232）**：AG-UI 1.0 严格区分正常/中断/取消与失败终态——当 Harness 因人工审批挂起（`stopReason === "interrupted_for_approval"`）时，**必须**输出 `RUN_FINISHED` 携带 `outcome: { type: "interrupt", interrupts: [{ id, reason, message, toolCallId }] }`（**绝不可默认上报 `success`**）；当运行被中止（`stopReason === "aborted"`）时输出 `outcome: { type: "cancelled" }`；仅在 `stopReason === "completed"` 时输出 `outcome: { type: "success" }` 并附带 `result`；而 `budget_exceeded`、`doom_loop`、`max_steps`、`truncated`、`error` 等异常终止则映射为 **`RUN_ERROR`**，绝不伪报成功。因为 `tool_call_blocked` 与随后的 `run_finished` 是两条独立事件，生产接入应为每次运行实例化 **`createAgUiTranslator(runId)`**，让翻译器记住触发挂起的审批调用上下文，确保最终 `RUN_FINISHED` 中的 `interrupts` 精准携带对应的 `toolCallId` 与 `message`（对应 `code-examples/tests/security-eval-obs-proto.test.ts`，L356–L390 验证）。
5. **最小化子集的生产补全**：真实生产环境部署 AG-UI 1.0 时，除上述子集外，还应补充配对的 `STEP_FINISHED`（与流式文本 `TEXT_MESSAGE_*` 事件）、在用户提交审批后显式下发 `STATE_DELTA` 将 `/pendingApproval` 清空为 `null`，并实现客户端到宿主的审批 HTTP POST 接口以及基于游标（如 `Last-Event-ID`）的断线重连重放。

> **失效边界**：对于无 UI 界面的后台定时巡检、Webhook 自动工单分拣或离线批处理 Agent，引入 AG-UI 毫无收益，直接把事件写进 OTel Trace 与 `JsonlEventStore` 即可。

---

## 12.4 工程落地决策：别为了“协议齐全”增加无谓跳数

理解了四层协议栈之后，最考验架构师定力的反而是**克制**。Anthropic 在 *Building effective AI agents* 中提醒过一个朴素原则：始终从最简单、最直接的可组合原语起步，只有当复杂度确实带来可验证收益时才引入额外抽象 [13]。下面这份决策表总结了生产落地的选型边界（属于**架构推断与工程经验**）：

| 实际业务场景 | 推荐方案 | 是否需要上开放协议 | 核心工程理由 |
| :--- | :--- | :--- | :--- |
| 单体 Agent 内部专用工具（本地读文件、内存计算） | 进程内函数（`RegisteredTool`） | **不需要** | 零网络跳数、零序列化开销、类型检查和调试最直接 |
| 跨团队 / 跨语言共享工具、接入第三方 SaaS 或需 OAuth 2.1 细粒度鉴权 | **MCP `2026-07-28`**（无状态 HTTP 或本地 stdio） | **需要 MCP** | 一次封装多 Agent 复用；入站路由头校验与 RFC 8707 令牌绑定满足企业治理要求 [2][5] |
| 跨部门、跨组织、不同框架构建的独立 Agent 协同委派 | **A2A v1.0** | **需要 A2A** | 通过 Agent Card 发现与不透明任务边界，守住各自提示词、数据与责任边界 [6] |
| 打造或接入面向开发者的本地编码 Agent 与 IDE 插件生态 | **Zed/JetBrains ACP** | **需要 ACP** | 用 $M + N$ 替代 $M \times N$ 适配；依托编辑器能力代理提供流畅的文件/Diff/终端协同体验（隔离仍靠沙箱）[8] |
| 面向人类用户的多步骤交互产品（含实时进度、审批卡片、运行中纠偏） | **AG-UI** | **需要 AG-UI** | 标准化前后端事件流与 `STATE_DELTA`，摆脱手写私有流协议 [9] |

一句话收束全章的演进哲学（工程经验）：**先用进程内本地函数把核心 Harness 和评测跑稳，再只在真正出现“跨进程、跨安全域、跨团队、跨宿主”的物理边界处，精准铺上对应的那一层开放协议。** 协议是用来守住清晰边界的护栏，绝不是用来给单机脚本叠床架屋的装饰品。下一章，我们将把全书从第 1 章到第 12 章的所有组件——循环、上下文、工具、沙箱、安全策略、持久执行、可观测性与协议适配——装进两个端到端的真实生产级案例里完整跑通。

---

## 本章参考与出处

[1] Linux Foundation — Agentic AI Foundation (AAIF) (2026-10-22). *Agentic AI Foundation Announces Four New Projects*. https://aaif.io/news/agentic-ai-foundation-announces-four-new-projects — 支撑本章 AAIF 自 2025 年 12 月以 3 个项目成立并扩容至 10 个项目（MCP、A2A、AGENTS.md、Agent Skills、goose、Open Responses、OpenEnv、OpenSandbox、agentgateway、Agent Router）的厂商中立治理事实。

[2] Model Context Protocol (`2026-07-28`). *Model Context Protocol Specification (2026-07-28)*. https://modelcontextprotocol.io/specification/2026-07-28 — 支撑本章默认无状态 Streamable HTTP（每请求 `MCP-Protocol-Version` 请求头与 `_meta["io.modelcontextprotocol/protocolVersion"]` 及不支持版本 `-32022`、必填入站 `Mcp-Method`/`Mcp-Name` 路由头与 `-32020` 缺失/不一致校验、`server/discover`）、可选 OAuth 2.1 加固（CIMD 与已弃用但向后兼容的 DCR）以及 `io.modelcontextprotocol/tasks` 与 `io.modelcontextprotocol/ui` 插件化扩展的规范细节。

[3] Model Context Protocol TypeScript SDK v2. *Support for 2026-07-28 Specification — Migration Guide*. https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28 — 支撑本章生产级 MCP `2026-07-28` HTTP 部署采用官方 TypeScript SDK v2 的工程选型建议。

[4] IETF. *RFC 9207: OAuth 2.0 Authorization Server Issuer Identification*. https://datatracker.ietf.org/doc/html/rfc9207 — 支撑本章启用 OAuth 2.1 时授权服务器 SHOULD 返回 `iss`、客户端按元数据校验发行者以防范 Mix-Up 攻击的安全依据。

[5] IETF. *RFC 8707: Resource Indicators for OAuth 2.0*. https://datatracker.ietf.org/doc/html/rfc8707 — 支撑本章将访问令牌严格绑定目标受众资源服务器、防止跨 MCP Server 令牌重用的安全依据。

[6] Agent2Agent Protocol. *Agent2Agent (A2A) Protocol Specification (v1.0)*. https://a2a-protocol.org/latest/ — 支撑本章 A2A v1.0 的三种标准绑定（JSON-RPC、gRPC、HTTP+JSON/REST）、Agent Card 发现、`SendMessage` 返回 `Message`/`Task` 与不透明上下文边界说明。

[7] IBM BeeAI / ACP Community. *ACP Joining Forces with A2A under the Linux Foundation*. https://github.com/orgs/i-am-bee/discussions/5 — 支撑本章原 IBM Agent Communication Protocol（ACP）正式并入 Linux Foundation 下 A2A 体系的官方公告出处。

[8] Zed & JetBrains. *Agent Client Protocol (ACP) — Introduction*. https://agentclientprotocol.com/get-started/introduction — 支撑本章面向代码编辑器/IDE 与编码 Agent 解耦的本地 stdio 行分隔 JSON-RPC 2.0、`session/new`、`session/prompt`、基于客户端能力声明的 `fs/*`/`terminal/*` 代理与 ACP Registry 机制说明。

[9] CopilotKit / AG-UI Protocol. *Agent-User Interaction (AG-UI) Protocol Documentation*. https://docs.ag-ui.com/introduction — 支撑本章由 CopilotKit 发起的 AG-UI 1.0 规范（Agent→Client 单向 SSE/WebSocket 事件流 + 客户端 HTTP 提交、`RUN_STARTED`/`RUN_FINISHED` `runId` 与 `RunFinishedOutcome`（`success`/`interrupt`/`cancelled`）、`STATE_SNAPSHOT`、`STATE_DELTA`、`TOOL_CALL_*`）。

[10] OWASP Foundation. *OWASP MCP Top 10*. https://owasp.org/projects/mcp-top-10 — 支撑本章对 MCP 生态 Tool Poisoning、Rug Pull 与权限越权风险及 MCP Apps 信任治理边界的分析。

[11] Anthropic (2025). *Code execution with MCP for efficient agents*. https://www.anthropic.com/research/code-execution-with-mcp — 支撑本章在代码执行环境中按需加载组合 MCP 工具、避免海量工具 Schema 撑爆上下文的架构建议。

[12] Cloudflare (2025/2026). *Code Mode: the better way to use MCP* & *Code Mode: give agents an entire API in 1,000 tokens*. https://blog.cloudflare.com/code-mode/ & https://blog.cloudflare.com/code-mode-mcp/ — 支撑本章将 2,500+ API 端点折叠为 `search()` 与 `execute()` 约 1,000 tokens 的高基数工具上下文压缩实践。

[13] Anthropic (2024-12). *Building effective AI agents*. https://www.anthropic.com/research/building-effective-agents — 支撑本章从最简单可组合原语起步、避免为“协议齐全”引入不必要抽象层的工程选型原则。

[14] Agent Skills Specification. *Agent Skills Open Specification (`SKILL.md`)*. https://agentskills.io/specification — 支撑本章已纳入 Linux Foundation AAIF 治理的开放技能包标准说明。
