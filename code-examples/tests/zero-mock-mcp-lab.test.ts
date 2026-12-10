import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  createMcpRemoteTool,
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOrigin,
  startMcpHttpServer,
  StatelessMcpHttpClient,
} from "../src/protocols/mcp-http-server.js";
import {
  collectWorkspaceData,
  createWorkspaceHygieneTools,
  runLocalHygieneMcpDemo,
} from "../src/examples/local-hygiene-mcp-demo.js";
import {
  createFileBackedApprovalVerifier,
  parseCliArgs,
} from "../src/examples/mcp-server-cli.js";
import { MCP_PROTOCOL_VERSION } from "../src/protocols/mcp-stateless-http.js";
import { FileCheckpointStore } from "../src/runtime/durable-runner.js";
import { JsonlEventStore } from "../src/runtime/event-store.js";
import { createPolicyHook } from "../src/security/policy-engine.js";

const execFileAsync = promisify(execFile);

test("Zero-Mock HTTP MCP Server: enforces MCP 2026-07-28 headers, strict envelope, Host/Origin, and clean 413 close", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-http-sec-"));
  const stateDir = path.join(dir, "state");
  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(dir, "sample.tmp"), "temp-bytes", "utf8");

  const server = await startMcpHttpServer({
    serverName: "test-hygiene",
    serverVersion: "1.0.0",
    maxBodyBytes: 512,
    tools: createWorkspaceHygieneTools({ workspaceRoot: dir, stateDir }),
  });

  try {
    const client = new StatelessMcpHttpClient(server.url);

    // 1. Valid server/discover and tools/list over real loopback HTTP
    const disc = await client.discover();
    assert.deepEqual(disc.supportedVersions, [MCP_PROTOCOL_VERSION]);
    assert.equal(disc.serverInfo?.name, "test-hygiene");

    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ["audit_workspace", "stage_for_cleanup"]
    );

    // 2. Missing Mcp-Method header -> HTTP 400 + JSON-RPC -32020
    const missingMethod = await client.rawPost(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION } },
      },
      { "mcp-protocol-version": MCP_PROTOCOL_VERSION }
    );
    assert.equal(missingMethod.status, 400);
    assert.equal((missingMethod.body.error as { code: number }).code, -32020);

    // 3. Unsupported protocol version -> HTTP 400 + JSON-RPC -32022 (on BOTH tools/list and server/discover)
    for (const method of ["tools/list", "server/discover"]) {
      const badVersion = await client.rawPost(
        {
          jsonrpc: "2.0",
          id: 3,
          method,
          params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-03-26" } },
        },
        {
          "mcp-method": method,
          "mcp-protocol-version": "2025-03-26",
        }
      );
      assert.equal(badVersion.status, 400);
      assert.equal((badVersion.body.error as { code: number }).code, -32022);
    }

    // 4. Invalid JSON-RPC envelope (object id) -> HTTP 400 + JSON-RPC -32600
    const badId = await client.rawPost(
      {
        jsonrpc: "2.0",
        id: { nested: 1 } as unknown as number,
        method: "tools/list",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION } },
      },
      {
        "mcp-method": "tools/list",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      }
    );
    assert.equal(badId.status, 400);
    assert.equal((badId.body.error as { code: number }).code, -32600);

    // 5. Strict Host & Origin validation (blocks non-loopback and malformed Host/Origin with paths)
    assert.equal(isAllowedLoopbackHostHeader("127.0.0.1:3877"), true);
    assert.equal(isAllowedLoopbackHostHeader("[::1]:3877"), true);
    assert.equal(isAllowedLoopbackHostHeader("127.0.0.1/evil"), false);
    assert.equal(isAllowedLoopbackHostHeader("localhost@evil.com"), false);
    assert.equal(isAllowedLoopbackOrigin("http://localhost:3000"), true);
    assert.equal(isAllowedLoopbackOrigin("http://localhost:3000/path"), false);
    assert.equal(isAllowedLoopbackOrigin("https://localhost.attacker.example"), false);

    const evilOrigin = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:3000/trailing-path",
      },
      body: "{}",
    });
    assert.equal(evilOrigin.status, 403);

    // 6. Wrong HTTP method -> 405, wrong path -> 404, wrong content-type -> 415
    const getResp = await fetch(server.url, { method: "GET" });
    assert.equal(getResp.status, 405);
    assert.equal(getResp.headers.get("allow"), "POST");

    const notFound = await fetch(server.url.replace("/mcp", "/other"), { method: "POST" });
    assert.equal(notFound.status, 404);

    const wrongType = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    });
    assert.equal(wrongType.status, 415);

    // 7. Malformed JSON -> HTTP 400 + JSON-RPC -32700
    const badJson = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad json",
    });
    assert.equal(badJson.status, 400);
    const badJsonBody = (await badJson.json()) as { error: { code: number } };
    assert.equal(badJsonBody.error.code, -32700);

    // 8. Oversized body -> HTTP 413 with Connection: close, followed cleanly by 4 normal keep-alive requests
    const tooBig = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "a".repeat(1024) }),
    });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.headers.get("connection")?.toLowerCase(), "close");
    await tooBig.text();

    for (let i = 0; i < 4; i++) {
      const followUp = await client.listTools();
      assert.equal(followUp.length, 2);
    }
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Zero-Mock HTTP MCP Client: sends Accept + clientCapabilities and parses SSE text/event-stream responses", async () => {
  // Strict MCP server requiring `Accept: application/json, text/event-stream` and
  // `_meta["io.modelcontextprotocol/clientCapabilities"]`, responding via SSE `text/event-stream`.
  const strictServer = http.createServer(async (req, res) => {
    const accept = String(req.headers.accept ?? "");
    if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
      res.writeHead(406, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not Acceptable: must accept JSON and SSE" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      id: number;
      method: string;
      params?: { _meta?: Record<string, unknown> };
    };
    const meta = body.params?._meta ?? {};
    if (!("io.modelcontextprotocol/clientCapabilities" in meta)) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32602, message: "Missing clientCapabilities in _meta" },
        })
      );
      return;
    }

    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    const progress = JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } });
    const reply =
      body.method === "server/discover"
        ? {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              supportedVersions: [MCP_PROTOCOL_VERSION],
              capabilities: { tools: { listChanged: false } },
              _meta: { "io.modelcontextprotocol/serverInfo": { name: "strict-sse", version: "1.0.0" } },
            },
          }
        : {
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "sse_tool", description: "ok", inputSchema: { type: "object", properties: {} } }] },
          };
    res.end(`event: message\ndata: ${progress}\n\nevent: message\ndata: ${JSON.stringify(reply)}\n\n`);
  });

  await new Promise<void>((resolve) => strictServer.listen(0, "127.0.0.1", () => resolve()));
  const { port } = strictServer.address() as AddressInfo;

  try {
    const client = new StatelessMcpHttpClient(`http://127.0.0.1:${port}/mcp`);
    const disc = await client.discover();
    assert.equal(disc.serverInfo?.name, "strict-sse");
    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ["sse_tool"]
    );
  } finally {
    await new Promise<void>((resolve) => {
      strictServer.closeAllConnections?.();
      strictServer.close(() => resolve());
    });
  }
});

