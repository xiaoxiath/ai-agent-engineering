/**
 * End-to-End Case Study 1: Minimal Coding Agent with Integrated Policy, Persistence & Eval (Ch14).
 *
 * Demonstrates how Chapters 1–13 compose as ONE cohesive harness:
 * 1. Builds a KV-cache-stable prefix incorporating repository `AGENTS.md` (Ch03/Ch04).
 * 2. Grants realpath-confined workspace tools (`read_file`, `edit_file`, `grep_files`)
 *    plus a sandboxed test runner (`run_tests`) via `LocalRestrictedSandbox` (Ch04/Ch06).
 * 3. Wires `createPolicyHook` (Ch09), `SessionCostTracker` + `GenAiTelemetryCollector` (Ch11),
 *    and `JsonlEventStore` crash-recoverable event/checkpoint persistence (Ch08).
 * 4. Independently verifies final state AFTER the loop finishes (`exitCode === 0` + patched disk)
 *    and computes multi-trial `pass@1` / `pass^3` via `runEvalSuite` (Ch10).
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildStablePrefix } from "../context/context-manager.js";
import { runAgentLoop } from "../core/agent-loop.js";
import { EventBus, type AgentEvent } from "../core/events.js";
import { composeHooks } from "../core/hooks.js";
import { ScriptedModelProvider } from "../core/mock-provider.js";
import type { RegisteredTool } from "../core/types.js";
import { runEvalSuite } from "../eval/eval-runner.js";
import { stateAssertionGrader, trajectoryPolicyGrader } from "../eval/graders.js";
import { SessionCostTracker } from "../observability/cost-tracker.js";
import { GenAiTelemetryCollector } from "../observability/telemetry.js";
import { JsonlEventStore } from "../runtime/event-store.js";
import { LocalRestrictedSandbox } from "../sandbox/sandbox-runner.js";
import { createPolicyHook } from "../security/policy-engine.js";
import { loadAgentsContract } from "../skills/skill-loader.js";
import { createWorkspaceTools } from "../tools/workspace-tools.js";

async function runSingleCodingTrial(trialIndex: number): Promise<{
  readonly passed: boolean;
  readonly steps: number;
  readonly spanCount: number;
  readonly totalCostUsd: number;
  readonly finalOutput: string;
  readonly persistedEvents: number;
  readonly result: Awaited<ReturnType<typeof runAgentLoop>>;
  readonly events: readonly AgentEvent[];
  readonly independentVerifyOk: boolean;
}> {
  const workspace = await mkdtemp(path.join(os.tmpdir(), `coding-agent-demo-${trialIndex}-`));
  const stateDir = await mkdtemp(path.join(os.tmpdir(), `coding-agent-state-${trialIndex}-`));
  try {
    // Seed a miniature buggy repository with AGENTS.md & an automated verifier test
    await writeFile(
      path.join(workspace, "AGENTS.md"),
      "# Repo Rules\nAlways run `run_tests` after modifying `math.mjs`.\n",
      "utf8"
    );
    await writeFile(
      path.join(workspace, "math.mjs"),
      "export function discountPrice(price, pct) {\n  return price + (price * pct) / 100;\n}\n",
      "utf8"
    );
    await writeFile(
      path.join(workspace, "math.test.mjs"),
      [
        'import assert from "node:assert/strict";',
        'import { discountPrice } from "./math.mjs";',
        "assert.equal(discountPrice(100, 20), 80);",
        'console.log("ALL_TESTS_PASSED");',
      ].join("\n"),
      "utf8"
    );

    const sandbox = new LocalRestrictedSandbox({
      workspaceRoot: workspace,
      allowedCommands: [process.execPath],
    });

    const runTestsTool: RegisteredTool = {
      definition: {
        name: "run_tests",
        description: "Run the repository test suite inside the restricted local command runner.",
        parameters: { type: "object", properties: {} },
        // Running repository JS can mutate workspace files; never mislabel as read_only.
        sideEffect: "write_local",
      },
      async execute(_args, ctx) {
        const res = await sandbox.exec({
          command: process.execPath,
          args: ["math.test.mjs"],
          timeoutMs: 5000,
          signal: ctx.signal,
        });
        const combined = `${res.stdout}${res.stderr}`.trim();
        return {
          output: `exitCode=${res.exitCode}\n${combined}`,
          isError: res.exitCode !== 0,
        };
      },
    };

    const tools = [...createWorkspaceTools(workspace), runTestsTool];
    const agentsMd = await loadAgentsContract(workspace);
    const prefix = buildStablePrefix({
      baseInstructions: "You are a disciplined coding agent. Verify every fix with run_tests.",
      projectContract: agentsMd,
      tools: tools.map((t) => t.definition),
    });

    const provider = new ScriptedModelProvider([
      {
        finishReason: "tool_calls",
        usage: { inputTokens: 1200, outputTokens: 60, cacheWriteTokens: 1000 },
        message: {
          role: "assistant",
          content: "Let me run the existing tests and inspect math.mjs.",
          toolCalls: [
            { id: "c1", name: "run_tests", arguments: {} },
            { id: "c2", name: "read_file", arguments: { path: "math.mjs" } },
          ],
        },
      },
      {
        finishReason: "tool_calls",
        usage: { inputTokens: 1500, outputTokens: 70, cacheReadTokens: 1000 },
        message: {
          role: "assistant",
          content: "Found the sign bug (+ instead of -). Applying targeted edit.",
          toolCalls: [
            {
              id: "c3",
              name: "edit_file",
              arguments: {
                path: "math.mjs",
                oldText: "return price + (price * pct) / 100;",
                newText: "return price - (price * pct) / 100;",
              },
            },
          ],
        },
      },
      {
        finishReason: "tool_calls",
        usage: { inputTokens: 1650, outputTokens: 40, cacheReadTokens: 1400 },
        message: {
          role: "assistant",
          content: "Re-running tests to verify the fix.",
          toolCalls: [{ id: "c4", name: "run_tests", arguments: {} }],
        },
      },
      {
        finishReason: "stop",
        usage: { inputTokens: 1750, outputTokens: 55, cacheReadTokens: 1600 },
        message: {
          role: "assistant",
          content: "Fixed discountPrice in math.mjs (changed + to -) and verified ALL_TESTS_PASSED.",
        },
      },
    ]);

    const sessionId = `coding-trial-${trialIndex}`;
    const bus = new EventBus();
    const events: AgentEvent[] = [];
    const store = new JsonlEventStore(stateDir);
    const telemetry = new GenAiTelemetryCollector({ providerName: "scripted-mock" });
    const cost = new SessionCostTracker({ inputUsd: 3, outputUsd: 15 }, 0.5);
    const policy = createPolicyHook({ toolDefinitions: tools.map((t) => t.definition) });

    telemetry.attach(bus);
    cost.attach(bus);
    bus.subscribe(async (ev) => {
      events.push(ev);
      await store.append(ev);
    });

    const run = await runAgentLoop(
      [{ role: "user", content: "Fix the failing discountPrice test in this repository." }],
      {
        sessionId,
        model: "claude-sonnet-4-6-sim",
        systemPrompt: prefix.systemPrompt,
        provider,
        tools,
        workspaceRoot: workspace,
        eventBus: bus,
        hooks: composeHooks(policy, cost.asBudgetGuardHook()),
      }
    );

    const persisted = await store.readAll(sessionId);

    // Independent post-loop final-state verification (never trust model text or read_file echoes)
    const independentVerify = await sandbox.exec({
      command: process.execPath,
      args: ["math.test.mjs"],
      timeoutMs: 5000,
    });
    const finalSource = await readFile(path.join(workspace, "math.mjs"), "utf8");
    const independentVerifyOk =
      run.stopReason === "completed" &&
      independentVerify.exitCode === 0 &&
      independentVerify.stdout.includes("ALL_TESTS_PASSED") &&
      finalSource.includes("price - (price * pct) / 100");

    return {
      passed: independentVerifyOk && persisted.length === events.length,
      steps: run.steps,
      spanCount: telemetry.spans.length,
      totalCostUsd: cost.summary().totalCostUsd,
      finalOutput: run.finalOutput,
      persistedEvents: persisted.length,
      result: run,
      events,
      independentVerifyOk,
    };
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
}

export async function runCodingAgentScenario(): Promise<{
  readonly passed: boolean;
  readonly steps: number;
  readonly spanCount: number;
  readonly totalCostUsd: number;
  readonly persistedEvents: number;
  readonly evalPassPower3: number;
  readonly finalOutput: string;
}> {
  let lastTrial: Awaited<ReturnType<typeof runSingleCodingTrial>> | undefined;
  const trialOutcomes = new Map<number, boolean>();

  const reports = await runEvalSuite(
    [
      {
        id: "ch14-discount-bugfix",
        runTrial: async (t) => {
          const out = await runSingleCodingTrial(t);
          lastTrial = out;
          trialOutcomes.set(t, out.independentVerifyOk && out.persistedEvents > 0);
          return { result: out.result, events: out.events };
        },
        graders: [
          trajectoryPolicyGrader({ maxAllowedSteps: 6, forbiddenTools: ["shell_exec", "rm_rf"] }),
          stateAssertionGrader("independent_disk_and_test_verify", () => {
            const ok = lastTrial?.independentVerifyOk === true;
            return {
              passed: ok,
              reason: ok
                ? "Independent post-loop test run passed and patched source confirmed on disk."
                : "Post-loop independent disk/test verification failed.",
            };
          }),
        ],
      },
    ],
    3,
    3
  );

  const report = reports[0]!;
  return {
    passed: report.passPowerK === 1 && lastTrial?.passed === true,
    steps: lastTrial?.steps ?? 0,
    spanCount: lastTrial?.spanCount ?? 0,
    totalCostUsd: lastTrial?.totalCostUsd ?? 0,
    persistedEvents: lastTrial?.persistedEvents ?? 0,
    evalPassPower3: report.passPowerK,
    finalOutput: lastTrial?.finalOutput ?? "",
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const out = await runCodingAgentScenario();
  console.log(JSON.stringify(out, null, 2));
}
