import { pathToFileURL } from "node:url";
import { composeHooks } from "../core/hooks.js";
import { createPolicyHook } from "../security/policy-engine.js";
import {
  AttentionInbox,
  evaluateAttention,
  VersionedArtifactStore,
} from "../interaction/attention-and-artifact.js";
import {
  createInteractionExecutionHook,
  InteractionCommandQueue,
  InteractionRequestStore,
} from "../interaction/interaction-controller.js";
import {
  SharedResourceControl,
  StaleControlEpochError,
} from "../interaction/resource-control.js";
import { HeadlessUiIntentAdapter } from "../interaction/ui-intent.js";

export interface InteractionDemoSummary {
  readonly steeringDuplicateDetected: boolean;
  readonly mobileApprovalAccepted: boolean;
  readonly desktopStaleApprovalReason: string;
  readonly irreversibleAlwaysBlocked: boolean;
  readonly questionExecutableAsGrant: boolean;
  readonly revokedToolBlockedAtExecution: boolean;
  readonly staleEpochAgentClickBlocked: boolean;
  readonly postReleaseDomRefVersion: number;
  readonly secretLeakedInEvents: boolean;
  readonly canvasConflictDetected: boolean;
  readonly headlessConfirmDefault: boolean;
  readonly snoozedThreadWokeUp: boolean;
  readonly finalApprovalStatus: string;
}