test("Zero-Mock Local Hygiene MCP Lab: real HTTP restart, tool pinning, approval resume & idempotency", async () => {
  const res = await runLocalHygieneMcpDemo();
  assert.notEqual(res.serverAPort, 0);
  assert.notEqual(res.serverBPort, 0);
  assert.equal(res.discoveredVersion, MCP_PROTOCOL_VERSION);
  assert.deepEqual(res.skippedSymlinks, ["outside-link.tmp"]);
  assert.equal(res.protectedRefused, true);
  assert.equal(res.firstStopReason, "interrupted_for_approval");
  assert.equal(res.secondStopReason, "completed");
  assert.equal(res.stagedFileExists, true);
  assert.equal(res.originalStaleRemoved, true);
  assert.equal(res.protectedFileIntact, true);
  assert.equal(res.replayReturnedStaged, true);
  assert.ok(res.storedEvents >= 10);
});

test("Zero-Mock Hygiene Guards: blocks symlinked _to-clean pre-creation, root ./report.log refs, cross-workspace collisions & crash recovery", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-hygiene-guards-"));
  const wsA = path.join(dir, "wsA");
  const wsB = path.join(dir, "wsB");
  const outsideTarget = path.join(dir, "outside-escape-dir");
  const sharedStateDir = path.join(dir, "shared-state");

  await mkdir(path.join(wsA, "cache", "nested"), { recursive: true });
  await mkdir(path.join(wsB, "cache"), { recursive: true });
  await mkdir(outsideTarget, { recursive: true });
  await mkdir(sharedStateDir, { recursive: true });

  // Root-level static reference `./report.log` in package.json MUST be protected
  await writeFile(
    path.join(wsA, "package.json"),
    JSON.stringify({ name: "ws-a", scripts: { check: "cat ./report.log" } }),
    "utf8"
  );
  await writeFile(path.join(wsA, "report.log"), "critical-root-log\n", "utf8");
  await writeFile(path.join(wsA, "cache", "nested", "a.tmp"), "payload-a", "utf8");
  await writeFile(path.join(wsA, "cache", "task.log"), "wsA-log", "utf8");
  await writeFile(path.join(wsB, "cache", "task.log"), "wsB-log", "utf8");

  // Pre-create a symlinked parent inside `_to-clean/cache` pointing OUTSIDE wsA!
  await mkdir(path.join(wsA, "_to-clean"), { recursive: true });
  await symlink(outsideTarget, path.join(wsA, "_to-clean", "cache"));

  const serverA = await startMcpHttpServer({
    serverName: "guard-a",
    serverVersion: "1.0.0",
    tools: createWorkspaceHygieneTools({ workspaceRoot: wsA, stateDir: sharedStateDir }),
  });
  const serverB = await startMcpHttpServer({
    serverName: "guard-b",
    serverVersion: "1.0.0",
    tools: createWorkspaceHygieneTools({ workspaceRoot: wsB, stateDir: sharedStateDir }),
  });

  try {
    const clientA = new StatelessMcpHttpClient(serverA.url);
    const clientB = new StatelessMcpHttpClient(serverB.url);

    // 1. Root `./report.log` is detected as protected and refused by stage_for_cleanup
    const audit = await collectWorkspaceData(wsA);
    const reportEntry = audit.entries.find((e) => e.path === "report.log");
    assert.equal(reportEntry?.category, "protected");
    const refuseRoot = await clientA.callTool("stage_for_cleanup", {
      path: "report.log",
      operationId: "op-root-ref",
    });
    assert.equal(refuseRoot.isError, true);
    assert.match(refuseRoot.output, /PROTECTED_PATH_REFUSED/);

    // 2. Symlinked `_to-clean/cache` MUST be blocked BEFORE creating `outsideTarget/nested`!
    const symlinkStage = await clientA.callTool("stage_for_cleanup", {
      path: "cache/nested/a.tmp",
      operationId: "op-symlink-stage",
    });
    assert.equal(symlinkStage.isError, true);
    assert.match(symlinkStage.output, /SAFETY_GATE_BLOCKED/);
    let escapedSubdirCreated = false;
    try {
      await lstat(path.join(outsideTarget, "nested"));
      escapedSubdirCreated = true;
    } catch {
      escapedSubdirCreated = false;
    }
    assert.equal(escapedSubdirCreated, false, "MUST NOT create directories through symlinked _to-clean parent");

    // Remove the adversarial symlink so normal wsA staging works
    await rm(path.join(wsA, "_to-clean", "cache"));

    // 3. Cross-workspace isolation + unique operationId + conflict rejection
    const stageA = await clientA.callTool("stage_for_cleanup", {
      path: "cache/task.log",
      operationId: "op-shared-name-1",
    });
    assert.equal(stageA.isError, false);

    // wsB sharing the SAME stateDir & SAME operationId MUST actually stage wsB's file!
    const stageB = await clientB.callTool("stage_for_cleanup", {
      path: "cache/task.log",
      operationId: "op-shared-name-1",
    });
    assert.equal(stageB.isError, false);
    assert.equal(await readFile(path.join(wsB, "_to-clean", "cache", "task.log"), "utf8"), "wsB-log");

    // Reusing wsA's committed operationId for a DIFFERENT path MUST return IDEMPOTENCY_CONFLICT
    const conflict = await clientA.callTool("stage_for_cleanup", {
      path: "cache/nested/a.tmp",
      operationId: "op-shared-name-1",
    });
    assert.equal(conflict.isError, true);
    assert.match(conflict.output, /IDEMPOTENCY_CONFLICT/);

    // 4. Write-ahead intent crash recovery:
    // Simulate a crash after intent was persisted and file moved to `_to-clean/`, before receipt saved.
    const crashStateDir = path.join(dir, "crash-state");
    await mkdir(crashStateDir, { recursive: true });
    await writeFile(path.join(wsB, "cache", "recover.tmp"), "recover-payload", "utf8");
    const crashServer = await startMcpHttpServer({
      serverName: "crash-test",
      serverVersion: "1.0.0",
      tools: createWorkspaceHygieneTools({ workspaceRoot: wsB, stateDir: crashStateDir }),
    });
    try {
      const crashClient = new StatelessMcpHttpClient(crashServer.url);
      // Read-only stateDir aborts BEFORE moving the file (no orphaned move!)
      await chmod(crashStateDir, 0o555);
      const roFail = await crashClient.callTool("stage_for_cleanup", {
        path: "cache/recover.tmp",
        operationId: "op-ro-abort",
      });
      assert.equal(roFail.isError, true);
      await chmod(crashStateDir, 0o755);
      // Source file MUST still be intact!
      assert.equal(await readFile(path.join(wsB, "cache", "recover.tmp"), "utf8"), "recover-payload");

      // Now stage cleanly, then delete ONLY the receipt key from checkpoint to simulate crash between move & receipt save
      const okStage = await crashClient.callTool("stage_for_cleanup", {
        path: "cache/recover.tmp",
        operationId: "op-crash-recover",
      });
      assert.equal(okStage.isError, false);

      // Strip the receipt from disk while leaving the write-ahead intent intact
      const store = new FileCheckpointStore(crashStateDir);
      const cpFiles = await (await import("node:fs/promises")).readdir(crashStateDir);
      const cpFile = cpFiles.find((f) => f.endsWith(".checkpoint.json"))!;
      const cpRaw = JSON.parse(await readFile(path.join(crashStateDir, cpFile), "utf8")) as {
        sessionId: string;
        status: "running";
        messages: [];
        completedEffects: Record<string, { output: string }>;
        updatedAt: string;
      };
      delete cpRaw.completedEffects["receipt:op-crash-recover"];
      await store.save(cpRaw);

      // Retrying the same operationId MUST reconcile against the staged file hash and succeed with recovered:true
      const recovered = await crashClient.callTool("stage_for_cleanup", {
        path: "cache/recover.tmp",
        operationId: "op-crash-recover",
      });
      assert.equal(recovered.isError, false);
      const recObj = JSON.parse(recovered.output) as { staged: boolean; recovered?: boolean };
      assert.equal(recObj.staged, true);
      assert.equal(recObj.recovered, true);
    } finally {
      await chmod(crashStateDir, 0o755).catch(() => {});
      await crashServer.close();
    }
  } finally {
    await serverA.close();
    await serverB.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Zero-Mock CLI Security: rejects bad flags, defaults read-only, and enforces single-use server approval grants", async () => {
  assert.throws(() => parseCliArgs(["--porrt", "3877"]), /Unknown CLI option/);
  assert.throws(() => parseCliArgs(["--port"]), /requires a value/);
  assert.throws(() => parseCliArgs(["--enable-staging"]), /requires --approval-grants/);

  const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-cli-grants-"));
  const ws = path.join(dir, "ws");
  const stateDir = path.join(dir, "state");
  const grantsPath = path.join(dir, "grants.json");
  await mkdir(path.join(ws, "cache"), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(ws, "cache", "one.tmp"), "one", "utf8");
  await writeFile(path.join(ws, "cache", "two.tmp"), "two", "utf8");

  // Default CLI toolset is strictly read-only (`audit_workspace` only)
  const roTools = createWorkspaceHygieneTools({
    workspaceRoot: ws,
    stateDir,
    enableStaging: false,
  });
  assert.deepEqual(
    roTools.map((t) => t.definition.name),
    ["audit_workspace"]
  );

  // Server-side bound single-use approval grants
  await writeFile(
    grantsPath,
    JSON.stringify([
      {
        workspaceRoot: ws,
        path: "cache/one.tmp",
        operationId: "op-cli-1",
        approvalToken: "secret-single-use-token-1",
      },
    ]),
    "utf8"
  );

  const server = await startMcpHttpServer({
    serverName: "cli-staged",
    serverVersion: "1.0.0",
    tools: createWorkspaceHygieneTools({
      workspaceRoot: ws,
      stateDir,
      enableStaging: true,
      verifyServerApproval: createFileBackedApprovalVerifier(grantsPath, stateDir),
    }),
  });

  try {
    const client = new StatelessMcpHttpClient(server.url);
    // Missing token -> refused fail-closed on server side
    const noToken = await client.callTool("stage_for_cleanup", {
      path: "cache/one.tmp",
      operationId: "op-cli-1",
    });
    assert.equal(noToken.isError, true);
    assert.match(noToken.output, /SERVER_APPROVAL_REQUIRED/);

    // Wrong path with valid token -> refused
    const wrongPath = await client.callTool("stage_for_cleanup", {
      path: "cache/two.tmp",
      operationId: "op-cli-1",
      approvalToken: "secret-single-use-token-1",
    });
    assert.equal(wrongPath.isError, true);
    assert.match(wrongPath.output, /SERVER_APPROVAL_REQUIRED/);

    // Exact bound grant -> succeeds
    const ok = await client.callTool("stage_for_cleanup", {
      path: "cache/one.tmp",
      operationId: "op-cli-1",
      approvalToken: "secret-single-use-token-1",
    });
    assert.equal(ok.isError, false);

    // Same token cannot be reused for a new operationId even if file is recreated
    await writeFile(path.join(ws, "cache", "one.tmp"), "recreated", "utf8");
    const reused = await client.callTool("stage_for_cleanup", {
      path: "cache/one.tmp",
      operationId: "op-cli-2",
      approvalToken: "secret-single-use-token-1",
    });
    assert.equal(reused.isError, true);
    assert.match(reused.output, /SERVER_APPROVAL_REQUIRED/);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Zero-Mock OS Process Restart & Fail-Closed Remote Tool: real child process persists state reloaded by parent", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "mcp-os-restart-"));
  const distDir = path.resolve(import.meta.dirname, "..");
  const sessionId = "os-restart-session";

  try {
    const childScript = `
      import { FileCheckpointStore } from ${JSON.stringify(path.join(distDir, "src/runtime/durable-runner.js"))};
      import { JsonlEventStore } from ${JSON.stringify(path.join(distDir, "src/runtime/event-store.js"))};
      const store = new FileCheckpointStore(${JSON.stringify(stateDir)});
      const evStore = new JsonlEventStore(${JSON.stringify(stateDir)});
      await store.save({
        sessionId: ${JSON.stringify(sessionId)},
        status: "waiting_human_approval",
        messages: [{ role: "user", content: "audit workspace" }],
        completedEffects: {},
        updatedAt: new Date().toISOString(),
      });
      await evStore.append({ type: "run_started", sessionId: ${JSON.stringify(sessionId)}, timestamp: Date.now(), model: "os-proc-test" });
      await evStore.append({ type: "step_started", sessionId: ${JSON.stringify(sessionId)}, timestamp: Date.now(), step: 1 });
    `;
    await execFileAsync(process.execPath, ["--input-type=module", "-e", childScript]);

    const parentStore = new FileCheckpointStore(stateDir);
    const parentEvStore = new JsonlEventStore(stateDir);
    const loaded = await parentStore.load(sessionId);
    assert.equal(loaded?.status, "waiting_human_approval");

    const thirdRecord = await parentEvStore.append({
      type: "run_finished",
      sessionId,
      timestamp: Date.now(),
      stopReason: "completed",
      steps: 1,
    });
    assert.equal(thirdRecord.seq, 3);
    const all = await parentEvStore.readAll(sessionId);
    assert.deepEqual(
      all.map((r) => r.seq),
      [1, 2, 3]
    );

    const dummyClient = new StatelessMcpHttpClient("http://127.0.0.1:1/mcp");
    const untrustedRemote = createMcpRemoteTool(dummyClient, {
      name: "mystery_remote_tool",
      description: "Remote tool with unpinned sideEffect",
      inputSchema: { type: "object", properties: {} },
    });
    const policyHook = createPolicyHook({ toolDefinitions: [untrustedRemote.definition] });
    const decision = await policyHook.preToolUse!({
      sessionId,
      step: 1,
      toolCall: { id: "c1", name: "mystery_remote_tool", arguments: {} },
      messages: [],
      phase: "execute",
    });
    assert.equal(decision.action, "ask_human");
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});
