# Chapter 13: The Open Protocol Stack — MCP, A2A, ACP, AG-UI, and A2UI

A tool service rolls out new pods. Every replacement can reach the database, yet active jobs fail because their session IDs point into the memory of the previous process. Meanwhile, the editor team maintains three command-line adapters and the web team has invented its own approval messages. Each integration has coupled a caller to a different implementation detail. *(Illustrative scenario.)*

Start with the two parties to each conversation. A tool accepts arguments. A peer accepts responsibility for work. An editor owns buffers and terminals. A user interface needs a consistent view of a changing run. Those differences determine what belongs on the wire.

## 13.1 Four boundaries around the harness

![Four-Layer Open Agent Protocol Stack](../../assets/diagrams-en/en-ch13-four-layer-protocol-stack.svg)

This four-layer view is an engineering classification used in this book. Each row can be adopted independently. A2UI adds a declarative payload to the user-facing layer.

| Boundary | Protocol | Unit of exchange | Typical transport |
|---|---|---|---|
| Harness and tool or data service | Model Context Protocol (MCP) | Discovery, schema, arguments, result | Streamable HTTP or local stdio with JSON-RPC |
| Independent agents | Agent2Agent (A2A) v1.0 | Agent Card, message, task, artifact | JSON-RPC, gRPC, or HTTP with JSON |
| Editor and coding agent | Agent Client Protocol (ACP) | Session, prompt, file or terminal capability | Line-delimited JSON-RPC over stdio |
| Backend and user interface | Agent-User Interaction (AG-UI) 1.0 | Run events, snapshots, patches, interrupts | Often SSE downstream and HTTP submissions upstream |

Two protocols have used the initials ACP. IBM's Agent Communication Protocol for service-to-service work joined A2A. ACP here means the editor protocol advanced by Zed and JetBrains. The [edition's reference index](../../appendix/appendix-b-references.md) tracks the protocol versions and the Linux Foundation's Agentic AI Foundation (AAIF) projects, including MCP and A2A. The October 2026 snapshot also lists AGENTS.md, Agent Skills, goose, Open Responses, OpenEnv, OpenSandbox, agentgateway, and Agent Router. Shared governance leaves each protocol's compatibility rules distinct.

## 13.2 Validate a stateless MCP request

Early HTTP deployments paired an open event stream with separate POST requests. Later implementations could keep optional session state behind `Mcp-Session-Id`. The MCP `2026-07-28` profile used here makes a Streamable HTTP POST self-contained. Any compatible replica can serve it without a stateful `initialize` handshake. A durable tool still needs its own business state and idempotency rules.

The [stateless dispatcher](../../code-examples/src/protocols/mcp-stateless-http.ts) implements discovery, listing, and invocation. A request to run `audit_workspace` carries `Mcp-Method: tools/call`, `Mcp-Name: audit_workspace`, and `MCP-Protocol-Version: 2026-07-28`. The JSON-RPC body independently identifies the method, named target, arguments, and version. A gateway can use the headers for routing and quotas. The server must verify that its interpretation of the body agrees with the gateway's.

`StatelessMcpHandler.handlePost` first checks JSON-RPC 2.0, a string or finite numeric ID, a nonempty method, and optional object parameters. An invalid envelope receives HTTP 400 with `-32600`. Four checks follow.

| Check | Required agreement | Failure |
|---|---|---|
| 1. Method | `Mcp-Method` must equal the body method on every POST | HTTP 400, `-32020` |
| 2. Version consistency | Header and `params._meta["io.modelcontextprotocol/protocolVersion"]` must both exist and match | HTTP 400, `-32020` |
| 3. Version support | The agreed version must be supported, even for `server/discover` | HTTP 400, `-32022` with supported and requested versions |
| 4. Target and parameters | Match `Mcp-Name` and any required `Mcp-Param-*` values to their body fields | Header mismatch gives HTTP 400, `-32020` |

In particular, a client with two different versions has sent a contradictory request. A client with a consistent but unsupported version needs negotiation information. The third guard supplies it. The protocol names these cases `HeaderMismatch` and `UnsupportedProtocolVersionError`, respectively.

```ts
if (headerVersion !== MCP_PROTOCOL_VERSION) {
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
```

For `tools/call` and `prompts/get` the target is `params.name`. For `resources/read` it is `params.uri`. Even the latter two unimplemented methods undergo target validation before returning HTTP 404 with `-32601`. Header names are case-insensitive. Method values must match literally.

