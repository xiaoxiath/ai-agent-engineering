/**
 * OpenTelemetry GenAI Semantic Conventions In-Memory Tracer (Ch11).
 *
 * Aligns span names & attributes with `open-telemetry/semantic-conventions-genai` (Development):
 * - `gen_ai.operation.name`: "invoke_agent" | "chat" | "execute_tool"
 * - `gen_ai.provider.name`, `gen_ai.request.model`
 * - `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`
 * - `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_write.input_tokens`
 * - `gen_ai.response.finish_reasons` (`string[]`)
 * - Custom non-standard fields live under `agent.*` (never polluting reserved `gen_ai.*`)
 * - Multi-session safe: isolates root spans & tool spans by `sessionId` on a shared EventBus
 */

import { randomBytes } from "node:crypto";
import type { AgentEvent, EventBus } from "../core/events.js";

export type TelemetryAttributeValue = string | number | boolean | readonly string[];

export interface GenAiSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly startTimeMs: number;
  endTimeMs?: number;
  readonly attributes: Record<string, TelemetryAttributeValue>;
  status: "ok" | "error";
}

function hexId(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

export class GenAiTelemetryCollector {
  readonly spans: GenAiSpan[] = [];
  private readonly captureContent: boolean;
  private readonly providerName: string;
  private readonly activeRoots = new Map<string, GenAiSpan>();
  private readonly inflightTools = new Map<string, GenAiSpan>();
  private readonly inflightChats = new Map<string, { readonly startTimeMs: number; readonly channel?: string }>();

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
        const attrs: Record<string, TelemetryAttributeValue> = {
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.provider.name": this.providerName,
          "gen_ai.request.model": event.model,
          "agent.session.id": event.sessionId,
        };
        // Per OTel GenAI registry, emit `gen_ai.agent.invocation.root: true` ONLY for root invocations.
        if (event.isRoot !== false) {
          attrs["gen_ai.agent.invocation.root"] = true;
        }
        const root: GenAiSpan = {
          traceId: hexId(16),
          spanId: hexId(8),
          name: "invoke_agent",
          startTimeMs: event.timestamp,
          status: "ok",
          attributes: attrs,
        };
        this.activeRoots.set(event.sessionId, root);
        this.spans.push(root);
        break;
      }

      case "model_call_started": {
        this.inflightChats.set(`${event.sessionId}::${event.step}`, {
          startTimeMs: event.timestamp,
          channel: event.channel,
        });
        break;
      }

      case "model_call_failed": {
        const root = this.activeRoots.get(event.sessionId);
        if (!root) return;
        const chatKey = `${event.sessionId}::${event.step}`;
        const inflight = this.inflightChats.get(chatKey);
        this.inflightChats.delete(chatKey);
        const startTimeMs = inflight?.startTimeMs ?? Math.max(0, event.timestamp - event.durationMs);
        const attrs: Record<string, TelemetryAttributeValue> = {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": this.providerName,
          "gen_ai.request.model": event.model,
          "agent.step": event.step,
          "agent.chat.duration_ms": event.durationMs,
          "error.type": event.errorCode,
        };
        const channel = event.channel ?? inflight?.channel;
        if (channel) attrs["agent.channel"] = channel;
        if (event.statusCode !== undefined) attrs["http.response.status_code"] = event.statusCode;
        this.spans.push({
          traceId: root.traceId,
          spanId: hexId(8),
          parentSpanId: root.spanId,
          name: `chat ${event.model}`,
          startTimeMs,
          endTimeMs: event.timestamp,
          status: "error",
          attributes: attrs,
        });
        break;
      }

      case "model_responded": {
        const root = this.activeRoots.get(event.sessionId);
        if (!root) return;
        const chatKey = `${event.sessionId}::${event.step}`;
        const inflight = this.inflightChats.get(chatKey);
        this.inflightChats.delete(chatKey);
        const durationMs =
          event.durationMs ?? (inflight ? Math.max(0, event.timestamp - inflight.startTimeMs) : 0);
        const startTimeMs = inflight?.startTimeMs ?? Math.max(0, event.timestamp - durationMs);
        const attrs: Record<string, TelemetryAttributeValue> = {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": this.providerName,
          "gen_ai.request.model": event.model,
          "gen_ai.usage.input_tokens": event.usage.inputTokens,
          "gen_ai.usage.output_tokens": event.usage.outputTokens,
          "gen_ai.response.finish_reasons": [event.finishReason],
          "agent.step": event.step,
          "agent.chat.duration_ms": durationMs,
        };
        const channel = event.channel ?? inflight?.channel;
        if (channel) attrs["agent.channel"] = channel;
        if (event.usage.cacheReadTokens !== undefined) {
          attrs["gen_ai.usage.cache_read.input_tokens"] = event.usage.cacheReadTokens;
        }
        if (event.usage.cacheWriteTokens !== undefined) {
          attrs["gen_ai.usage.cache_write.input_tokens"] = event.usage.cacheWriteTokens;
        }
        if (this.captureContent) {
          attrs["agent.output.preview"] = event.contentPreview;
        }
        this.spans.push({
          traceId: root.traceId,
          spanId: hexId(8),
          parentSpanId: root.spanId,
          name: `chat ${event.model}`,
          startTimeMs,
          endTimeMs: event.timestamp,
          status: event.finishReason === "error" || event.finishReason === "content_filter" ? "error" : "ok",
          attributes: attrs,
        });
        break;
      }

      case "tool_call_started": {
        const root = this.activeRoots.get(event.sessionId);
        if (!root) return;
        const attrs: Record<string, TelemetryAttributeValue> = {
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": event.toolCall.name,
          "gen_ai.tool.call.id": event.toolCall.id,
        };
        if (this.captureContent) {
          attrs["agent.tool.call.arguments"] = JSON.stringify(event.toolCall.arguments);
        }
        const span: GenAiSpan = {
          traceId: root.traceId,
          spanId: hexId(8),
          parentSpanId: root.spanId,
          name: `execute_tool ${event.toolCall.name}`,
          startTimeMs: event.timestamp,
          status: "ok",
          attributes: attrs,
        };
        this.inflightTools.set(`${event.sessionId}::${event.toolCall.id}`, span);
        this.spans.push(span);
        break;
      }

      case "tool_call_completed": {
        const key = `${event.sessionId}::${event.toolCall.id}`;
        const span = this.inflightTools.get(key);
        if (span) {
          span.endTimeMs = event.timestamp;
          span.status = event.result.isError ? "error" : "ok";
          span.attributes["agent.tool.duration_ms"] = event.durationMs;
          this.inflightTools.delete(key);
        }
        break;
      }

      case "run_finished": {
        const root = this.activeRoots.get(event.sessionId);
        if (root) {
          root.endTimeMs = event.timestamp;
          root.attributes["agent.stop_reason"] = event.stopReason;
          root.attributes["agent.steps"] = event.steps;
          if (event.stopReason === "error" || event.stopReason === "doom_loop") {
            root.status = "error";
          }
          this.activeRoots.delete(event.sessionId);
        }
        break;
      }
    }
  }
}
