/**
 * OpenTelemetry GenAI Semantic Conventions Tracer (Ch11).
 *
 * Aligns span names & attributes with `open-telemetry/semantic-conventions-genai`:
 * - `gen_ai.operation.name`: "invoke_agent" | "chat" | "execute_tool"
 * - `gen_ai.provider.name`, `gen_ai.request.model`
 * - `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`
 * - Privacy by default: prompt/tool payloads are omitted unless `captureContent: true`
 */

import { randomBytes } from "node:crypto";
import type { AgentEvent, EventBus } from "../core/events.js";

export interface GenAiSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly startTimeMs: number;
  endTimeMs?: number;
  readonly attributes: Record<string, string | number | boolean>;
  status: "ok" | "error";
}

function hexId(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

export class GenAiTelemetryCollector {
  readonly spans: GenAiSpan[] = [];
  private readonly captureContent: boolean;
  private readonly providerName: string;
  private rootSpan?: GenAiSpan;
  private readonly inflightTools = new Map<string, GenAiSpan>();

  constructor(opts: { readonly providerName: string; readonly captureContent?: boolean }) {
    this.providerName = opts.providerName;
    this.captureContent = opts.captureContent ?? false;
  }

  attach(bus: EventBus): () => void {
    return bus.subscribe((event) => this.onEvent(event));
  }

  private onEvent(event: AgentEvent): void {
    switch (event.type) {
      case "run_started": {
        this.rootSpan = {
          traceId: hexId(16),
          spanId: hexId(8),
          name: `invoke_agent ${event.sessionId}`,
          startTimeMs: event.timestamp,
          status: "ok",
          attributes: {
            "gen_ai.operation.name": "invoke_agent",
            "gen_ai.provider.name": this.providerName,
            "gen_ai.request.model": event.model,
            "gen_ai.agent.invocation.root": true,
          },
        };
        this.spans.push(this.rootSpan);
        break;
      }

      case "model_responded": {
        if (!this.rootSpan) return;
        const attrs: Record<string, string | number | boolean> = {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": this.providerName,
          "gen_ai.usage.input_tokens": event.usage.inputTokens,
          "gen_ai.usage.output_tokens": event.usage.outputTokens,
          "gen_ai.response.finish_reasons": event.finishReason,
        };
        if (event.usage.cacheReadTokens !== undefined) {
          attrs["gen_ai.usage.cache_read_input_tokens"] = event.usage.cacheReadTokens;
        }
        if (this.captureContent) {
          attrs["gen_ai.output.preview"] = event.contentPreview;
        }
        this.spans.push({
          traceId: this.rootSpan.traceId,
          spanId: hexId(8),
          parentSpanId: this.rootSpan.spanId,
          name: `chat step=${event.step}`,
          startTimeMs: event.timestamp,
          endTimeMs: event.timestamp,
          status: event.finishReason === "error" ? "error" : "ok",
          attributes: attrs,
        });
        break;
      }

      case "tool_call_started": {
        if (!this.rootSpan) return;
        const attrs: Record<string, string | number | boolean> = {
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": event.toolCall.name,
          "gen_ai.tool.call.id": event.toolCall.id,
        };
        if (this.captureContent) {
          attrs["gen_ai.tool.call.arguments"] = JSON.stringify(event.toolCall.arguments);
        }
        const span: GenAiSpan = {
          traceId: this.rootSpan.traceId,
          spanId: hexId(8),
          parentSpanId: this.rootSpan.spanId,
          name: `execute_tool ${event.toolCall.name}`,
          startTimeMs: event.timestamp,
          status: "ok",
          attributes: attrs,
        };
        this.inflightTools.set(event.toolCall.id, span);
        this.spans.push(span);
        break;
      }

      case "tool_call_completed": {
        const span = this.inflightTools.get(event.toolCall.id);
        if (span) {
          span.endTimeMs = event.timestamp;
          span.status = event.result.isError ? "error" : "ok";
          span.attributes["gen_ai.tool.duration_ms"] = event.durationMs;
          this.inflightTools.delete(event.toolCall.id);
        }
        break;
      }

      case "run_finished": {
        if (this.rootSpan) {
          this.rootSpan.endTimeMs = event.timestamp;
          this.rootSpan.attributes["agent.stop_reason"] = event.stopReason;
          this.rootSpan.attributes["agent.steps"] = event.steps;
          if (event.stopReason === "error" || event.stopReason === "doom_loop") {
            this.rootSpan.status = "error";
          }
        }
        break;
      }
    }
  }
}
