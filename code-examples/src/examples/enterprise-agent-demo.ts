/**
 * End-to-End Case Study 2: Policy-Guarded Enterprise Transactional Agent (Ch15).
 *
 * Exercises the FULL pause -> disk reload -> cryptographic HITL approval -> resume ->
 * idempotent replay path:
 * 1. Phase 1 inspects order, requests irreversible `issue_refund`, is blocked by `createPolicyHook`,
 *    and captures the REAL blocked tool call from `EventBus` into an atomic checkpoint on disk.
 * 2. Phase 2 creates a brand-new `FileCheckpointStore` & `JsonlEventStore` (simulating a fresh
 *    process), reloads the checkpoint from disk, mints an action-bound single-use `ApprovalGrant`,
 *    and resumes `runAgentLoop` so the approved refund passes through `preToolUse` AND `EventBus`.
 * 3. A simulated duplicate replay against the reloaded disk store confirms `refundExecutions === 1`.
 */

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runAgentLoop } from "../core/agent-loop.js";
import { EventBus } from "../core/events.js";
import { ScriptedModelProvider } from "../core/mock-provider.js";
import type { RegisteredTool, ToolCall } from "../core/types.js";
import { createAgUiTranslator, encodeSseFrame } from "../protocols/ag-ui-stream.js";
import {
  executeIdempotentEffect,
  FileCheckpointStore,
  type SessionCheckpoint,
} from "../runtime/durable-runner.js";
import { JsonlEventStore } from "../runtime/event-store.js";
import { createApprovalGrant, createPolicyHook } from "../security/policy-engine.js";