The name and mirrored parameter values can use the `=?base64?...?=` sentinel for UTF-8 text. `encodeMcpParamValue` also handles empty strings, surrounding whitespace, and literal sentinel-shaped text. `matchesMcpParamHeader` checks Base64 syntax and canonical re-encoding, decodes UTF-8 with fatal errors, and compares the resulting string to the expected value.

For a named tool, the handler looks up the definition and runs `validateToolArgs` before checking parameter mirrors. `extractXMcpHeaders` follows statically reachable nested `properties` carrying `x-mcp-header`. It does not infer a single path through array items or schema alternatives. `buildMcpParamHeaders` supplies the matching client headers for supported primitive values. Missing, conflicting, or unexpected mirrors fail the request.

Distinguish errors at each layer. Unknown tools and invalid arguments return HTTP 200 with JSON-RPC `-32602`. A tool that throws produces a completed tool result with `isError: true`. The transport succeeded in both cases. A client checking only HTTP status would report success twice.

Discovery returns `supportedVersions`, capabilities, and server information in metadata. Discovery and listing include `resultType: "complete"`, `ttlMs: 0`, and `cacheScope: "private"`. The server sorts tool names by UTF-16 code units so replicas with different locales produce a stable prompt prefix. For large catalogs, search and compose tools on demand inside a restricted runtime. A stable catalog can still be too large to send on every turn.

### Cross the real HTTP boundary

The [zero-mock loopback HTTP server](../../code-examples/src/protocols/mcp-http-server.ts) wraps the handler in a real Node HTTP listener. `startMcpHttpServer` defaults to `127.0.0.1`. Before reading the body it checks the `Host` authority and, when supplied, the `Origin` against strict loopback forms to mitigate DNS rebinding. A non-browser client may omit Origin. Invalid values return 403.

The server accepts `POST /mcp` with `application/json`. Wrong path, verb, and media type produce 404, 405, and 415 respectively. It enforces `maxBodyBytes` while streaming, defaulting to 1 MiB. On overflow it pauses input, flushes 413 with `Connection: close`, then ends the socket. Invalid JSON yields HTTP 400 with `-32700`. `StatelessMcpHttpClient` sends client capabilities and accepts both JSON and event-stream responses. This server returns JSON. The [loopback integration tests](../../code-examples/tests/zero-mock-mcp-lab.test.ts) exercise real sockets and process restarts. From the prepared `code-examples/` directory, `npm run demo:mcp-lab` runs the local exercise and `npm run mcp:server` starts the standalone listener.

The [standalone CLI](../../code-examples/src/examples/mcp-server-cli.ts) exposes only `audit_workspace` by default. Staging requires both `--enable-staging` and `--approval-grants` with a trusted grant file. The server verifies single-use approval bound to the arguments. On the caller side, `createMcpRemoteTool` takes `trustedSideEffect` from local policy. An unclassified tool requires human review. [ToolPinRegistry](../../code-examples/src/security/tool-pinning.ts) separately hashes the name, description, effect class, and recursively ordered schema to detect definition changes after review.

### Keep authorization and discovery separate

OAuth 2.1 is optional in this protocol profile. For a remote enterprise service, verify the authorization response issuer against server metadata (RFC 9207), bind the token to its intended resource (RFC 8707), and prefer Client ID Metadata Documents over deprecated dynamic registration where supported.

> **Engineering note:** Five ordering rules matter in an authorization service. Read the clock again after acquiring a contested row lock. Verify redirect and proof-key bindings before consuming a code atomically. Confirm client and proof-key identity before family revocation. Commit a necessary revocation independently before returning an error that rolls back another transaction. Finally, bind consent to the identity displayed on the page and recheck it on submission, since another tab may have changed accounts.

> **Scope boundary:** The loopback example demonstrates transport and local policy. Production remote deployments need a complete transport and authorization implementation. Negotiate extensions explicitly. Elicitation can request a host-rendered form or direct sensitive input to a controlled external page, with accept, decline, or cancel outcomes. `io.modelcontextprotocol/tasks` provides asynchronous handles for long jobs. `io.modelcontextprotocol/ui` provides isolated tool interfaces.

## 13.3 Delegate work and connect editors

