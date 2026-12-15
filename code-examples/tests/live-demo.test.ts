import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { runLiveAgentDemo } from "../src/examples/live-agent-demo.js";

test("demo:live fails fast with setup instructions when OPENAI_API_KEY is empty", async () => {
  await assert.rejects(
    () => runLiveAgentDemo({ apiKey: "   " }),
    /Missing OPENAI_API_KEY/
  );
});

test("demo:live completes a real HTTP OpenAI-compatible multi-turn tool-calling loop with CostTracker", async () => {
  let turn = 0;
  let observedAuth = "";
  let observedToolOutputs = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      observedAuth = String(req.headers.authorization ?? "");
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages: Array<{ role: string; content?: string }>;
      };
      observedToolOutputs = body.messages.filter((m) => m.role === "tool").length;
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

      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: "第 12 章覆盖原生透传模型网关、Agent 上云跨机接管与不可变 Harness Bundle 灰度发布。",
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
    assert.equal(observedToolOutputs, 2);
    assert.equal(report.result.stopReason, "completed");
    assert.equal(report.result.steps, 3);
    assert.deepEqual(report.toolCallsObserved, ["list_book_chapters", "read_chapter_outline"]);
    assert.equal(report.result.totalUsage.cacheReadTokens, 1450);
    assert.ok(report.cost.totalCostUsd > 0);
    assert.match(report.result.finalOutput, /第 12 章/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});
