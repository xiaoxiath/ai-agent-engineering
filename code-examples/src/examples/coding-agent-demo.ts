/**
 * End-to-End Case Study 1: Minimal Coding Agent with Verification Feedback Loop (Ch13).
 *
 * Demonstrates how `Agent = Model + Harness` works in software engineering:
 * 1. Builds a KV-cache-stable prefix incorporating repository `AGENTS.md`.
 * 2. Grants jailed workspace tools (`read_file`, `edit_file`, `grep_files`) plus
 *    a sandboxed test runner (`run_tests`) via `LocalRestrictedSandbox`.
 * 3. Runs a real edit-and-verify loop: failing test -> read bug -> patch file -> re-run test -> pass.
 * 4. Captures OpenTelemetry GenAI spans and Prompt-Cache cost accounting.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildStablePrefix } from "../context/context-manager.js";
import { runAgentLoop } from "../core/agent-loop.js";
import { EventBus } from "../core/events.js";
import { ScriptedModelProvider } from "../core/mock-provider.js";
import type { RegisteredTool } from "../core/types.js";
import { SessionCostTracker } from "../observability/cost-tracker.js";
import { GenAiTelemetryCollector } from "../observability/telemetry.js";
import { LocalRestrictedSandbox } from "../sandbox/sandbox-runner.js";
import { loadAgentsContract } from "../skills/skill-loader.js";
import { createWorkspaceTools } from "../tools/workspace-tools.js";

export async function runCodingAgentScenario(): Promise<{
  readonly passed: boolean;
  readonly steps: number;
  readonly spanCount: number;
  readonly totalCostUsd: number;
  readonly finalOutput: string;
}> {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "coding-agent-demo-"));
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
        description: "Run the repository test suite inside the restricted sandbox.",
        parameters: { type: "object", properties: {} },
        sideEffect: "read_only",
      },
      async execute() {
        const res = await sandbox.exec({
          command: process.execPath,
          args: ["math.test.mjs"],
          timeoutMs: 5000,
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

    const bus = new EventBus();
    const telemetry = new GenAiTelemetryCollector({ providerName: "scripted-mock" });
    const cost = new SessionCostTracker({ inputUsd: 3, outputUsd: 15 }, 0.5);
    telemetry.attach(bus);
    cost.attach(bus);

    const run = await runAgentLoop(
      [{ role: "user", content: "Fix the failing discountPrice test in this repository." }],
      {
        model: "claude-sonnet-4-6-sim",
        systemPrompt: prefix.systemPrompt,
        provider,
        tools,
        workspaceRoot: workspace,
        eventBus: bus,
        hooks: cost.asBudgetGuardHook(),
      }
    );

    const passed =
      run.stopReason === "completed" &&
      run.messages.some((m) => m.role === "tool" && m.content.includes("ALL_TESTS_PASSED"));

    return {
      passed,
      steps: run.steps,
      spanCount: telemetry.spans.length,
      totalCostUsd: cost.summary().totalCostUsd,
      finalOutput: run.finalOutput,
    };
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = await runCodingAgentScenario();
  console.log(JSON.stringify(out, null, 2));
}