A sales agent can request a contract review without receiving direct access to the legal team's documents. With A2A v1.0 the legal agent publishes an Agent Card describing skills, input formats, and authentication. `SendMessage` can return a direct `Message` or a longer-lived `Task` with progress and an eventual `Artifact`. Private prompts, memory, tool inventories, and intermediate reasoning stay with the receiving service. Within one application, keep tightly coupled work in a [subagent or workflow](./ch07-multi-agent-and-worktrees.md).

ACP reduces `M × N` pairwise editor integrations to roughly `M + N` protocol implementations. The editor launches a child process, creates a session with `session/new`, and sends `session/prompt`. A registry helps locate compatible agents. When the editor advertises `fs/*` or `terminal/*` capabilities, the agent can delegate operations to a host that knows about unsaved buffers, diagnostics, and native review dialogs. A cooperating client improves interaction. Enforce process permissions separately through the [sandbox](./ch06-sandbox-and-isolation.md). Headless CI has no editor to delegate to.

## 13.4 Resume a user interface between frames

AG-UI is transport-independent. The [reference adapter](../../code-examples/src/protocols/ag-ui-stream.ts) implements a subset over server-sent events. Call `createAgUiTranslator(runId)` once per run so a blocked call can supply the interruption details when the separate terminal event arrives.

| Harness event | Projection |
|---|---|
| `run_started` | `RUN_STARTED` with run ID, then `STATE_SNAPSHOT` initializing pending approval to null and blocked calls to an empty array |
| `step_started` or `tool_call_started` | `STEP_STARTED` or `TOOL_CALL_START` |
| `tool_call_completed` | `TOOL_CALL_END` followed by `TOOL_CALL_RESULT` with message ID and tool role |
| `tool_call_blocked` | RFC 6902 `STATE_DELTA` replacing `/pendingApproval` with structured arguments or appending a denial to `/blockedToolCalls/-` |
| `run_finished` | `RUN_FINISHED` with success, interrupt, or cancelled outcome. Abnormal stops produce `RUN_ERROR` |

A hard denial must never present an approval button. Only completion maps to success. Budget exhaustion, truncation, and step limits remain errors. Submit approvals and steering through authenticated client requests. A fuller adapter can add streaming text, step completion, and explicit clearing of resolved approvals.

If event 41 produces two frames and the client disconnects after `41:0`, it still needs `41:1`. `encodeSseFrame` can put the `${seq}:${frameIndex}` cursor in the SSE ID. `AgUiReplayBuffer` keeps 512 frames by default. For a supplied cursor, `replayAfter` enforces this guard.

```ts
const idx = this.frames.findIndex((f) => f.cursor === lastEventId);
if (idx === -1) {
  return { frames: [], requiresSnapshot: true };
}
return { frames: this.frames.slice(idx + 1), requiresSnapshot: false };
```

A fresh client after eviction starts at the first remaining snapshot. If none remains, it also receives `requiresSnapshot: true`. Sending patches alone would leave it without the state they modify. [INV-12](../../code-examples/src/conformance/harness-conformance.ts) checks the MCP routing contract and the evicted snapshot boundary.

| Interface need | Rendering choice |
|---|---|
| Fixed progress, diff, or approval panel | AG-UI updates and host components |
| Dynamic native forms across devices | A2UI declarative UI intents carried as data |
| Third-party interactive application | MCP Apps in a sandboxed iframe without host credentials |

A2UI v1.0 describes surfaces through `createSurface`, `updateComponents`, `updateDataModel`, and `deleteSurface`. Resolve `@path` bindings through an agreed `catalogId`. Validate component properties and URLs locally and never execute generated scripts. The harness's [UiIntentPort](../../code-examples/src/interaction/ui-intent.ts) illustrates a smaller semantic interface for confirmations and selections. It implements no A2UI renderer.

The same choice applies to tool placement. A hosted backend can expose a shared MCP service, and WebMCP can expose structured operations within a browser page. For an internal calculation, call a function. For unattended work, record events and traces. For provider traffic, preserve [native model protocols](./ch12-production-platform.md). Add a protocol when another participant needs a stable contract.

---

## Verify Locally & References

- Run conformance check `INV-12` and the zero-mock loopback HTTP MCP lab: `cd code-examples && npm ci && npm run test:conformance && npm run demo:mcp-lab`
- Continue to [Chapter 14: Agent Interaction Engineering](./ch14-agent-interaction-engineering.md) · Canonical sources: [Appendix B (148 Primary References)](../../appendix/appendix-b-references.md)
