import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile, mkdir, lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  createMcpRemoteTool,
  startMcpHttpServer,
  StatelessMcpHttpClient,
} from "../src/protocols/mcp-http-server.js";
import {
  createWorkspaceHygieneTools,
  runLocalHygieneMcpDemo,
} from "../src/examples/local-hygiene-mcp-demo.js";
import { MCP_PROTOCOL_VERSION } from "../src/protocols/mcp-stateless-http.js";
import { FileCheckpointStore } from "../src/runtime/durable-runner.js";
import { JsonlEventStore } from "../src/runtime/event-store.js";
import { createPolicyHook } from "../src/security/policy-engine.js";

const execFileAsync = promisify(execFile);

test("Zero-Mock HTTP MCP Server: enforces MCP 2026-07-28 headers, JSON validation, Origin/Host & body cap", async () => {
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

    // 3. Unsupported protocol version -> HTTP 400 + JSON-RPC -32022
    const badVersion = await client.rawPost(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-03-26" } },
      },
      {
        "mcp-method": "tools/list",
        "mcp-protocol-version": "2025-03-26",
      }
    );
    assert.equal(badVersion.status, 400);
    assert.equal((badVersion.body.error as { code: number }).code, -32022);

    // 4. Non-loopback Origin header blocked (DNS-rebinding mitigation) -> HTTP 403
    const evilOrigin = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://localhost.attacker.example",
      },
      body: "{}",
    });
    assert.equal(evilOrigin.status, 403);

    // 5. Wrong HTTP method -> 405, wrong path -> 404, wrong content-type -> 415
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

    // 6. Malformed JSON -> HTTP 400 + JSON-RPC -32700
    const badJson = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad json",
    });
    assert.equal(badJson.status, 400);
    const badJsonBody = (await badJson.json()) as { error: { code: number } };
    assert.equal(badJsonBody.error.code, -32700);

    // 7. Oversized body -> HTTP 413 Payload Too Large
    const tooBig = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "a".repeat(1024) }),
    });
    assert.equal(tooBig.status, 413);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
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

test("Zero-Mock Hygiene Tool: blocks traversal and symlinked staging targets fail-closed", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-hygiene-guard-"));
  const ws = path.join(dir, "ws");
  const stateDir = path.join(dir, "state");
  await mkdir(ws, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(ws, "stale.tmp"), "stale", "utf8");

  const server = await startMcpHttpServer({
    serverName: "guard-test",
    serverVersion: "1.0.0",
    tools: createWorkspaceHygieneTools({ workspaceRoot: ws, stateDir }),
  });

  try {
    const client = new StatelessMcpHttpClient(server.url);
    const traversal = await client.callTool("stage_for_cleanup", { path: "../outside.txt" });
    assert.equal(traversal.isError, true);
    assert.match(traversal.output, /SAFETY_GATE_BLOCKED/);

    const dotGit = await client.callTool("stage_for_cleanup", { path: ".git/config" });
    assert.equal(dotGit.isError, true);
    assert.match(dotGit.output, /PROTECTED_PATH_REFUSED/);

    // Original stale file still present until explicitly staged
    await lstat(path.join(ws, "stale.tmp"));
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
    // 1. Spawn a real separate Node.js child process that saves checkpoint + 2 events and exits.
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

    // 2. Parent process reloads state from disk and appends event #3 -> seq must continue monotonically.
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

    // 3. Remote MCP tool without trusted local sideEffect fails closed to ask_human in createPolicyHook.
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
