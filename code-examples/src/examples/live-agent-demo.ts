/**
 * Live LLM Quickstart Demo — Connect Real OpenAI-Compatible Models (Appendix A).
 *
 * Uses `OpenAICompatibleProvider` + `runAgentLoop` + `SessionCostTracker` + safe read-only
 * repository inspection tools so readers can test the reference harness against any
 * Chat Completions-compatible API (OpenAI, OpenRouter, DeepSeek with `reasoning_content`
 * round-trip, local vLLM/Ollama, etc.).
 *
 * Usage:
 *   OPENAI_API_KEY="sk-..." npm run demo:live
 *   OPENAI_API_KEY="sk-..." OPENAI_BASE_URL="https://openrouter.ai/api/v1" \
 *     OPENAI_MODEL="openai/gpt-4o-mini" MAX_BUDGET_USD="0.10" \
 *     OPENAI_INPUT_USD_PER_M="0.15" OPENAI_OUTPUT_USD_PER_M="0.60" \
 *     npm run demo:live -- "总结本书第 12 章的核心主题"
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runAgentLoop } from "../core/agent-loop.js";
import { EventBus } from "../core/events.js";
import { composeHooks } from "../core/hooks.js";
import { OpenAICompatibleProvider } from "../core/mock-provider.js";
import type { AgentRunResult, RegisteredTool } from "../core/types.js";
import {
  SessionCostTracker,
  type CostSummary,
  type ModelPricingPerMillion,
} from "../observability/cost-tracker.js";
import { createPolicyHook } from "../security/policy-engine.js";

export interface LiveDemoOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly prompt?: string;
  readonly repoRoot?: string;
  readonly maxBudgetUsd?: number;
  readonly pricing?: ModelPricingPerMillion;
  readonly maxSteps?: number;
}

export interface LiveDemoReport {
  readonly model: string;
  readonly baseUrl: string;
  readonly pricing: ModelPricingPerMillion;
  readonly usingDefaultPricing: boolean;
  readonly result: AgentRunResult;
  readonly cost: CostSummary;
  readonly toolCallsObserved: readonly string[];
}

const DEFAULT_REFERENCE_PRICING: ModelPricingPerMillion = {
  inputUsd: 0.15,
  outputUsd: 0.6,
  cacheReadMultiplier: 0.5,
};

export function parseStrictPositiveNumber(raw: string, label: string): number {
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    throw new RangeError(`Invalid ${label} "${raw}": expected a finite positive decimal number (e.g., 0.25)`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`Invalid ${label} "${raw}": must be > 0`);
  }
  return value;
}

export function parseStrictNonNegNumber(raw: string, label: string): number {
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    throw new RangeError(`Invalid ${label} "${raw}": expected a finite non-negative decimal number`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`Invalid ${label} "${raw}": must be >= 0`);
  }
  return value;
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
      description:
        "Reads the H1/H2/H3 section headings of a specific chapter path returned by list_book_chapters.",
      parameters: {
        type: "object",
        properties: {
          chapterPath: {
            type: "string",
            description:
              "Exact relative path from list_book_chapters (e.g., chapters/part-05-eval-observability/ch12-production-platform.md).",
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

function redactSecrets(text: string, apiKey: string): string {
  const key = apiKey.trim();
  if (!key) return text;
  return text.replaceAll(key, "[REDACTED_API_KEY]");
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

  const maxBudgetUsd = options.maxBudgetUsd ?? 0.25;
  if (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0) {
    throw new RangeError(`maxBudgetUsd must be a finite positive number, got: ${maxBudgetUsd}`);
  }

  const pricing = options.pricing ?? DEFAULT_REFERENCE_PRICING;
  const usingDefaultPricing = options.pricing === undefined;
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

  const costTracker = new SessionCostTracker(pricing, maxBudgetUsd);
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
      pricing,
      usingDefaultPricing,
      result,
      cost: costTracker.summary(),
      toolCallsObserved,
    };
  } finally {
    detachCost();
  }
}

function resolveCliPricing(env: NodeJS.ProcessEnv): {
  readonly pricing: ModelPricingPerMillion;
  readonly customPricingSet: boolean;
} {
  const hasInput = env.OPENAI_INPUT_USD_PER_M !== undefined && env.OPENAI_INPUT_USD_PER_M.trim() !== "";
  const hasOutput = env.OPENAI_OUTPUT_USD_PER_M !== undefined && env.OPENAI_OUTPUT_USD_PER_M.trim() !== "";
  const hasCache = env.OPENAI_CACHE_READ_MULT !== undefined && env.OPENAI_CACHE_READ_MULT.trim() !== "";
  const inputUsd = hasInput
    ? parseStrictNonNegNumber(env.OPENAI_INPUT_USD_PER_M!, "OPENAI_INPUT_USD_PER_M")
    : DEFAULT_REFERENCE_PRICING.inputUsd;
  const outputUsd = hasOutput
    ? parseStrictNonNegNumber(env.OPENAI_OUTPUT_USD_PER_M!, "OPENAI_OUTPUT_USD_PER_M")
    : DEFAULT_REFERENCE_PRICING.outputUsd;
  const cacheReadMultiplier = hasCache
    ? parseStrictNonNegNumber(env.OPENAI_CACHE_READ_MULT!, "OPENAI_CACHE_READ_MULT")
    : (DEFAULT_REFERENCE_PRICING.cacheReadMultiplier ?? 0.5);
  return {
    pricing: { inputUsd, outputUsd, cacheReadMultiplier },
    customPricingSet: hasInput || hasOutput || hasCache,
  };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  const apiKey = (process.env.OPENAI_API_KEY ?? "").trim();
  const customPrompt = process.argv.slice(2).join(" ").trim() || undefined;
  let cliCustomPricingSet = false;
  Promise.resolve()
    .then(() => {
      const maxBudgetUsd =
        process.env.MAX_BUDGET_USD !== undefined && process.env.MAX_BUDGET_USD.trim() !== ""
          ? parseStrictPositiveNumber(process.env.MAX_BUDGET_USD, "MAX_BUDGET_USD")
          : 0.25;
      const resolved = resolveCliPricing(process.env);
      cliCustomPricingSet = resolved.customPricingSet;
      return runLiveAgentDemo({
        apiKey,
        baseUrl: process.env.OPENAI_BASE_URL,
        model: process.env.OPENAI_MODEL,
        prompt: customPrompt,
        maxBudgetUsd,
        pricing: resolved.pricing,
      });
    })
    .then((report) => {
      const pricingTag =
        !cliCustomPricingSet && report.model !== "gpt-4o-mini"
          ? " [REFERENCE DEFAULT — set OPENAI_INPUT_USD_PER_M / OPENAI_OUTPUT_USD_PER_M for accurate budget enforcement]"
          : "";
      console.log("=== Live Agent Harness Demo ===");
      console.log(`Model:      ${report.model}`);
      console.log(`Base URL:   ${report.baseUrl}`);
      console.log(
        `Pricing:    $${report.pricing.inputUsd}/M in, $${report.pricing.outputUsd}/M out, cacheRead=${report.pricing.cacheReadMultiplier ?? 0.1}x${pricingTag}`
      );
      console.log(`StopReason: ${report.result.stopReason} (${report.result.steps} steps)`);
      console.log(`Tools Used: ${report.toolCallsObserved.join(" -> ") || "(none)"}`);
      console.log(
        `Usage:      input=${report.result.totalUsage.inputTokens} (cacheRead=${report.result.totalUsage.cacheReadTokens ?? 0}), output=${report.result.totalUsage.outputTokens}`
      );
      console.log(
        `Est. Cost:  $${report.cost.totalCostUsd.toFixed(6)}${report.cost.unknownUsageTurns > 0 ? ` (incomplete: ${report.cost.unknownUsageTurns} turn(s) missing usage)` : ""}`
      );

      if (report.result.stopReason !== "completed") {
        const detail = redactSecrets(
          report.result.errorMessage ?? `Run terminated with stopReason="${report.result.stopReason}"`,
          apiKey
        );
        console.error(`[demo:live failed] stopReason=${report.result.stopReason}: ${detail}`);
        process.exitCode = 1;
        return;
      }

      console.log("\n--- Final Answer ---\n" + report.result.finalOutput);
    })
    .catch((err: unknown) => {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), apiKey);
      console.error(msg);
      process.exitCode = 1;
    });
}
