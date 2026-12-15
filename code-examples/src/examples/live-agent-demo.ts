/**
 * Live LLM Quickstart Demo — Connect Real OpenAI-Compatible Models (Appendix A).
 *
 * Uses `OpenAICompatibleProvider` + `runAgentLoop` + `CostTracker` + safe read-only
 * repository inspection tools so readers can test the reference harness against any
 * real OpenAI-compatible API (OpenAI, OpenRouter, DeepSeek, local vLLM/Ollama, etc.).
 *
 * Usage:
 *   OPENAI_API_KEY="sk-..." npm run demo:live
 *   OPENAI_API_KEY="sk-..." OPENAI_BASE_URL="https://openrouter.ai/api/v1" \
 *     OPENAI_MODEL="openai/gpt-4o-mini" npm run demo:live -- "总结本书第 12 章的核心主题"
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runAgentLoop } from "../core/agent-loop.js";
import { EventBus } from "../core/events.js";
import { OpenAICompatibleProvider } from "../core/mock-provider.js";
import type { AgentRunResult, RegisteredTool } from "../core/types.js";
import { SessionCostTracker, type CostSummary } from "../observability/cost-tracker.js";
import { createPolicyHook } from "../security/policy-engine.js";
import { composeHooks } from "../core/hooks.js";

export interface LiveDemoOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly prompt?: string;
  readonly repoRoot?: string;
  readonly maxBudgetUsd?: number;
  readonly maxSteps?: number;
}

export interface LiveDemoReport {
  readonly model: string;
  readonly baseUrl: string;
  readonly result: AgentRunResult;
  readonly cost: CostSummary;
  readonly toolCallsObserved: readonly string[];
}

function defaultRepoRoot(): string {
  // dist/src/examples/live-agent-demo.js -> code-examples -> repo root
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../../..");
}

function collectChapterFiles(repoRoot: string): string[] {
  const chaptersDir = path.join(repoRoot, "chapters");
  const out: string[] = [];
  for (const part of readdirSync(chaptersDir).sort()) {
    const partPath = path.join(chaptersDir, part);
    if (!statSync(partPath).isDirectory()) continue;
    for (const file of readdirSync(partPath).sort()) {
      if (file.endsWith(".md")) {
        out.push(path.posix.join("chapters", part, file));
      }
    }
  }
  return out;
}

function buildReadOnlyBookTools(repoRoot: string): RegisteredTool[] {
  const allowedChapters = new Set(collectChapterFiles(repoRoot));

  const listChaptersTool: RegisteredTool = {
    definition: {
      name: "list_book_chapters",
      description: "Lists all chapter markdown relative paths and titles in this repository.",
      parameters: {
        type: "object",
        properties: {},
      },
      sideEffect: "read_only",
    },
    async execute() {
      const items = [...allowedChapters].map((rel) => {
        const text = readFileSync(path.join(repoRoot, rel), "utf8");
        const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? rel;
        return { path: rel, title };
      });
      return { output: JSON.stringify(items, null, 2), isError: false };
    },
  };

  const readChapterOutlineTool: RegisteredTool = {
    definition: {
      name: "read_chapter_outline",
      description: "Reads the H1/H2/H3 section headings and first paragraph of a specific chapter path returned by list_book_chapters.",
      parameters: {
        type: "object",
        properties: {
          chapterPath: {
            type: "string",
            description: "Exact relative path from list_book_chapters (e.g., chapters/part-05-eval-observability/ch12-production-platform.md).",
          },
        },
        required: ["chapterPath"],
      },
      sideEffect: "read_only",
    },
    async execute(args) {
      const requested = String(args.chapterPath ?? "").replaceAll("\\", "/");
      if (!allowedChapters.has(requested)) {
        return {
          output: `[INVALID_CHAPTER_PATH] "${requested}" is not in the book manifest. Call list_book_chapters first.`,
          isError: true,
        };
      }
      const raw = readFileSync(path.join(repoRoot, requested), "utf8");
      const headings = raw
        .split("\n")
        .filter((line) => /^#{1,3}\s+/.test(line))
        .slice(0, 24);
      return {
        output: JSON.stringify({ path: requested, headings }, null, 2),
        isError: false,
      };
    },
  };

  return [listChaptersTool, readChapterOutlineTool];
}

export async function runLiveAgentDemo(options: LiveDemoOptions): Promise<LiveDemoReport> {
  const apiKey = options.apiKey.trim();
  if (!apiKey) {
    throw new Error(
      "Missing OPENAI_API_KEY. Example:\n" +
        '  OPENAI_API_KEY="sk-..." OPENAI_MODEL="gpt-4o-mini" npm run demo:live\n' +
        '  # Or point at any OpenAI-compatible gateway (OpenRouter / DeepSeek / local vLLM):\n' +
        '  OPENAI_API_KEY="sk-..." OPENAI_BASE_URL="http://127.0.0.1:8000/v1" OPENAI_MODEL="..." npm run demo:live'
    );
  }

  const baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
  const model = options.model ?? "gpt-4o-mini";
  const repoRoot = options.repoRoot ?? defaultRepoRoot();
  const prompt =
    options.prompt ??
    "请先调用工具查看本书目录，然后读取第 12 章的大纲，用 3 条要点总结这一章解决的核心工程问题。";

  const provider = new OpenAICompatibleProvider({ apiKey, baseUrl });
  const tools = buildReadOnlyBookTools(repoRoot);
  const eventBus = new EventBus();
  const toolCallsObserved: string[] = [];
  eventBus.subscribe((ev) => {
    if (ev.type === "tool_call_started") {
      toolCallsObserved.push(ev.toolCall.name);
    }
  });

  const costTracker = new SessionCostTracker(
    { inputUsd: 0.15, outputUsd: 0.6, cacheReadMultiplier: 0.5 },
    options.maxBudgetUsd ?? 0.25
  );
  const detachCost = costTracker.attach(eventBus);

  const policyHook = createPolicyHook({
    toolDefinitions: tools.map((t) => t.definition),
  });

  try {
    const result = await runAgentLoop(
      [{ role: "user", content: prompt, provenance: "trusted_user" }],
      {
        sessionId: "live-demo-session",
        model,
        systemPrompt:
          "You are a concise AI Agent Engineering assistant. Always use the provided read-only tools to ground answers in the actual book chapters.",
        provider,
        tools,
        maxSteps: options.maxSteps ?? 6,
        hooks: composeHooks(policyHook, costTracker.asBudgetGuardHook()),
        eventBus,
      }
    );

    return {
      model,
      baseUrl,
      result,
      cost: costTracker.summary(),
      toolCallsObserved,
    };
  } finally {
    detachCost();
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  const customPrompt = process.argv.slice(2).join(" ").trim() || undefined;
  runLiveAgentDemo({
    apiKey: process.env.OPENAI_API_KEY ?? "",
    baseUrl: process.env.OPENAI_BASE_URL,
    model: process.env.OPENAI_MODEL,
    prompt: customPrompt,
    maxBudgetUsd: process.env.MAX_BUDGET_USD ? Number(process.env.MAX_BUDGET_USD) : 0.25,
  })
    .then((report) => {
      console.log("=== Live Agent Harness Demo ===");
      console.log(`Model:      ${report.model}`);
      console.log(`Base URL:   ${report.baseUrl}`);
      console.log(`StopReason: ${report.result.stopReason} (${report.result.steps} steps)`);
      console.log(`Tools Used: ${report.toolCallsObserved.join(" -> ") || "(none)"}`);
      console.log(
        `Usage:      input=${report.result.totalUsage.inputTokens} (cacheRead=${report.result.totalUsage.cacheReadTokens ?? 0}), output=${report.result.totalUsage.outputTokens}`
      );
      console.log(`Est. Cost:  $${report.cost.totalCostUsd.toFixed(6)}`);
      console.log("\n--- Final Answer ---\n" + report.result.finalOutput);
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
