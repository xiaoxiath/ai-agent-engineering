import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

test("LocalRestrictedSandbox enforces allowlist, strips secrets, and executes allowed binaries", async () => {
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

    const res = await sbx.exec({
      command: process.execPath,
      args: ["-e", "console.log(process.env.SECRET_TEST_TOKEN ?? 'STRIPPED')"],
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout.trim(), "STRIPPED");
  } finally {
    if (prevSecret === undefined) delete process.env.SECRET_TEST_TOKEN;
    else process.env.SECRET_TEST_TOKEN = prevSecret;
    await rm(dir, { recursive: true, force: true });
  }
});

test("runReadOnlySubagents strips write tools and isolates subagent context", async () => {
  const provider = new ScriptedModelProvider([
    {
      finishReason: "stop",
      usage: { inputTokens: 80, outputTokens: 20 },
      message: { role: "assistant", content: "Found 2 modules." },
    },
  ]);

  const reports = await runReadOnlySubagents(
    [{ role: "Codebase Explorer", task: "List core modules" }],
    {
      model: "subagent-sim",
      provider,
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

  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.summary, "Found 2 modules.");
  // Verify the irreversible tool was never even exposed to the subagent model
  assert.equal(provider.recordedRequests[0]?.tools.length, 0);
});

test("GitWorktreeCoordinator creates, diffs, and cleans up isolated git worktrees", async () => {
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
    await writeFile(path.join(handle.worktreePath, "README.md"), "updated-by-worker\n", "utf8");

    const diff = await coord.diff(handle);
    assert.ok(diff.includes("+updated-by-worker"));

    await coord.cleanup(handle);
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("JsonlEventStore & executeIdempotentEffect prevent duplicate side effects on replay", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "durable-test-"));
  try {
    const events = new JsonlEventStore(dir);
    await events.append({
      type: "run_started",
      sessionId: "sess-1",
      timestamp: 1000,
      model: "sim",
    });
    const replayed = await events.readAll("sess-1");
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0]?.seq, 1);

    const cpStore = new FileCheckpointStore(dir);
    let cp: SessionCheckpoint = {
      sessionId: "sess-1",
      status: "running",
      messages: [],
      completedEffects: {},
      updatedAt: new Date().toISOString(),
    };

    let sideEffectRuns = 0;
    const first = await executeIdempotentEffect(cpStore, cp, "charge:inv-1", async () => {
      sideEffectRuns++;
      return { output: "charged" };
    });
    assert.equal(first.replayed, false);
    assert.equal(sideEffectRuns, 1);
    cp = first.checkpoint;

    const second = await executeIdempotentEffect(cpStore, cp, "charge:inv-1", async () => {
      sideEffectRuns++;
      return { output: "charged-again" };
    });
    assert.equal(second.replayed, true);
    assert.equal(sideEffectRuns, 1);
    assert.equal(second.result.output, "charged");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
