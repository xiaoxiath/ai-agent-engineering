import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { link, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { RegisteredTool } from "../src/core/types.js";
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
  withDurableFileLock,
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

test("Zero-Mock HTTP MCP Server: enforces MCP 2026-07-28 headers, resultType, x-mcp-header, Host/Origin, and clean 413 close", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-http-sec-"));
  const stateDir = path.join(dir, "state");
  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(dir, "sample.tmp"), "temp-bytes", "utf8");

  const regionTool: RegisteredTool = {
    definition: {
      name: "regional_ping",
      description: "Tool declaring x-mcp-header parameter mirroring",
      parameters: {
        type: "object",
        properties: {
          region: {
            type: "string",
            description: "Target region",
            ...({ "x-mcp-header": "Region" } as Record<string, unknown>),
          },
          filter: {
            type: "object",
            description: "Optional nested filter",
            ...({
              properties: {
                tenant: {
                  type: "string",
                  description: "Nested tenant ID",
                  "x-mcp-header": "Tenant",
                },
              },
            } as Record<string, unknown>),
          },
        },
        required: ["region"],
      },
      sideEffect: "read_only",
    },
    async execute(args) {
      const tenant = (args.filter as { tenant?: string } | undefined)?.tenant;
      return { output: `region=${String(args.region)}${tenant ? `,tenant=${tenant}` : ""}` };
    },
  };

  const server = await startMcpHttpServer({
    serverName: "test-hygiene",
    serverVersion: "1.0.0",
    maxBodyBytes: 512,
    tools: [...createWorkspaceHygieneTools({ workspaceRoot: dir, stateDir }), regionTool],
  });

  try {
    const client = new StatelessMcpHttpClient(server.url);

    // 1. Valid server/discover and tools/list over real loopback HTTP + wire `resultType: "complete"`
    const disc = await client.discover();
    assert.deepEqual(disc.supportedVersions, [MCP_PROTOCOL_VERSION]);
    assert.equal(disc.serverInfo?.name, "test-hygiene");

    const rawList = await client.rawPost(
      {
        jsonrpc: "2.0",
        id: 101,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      {
        "mcp-method": "tools/list",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      }
    );
    assert.equal(rawList.status, 200);
    const rawListResult = rawList.body.result as {
      resultType?: string;
      ttlMs?: number;
      cacheScope?: string;
    };
    assert.equal(rawListResult.resultType, "complete");
    assert.equal(rawListResult.ttlMs, 0);
    assert.equal(rawListResult.cacheScope, "private");

    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ["audit_workspace", "regional_ping", "stage_for_cleanup"]
    );

    // 1b. `x-mcp-header` -> `Mcp-Param-*` auto-mirroring (ASCII, Base64 UTF-8 Chinese, AND nested object paths)
    const regionalOk = await client.callTool("regional_ping", { region: "us-west1" });
    assert.equal(regionalOk.isError, false);
    assert.equal(regionalOk.output, "region=us-west1");

    const regionalUtf8NestedOk = await client.callTool("regional_ping", {
      region: "\uFEFF中文",
      filter: { tenant: "华东租户" },
    });
    assert.equal(regionalUtf8NestedOk.isError, false);
    assert.equal(regionalUtf8NestedOk.output, "region=\uFEFF中文,tenant=华东租户");

    const missingParamHdr = await client.rawPost(
      {
        jsonrpc: "2.0",
        id: 102,
        method: "tools/call",
        params: {
          name: "regional_ping",
          arguments: { region: "us-west1" },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      {
        "mcp-method": "tools/call",
        "mcp-name": "regional_ping",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      }
    );
    assert.equal(missingParamHdr.status, 400);
    assert.equal((missingParamHdr.body.error as { code: number }).code, -32020);

    const extraParamHdr = await client.rawPost(
      {
        jsonrpc: "2.0",
        id: 103,
        method: "tools/call",
        params: {
          name: "regional_ping",
          arguments: { region: "us-west1" },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      {
        "mcp-method": "tools/call",
        "mcp-name": "regional_ping",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
        "mcp-param-region": "us-west1",
        "mcp-param-spoof": "evil",
      }
    );
    assert.equal(extraParamHdr.status, 400);
    assert.equal((extraParamHdr.body.error as { code: number }).code, -32020);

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
      assert.equal(followUp.length, 3);
    }
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Zero-Mock HTTP MCP Client: sends Accept + clientCapabilities and parses LF/CRLF/standalone-CR SSE responses", async () => {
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
    if (body.method === "server/discover") {
      // Deliberately emit standalone CR (`\r`) SSE line endings per WHATWG SSE spec
      const reply = {
        jsonrpc: "2.0",
        id: body.id,
        result: {
          supportedVersions: [MCP_PROTOCOL_VERSION],
          capabilities: { tools: { listChanged: false } },
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "strict-sse", version: "1.0.0" } },
        },
      };
      res.end(`event: message\rdata: ${progress}\r\revent: message\rdata: ${JSON.stringify(reply)}\r\r`);
      return;
    }

    const reply = {
      jsonrpc: "2.0",
      id: body.id,
      result: {
        resultType: "complete",
        tools: [{ name: "sse_tool", description: "ok", inputSchema: { type: "object", properties: {} } }],
      },
    };
    res.end(`event: message\r\ndata: ${progress}\r\n\r\nevent: message\r\ndata: ${JSON.stringify(reply)}\r\n\r\n`);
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

test("Zero-Mock Hygiene Guards: symlinked _to-clean, root+space static refs, cross-instance lock, link/unlink & intent-mismatch recovery", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mcp-hygiene-guards-"));
  const wsA = path.join(dir, "wsA");
  const wsB = path.join(dir, "wsB");
  const outsideTarget = path.join(dir, "outside-escape-dir");
  const sharedStateDir = path.join(dir, "shared-state");

  await mkdir(path.join(wsA, "cache", "nested"), { recursive: true });
  await mkdir(path.join(wsA, "scripts"), { recursive: true });
  await mkdir(path.join(wsB, "cache"), { recursive: true });
  await mkdir(outsideTarget, { recursive: true });
  await mkdir(sharedStateDir, { recursive: true });

  // Script in `scripts/start.sh` references `./report.log`, `"./my report.log"`, AND `"./yesterday's report.log"`.
  // Even when `scripts/report.log` ALSO exists, BOTH `scripts/report.log` AND root `report.log` MUST be protected!
  await writeFile(
    path.join(wsA, "scripts", "start.sh"),
    'cat ./report.log\ncat "./my report.log"\ncat "./yesterday\'s report.log"\n',
    "utf8"
  );
  await writeFile(path.join(wsA, "scripts", "report.log"), "script-dir-log\n", "utf8");
  await writeFile(path.join(wsA, "report.log"), "critical-root-log\n", "utf8");
  await writeFile(path.join(wsA, "my report.log"), "space-named-log\n", "utf8");
  await writeFile(path.join(wsA, "yesterday's report.log"), "apostrophe-log\n", "utf8");
  await writeFile(path.join(wsA, "cache", "nested", "a.tmp"), "payload-a", "utf8");
  await writeFile(path.join(wsA, "cache", "task.log"), "wsA-log", "utf8");
  await writeFile(path.join(wsB, "cache", "task.log"), "wsB-log", "utf8");
  await writeFile(path.join(wsB, "cache", "conc1.tmp"), "conc-1", "utf8");
  await writeFile(path.join(wsB, "cache", "conc2.tmp"), "conc-2", "utf8");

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
  // Second independent tool instance pointing at the SAME `(wsB, sharedStateDir)`
  const serverB2 = await startMcpHttpServer({
    serverName: "guard-b2",
    serverVersion: "1.0.0",
    tools: createWorkspaceHygieneTools({ workspaceRoot: wsB, stateDir: sharedStateDir }),
  });

  try {
    const clientA = new StatelessMcpHttpClient(serverA.url);
    const clientB = new StatelessMcpHttpClient(serverB.url);
    const clientB2 = new StatelessMcpHttpClient(serverB2.url);

    // 1. Root `report.log`, `scripts/report.log`, space-named & apostrophe-named quoted paths MUST all be protected
    const audit = await collectWorkspaceData(wsA);
    assert.equal(audit.entries.find((e) => e.path === "report.log")?.category, "protected");
    assert.equal(audit.entries.find((e) => e.path === "scripts/report.log")?.category, "protected");
    assert.equal(audit.entries.find((e) => e.path === "my report.log")?.category, "protected");
    assert.equal(audit.entries.find((e) => e.path === "yesterday's report.log")?.category, "protected");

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
    await rm(path.join(wsA, "_to-clean", "cache"));

    // 3. Cross-workspace isolation + unique operationId + conflict rejection
    const stageA = await clientA.callTool("stage_for_cleanup", {
      path: "cache/task.log",
      operationId: "op-shared-name-1",
    });
    assert.equal(stageA.isError, false);

    const stageB = await clientB.callTool("stage_for_cleanup", {
      path: "cache/task.log",
      operationId: "op-shared-name-1",
    });
    assert.equal(stageB.isError, false);
    assert.equal(await readFile(path.join(wsB, "_to-clean", "cache", "task.log"), "utf8"), "wsB-log");

    const conflict = await clientA.callTool("stage_for_cleanup", {
      path: "cache/nested/a.tmp",
      operationId: "op-shared-name-1",
    });
    assert.equal(conflict.isError, true);
    assert.match(conflict.output, /IDEMPOTENCY_CONFLICT/);

    // 4. Cross-instance concurrent staging against the SAME `(wsB, sharedStateDir)` preserves BOTH receipts!
    const [conc1, conc2] = await Promise.all([
      clientB.callTool("stage_for_cleanup", { path: "cache/conc1.tmp", operationId: "op-conc-1" }),
      clientB2.callTool("stage_for_cleanup", { path: "cache/conc2.tmp", operationId: "op-conc-2" }),
    ]);
    assert.equal(conc1.isError, false);
    assert.equal(conc2.isError, false);
    const replay1 = await clientB2.callTool("stage_for_cleanup", { path: "cache/conc1.tmp", operationId: "op-conc-1" });
    const replay2 = await clientB.callTool("stage_for_cleanup", { path: "cache/conc2.tmp", operationId: "op-conc-2" });
    assert.equal(replay1.isError, false);
    assert.equal(replay2.isError, false);

    // 5. Root-safe non-writable stateDir check (regular file path -> ENOTDIR even if CI runs as root)
    const badStateFile = path.join(dir, "not-a-dir");
    await writeFile(badStateFile, "file", "utf8");
    await writeFile(path.join(wsB, "cache", "enotdir.tmp"), "stay-put", "utf8");
    const badStateSrv = await startMcpHttpServer({
      serverName: "bad-state",
      serverVersion: "1.0.0",
      tools: createWorkspaceHygieneTools({ workspaceRoot: wsB, stateDir: badStateFile }),
    });
    try {
      const badClient = new StatelessMcpHttpClient(badStateSrv.url);
      const failRes = await badClient.callTool("stage_for_cleanup", {
        path: "cache/enotdir.tmp",
        operationId: "op-enotdir",
      });
      assert.equal(failRes.isError, true);
      assert.equal(await readFile(path.join(wsB, "cache", "enotdir.tmp"), "utf8"), "stay-put");
    } finally {
      await badStateSrv.close();
    }

    // 6. Crash recovery windows: (a) between link() and unlink(), (b) intent saved then source replaced
    const crashStateDir = path.join(dir, "crash-state");
    await mkdir(crashStateDir, { recursive: true });
    await writeFile(path.join(wsB, "cache", "halfmove.tmp"), "halfmove-bytes", "utf8");
    await writeFile(path.join(wsB, "cache", "mutated.tmp"), "original-bytes", "utf8");

    const crashServer = await startMcpHttpServer({
      serverName: "crash-test",
      serverVersion: "1.0.0",
      tools: createWorkspaceHygieneTools({ workspaceRoot: wsB, stateDir: crashStateDir }),
    });
    try {
      const crashClient = new StatelessMcpHttpClient(crashServer.url);

      // Stage halfmove.tmp, then recreate source as hard-link to staged dest AND remove receipt -> simulates crash right between link() and unlink()
      const stagedOk = await crashClient.callTool("stage_for_cleanup", {
        path: "cache/halfmove.tmp",
        operationId: "op-halfmove",
      });
      assert.equal(stagedOk.isError, false);

      const srcHalf = path.join(wsB, "cache", "halfmove.tmp");
      const dstHalf = path.join(wsB, "_to-clean", "cache", "halfmove.tmp");
      await link(dstHalf, srcHalf);

      const store = new FileCheckpointStore(crashStateDir);
      const cpFile = (await readdir(crashStateDir)).find((f) => f.endsWith(".checkpoint.json"))!;
      const cpRaw = JSON.parse(await readFile(path.join(crashStateDir, cpFile), "utf8")) as {
        sessionId: string;
        status: "running";
        messages: [];
        completedEffects: Record<string, { output: string }>;
        updatedAt: string;
      };
      delete cpRaw.completedEffects["receipt:op-halfmove"];
      // Also inject a pending intent for `cache/mutated.tmp` (with original hash) and replace file on disk
      const origHash = (await import("node:crypto"))
        .createHash("sha256")
        .update("original-bytes")
        .digest("hex");
      cpRaw.completedEffects["intent:op-mutated"] = {
        output: JSON.stringify({
          kind: "pending_stage_intent",
          workspaceRoot: await (await import("node:fs/promises")).realpath(wsB),
          operationId: "op-mutated",
          relPosix: "cache/mutated.tmp",
          sourceSha256: origHash,
          bytes: 14,
          destRel: "_to-clean/cache/mutated.tmp",
        }),
      };
      await store.save(cpRaw);
      await writeFile(path.join(wsB, "cache", "mutated.tmp"), "REPLACED-NEW-CONTENT", "utf8");

      // (a) Retry of `op-halfmove` MUST unlink duplicate source, backfill receipt, and return recovered:true
      const recHalf = await crashClient.callTool("stage_for_cleanup", {
        path: "cache/halfmove.tmp",
        operationId: "op-halfmove",
      });
      assert.equal(recHalf.isError, false);
      assert.equal((JSON.parse(recHalf.output) as { recovered?: boolean }).recovered, true);
      let srcStillThere = false;
      try {
        await lstat(srcHalf);
        srcStillThere = true;
      } catch {
        srcStillThere = false;
      }
      assert.equal(srcStillThere, false);

      // (b) Retry of `op-mutated` MUST refuse to move replaced content (`[INTENT_SOURCE_MISMATCH]`)
      const recMutated = await crashClient.callTool("stage_for_cleanup", {
        path: "cache/mutated.tmp",
        operationId: "op-mutated",
      });
      assert.equal(recMutated.isError, true);
      assert.match(recMutated.output, /INTENT_SOURCE_MISMATCH/);
      assert.equal(
        await readFile(path.join(wsB, "cache", "mutated.tmp"), "utf8"),
        "REPLACED-NEW-CONTENT"
      );
    } finally {
      await crashServer.close();
    }
  } finally {
    await serverA.close();
    await serverB.close();
    await serverB2.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Zero-Mock CLI Security: rejects bad flags, defaults read-only, enforces single-use grants & supports post-intent crash retry", async () => {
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
  await writeFile(path.join(ws, "cache", "retry-after-intent.tmp"), "intent-retry-body", "utf8");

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

  await writeFile(
    grantsPath,
    JSON.stringify([
      {
        workspaceRoot: ws,
        path: "cache/one.tmp",
        operationId: "op-cli-1",
        approvalToken: "secret-single-use-token-1",
      },
      {
        workspaceRoot: ws,
        path: "cache/retry-after-intent.tmp",
        operationId: "op-cli-crash",
        approvalToken: "secret-crash-retry-token",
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

    // Simulate CLI crash AFTER approval consumed + intent persisted, BEFORE link():
    // Seed consumed grant + pending intent (with approvalTokenHash) while file is still in source
    const verifier = createFileBackedApprovalVerifier(grantsPath, stateDir);
    const canonicalWs = await (await import("node:fs/promises")).realpath(ws);
    const consumedOk = await verifier({
      workspaceRoot: canonicalWs,
      path: "cache/retry-after-intent.tmp",
      operationId: "op-cli-crash",
      approvalToken: "secret-crash-retry-token",
    });
    assert.equal(consumedOk, true);

    const cryptoMod = await import("node:crypto");
    const store = new FileCheckpointStore(stateDir);
    const wsSessId = `mcp-hygiene:${cryptoMod.createHash("sha256").update(canonicalWs).digest("hex").slice(0, 24)}`;
    const cp = (await store.load(wsSessId))!;
    await store.save({
      ...cp,
      completedEffects: {
        ...cp.completedEffects,
        "intent:op-cli-crash": {
          output: JSON.stringify({
            kind: "pending_stage_intent",
            workspaceRoot: canonicalWs,
            operationId: "op-cli-crash",
            relPosix: "cache/retry-after-intent.tmp",
            sourceSha256: cryptoMod.createHash("sha256").update("intent-retry-body").digest("hex"),
            bytes: 17,
            destRel: "_to-clean/cache/retry-after-intent.tmp",
            approvalTokenHash: cryptoMod
              .createHash("sha256")
              .update("secret-crash-retry-token")
              .digest("hex"),
          }),
        },
      },
      updatedAt: new Date().toISOString(),
    });

    // Retry WITHOUT token MUST fail
    const unauthRetry = await client.callTool("stage_for_cleanup", {
      path: "cache/retry-after-intent.tmp",
      operationId: "op-cli-crash",
    });
    assert.equal(unauthRetry.isError, true);
    assert.match(unauthRetry.output, /SERVER_APPROVAL_REQUIRED/);

    // Retry WITH original token MUST recover and move the file even though the grant was already consumed!
    const authRetry = await client.callTool("stage_for_cleanup", {
      path: "cache/retry-after-intent.tmp",
      operationId: "op-cli-crash",
      approvalToken: "secret-crash-retry-token",
    });
    assert.equal(authRetry.isError, false);
    assert.equal((JSON.parse(authRetry.output) as { recovered?: boolean }).recovered, true);
    assert.equal(
      await readFile(path.join(ws, "_to-clean", "cache", "retry-after-intent.tmp"), "utf8"),
      "intent-retry-body"
    );

    // Fresh non-existent stateDir (like default CLI `--state-dir`) MUST auto-create on first staging call
    const freshStateDir = path.join(dir, "brand-new-state-dir");
    await writeFile(path.join(ws, "cache", "fresh-state.tmp"), "fresh-body", "utf8");
    const freshTools = createWorkspaceHygieneTools({
      workspaceRoot: ws,
      stateDir: freshStateDir,
      enableStaging: true,
    });
    const freshStage = freshTools.find((t) => t.definition.name === "stage_for_cleanup")!;
    const freshRes = await freshStage.execute(
      { path: "cache/fresh-state.tmp", operationId: "op-fresh-state" },
      { sessionId: "s-fresh", step: 1 }
    );
    assert.equal(Boolean(freshRes.isError), false);
    assert.equal(
      await readFile(path.join(ws, "_to-clean", "cache", "fresh-state.tmp"), "utf8"),
      "fresh-body"
    );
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

    // Cross-process live-lock durability: even if a living holder's ticket mtime is >30s old,
    // a concurrent process MUST NOT steal the lock and drop receipts.
    const lockOrderFile = path.join(stateDir, "lock-order.txt");
    const readyFlag = path.join(stateDir, "child-holding-lock.flag");
    const lockName = "live-lock-durability";
    const lockHolderScript = `
      import { readdir, utimes, writeFile } from "node:fs/promises";
      import path from "node:path";
      import { withDurableFileLock } from ${JSON.stringify(path.join(distDir, "src/examples/local-hygiene-mcp-demo.js"))};
      const dir = ${JSON.stringify(stateDir)};
      await withDurableFileLock(dir, ${JSON.stringify(lockName)}, async () => {
        const entries = await readdir(dir);
        const lockDirName = entries.find((e) => e.startsWith(".lockdir-"));
        const ticketFiles = await readdir(path.join(dir, lockDirName));
        const oldTime = new Date(Date.now() - 120_000);
        for (const f of ticketFiles) {
          await utimes(path.join(dir, lockDirName, f), oldTime, oldTime);
        }
        await writeFile(${JSON.stringify(readyFlag)}, "held", "utf8");
        await new Promise((r) => setTimeout(r, 250));
        await writeFile(${JSON.stringify(lockOrderFile)}, "child-first\\n", "utf8");
      });
    `;
    const childPromise = execFileAsync(process.execPath, [
      "--input-type=module",
      "-e",
      lockHolderScript,
    ]);
    // Wait until child holds the lock and has backdated its ticket mtime by 120s
    while (true) {
      try {
        await lstat(readyFlag);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 15));
      }
    }
    // Parent tries to acquire the SAME lock while child is still alive with a 120s-old ticket
    await withDurableFileLock(stateDir, lockName, async () => {
      const prev = await readFile(lockOrderFile, "utf8");
      await writeFile(lockOrderFile, `${prev}parent-second\n`, "utf8");
    });
    await childPromise;
    assert.equal(await readFile(lockOrderFile, "utf8"), "child-first\nparent-second\n");

    // Legacy plain-PID live lock (`"<pid>\n"`) backdated 120s MUST NOT be bypassed while PID is alive
    const { createHash } = await import("node:crypto");
    const { utimes: utimesFn } = await import("node:fs/promises");
    const legacyName = "legacy-pid-live-lock";
    const legacyHash = createHash("sha256").update(legacyName).digest("hex").slice(0, 20);
    const legacyLockPath = path.join(stateDir, `.lock-${legacyHash}`);
    await writeFile(legacyLockPath, `${process.pid}\n`, "utf8");
    const oldTs = new Date(Date.now() - 120_000);
    await utimesFn(legacyLockPath, oldTs, oldTs);
    await assert.rejects(
      () => withDurableFileLock(stateDir, legacyName, async () => "stolen", 120),
      /Timed out waiting for durable state lock/
    );
    await rm(legacyLockPath, { force: true });

    // Multi-process contention right after dead-PID tickets: two OS processes MUST clean up dead
    // tickets without EVER overlapping inside the critical section (Lamport Bakery invariant).
    const raceName = "bakery-dead-reclaim-race";
    const raceHash = createHash("sha256").update(raceName).digest("hex").slice(0, 20);
    const raceLockDir = path.join(stateDir, `.lockdir-${raceHash}`);
    await mkdir(raceLockDir, { recursive: true });
    await writeFile(path.join(raceLockDir, "ticket.000000000001.0999999999.deadbeef01"), "", "utf8");
    await writeFile(path.join(raceLockDir, "choosing.0999999999.deadbeef02"), "", "utf8");
    const activeFile = path.join(stateDir, "bakery-active.txt");
    const logFile = path.join(stateDir, "bakery-log.txt");
    await writeFile(activeFile, "0", "utf8");
    await writeFile(logFile, "", "utf8");
    const makeWorkerScript = (label: string) => `
      import { readFile, writeFile } from "node:fs/promises";
      import { withDurableFileLock } from ${JSON.stringify(path.join(distDir, "src/examples/local-hygiene-mcp-demo.js"))};
      await withDurableFileLock(${JSON.stringify(stateDir)}, ${JSON.stringify(raceName)}, async () => {
        const before = await readFile(${JSON.stringify(activeFile)}, "utf8");
        if (before !== "0") throw new Error("MUTEX_VIOLATION_ENTER:" + before);
        await writeFile(${JSON.stringify(activeFile)}, "1", "utf8");
        await new Promise((r) => setTimeout(r, 120));
        const during = await readFile(${JSON.stringify(activeFile)}, "utf8");
        if (during !== "1") throw new Error("MUTEX_VIOLATION_EXIT:" + during);
        const log = await readFile(${JSON.stringify(logFile)}, "utf8");
        await writeFile(${JSON.stringify(logFile)}, log + ${JSON.stringify(label + "\n")}, "utf8");
        await writeFile(${JSON.stringify(activeFile)}, "0", "utf8");
      });
    `;
    await Promise.all([
      execFileAsync(process.execPath, ["--input-type=module", "-e", makeWorkerScript("worker-A")]),
      execFileAsync(process.execPath, ["--input-type=module", "-e", makeWorkerScript("worker-B")]),
    ]);
    const bakeryLogLines = (await readFile(logFile, "utf8")).trim().split("\n").sort();
    assert.deepEqual(bakeryLogLines, ["worker-A", "worker-B"]);
    assert.deepEqual(await readdir(raceLockDir), []);

    // Mixed-version lock visibility: while holding the Bakery lock, `.lock-<hash>` MUST exist
    // with `{ pid, token }` so legacy processes are mutually excluded, and be cleaned on exit.
    const mixedName = "mixed-version-sentinel";
    const mixedHash = createHash("sha256").update(mixedName).digest("hex").slice(0, 20);
    const mixedLegacyPath = path.join(stateDir, `.lock-${mixedHash}`);
    await withDurableFileLock(stateDir, mixedName, async () => {
      const sentinel = JSON.parse(await readFile(mixedLegacyPath, "utf8")) as {
        pid: number;
        token: string;
      };
      assert.equal(sentinel.pid, process.pid);
      assert.ok(sentinel.token.length > 0);
    });
    await assert.rejects(() => lstat(mixedLegacyPath));

    // Lock-dir init failure MUST release the in-process queue so same-key retries succeed immediately!
    const retryName = "mkdir-obstacle-retry";
    const retryHash = createHash("sha256").update(retryName).digest("hex").slice(0, 20);
    const obstaclePath = path.join(stateDir, `.lockdir-${retryHash}`);
    await writeFile(obstaclePath, "blocking-file", "utf8");
    await assert.rejects(() => withDurableFileLock(stateDir, retryName, async () => "blocked"));
    await rm(obstaclePath, { force: true });
    const recoveredVal = await withDurableFileLock(stateDir, retryName, async () => "ok-after-clear", 50);
    assert.equal(recoveredVal, "ok-after-clear");
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});
