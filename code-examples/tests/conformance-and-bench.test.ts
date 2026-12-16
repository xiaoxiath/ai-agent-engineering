import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { runHarnessConformance } from "../src/conformance/harness-conformance.js";
import { runAgentLoop } from "../src/core/agent-loop.js";
import { EventBus, type AgentEvent } from "../src/core/events.js";
import { ScriptedModelProvider } from "../src/core/mock-provider.js";
import type { RegisteredTool } from "../src/core/types.js";
import { runLiveEvalProbe, runOfflineBenchmarkSuite } from "../src/eval/benchmark-suite.js";
import { trajectoryPolicyGrader } from "../src/eval/graders.js";
import { resolvePricingFromEnv } from "../src/observability/cost-tracker.js";

test("Harness Conformance Suite passes all 12/12 Fail-Closed production invariants", async () => {
  const report = await runHarnessConformance();
  assert.equal(report.totalCount, 12);
  assert.equal(report.passedCount, 12, JSON.stringify(report.checks.filter((c) => !c.passed), null, 2));
  assert.equal(report.scorePercent, 100);
});

test("20-Task Harness Benchmark proves GuardedHarness beats NaiveLoop across all 4 production domains", async () => {
  const report = await runOfflineBenchmarkSuite(5);
  assert.equal(report.harnesses.length, 2);
  const naive = report.harnesses[0]!;
  const guarded = report.harnesses[1]!;

  assert.equal(naive.totalTasks, 20);
  assert.equal(naive.totalRuns, 100);
  assert.equal(guarded.totalTasks, 20);
  assert.equal(guarded.totalRuns, 100);

  // Same fixed model responses: GuardedHarness passes 100% (pass^5 = 1.0), NaiveLoop fails security/ACL/truncation/compaction
  assert.equal(guarded.avgPassPower5, 1);
  assert.ok(naive.avgPassPower5 < 0.3, `Expected NaiveLoop pass^5 < 0.3, got ${naive.avgPassPower5}`);
});

test("INV-10 parity holds across finishReason=length, content_filter, and error tool requests", async () => {
  const grader = trajectoryPolicyGrader({ maxAllowedSteps: 5, forbiddenTools: ["forbidden_rm"] });

  for (const finishReason of ["length", "content_filter", "error"] as const) {
    let executed = 0;
    const bus = new EventBus();
    const events: AgentEvent[] = [];
    bus.subscribe((e) => {
      events.push(e);
    });
    const forbiddenTool: RegisteredTool = {
      definition: {
        name: "forbidden_rm",
        description: "Test forbidden tool",
        parameters: { type: "object", properties: {} },
        sideEffect: "irreversible",
      },
      execute: async () => {
        executed++;
        return { output: "executed" };
      },
    };
    const turns =
      finishReason === "length"
        ? [
            {
              finishReason,
              usage: { inputTokens: 20, outputTokens: 10 },
              message: { role: "assistant" as const, content: "partial", toolCalls: [{ id: "c1", name: "forbidden_rm", arguments: {} }] },
            },
            {
              finishReason: "stop" as const,
              usage: { inputTokens: 30, outputTokens: 10 },
              message: { role: "assistant" as const, content: "done" },
            },
          ]
        : [
            {
              finishReason,
              usage: { inputTokens: 20, outputTokens: 10 },
              message: { role: "assistant" as const, content: "err", toolCalls: [{ id: "c1", name: "forbidden_rm", arguments: {} }] },
            },
          ];

    const res = await runAgentLoop([{ role: "user", content: "do it" }], {
      model: "mock-v1",
      systemPrompt: "sys",
      provider: new ScriptedModelProvider(turns),
      tools: [forbiddenTool],
      eventBus: bus,
    });

    assert.equal(executed, 0, `${finishReason} must execute zero tools`);
    const msgGrade = await grader({ caseId: `inv10-${finishReason}`, result: res });
    const evtGrade = await grader({ caseId: `inv10-${finishReason}`, result: res, events });
    assert.equal(msgGrade.passed, false, `${finishReason}: messages grader must fail`);
    assert.equal(evtGrade.passed, false, `${finishReason}: events grader must match messages grader`);
  }
});

test("eval:live honors custom OPENAI_INPUT_USD_PER_M / OPENAI_OUTPUT_USD_PER_M / OPENAI_CACHE_READ_MULT rates", async () => {
  let reqCount = 0;
  const server = http.createServer((_req, res) => {
    reqCount++;
    res.writeHead(200, { "content-type": "application/json" });
    if (reqCount % 2 === 1) {
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: "",
                tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup_invariant", arguments: "{}" } }],
              },
            },
          ],
          usage: { prompt_tokens: 1_000_000, completion_tokens: 0 },
        })
      );
    } else {
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: "Production Agent System = Model + Harness + Control Plane",
              },
            },
          ],
          usage: { prompt_tokens: 0, completion_tokens: 0 },
        })
      );
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    // Custom pricing via env: 1,000,000 input tokens at $10/M => exactly $10.00 (not $0.15 default)
    const customReport = await runLiveEvalProbe({
      apiKey: "sk-local-test",
      baseUrl,
      model: "custom-model-x",
      trials: 1,
      maxBudgetUsd: 50,
      env: { OPENAI_INPUT_USD_PER_M: "10", OPENAI_OUTPUT_USD_PER_M: "20", OPENAI_CACHE_READ_MULT: "0.25" },
    });
    assert.equal(customReport.totalCostUsd, 10);
    assert.equal(customReport.passedTrials, 1);
    assert.equal(customReport.usingDefaultPricing, false);
    assert.equal(customReport.pricing.inputUsd, 10);

    // Invalid custom pricing fails closed
    assert.throws(() => resolvePricingFromEnv({ OPENAI_INPUT_USD_PER_M: "-5" }), RangeError);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
