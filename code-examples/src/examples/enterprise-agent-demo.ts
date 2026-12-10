/**
 * End-to-End Case Study 2: Policy-Guarded Enterprise Transactional Agent (Ch14).
 *
 * Combines:
 * - Least-Agency Policy Hook (blocking irreversible `issue_refund` for HITL approval)
 * - Durable Checkpoint + Idempotent Effect Journal (no double refunds on replay)
 * - Event Sourcing (`JsonlEventStore`) + AG-UI SSE event stream translation
 */

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runAgentLoop } from "../core/agent-loop.js";
import { EventBus } from "../core/events.js";
import { ScriptedModelProvider } from "../core/mock-provider.js";
import type { RegisteredTool } from "../core/types.js";
import { encodeSseFrame, translateToAgUiEvent } from "../protocols/ag-ui-stream.js";
import {
  executeIdempotentEffect,
  FileCheckpointStore,
  type SessionCheckpoint,
} from "../runtime/durable-runner.js";
import { JsonlEventStore } from "../runtime/event-store.js";
import { createPolicyHook } from "../security/policy-engine.js";

export async function runEnterpriseRefundScenario(): Promise<{
  readonly firstStopReason: string;
  readonly secondStopReason: string;
  readonly refundExecutions: number;
  readonly storedEvents: number;
  readonly agUiFrames: number;
}> {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "enterprise-agent-demo-"));
  try {
    const checkpointStore = new FileCheckpointStore(stateDir);
    const eventStore = new JsonlEventStore(stateDir);
    let refundExecutions = 0;

    const sessionId = "refund-order-9042";
    let checkpoint: SessionCheckpoint = {
      sessionId,
      status: "running",
      messages: [{ role: "user", content: "Refund order ORD-9042 for $180 due to damaged item." }],
      completedEffects: {},
      updatedAt: new Date().toISOString(),
    };

    const lookupOrderTool: RegisteredTool = {
      definition: {
        name: "lookup_order",
        description: "Look up order details by order ID.",
        parameters: {
          type: "object",
          properties: { orderId: { type: "string", description: "Order identifier" } },
          required: ["orderId"],
        },
        sideEffect: "read_only",
      },
      async execute(args) {
        return {
          output: JSON.stringify({ orderId: args.orderId, amountUsd: 180, status: "delivered" }),
        };
      },
    };

    const issueRefundTool: RegisteredTool = {
      definition: {
        name: "issue_refund",
        description: "Issue an irreversible payment refund to customer.",
        parameters: {
          type: "object",
          properties: {
            orderId: { type: "string", description: "Order identifier" },
            amountUsd: { type: "number", description: "Refund amount in USD" },
          },
          required: ["orderId", "amountUsd"],
        },
        sideEffect: "irreversible",
      },
      async execute(args) {
        const key = `refund:${String(args.orderId)}:${String(args.amountUsd)}`;
        const execOut = await executeIdempotentEffect(checkpointStore, checkpoint, key, async () => {
          refundExecutions++;
          return { output: `Refunded $${args.amountUsd} for ${args.orderId} (tx=TX-8821)` };
        });
        checkpoint = execOut.checkpoint;
        return execOut.result;
      },
    };

    const tools = [lookupOrderTool, issueRefundTool];
    const agUiFrames: string[] = [];
    const bus = new EventBus();
    bus.subscribe(async (ev) => {
      await eventStore.append(ev);
      const ag = translateToAgUiEvent(ev);
      if (ag) agUiFrames.push(encodeSseFrame(ag));
    });

    // Phase 1: Agent inspects order, then requests irreversible refund -> interrupted for HITL
    const phase1Provider = new ScriptedModelProvider([
      {
        finishReason: "tool_calls",
        usage: { inputTokens: 400, outputTokens: 30 },
        message: {
          role: "assistant",
          content: "Checking order ORD-9042 first.",
          toolCalls: [{ id: "tc-lookup", name: "lookup_order", arguments: { orderId: "ORD-9042" } }],
        },
      },
      {
        finishReason: "tool_calls",
        usage: { inputTokens: 520, outputTokens: 35 },
        message: {
          role: "assistant",
          content: "Order verified. Issuing $180 refund.",
          toolCalls: [
            { id: "tc-refund", name: "issue_refund", arguments: { orderId: "ORD-9042", amountUsd: 180 } },
          ],
        },
      },
    ]);

    const run1 = await runAgentLoop(checkpoint.messages, {
      sessionId,
      model: "enterprise-sim-v1",
      systemPrompt: "Verify order records before initiating any refund.",
      provider: phase1Provider,
      tools,
      eventBus: bus,
      hooks: createPolicyHook({ toolDefinitions: tools.map((t) => t.definition) }),
    });

    // Persist paused checkpoint awaiting human approval
    checkpoint = {
      ...checkpoint,
      status: "waiting_human_approval",
      messages: run1.messages,
      pendingToolCall: {
        id: "tc-refund",
        name: "issue_refund",
        arguments: { orderId: "ORD-9042", amountUsd: 180 },
      },
      pendingReason: run1.errorMessage,
      updatedAt: new Date().toISOString(),
    };
    await checkpointStore.save(checkpoint);

    // Phase 2: Human clicks Approve -> process resumes from checkpoint with approvedCallIds
    const loaded = await checkpointStore.load(sessionId);
    if (!loaded?.pendingToolCall) throw new Error("Checkpoint missing pendingToolCall");

    // Re-run approved tool once (and verify a simulated duplicate call replays idempotently)
    const approvedResult = await issueRefundTool.execute(loaded.pendingToolCall.arguments, {
      sessionId,
      step: 3,
    });
    await issueRefundTool.execute(loaded.pendingToolCall.arguments, { sessionId, step: 3 });

    const resumedMessages = [
      ...loaded.messages,
      {
        role: "tool" as const,
        toolCallId: loaded.pendingToolCall.id,
        toolName: loaded.pendingToolCall.name,
        content: approvedResult.output,
      },
    ];

    const phase2Provider = new ScriptedModelProvider([
      {
        finishReason: "stop",
        usage: { inputTokens: 600, outputTokens: 40 },
        message: {
          role: "assistant",
          content: "Human approval received. Refund of $180 for ORD-9042 completed (TX-8821).",
        },
      },
    ]);

    const run2 = await runAgentLoop(resumedMessages, {
      sessionId,
      model: "enterprise-sim-v1",
      systemPrompt: "Verify order records before initiating any refund.",
      provider: phase2Provider,
      tools,
      eventBus: bus,
      hooks: createPolicyHook({
        toolDefinitions: tools.map((t) => t.definition),
        approvedCallIds: new Set(["tc-refund"]),
      }),
    });

    const storedEvents = (await eventStore.readAll(sessionId)).length;

    return {
      firstStopReason: run1.stopReason,
      secondStopReason: run2.stopReason,
      refundExecutions,
      storedEvents,
      agUiFrames: agUiFrames.length,
    };
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = await runEnterpriseRefundScenario();
  console.log(JSON.stringify(out, null, 2));
}
