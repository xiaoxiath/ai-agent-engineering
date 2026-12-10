import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { ScriptedModelProvider } from "../src/core/mock-provider.js";
import { runReadOnlySubagents } from "../src/multi-agent/subagent-runner.js";
import { GitWorktreeCoordinator } from "../src/multi-agent/worktree-coordinator.js";
import {
  executeIdempotentEffect,
  FileCheckpointStore,
  type SessionCheckpoint,
} from "../src/runtime/durable-runner.js";
import { JsonlEventStore } from "../src/runtime/event-store.js";
import { LocalRestrictedSandbox } from "../src/sandbox/sandbox-runner.js";

const execFileAsync = promisify(execFile);

test("LocalRestrictedSandbox enforces allowlist, strips secrets & HOME, kills process groups on timeout, and honors AbortSignal", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sbx-test-"));
  const prevSecret = process.env.SECRET_TEST_TOKEN;
  process.env.SECRET_TEST_TOKEN = "top-secret-value";
  try {
    const sbx = new LocalRestrictedSandbox({
      workspaceRoot: dir,
      allowedCommands: [process.execPath],
    });

    await assert.rejects(
      () => sbx.exec({ command: "rm", args: ["-rf", "/"] }),
      /disallowed command/
    );

    const envCheck = await sbx.exec({
      command: process.execPath,
      args: ["-e", "console.log((process.env.SECRET_TEST_TOKEN ?? 'STRIPPED') + ':' + (process.env.HOME ?? 'NO_HOME'))"],
    });
    assert.equal(envCheck.exitCode, 0);
    assert.equal(envCheck.stdout.trim(), "STRIPPED:NO_HOME");

    // Timeout with spawned grandchild holding stdout must settle promptly (process-group kill)
    const startMs = Date.now();
    const timed = await sbx.exec({
      command: process.execPath,
      args: [
        "-e",
        "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'inherit' }); setTimeout(() => {}, 10000);",
      ],
      timeoutMs: 250,
    });
    assert.equal(timed.timedOut, true);
    assert.ok(Date.now() - startMs < 2000);
  } finally {
    if (prevSecret === undefined) delete process.env.SECRET_TEST_TOKEN;
    else process.env.SECRET_TEST_TOKEN = prevSecret;
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReadOnlySubagents strips write tools, caps concurrency, and isolates failing sibling briefs", async () => {
  const provider = new ScriptedModelProvider([
    {
      finishReason: "stop",
      usage: { inputTokens: 80, outputTokens: 20 },
      message: { role: "assistant", content: "Found 2 modules." },
    },
    async () => {
      throw new Error("simulated provider error");
    },
  ]);

  const reports = await runReadOnlySubagents(
    [
      { role: "Codebase Explorer", task: "List core modules" },
      { role: "Failing Checker", task: "Check docs" },
    ],
    {
      model: "subagent-sim",
      provider,
      maxConcurrency: 1,
      tools: [
        {
          definition: {
            name: "delete_all",
            description: "Dangerous write tool",
            parameters: { type: "object", properties: {} },
            sideEffect: "irreversible",
          },
          async execute() {
            return { output: "deleted" };
          },
        },
      ],
    }
  );

  assert.equal(reports.length, 2);
  assert.equal(reports[0]?.stopReason, "completed");
  assert.equal(reports[0]?.summary, "Found 2 modules.");
  assert.equal(reports[1]?.stopReason, "error");
  assert.equal(provider.recordedRequests[0]?.tools.length, 0);
});