export async function runInteractionEngineeringDemo(): Promise<InteractionDemoSummary> {
  const now = 1_765_800_000_000;
  const sessionId = "sess-ch14-interaction";
  const runId = "run-01";

  // 1. Command-identified steering queue: network retry vs distinct input
  const queue = new InteractionCommandQueue();
  queue.enqueue("cmd-steer-1", "steer", "Keep existing DB schema intact", now);
  const retry = queue.enqueue("cmd-steer-1", "steer", "Keep existing DB schema intact", now + 50);

  // 2. Control-plane Request Store: Question vs Approval vs Out-of-Band Secret
  const store = new InteractionRequestStore();
  store.createQuestion({
    id: "req-q1",
    sessionId,
    runId,
    title: "Select target environment",
    prompt: "Which environment should be targeted?",
    options: ["staging", "production"],
    responseCapability: "live",
    now,
    ttlMs: 300_000,
  });
  const qRes = store.answerQuestion({
    commandId: "cmd-q1",
    requestId: "req-q1",
    value: "production",
    actorId: "keith@desktop",
    now: now + 100,
  });

  const approval = store.createApproval({
    id: "req-ap1",
    sessionId,
    runId,
    title: "Approve production refund $240",
    callId: "call-refund-9042",
    toolName: "issue_refund",
    arguments: { orderId: "ORD-9042", amountUsd: 240 },
    expectedStateHash: "order-paid-v1",
    irreversible: true,
    responseCapability: "live",
    now: now + 200,
    ttlMs: 600_000,
  });

  // Policy guard: irreversible action forbids "always" scope
  const alwaysAttempt = store.approve({
    commandId: "cmd-ap-always",
    requestId: approval.id,
    scope: "always",
    expectedArgsHash: approval.argsHash,
    liveStateHash: "order-paid-v1",
    trustedActorId: "keith@mobile",
    now: now + 300,
  });

  // Mobile approves once; Desktop races with stale duplicate
  const mobileRes = store.approve({
    commandId: "cmd-ap-mobile",
    requestId: approval.id,
    scope: "once",
    expectedArgsHash: approval.argsHash,
    liveStateHash: "order-paid-v1",
    trustedActorId: "keith@mobile",
    now: now + 400,
  });
  const desktopRace = store.approve({
    commandId: "cmd-ap-desktop",
    requestId: approval.id,
    scope: "once",
    expectedArgsHash: approval.argsHash,
    liveStateHash: "order-paid-v1",
    trustedActorId: "keith@desktop",
    now: now + 450,
  });
  store.recordDeliveryOutcome(approval.id, true, now + 500);
  const finalApproval = store.markExecuted(approval.id, now + 600, "TX-9042");

  // 2b. Immediate capability revocation wired directly into preToolUse execution path
  const revocableApproval = store.createApproval({
    id: "req-ap-revoke",
    sessionId,
    runId,
    title: "Write production config",
    callId: "call-cfg-1",
    toolName: "write_config",
    arguments: { key: "timeout_ms", value: 3000 },
    expectedStateHash: "cfg-v1",
    irreversible: false,
    responseCapability: "live",
    now: now + 610,
    ttlMs: 600_000,
  });
  const revocableRes = store.approve({
    commandId: "cmd-ap-cfg",
    requestId: revocableApproval.id,
    scope: "once",
    expectedArgsHash: revocableApproval.argsHash,
    liveStateHash: "cfg-v1",
    trustedActorId: "keith@desktop",
    now: now + 620,
  });
  store.recordDeliveryOutcome(revocableApproval.id, true, now + 630);
  store.revokeCapability(sessionId, "write_config", "stop editing prod config", now + 640);
  const executionHook = composeHooks(
    createInteractionExecutionHook(store, { now: () => now + 650 }),
    createPolicyHook({
      toolDefinitions: [
        {
          name: "write_config",
          description: "Write config",
          sideEffect: "write_local",
          parameters: { type: "object", properties: {} },
        },
      ],
      approvalGrants: revocableRes.grant ? [revocableRes.grant] : [],
      now: () => now + 650,
    })
  );
  const revokeDecision = await executionHook.preToolUse!({
    sessionId,
    step: 1,
    toolCall: { id: "call-cfg-1", name: "write_config", arguments: { key: "timeout_ms", value: 3000 } },
    messages: [],
    phase: "execute",
  });
  const revokedToolBlockedAtExecution = revokeDecision.action === "deny";

  // 3. Shared browser control lease: release back to agent bumps epoch & domRefVersion;
  //    test stale epoch WITH matching actor ("agent") & current domRefVersion so epoch itself blocks it.
  const browser = new SharedResourceControl("preview-tab-1");
  const agentLease = browser.captureAgentLease();
  await browser.take("human");
  const afterRelease = await browser.releaseToAgent();
  let staleEpochAgentClickBlocked = false;
  try {
    await browser.runGuarded("agent", agentLease.epoch, async () => "clicked", afterRelease.domRefVersion);
  } catch (err) {
    staleEpochAgentClickBlocked = err instanceof StaleControlEpochError;
  }

  // 4. Out-of-band SecretRef: secret never leaks into fact events
  const secretValue = "SUPER_SECRET_2FA_TOKEN_9981";
  store.createSecretRequest({
    id: "req-sec-1",
    sessionId,
    runId,
    title: "Enter registry token",
    purpose: "Publish private package",
    delivery: "tool_only",
    now: now + 700,
    ttlMs: 120_000,
  });
  const secRes = store.submitSecretOutOfBand({
    commandId: "cmd-sec-1",
    requestId: "req-sec-1",
    secretValue,
    trustedActorId: "keith@desktop",
    now: now + 750,
  });
  if (secRes.secretRef) {
    store.consumeSecretRef(secRes.secretRef, sessionId, "req-sec-1", now + 800);
  }
  const serializedEvents = JSON.stringify(store.getEvents());
  const secretLeakedInEvents = serializedEvents.includes(secretValue);

  // 5. Direct-manipulation Canvas revision conflict
  const canvas = new VersionedArtifactStore({
    id: "checkout-canvas",
    revision: 42,
    nodes: { "btn-pay": { id: "btn-pay", x: 100, y: 200, text: "Pay" } },
  });
  canvas.applyHumanDirectEdit("btn-pay", { x: 130 });
  const staleProposal = canvas.commitEdit({
    artifactId: "checkout-canvas",
    baseRevision: 42,
    operations: [{ op: "move", nodeId: "btn-pay", dx: 12, dy: 0 }],
  });

  // 6. Headless fail-closed UI intent + Attention inbox early wake-up
  const headlessUi = new HeadlessUiIntentAdapter();
  const headlessConfirmDefault = await headlessUi.confirm("Run migration?", "Drop legacy table");

  const inbox = new AttentionInbox();
  inbox.upsert({
    threadId: "thread-bg-1",
    bucket: "active",
    pendingRequestCount: 0,
    hasError: false,
    isWorking: true,
  });
  inbox.snooze("thread-bg-1", now + 3_600_000, now + 900);
  const woke = inbox.upsert({
    threadId: "thread-bg-1",
    bucket: "snoozed",
    pendingRequestCount: 1,
    hasError: false,
    isWorking: false,
  });
  // Verify notification gate deduplication
  const seen = new Set<string>();
  const firstPush = evaluateAttention({
    eventId: "ev-ap-1",
    kind: "irreversible_request",
    isForeground: false,
    isInitialHydration: false,
    alreadyNotifiedIds: seen,
  });
  if (firstPush === "escalate") seen.add("ev-ap-1");

  return {
    steeringDuplicateDetected: retry.receipt.status === "duplicate",
    mobileApprovalAccepted: mobileRes.receipt.accepted && mobileRes.grant !== undefined,
    desktopStaleApprovalReason: desktopRace.receipt.reason ?? "",
    irreversibleAlwaysBlocked: !alwaysAttempt.receipt.accepted,
    questionExecutableAsGrant: store.canExecuteApprovedGrant(qRes.request?.id ?? "req-q1", now + 150),
    revokedToolBlockedAtExecution,
    staleEpochAgentClickBlocked,
    postReleaseDomRefVersion: afterRelease.domRefVersion,
    secretLeakedInEvents,
    canvasConflictDetected: !staleProposal.ok && staleProposal.reason === "revision_conflict",
    headlessConfirmDefault,
    snoozedThreadWokeUp: woke.bucket === "active",
    finalApprovalStatus: finalApproval.status,
  };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectEntry) {
  runInteractionEngineeringDemo()
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
