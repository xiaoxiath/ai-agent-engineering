import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseStrictPositiveNumber, runLiveAgentDemo } from "../src/examples/live-agent-demo.js";

const LIVE_CLI_JS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/examples/live-agent-demo.js"
);

test("demo:live rejects missing API key and malformed budgets (e.g. '0.01USD' / NaN / <= 0)", async () => {
  await assert.rejects(() => runLiveAgentDemo({ apiKey: "   " }), /Missing OPENAI_API_KEY/);
  assert.throws(() => parseStrictPositiveNumber("0.01USD", "MAX_BUDGET_USD"), /Invalid MAX_BUDGET_USD/);
  assert.throws(() => parseStrictPositiveNumber("0", "MAX_BUDGET_USD"), /must be > 0/);
  assert.throws(() => parseStrictPositiveNumber("-1.5", "MAX_BUDGET_USD"), /Invalid MAX_BUDGET_USD/);
  await assert.rejects(
    () => runLiveAgentDemo({ apiKey: "sk-test", maxBudgetUsd: Number.NaN }),
    /maxBudgetUsd must be a finite positive number/
  );
});

test("demo:live completes real HTTP OpenAI-compatible multi-turn tool loop and verifies exact payload & $0.000462 cost", async () => {
  let turn = 0;
  let observedAuth = "";
  const toolPayloads: string[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      observedAuth = String(req.headers.authorization ?? "");
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages: Array<{ role: string; content?: string }>;
      };
      const toolMsgs = body.messages.filter((m) => m.role === "tool");
      if (toolMsgs.length > toolPayloads.length) {
        toolPayloads.push(String(toolMsgs[toolMsgs.length - 1]?.content ?? ""));
      }
      turn += 1;

      res.setHeader("content-type", "application/json");
      if (turn === 1) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "live-call-1",
                      type: "function",
                      function: { name: "list_book_chapters", arguments: "{}" },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 400, completion_tokens: 24 },
          })
        );
        return;
      }

      if (turn === 2) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "live-call-2",
                      type: "function",
                      function: {
                        name: "read_chapter_outline",
                        arguments: JSON.stringify({
                          chapterPath: "chapters/part-05-eval-observability/ch12-production-platform.md",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: {
              prompt_tokens: 1200,
              completion_tokens: 30,
              prompt_tokens_details: { cached_tokens: 350 },
            },
          })
        );
        return;
      }

      // Build final answer dynamically from the real tool output to guarantee chapter reading really succeeded
      const outline = JSON.parse(toolPayloads[1] ?? "{}") as { path?: string; headings?: string[] };
      const titleLine = outline.headings?.[0] ?? "MISSING_TITLE";
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: `Loaded ${outline.path}: ${titleLine} (${outline.headings?.length ?? 0} headings).`,
              },
            },
          ],
          usage: {
            prompt_tokens: 1800,
            completion_tokens: 48,
            prompt_tokens_details: { cached_tokens: 1100 },
          },
        })
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const report = await runLiveAgentDemo({
      apiKey: "sk-local-test-key",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "gpt-test-live",
      maxBudgetUsd: 1.0,
    });

    assert.equal(observedAuth, "Bearer sk-local-test-key");
    assert.equal(toolPayloads.length, 2);
    const chapters = JSON.parse(toolPayloads[0]!) as Array<{ path: string; title: string }>;
    assert.equal(chapters.length, 16);
    assert.ok(chapters.some((c) => c.path.endsWith("ch14-agent-interaction-engineering.md")));

    const outline = JSON.parse(toolPayloads[1]!) as { path: string; headings: string[] };
    assert.equal(outline.path, "chapters/part-05-eval-observability/ch12-production-platform.md");
    assert.ok(outline.headings.some((h) => h.includes("12.2")));
    assert.ok(outline.headings.some((h) => h.includes("12.3")));

    assert.equal(report.result.stopReason, "completed");
    assert.equal(report.result.steps, 3);
    assert.deepEqual(report.toolCallsObserved, ["list_book_chapters", "read_chapter_outline"]);
    assert.equal(report.result.totalUsage.cacheReadTokens, 1450);
    // Exact integer picodollar check:
    // uncached = 400 + 850 + 700 = 1950 @ $0.15/M = $0.0002925
    // cached   = 1450 @ $0.075/M = $0.00010875
    // output   = 102 @ $0.60/M   = $0.0000612
    // sum = $0.00046245 -> toFixed(6) = 0.000462
    assert.equal(report.cost.totalCostUsd, 0.000462);
    assert.equal(report.cost.unknownUsageTurns, 0);
    assert.match(report.result.finalOutput, /第 12 章/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("demo:live enforces exact integer budget boundary ($0.000156) and fail-closes on missing usage telemetry", async () => {
  let calls = 0;
  let mode: "exact-cap" | "missing-usage" = "exact-cap";

  const server = http.createServer((_req, res) => {
    calls += 1;
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              content: null,
              tool_calls: [
                {
                  id: `call-${calls}`,
                  type: "function",
                  function: { name: "list_book_chapters", arguments: "{}" },
                },
              ],
            },
          },
        ],
        ...(mode === "exact-cap" ? { usage: { prompt_tokens: 1040, completion_tokens: 0 } } : {}),
      })
    );
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  try {
    // 1. Exact IEEE-754 boundary: 1040 * $0.15/M = $0.000156 (float gave 0.00015599999999999997)
    const exactReport = await runLiveAgentDemo({
      apiKey: "sk-cap-test",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      maxBudgetUsd: 0.000156,
    });
    assert.equal(calls, 1, "Exact budget cap must halt BEFORE issuing turn 2");
    assert.equal(exactReport.result.stopReason, "budget_exceeded");
    assert.equal(exactReport.cost.totalCostUsd, 0.000156);

    // 2. Missing usage telemetry MUST fail-closed before issuing turn 2
    calls = 0;
    mode = "missing-usage";
    const missingReport = await runLiveAgentDemo({
      apiKey: "sk-missing-usage-test",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      maxBudgetUsd: 0.25,
    });
    assert.equal(calls, 1, "Missing usage telemetry must halt fail-closed BEFORE turn 2");
    assert.equal(missingReport.result.stopReason, "budget_exceeded");
    assert.equal(missingReport.cost.unknownUsageTurns, 1);
    assert.match(missingReport.result.errorMessage ?? "", /omitted usage telemetry/i);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

function runCliAsync(
  envOverrides: Record<string, string>
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // Strip host OPENAI_* / MAX_BUDGET_USD variables so local user config never pollutes regression tests.
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of [
      "OPENAI_API_KEY",
      "OPENAI_BASE_URL",
      "OPENAI_MODEL",
      "OPENAI_INPUT_USD_PER_M",
      "OPENAI_OUTPUT_USD_PER_M",
      "OPENAI_CACHE_READ_MULT",
      "MAX_BUDGET_USD",
    ]) {
      delete cleanEnv[key];
    }
    const child = spawn(process.execPath, [LIVE_CLI_JS], {
      env: { ...cleanEnv, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

test("demo:live CLI returns non-zero exit code on HTTP 401 and budget_exceeded without leaking API key", async () => {
  let replyStatus = 401;
  const server = http.createServer((_req, res) => {
    res.statusCode = replyStatus;
    res.setHeader("content-type", "application/json");
    res.setHeader("connection", "close");
    if (replyStatus === 401) {
      res.end(JSON.stringify({ error: { message: "Invalid key sk-secret-cli-key-999" } }));
      return;
    }
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              content: null,
              tool_calls: [
                { id: "c1", type: "function", function: { name: "list_book_chapters", arguments: "{}" } },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 1040, completion_tokens: 0 },
      })
    );
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  try {
    // HTTP 401 -> non-zero exit code & redacted API key
    const r401 = await runCliAsync({
      OPENAI_API_KEY: "sk-secret-cli-key-999",
      OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    });
    assert.notEqual(r401.status, 0);
    assert.match(r401.stderr, /stopReason=error/);
    assert.doesNotMatch(r401.stderr, /sk-secret-cli-key-999/);

    // budget_exceeded -> non-zero exit code
    replyStatus = 200;
    const rCap = await runCliAsync({
      OPENAI_API_KEY: "sk-secret-cli-key-999",
      OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
      MAX_BUDGET_USD: "0.000156",
    });
    assert.notEqual(rCap.status, 0);
    assert.match(rCap.stderr, /stopReason=budget_exceeded/);

    // Malformed MAX_BUDGET_USD -> non-zero exit code before hitting server
    const rBadBudget = await runCliAsync({
      OPENAI_API_KEY: "sk-secret-cli-key-999",
      OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
      MAX_BUDGET_USD: "0.01USD",
    });
    assert.notEqual(rBadBudget.status, 0);
    assert.match(rBadBudget.stderr, /Invalid MAX_BUDGET_USD/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});