export async function runEnterpriseRefundScenario(): Promise<{
  readonly firstStopReason: string;
  readonly secondStopReason: string;
  readonly refundExecutions: number;
  readonly storedEvents: number;
  readonly agUiFrames: number;
  readonly finalCheckpointStatus: string;
}> {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "enterprise-agent-demo-"));
  try {
    const sessionId = "refund-order-9042";
    const refundRequestId = "REQ-9042";
    let refundExecutions = 0;

    const buildTools = (store: FileCheckpointStore, fallbackCp: SessionCheckpoint): RegisteredTool[] => {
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
          description: "Issue an irreversible payment refund for a specific refund request ID.",
          parameters: {
            type: "object",
            properties: {
              requestId: { type: "string", description: "Business refund ticket/request ID" },
              orderId: { type: "string", description: "Order identifier" },
              amountUsd: { type: "number", description: "Refund amount in USD" },
            },
            required: ["requestId", "orderId", "amountUsd"],
          },
          sideEffect: "irreversible",
        },
        async execute(args) {
          // Key by immutable business request ID—NOT by mutable amount—so amount tampering cannot create a second refund.
          const key = `refund-req:${String(args.requestId)}`;
          const execOut = await executeIdempotentEffect(store, fallbackCp, key, async () => {
            refundExecutions++;
            return {
              output: `Refunded $${args.amountUsd} for ${args.orderId} (req=${args.requestId}, tx=TX-8821)`,
            };
          });
          return execOut.result;
        },
      };

      return [lookupOrderTool, issueRefundTool];
    };

    // ================= PHASE 1 (Process Instance A) =================
    const storeA = new FileCheckpointStore(stateDir);
    const eventStoreA = new JsonlEventStore(stateDir);
    const initialCp: SessionCheckpoint = {
      sessionId,
      status: "running",
      messages: [
        { role: "user", content: "Refund order ORD-9042 (ticket REQ-9042) for $180 due to damaged item." },
      ],
      completedEffects: {},
      updatedAt: new Date().toISOString(),
    };
    await storeA.save(initialCp);

    const toolsA = buildTools(storeA, initialCp);
    const agUiFrames: string[] = [];
    let capturedBlockedCall: ToolCall | undefined;

    const busA = new EventBus();
    const translatePhase1 = createAgUiTranslator("run-phase-1");
    busA.subscribe(async (ev) => {
      await eventStoreA.append(ev);
      if (ev.type === "tool_call_blocked" && ev.requiresApproval) {
        capturedBlockedCall = ev.toolCall;
      }
      for (const ag of translatePhase1(ev)) {
        agUiFrames.push(encodeSseFrame(ag));
      }
    });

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
          content: "Order verified. Requesting $180 refund for REQ-9042.",
          toolCalls: [
            {
              id: "tc-refund",
              name: "issue_refund",
              arguments: { requestId: refundRequestId, orderId: "ORD-9042", amountUsd: 180 },
            },
          ],
        },
      },
    ]);

    const run1 = await runAgentLoop(initialCp.messages, {
      sessionId,
      model: "enterprise-sim-v1",
      systemPrompt: "Verify order records before initiating any refund.",
      provider: phase1Provider,
      tools: toolsA,
      eventBus: busA,
      hooks: createPolicyHook({ toolDefinitions: toolsA.map((t) => t.definition) }),
    });

    if (!capturedBlockedCall) {
      throw new Error("Expected Phase 1 to emit a tool_call_blocked approval event.");
    }

    // Persist paused checkpoint derived strictly from the real blocked event (no hardcoding).
    // Strip the trailing unexecuted assistant tool-call turn so Phase 2 replays cleanly upon approval.
    const historyBeforeBlockedTurn = run1.messages.slice(0, -1);
    await storeA.save({
      ...initialCp,
      status: "waiting_human_approval",
      messages: historyBeforeBlockedTurn,
      pendingToolCall: capturedBlockedCall,
      pendingReason: run1.errorMessage,
      updatedAt: new Date().toISOString(),
    });

    // ================= PHASE 2 (Simulated Fresh Process Instance B) =================
    const storeB = new FileCheckpointStore(stateDir);
    const eventStoreB = new JsonlEventStore(stateDir);
    const loaded = await storeB.load(sessionId);
    if (!loaded?.pendingToolCall) throw new Error("Reloaded checkpoint missing pendingToolCall");

    // Human inspects structured toolName + arguments and mints a single-use bound ApprovalGrant
    const grant = createApprovalGrant({
      sessionId,
      callId: loaded.pendingToolCall.id,
      toolName: loaded.pendingToolCall.name,
      arguments: loaded.pendingToolCall.arguments,
      approvedBy: "finance-reviewer@example.com",
    });

    const toolsB = buildTools(storeB, loaded);
    const busB = new EventBus();
    const translatePhase2 = createAgUiTranslator("run-phase-2");
    busB.subscribe(async (ev) => {
      await eventStoreB.append(ev);
      for (const ag of translatePhase2(ev)) {
        agUiFrames.push(encodeSseFrame(ag));
      }
    });

    // Resumed loop re-issues the exact approved tool call -> passes through createPolicyHook & EventBus
    const phase2Provider = new ScriptedModelProvider([
      {
        finishReason: "tool_calls",
        usage: { inputTokens: 540, outputTokens: 35 },
        message: {
          role: "assistant",
          content: "Executing human-approved refund for REQ-9042.",
          toolCalls: [loaded.pendingToolCall],
        },
      },
      {
        finishReason: "stop",
        usage: { inputTokens: 610, outputTokens: 40 },
        message: {
          role: "assistant",
          content: "Human approval verified. Refund of $180 for ORD-9042 completed (TX-8821).",
        },
      },
    ]);

    const run2 = await runAgentLoop(loaded.messages, {
      sessionId,
      model: "enterprise-sim-v1",
      systemPrompt: "Verify order records before initiating any refund.",
      provider: phase2Provider,
      tools: toolsB,
      eventBus: busB,
      hooks: createPolicyHook({
        toolDefinitions: toolsB.map((t) => t.definition),
        approvalGrants: [grant],
      }),
    });

    if (run2.stopReason !== "completed") {
      throw new Error(`Expected Phase 2 to complete cleanly, got: ${run2.stopReason}`);
    }

    // Verify from a fresh store instance (`storeC`) that the refund outcome is persisted on disk
    // and that a crash-retry idempotent replay NEVER invokes a live payment callback.
    const storeC = new FileCheckpointStore(stateDir);
    const reloadedAfterRun2 = await storeC.load(sessionId);
    const refundKey = `refund-req:${String(loaded.pendingToolCall.arguments.requestId)}`;
    if (!reloadedAfterRun2?.completedEffects[refundKey]) {
      throw new Error(`Expected cached idempotency record "${refundKey}" on disk after Phase 2.`);
    }
    const replayCheck = await executeIdempotentEffect(
      storeC,
      reloadedAfterRun2,
      refundKey,
      async () => {
        throw new Error("Replay fault: live refund callback MUST NOT run when cached on disk.");
      }
    );
    if (!replayCheck.replayed) {
      throw new Error("Expected crash-retry replayCheck.replayed === true.");
    }

    // Finalize checkpoint state cleanly only after Phase 2 and persistence verification succeed
    const finalCp: SessionCheckpoint = {
      ...replayCheck.checkpoint,
      status: "completed",
      messages: run2.messages,
      pendingToolCall: undefined,
      pendingReason: undefined,
      updatedAt: new Date().toISOString(),
    };
    await storeC.save(finalCp);

    const allStoredEvents = await eventStoreB.readAll(sessionId);

    return {
      firstStopReason: run1.stopReason,
      secondStopReason: run2.stopReason,
      refundExecutions,
      storedEvents: allStoredEvents.length,
      agUiFrames: agUiFrames.length,
      finalCheckpointStatus: finalCp.status,
    };
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const out = await runEnterpriseRefundScenario();
  console.log(JSON.stringify(out, null, 2));
}