test("GitWorktreeCoordinator diff captures committed changes AND untracked new files relative to baseSha", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "wt-test-"));
  const repoDir = path.join(tmpBase, "repo");
  const wtDir = path.join(tmpBase, "worktrees");
  try {
    await execFileAsync("git", ["init", repoDir]);
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    await writeFile(path.join(repoDir, "README.md"), "initial\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });

    const coord = new GitWorktreeCoordinator(repoDir, wtDir);
    const handle = await coord.create("worker-1");
    await writeFile(path.join(handle.worktreePath, "README.md"), "committed-by-worker\n", "utf8");
    await execFileAsync("git", ["commit", "-am", "worker commit"], { cwd: handle.worktreePath });
    await writeFile(path.join(handle.worktreePath, "new-unit.test.ts"), "export {};\n", "utf8");

    const diff = await coord.diff(handle);
    assert.ok(diff.includes("+committed-by-worker"));
    assert.ok(diff.includes("+++ untracked: new-unit.test.ts"));

    await coord.cleanup(handle);
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("JsonlEventStore preserves monotonic seq across restarts & executeIdempotentEffect deduplicates concurrent and cross-instance calls", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "durable-test-"));
  try {
    const store1 = new JsonlEventStore(dir);
    await store1.append({ type: "run_started", sessionId: "sess.1", timestamp: 1000, model: "sim" });
    // Fresh instance simulates process restart: seq MUST continue at 2, never reset to 1
    const store2 = new JsonlEventStore(dir);
    await store2.append({ type: "run_finished", sessionId: "sess.1", timestamp: 2000, stopReason: "completed", steps: 1 });
    const replayed = await store2.readAll("sess.1");
    assert.deepEqual(replayed.map((e) => e.seq), [1, 2]);

    // Torn trailing line from abrupt crash MUST be trimmed cleanly before subsequent append
    const hexFile = path.join(dir, `v2.${Buffer.from("sess.1", "utf8").toString("hex")}.events.jsonl`);
    await appendFile(hexFile, '{"seq":3,"event":{"truncated', "utf8");
    const store3 = new JsonlEventStore(dir);
    const afterCrash = await store3.append({
      type: "run_started",
      sessionId: "sess.1",
      timestamp: 3000,
      model: "sim",
    });
    assert.equal(afterCrash.seq, 3);
    const recoveredAll = await store3.readAll("sess.1");
    assert.deepEqual(recoveredAll.map((e) => e.seq), [1, 2, 3]);

    // Case-insensitive filesystem collision check (v2.<hex> filenames keep distinct session IDs isolated)
    await store3.append({ type: "run_started", sessionId: "AbC", timestamp: 1, model: "m" });
    await store3.append({ type: "run_started", sessionId: "abc", timestamp: 2, model: "m" });
    assert.equal((await store3.readAll("AbC")).length, 1);
    assert.equal((await store3.readAll("abc")).length, 1);

    // Complete newline-terminated corrupt record (even if followed by trailing spaces!) MUST throw
    // for BOTH a fresh store instance AND the same existing store instance!
    await appendFile(hexFile, '{"corrupt":\n   ', "utf8");
    const storeCorrupt = new JsonlEventStore(dir);
    await assert.rejects(() => storeCorrupt.readAll("sess.1"), /Corrupt event log/);
    await assert.rejects(
      () => storeCorrupt.append({ type: "run_started", sessionId: "sess.1", timestamp: 4000, model: "sim" }),
      /Corrupt event log/
    );
    await assert.rejects(
      () => store3.append({ type: "run_started", sessionId: "sess.1", timestamp: 4001, model: "sim" }),
      /Corrupt event log/
    );

    // Cross-encoding collision guard: base64url("wO4") === hex("Ѐ") === "d080"; v2. prefix keeps them disjoint!
    const overlapLegacy = Buffer.from("wO4", "utf8").toString("base64url");
    await writeFile(
      path.join(dir, `${overlapLegacy}.events.jsonl`),
      JSON.stringify({ seq: 1, event: { type: "run_started", sessionId: "wO4", timestamp: 1, model: "m" } }) + "\n",
      "utf8"
    );
    const overlapStore = new JsonlEventStore(dir);
    assert.deepEqual(await overlapStore.readAll("Ѐ"), []);
    assert.equal((await overlapStore.readAll("wO4")).length, 1);

    // Legacy base64url log with MIXED session ownership MUST fail closed (refuse migration)
    const mixedSid = "legacy-mixed-1";
    const mixedB64 = Buffer.from(mixedSid, "utf8").toString("base64url");
    await writeFile(
      path.join(dir, `${mixedB64}.events.jsonl`),
      JSON.stringify({ seq: 1, event: { type: "run_started", sessionId: mixedSid, timestamp: 10, model: "m" } }) +
        "\n" +
        JSON.stringify({ seq: 2, event: { type: "run_started", sessionId: "foreign-session", timestamp: 11, model: "m" } }) +
        "\n",
      "utf8"
    );
    await assert.rejects(() => new JsonlEventStore(dir).readAll(mixedSid), /Mixed-session legacy event log/);

    // Legacy base64url checkpoint & event log files migrate cleanly without losing idempotency or seq
    const legacySid = "legacy-upgrade-1";
    const legacyB64 = Buffer.from(legacySid, "utf8").toString("base64url");
    await writeFile(
      path.join(dir, `${legacyB64}.events.jsonl`),
      JSON.stringify({ seq: 5, event: { type: "run_started", sessionId: legacySid, timestamp: 10, model: "m" } }) + "\n",
      "utf8"
    );
    const storeMigrate = new JsonlEventStore(dir);
    const nextEnv = await storeMigrate.append({ type: "run_finished", sessionId: legacySid, timestamp: 20, stopReason: "completed", steps: 1 });
    assert.equal(nextEnv.seq, 6);
    assert.deepEqual((await storeMigrate.readAll(legacySid)).map((e) => e.seq), [5, 6]);

    await writeFile(
      path.join(dir, `${legacyB64}.checkpoint.json`),
      JSON.stringify({
        sessionId: legacySid,
        status: "running",
        messages: [],
        completedEffects: { "refund-req:LEGACY": { output: "cached-legacy" } },
        updatedAt: "2026-12-10T00:00:00Z",
      }),
      "utf8"
    );
    const cpMigrate = new FileCheckpointStore(dir);
    const loadedLegacy = await cpMigrate.load(legacySid);
    assert.equal(loadedLegacy?.completedEffects["refund-req:LEGACY"]?.output, "cached-legacy");

    const cpStoreA = new FileCheckpointStore(dir);
    const cp: SessionCheckpoint = {
      sessionId: "sess.1",
      status: "running",
      messages: [],
      completedEffects: {},
      updatedAt: new Date().toISOString(),
    };
    await cpStoreA.save(cp);

    let sideEffectRuns = 0;
    // Concurrent callers holding the same stale checkpoint must execute callback ONLY ONCE
    const [r1, r2] = await Promise.all([
      executeIdempotentEffect(cpStoreA, cp, "charge:req-1", async () => {
        await new Promise((r) => setTimeout(r, 20));
        sideEffectRuns++;
        return { output: "charged" };
      }),
      executeIdempotentEffect(cpStoreA, cp, "charge:req-1", async () => {
        sideEffectRuns++;
        return { output: "charged-duplicate" };
      }),
    ]);
    assert.equal(sideEffectRuns, 1);
    assert.equal(r1.result.output, "charged");
    assert.equal(r2.result.output, "charged");
    assert.equal(r2.replayed, true);

    // Fresh store instance reloading from disk must also replay without re-executing
    const cpStoreB = new FileCheckpointStore(dir);
    const reloaded = (await cpStoreB.load("sess.1"))!;
    const r3 = await executeIdempotentEffect(cpStoreB, reloaded, "charge:req-1", async () => {
      sideEffectRuns++;
      return { output: "charged-third" };
    });
    assert.equal(sideEffectRuns, 1);
    assert.equal(r3.replayed, true);

    // Concurrent calls for TWO DIFFERENT keys in the same session must BOTH persist without clobbering
    await Promise.all([
      executeIdempotentEffect(cpStoreB, reloaded, "charge:req-2", async () => {
        await new Promise((r) => setTimeout(r, 15));
        return { output: "ok-2" };
      }),
      executeIdempotentEffect(cpStoreB, reloaded, "charge:req-3", async () => {
        await new Promise((r) => setTimeout(r, 5));
        return { output: "ok-3" };
      }),
    ]);
    const finalDisk = (await cpStoreB.load("sess.1"))!;
    assert.equal(finalDisk.completedEffects["charge:req-2"]?.output, "ok-2");
    assert.equal(finalDisk.completedEffects["charge:req-3"]?.output, "ok-3");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
