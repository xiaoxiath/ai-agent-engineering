import test from "node:test";
import assert from "node:assert/strict";
import { runAgentLoop } from "../src/core/agent-loop.js";
import { EventBus } from "../src/core/events.js";
import { composeHooks } from "../src/core/hooks.js";
import type { ModelProvider, RegisteredTool } from "../src/core/types.js";
import { createPolicyHook } from "../src/security/policy-engine.js";
import {
  applyDisclosurePolicy,
  AttentionInbox,
  evaluateAttention,
  NonBlockingDisplayChannel,
  VersionedArtifactStore,
} from "../src/interaction/attention-and-artifact.js";
import {
  createInteractionExecutionHook,
  InteractionCommandQueue,
  InteractionRequestStore,
} from "../src/interaction/interaction-controller.js";
import {
  SharedResourceControl,
  StaleControlEpochError,
} from "../src/interaction/resource-control.js";
import {
  HeadlessUiIntentAdapter,
  JsonlRpcUiIntentAdapter,
} from "../src/interaction/ui-intent.js";
import { runInteractionEngineeringDemo } from "../src/examples/interaction-agent-demo.js";

test("H01-H02 & H04: Command queue deduplicates retries, rejects ID conflicts, keeps distinct sends, and guards stale edits", () => {
  const queue = new InteractionCommandQueue();
  const first = queue.enqueue("cmd-1", "steer", "Keep schema", 1000);
  const retry = queue.enqueue("cmd-1", "steer", "Keep schema", 1050);
  const conflict = queue.enqueue("cmd-1", "follow_up", "Different payload", 1075);
  const intentionalSecond = queue.enqueue("cmd-2", "steer", "Keep schema", 1100);

  assert.equal(first.receipt.status, "applied");
  assert.equal(retry.receipt.status, "duplicate");
  assert.equal(conflict.receipt.accepted, false);
  assert.equal(conflict.receipt.reason, "command_id_conflict");
  assert.equal(intentionalSecond.receipt.status, "applied");
  assert.equal(queue.listQueued("steer").length, 2);

  // Edit before consumption succeeds
  const editOk = queue.editQueued("cmd-1", first.item!.revision, "Keep schema + add index");
  assert.equal(editOk.ok, true);

  // Consume from another device, then attempt stale edit -> rejected while preserving user draft
  const consumed = queue.consumeNext("steer");
  assert.equal(consumed?.commandId, "cmd-1");
  assert.equal(consumed?.text, "Keep schema + add index");

  const staleEdit = queue.editQueued("cmd-1", editOk.ok ? editOk.item.revision : 0, "User late draft");
  assert.equal(staleEdit.ok, false);
  if (!staleEdit.ok) {
    assert.equal(staleEdit.reason, "already_consumed");
    assert.equal(staleEdit.preservedDraft, "User late draft");
  }
});

test("H03 & H05: Capability revocation blocks execution path via preToolUse hook, and questions NEVER mint executable grants", async () => {
  const store = new InteractionRequestStore();
  store.createQuestion({
    id: "q-env",
    sessionId: "s1",
    runId: "r1",
    title: "Choose environment",
    prompt: "Target env?",
    options: ["staging", "production"],
    responseCapability: "live",
    now: 1000,
    ttlMs: 60_000,
  });
  const qAns = store.answerQuestion({
    commandId: "c-q1",
    requestId: "q-env",
    value: "production",
    actorId: "alice",
    now: 1100,
  });
  assert.equal(qAns.receipt.accepted, true);
  assert.equal(store.canExecuteApprovedGrant("q-env", 1150), false);
  store.recordDeliveryOutcome("q-env", true, 1120);
  assert.throws(() => store.markExecuted("q-env", 1150, "REC-Q1"), /Only approval requests/);

  // Reusing question commandId for a different command is rejected as command_id_conflict
  const ap = store.createApproval({
    id: "ap-db",
    sessionId: "s1",
    runId: "r1",
    title: "Run DB migration",
    callId: "call-1",
    toolName: "db_write",
    arguments: { sql: "ALTER TABLE users ADD COLUMN role TEXT" },
    expectedStateHash: "db-v1",
    irreversible: false,
    responseCapability: "live",
    now: 1200,
    ttlMs: 60_000,
  });
  const reusedId = store.approve({
    commandId: "c-q1",
    requestId: ap.id,
    scope: "once",
    expectedArgsHash: ap.argsHash,
    liveStateHash: "db-v1",
    trustedActorId: "alice",
    now: 1220,
  });
  assert.equal(reusedId.receipt.accepted, false);
  assert.equal(reusedId.receipt.reason, "command_id_conflict");

  // Approve and deliver first, THEN revoke capability -> real runAgentLoop execution MUST be denied!
  const approved = store.approve({
    commandId: "c-ap-1",
    requestId: ap.id,
    scope: "once",
    expectedArgsHash: ap.argsHash,
    liveStateHash: "db-v1",
    trustedActorId: "alice",
    now: 1230,
  });
  assert.equal(approved.receipt.accepted, true);
  assert.ok(approved.grant);

  // Identical network retry of approve() returns duplicate status AND active grant
  const approveRetry = store.approve({
    commandId: "c-ap-1",
    requestId: ap.id,
    scope: "once",
    expectedArgsHash: ap.argsHash,
    liveStateHash: "db-v1",
    trustedActorId: "alice",
    now: 1235,
  });
  assert.equal(approveRetry.receipt.status, "duplicate");
  assert.equal(approveRetry.grant?.argsHash, approved.grant!.argsHash);

  store.recordDeliveryOutcome(ap.id, true, 1240);
  assert.equal(store.canExecuteApprovedGrant(ap.id, 1245), true);

  store.revokeCapability("s1", "db_write", "user said stop touching DB", 1250);
  assert.equal(store.canExecuteApprovedGrant(ap.id, 1260), false);
  assert.throws(() => store.markExecuted(ap.id, 1260, "TX-1"), /not executable/);

  // Wire into runAgentLoop: both the already-approved call AND an unapproved non-HITL call are blocked!
  let executedCount = 0;
  const dbTool: RegisteredTool = {
    definition: {
      name: "db_write",
      description: "Write DB",
      sideEffect: "write_local",
      parameters: { type: "object", properties: { sql: { type: "string", description: "SQL" } } },
    },
    async execute() {
      executedCount += 1;
      return { output: "mutated" };
    },
  };
  let turn = 0;
  const provider: ModelProvider = {
    name: "stub",
    async generate() {
      turn += 1;
      if (turn === 1) {
        return {
          message: {
            role: "assistant",
            content: "",
            toolCalls: [
              { id: "call-1", name: "db_write", arguments: { sql: "ALTER TABLE users ADD COLUMN role TEXT" } },
            ],
          },
          finishReason: "tool_calls",
          usage: { inputTokens: 10, outputTokens: 10 },
        };
      }
      return {
        message: { role: "assistant", content: "Stopped because db_write was revoked." },
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 10 },
      };
    },
  };

  const hooks = composeHooks(
    createInteractionExecutionHook(store, { now: () => 1260 }),
    createPolicyHook({
      toolDefinitions: [dbTool.definition],
      approvalGrants: [approved.grant!],
      now: () => 1260,
    })
  );
  const runResult = await runAgentLoop([{ role: "user", content: "run migration" }], {
    sessionId: "s1",
    model: "stub",
    systemPrompt: "sys",
    provider,
    tools: [dbTool],
    hooks,
  });
  assert.equal(executedCount, 0);
  assert.equal(runResult.stopReason, "completed");
  assert.ok(runResult.messages.some((m) => m.role === "tool" && m.isError && m.content.includes("revoked")));
});

test("H06-H09: Immutable args snapshot, unique requestId, atomic dual-device approval, delivery_failed suspension/redelivery, cancelByRun, decline & takeover", () => {
  const store = new InteractionRequestStore();

  // Invalid ttlMs rejected fail-closed
  assert.throws(
    () =>
      store.createApproval({
        id: "ap-bad-ttl",
        sessionId: "s2",
        runId: "r2",
        title: "Bad TTL",
        callId: "call-bad",
        toolName: "issue_refund",
        arguments: { amount: 1 },
        expectedStateHash: "h1",
        irreversible: true,
        responseCapability: "live",
        now: 10_000,
        ttlMs: Number.NaN,
      }),
    RangeError
  );

  // Nested argument mutation AFTER createApproval MUST NOT diverge argsHash vs grant
  const mutableArgs = { orderId: "ORD-1", meta: { amount: 500, currency: "USD" } };
  const ap = store.createApproval({
    id: "ap-pay",
    sessionId: "s2",
    runId: "r2",
    title: "Issue refund",
    callId: "call-pay",
    toolName: "issue_refund",
    arguments: mutableArgs,
    expectedStateHash: "hash-v1",
    irreversible: true,
    responseCapability: "live",
    now: 10_000,
    ttlMs: 5_000,
  });
  mutableArgs.meta.amount = 999_999;

  // Duplicate requestId with identical payload is idempotent; conflicting payload throws
  const idempotentDup = store.createApproval({
    id: "ap-pay",
    sessionId: "s2",
    runId: "r2",
    title: "Issue refund",
    callId: "call-pay",
    toolName: "issue_refund",
    arguments: { orderId: "ORD-1", meta: { amount: 500, currency: "USD" } },
    expectedStateHash: "hash-v1",
    irreversible: true,
    responseCapability: "live",
    now: 10_005,
    ttlMs: 5_000,
  });
  assert.equal(idempotentDup.argsHash, ap.argsHash);
  assert.throws(
    () =>
      store.createApproval({
        id: "ap-pay",
        sessionId: "s-other",
        runId: "r-other",
        title: "Overwrite attempt",
        callId: "call-x",
        toolName: "issue_refund",
        arguments: { amount: 1 },
        expectedStateHash: "hash-x",
        irreversible: true,
        responseCapability: "live",
        now: 10_010,
        ttlMs: 5_000,
      }),
    /Duplicate requestId/
  );

  // H07: irreversible rejects always
  const alwaysRes = store.approve({
    commandId: "c-always",
    requestId: ap.id,
    scope: "always",
    expectedArgsHash: ap.argsHash,
    liveStateHash: "hash-v1",
    trustedActorId: "bob",
    now: 10_100,
  });
  assert.equal(alwaysRes.receipt.accepted, false);
  assert.equal(alwaysRes.receipt.reason, "always_scope_forbidden_for_irreversible");

  // H08a: tampered argsHash rejected
  const tamperRes = store.approve({
    commandId: "c-tamper",
    requestId: ap.id,
    scope: "once",
    expectedArgsHash: "bad-hash",
    liveStateHash: "hash-v1",
    trustedActorId: "bob",
    now: 10_200,
  });
  assert.equal(tamperRes.receipt.accepted, false);
  assert.equal(tamperRes.receipt.reason, "args_hash_mismatch");

  // H06: Mobile wins, Desktop loses atomically; grant hash matches original immutable snapshot!
  const mobileWin = store.approve({
    commandId: "c-mobile",
    requestId: ap.id,
    scope: "once",
    expectedArgsHash: ap.argsHash,
    liveStateHash: "hash-v1",
    trustedActorId: "bob@mobile",
    now: 10_300,
  });
  const desktopLose = store.approve({
    commandId: "c-desktop",
    requestId: ap.id,
    scope: "once",
    expectedArgsHash: ap.argsHash,
    liveStateHash: "hash-v1",
    trustedActorId: "bob@desktop",
    now: 10_350,
  });
  assert.equal(mobileWin.receipt.accepted, true);
  assert.equal(mobileWin.grant?.argsHash, ap.argsHash);
  const storedPay = store.getRequest("ap-pay");
  assert.equal(storedPay?.kind, "approval");
  if (storedPay?.kind === "approval") {
    assert.equal((storedPay.arguments["meta"] as { amount: number }).amount, 500);
  }
  assert.equal(desktopLose.receipt.accepted, false);
  assert.equal(desktopLose.receipt.reason, "already_answered");

  // H09: Provider disappears -> answer preserved, execution suspended, then controlled redelivery succeeds
  const failed = store.recordDeliveryOutcome(ap.id, false, 10_400, "provider_disconnected");
  assert.equal(failed.status, "delivery_failed");
  assert.equal(failed.answeredBy, "bob@mobile");
  assert.equal(store.canExecuteApprovedGrant(ap.id, 10_450), false);
  assert.throws(() => store.markExecuted(ap.id, 10_450, "TX-FAIL"), /not executable/);

  const redelivered = store.recordDeliveryOutcome(ap.id, true, 10_500);
  assert.equal(redelivered.status, "delivered");
  assert.equal(store.canExecuteApprovedGrant(ap.id, 10_550), true);
  assert.throws(() => store.markExecuted(ap.id, 10_550, "   "), /non-empty/);
  const executed = store.markExecuted(ap.id, 10_600, "TX-OK-1");
  assert.equal(executed.status, "executed");
  assert.equal(store.canExecuteApprovedGrant(ap.id, 10_650), false);

  // cancelByRun revokes already-delivered unconsumed grant as well as pending requests
  const apCancel = store.createApproval({
    id: "ap-cancel",
    sessionId: "s2",
    runId: "run-cancel",
    title: "Cancelable op",
    callId: "call-cancel",
    toolName: "deploy",
    arguments: { env: "prod" },
    expectedStateHash: "d1",
    irreversible: false,
    responseCapability: "live",
    now: 15_000,
    ttlMs: 10_000,
  });
  store.approve({
    commandId: "c-cancel-ap",
    requestId: apCancel.id,
    scope: "once",
    expectedArgsHash: apCancel.argsHash,
    liveStateHash: "d1",
    trustedActorId: "bob",
    now: 15_100,
  });
  store.recordDeliveryOutcome(apCancel.id, true, 15_200);
  assert.equal(store.canExecuteApprovedGrant(apCancel.id, 15_250), true);
  store.cancelByRun("run-cancel", 15_300);
  assert.equal(store.canExecuteApprovedGrant(apCancel.id, 15_350), false);

  // Explicit decline() & takeover lifecycle
  const apDecline = store.createApproval({
    id: "ap-dec",
    sessionId: "s2",
    runId: "r2",
    title: "Delete archive",
    callId: "call-dec",
    toolName: "delete_archive",
    arguments: { id: "a1" },
    expectedStateHash: "a1",
    irreversible: true,
    responseCapability: "live",
    now: 16_000,
    ttlMs: 5_000,
  });
  const declined = store.decline({
    commandId: "c-dec",
    requestId: apDecline.id,
    trustedActorId: "bob",
    reason: "not needed",
    now: 16_100,
  });
  assert.equal(declined.receipt.accepted, true);
  assert.equal(declined.request?.status, "declined");

  const tk = store.createTakeoverRequest({
    id: "tk-1",
    sessionId: "s2",
    runId: "r2",
    title: "Solve captcha in browser",
    resourceId: "tab-1",
    requiredEpoch: 2,
    reason: "captcha",
    now: 17_000,
    ttlMs: 30_000,
  });
  const tkRes = store.resolveTakeover({
    commandId: "c-tk-1",
    requestId: tk.id,
    trustedActorId: "bob",
    now: 17_500,
  });
  assert.equal(tkRes.receipt.accepted, true);
  assert.equal(tkRes.request?.status, "answered");

  // H08b: State drift supersedes pending request; H08c: Expiry closes request
  const apDrift = store.createApproval({
    id: "ap-drift",
    sessionId: "s2",
    runId: "r2",
    title: "Drift test",
    callId: "call-drift",
    toolName: "wire_transfer",
    arguments: { amount: 100 },
    expectedStateHash: "bal-1000",
    irreversible: true,
    responseCapability: "live",
    now: 20_000,
    ttlMs: 5_000,
  });
  const driftRes = store.approve({
    commandId: "c-drift",
    requestId: apDrift.id,
    scope: "once",
    expectedArgsHash: apDrift.argsHash,
    liveStateHash: "bal-800",
    trustedActorId: "bob",
    now: 21_000,
  });
  assert.equal(driftRes.receipt.reason, "state_drifted");
  assert.equal(store.getRequest("ap-drift")?.status, "superseded");

  const apExp = store.createApproval({
    id: "ap-exp",
    sessionId: "s2",
    runId: "r2",
    title: "Expiry test",
    callId: "call-exp",
    toolName: "wire_transfer",
    arguments: { amount: 50 },
    expectedStateHash: "bal-800",
    irreversible: true,
    responseCapability: "live",
    now: 30_000,
    ttlMs: 1_000,
  });
  const expRes = store.approve({
    commandId: "c-exp",
    requestId: apExp.id,
    scope: "once",
    expectedArgsHash: apExp.argsHash,
    liveStateHash: "bal-800",
    trustedActorId: "bob",
    now: 32_000,
  });
  assert.equal(expRes.receipt.reason, "request_expired");
  assert.equal(store.getRequest("ap-exp")?.status, "expired");
});

test("H10-H12: SharedResourceControl blocks BOTH old and new owners during draining, serializes overlapping handoffs, enforces epoch & mandatory domRefVersion", async () => {
  const ctrl = new SharedResourceControl("browser-tab-7");
  const lease1 = ctrl.captureAgentLease();
  let releaseInFlight!: () => void;
  const inFlightStarted = new Promise<void>((resolve) => {
    void ctrl.runGuarded(
      "agent",
      lease1.epoch,
      () =>
        new Promise<void>((done) => {
          releaseInFlight = done;
          resolve();
        }),
      lease1.domRefVersion
    );
  });
  await inFlightStarted;

  // H11: Takeover synchronously enters draining AND increments epoch before awaiting drain
  let takeCompleted = false;
  const takePromise = ctrl.take("human").then((st) => {
    takeCompleted = true;
    return st;
  });
  const drainingSnap = ctrl.snapshot();
  assert.equal(drainingSnap.phase, "draining");
  assert.equal(drainingSnap.epoch, lease1.epoch + 1);
  assert.equal(drainingSnap.owner, "agent");
  assert.equal(takeCompleted, false);

  // Strict mutual exclusion during draining: NEITHER old agent NOR incoming human can start!
  await assert.rejects(
    () => ctrl.runGuarded("agent", lease1.epoch, async () => "stale agent", lease1.domRefVersion),
    (err: unknown) => err instanceof StaleControlEpochError
  );
  await assert.rejects(
    () => ctrl.runGuarded("human", drainingSnap.epoch, async () => "early human race"),
    (err: unknown) => err instanceof StaleControlEpochError
  );

  // Queue an overlapping releaseToAgent() while draining -> FIFO serialized distinct snapshots!
  const releasePromise = ctrl.releaseToAgent();
  releaseInFlight();

  const [afterTake, afterRelease] = await Promise.all([takePromise, releasePromise]);
  assert.equal(takeCompleted, true);
  assert.equal(afterTake.owner, "human");
  assert.equal(afterTake.epoch, 2);
  assert.equal(afterTake.phase, "active");

  assert.equal(afterRelease.owner, "agent");
  assert.equal(afterRelease.epoch, 3);
  assert.equal(afterRelease.phase, "active");
  assert.ok(afterRelease.domRefVersion > lease1.domRefVersion);

  // H10 (true epoch-only check with matching actor="agent" & current domRefVersion!):
  await assert.rejects(
    () => ctrl.runGuarded("agent", lease1.epoch, async () => "stale epoch click", afterRelease.domRefVersion),
    (err: unknown) => err instanceof StaleControlEpochError
  );

  // Sequential (non-queued) handoff behavior check: commenting out take()'s epoch bump MUST fail here!
  const seqCtrl = new SharedResourceControl("browser-tab-seq");
  const seqLease = seqCtrl.captureAgentLease();
  await seqCtrl.take("human");
  const seqReleased = await seqCtrl.releaseToAgent();
  await assert.rejects(
    () => seqCtrl.runGuarded("agent", seqLease.epoch, async () => "stale seq click", seqReleased.domRefVersion),
    (err: unknown) => err instanceof StaleControlEpochError
  );

  // H12: Pre-takeover DOM ref OR omitted domRefVersion rejected; unified take("agent") also bumps domRefVersion
  await assert.rejects(
    () => ctrl.runGuarded("agent", afterRelease.epoch, async () => "old ref click", lease1.domRefVersion),
    (err: unknown) => err instanceof StaleControlEpochError
  );
  await assert.rejects(
    () => ctrl.runGuarded("agent", afterRelease.epoch, async () => "missing ref click"),
    (err: unknown) => err instanceof StaleControlEpochError
  );
  const afterDirectAgentTake = await ctrl.take("agent");
  assert.ok(afterDirectAgentTake.domRefVersion > afterRelease.domRefVersion);
  const okVal = await ctrl.runGuarded(
    "agent",
    afterDirectAgentTake.epoch,
    async () => "fresh-click-ok",
    afterDirectAgentTake.domRefVersion
  );
  assert.equal(okVal, "fresh-click-ok");

  // 100-iteration mutual-exclusion stress probe across BOTH agent->human and human->agent handoffs
  for (let iter = 0; iter < 100; iter += 1) {
    const raceCtrl = new SharedResourceControl(`tab-race-${iter}`);
    let activeNow = 0;
    let maxConcurrent = 0;
    const l1 = raceCtrl.captureAgentLease();
    let finishAgent!: () => void;
    const agentRunning = raceCtrl.runGuarded(
      "agent",
      l1.epoch,
      () =>
        new Promise<void>((res) => {
          activeNow += 1;
          maxConcurrent = Math.max(maxConcurrent, activeNow);
          finishAgent = () => {
            activeNow -= 1;
            res();
          };
        }),
      l1.domRefVersion
    );
    const takeHuman = raceCtrl.take("human");
    const humanEpoch = raceCtrl.snapshot().epoch;
    await assert.rejects(
      () =>
        raceCtrl.runGuarded("human", humanEpoch, async () => {
          activeNow += 1;
          maxConcurrent = Math.max(maxConcurrent, activeNow);
          activeNow -= 1;
        }),
      StaleControlEpochError
    );
    finishAgent();
    await agentRunning;
    const hSnap = await takeHuman;

    let finishHuman!: () => void;
    const humanRunning = raceCtrl.runGuarded(
      "human",
      hSnap.epoch,
      () =>
        new Promise<void>((res) => {
          activeNow += 1;
          maxConcurrent = Math.max(maxConcurrent, activeNow);
          finishHuman = () => {
            activeNow -= 1;
            res();
          };
        })
    );
    const backToAgent = raceCtrl.releaseToAgent();
    const agentEpoch = raceCtrl.snapshot().epoch;
    await assert.rejects(
      () =>
        raceCtrl.runGuarded(
          "agent",
          agentEpoch,
          async () => {
            activeNow += 1;
            maxConcurrent = Math.max(maxConcurrent, activeNow);
            activeNow -= 1;
          },
          hSnap.domRefVersion + 1
        ),
      StaleControlEpochError
    );
    finishHuman();
    await humanRunning;
    await backToAgent;
    assert.equal(maxConcurrent, 1);
  }
});

test("H13: Out-of-band SecretRef enforces expiry, requestId binding, active purge, delivery_failed cleanup, and sanitized status priority", () => {
  const store = new InteractionRequestStore();
  const rawSecret = "ghp_TOP_SECRET_CREDENTIAL_4242";
  store.createSecretRequest({
    id: "sec-1",
    sessionId: "s-sec",
    runId: "r-sec",
    title: "Provide GitHub token\r\u0007\u2028secret prompt must not leak",
    purpose: "Push release tag",
    delivery: "tool_only",
    now: 5000,
    ttlMs: 60_000,
  });

  // Expired question alongside active secret -> expired filtered out, control chars stripped!
  store.createQuestion({
    id: "q-expired",
    sessionId: "s-sec",
    runId: "r-sec",
    title: "Old expired question",
    prompt: "Old?",
    responseCapability: "live",
    now: 4000,
    ttlMs: 500,
  });
  const blockedStatus = store.projectRunStatus({ sessionId: "s-sec", isRunning: true, now: 5050 });
  assert.equal(blockedStatus.kind, "blocked");
  assert.equal(blockedStatus.blockedKind, "secret");
  assert.equal(blockedStatus.pendingRequestCount, 1);
  assert.equal(blockedStatus.summary, "Provide GitHub token");

  // Expired secret submission rejected fail-closed
  store.createSecretRequest({
    id: "sec-exp",
    sessionId: "s-sec",
    runId: "r-sec",
    title: "Expired secret",
    purpose: "Test",
    delivery: "tool_only",
    now: 5000,
    ttlMs: 100,
  });
  const expSubmit = store.submitSecretOutOfBand({
    commandId: "cmd-sec-exp",
    requestId: "sec-exp",
    secretValue: "late-secret",
    trustedActorId: "keith",
    now: 5200,
  });
  assert.equal(expSubmit.receipt.accepted, false);
  assert.equal(expSubmit.receipt.reason, "request_expired");

  // Normal secret submission: never leaks, bound to (sessionId, requestId), single-use
  const ans = store.submitSecretOutOfBand({
    commandId: "cmd-sec-1",
    requestId: "sec-1",
    secretValue: rawSecret,
    trustedActorId: "keith",
    now: 5100,
  });
  assert.equal(ans.receipt.accepted, true);
  assert.ok(ans.secretRef);
  assert.equal(JSON.stringify(store.getEvents()).includes(rawSecret), false);
  assert.equal(JSON.stringify(store.getRequest("sec-1")).includes(rawSecret), false);

  // Wrong requestId fails closed
  const wrongReqRead = store.consumeSecretRef(ans.secretRef!, "s-sec", "sec-other", 5150);
  assert.equal(wrongReqRead.ok, false);

  const firstRead = store.consumeSecretRef(ans.secretRef!, "s-sec", "sec-1", 5200);
  const secondRead = store.consumeSecretRef(ans.secretRef!, "s-sec", "sec-1", 5250);
  assert.equal(firstRead.ok, true);
  if (firstRead.ok) assert.equal(firstRead.value, rawSecret);
  assert.equal(secondRead.ok, false);

  // Delivery failure purges unconsumed secret immediately and blocks redelivery
  store.createSecretRequest({
    id: "sec-fail",
    sessionId: "s-sec",
    runId: "r-sec",
    title: "Delivery fail secret",
    purpose: "Test",
    delivery: "tool_only",
    now: 6000,
    ttlMs: 60_000,
  });
  const failSub = store.submitSecretOutOfBand({
    commandId: "cmd-sec-fail",
    requestId: "sec-fail",
    secretValue: "secret-should-purge",
    trustedActorId: "keith",
    now: 6050,
  });
  store.recordDeliveryOutcome("sec-fail", false, 6100, "provider_lost");
  assert.equal(store.consumeSecretRef(failSub.secretRef!, "s-sec", "sec-fail", 6150).ok, false);
  assert.throws(() => store.recordDeliveryOutcome("sec-fail", true, 6200), /cannot be redelivered/);

  // Active purge of expired unconsumed secrets leaves vault empty
  for (let i = 0; i < 20; i += 1) {
    store.createSecretRequest({
      id: `sec-bulk-${i}`,
      sessionId: "s-bulk",
      runId: "r-bulk",
      title: `Bulk ${i}`,
      purpose: "Purge test",
      delivery: "tool_only",
      now: 10_000,
      ttlMs: 500,
    });
    store.submitSecretOutOfBand({
      commandId: `cmd-bulk-${i}`,
      requestId: `sec-bulk-${i}`,
      secretValue: `val-${i}`,
      trustedActorId: "keith",
      now: 10_100,
    });
  }
  assert.equal(store.secretVaultSize(), 20);
  store.projectRunStatus({ sessionId: "s-bulk", isRunning: false, now: 20_000 });
  assert.equal(store.secretVaultSize(), 0);
});

test("H14: VersionedArtifactStore defeats ABA overwrite on undoEdit and rejects prototype keys & non-finite coords", () => {
  const store = new VersionedArtifactStore({
    id: "doc-1",
    revision: 10,
    nodes: { btn: { id: "btn", x: 10, y: 20, text: "Buy" } },
  });
  store.applyHumanDirectEdit("btn", { x: 50, text: "Edit A" });
  assert.equal(store.current().revision, 11);

  // Save proposal targeting revision 11, then undo (monotonically advances to 12!), then human edit B (13)
  const staleProposal = {
    artifactId: "doc-1",
    baseRevision: 11,
    operations: [{ op: "set_text" as const, nodeId: "btn", text: "Stale Agent Overwrite" }],
  };
  const undone = store.undoEdit();
  assert.equal(undone?.revision, 12);
  assert.equal(undone?.nodes["btn"]?.x, 10);

  store.applyHumanDirectEdit("btn", { x: 80, text: "Human Edit B" });
  assert.equal(store.current().revision, 13);

  // ABA proposal targeting rev 11 MUST fail -> Human Edit B preserved!
  const abaAttempt = store.commitEdit(staleProposal);
  assert.equal(abaAttempt.ok, false);
  if (!abaAttempt.ok) assert.equal(abaAttempt.reason, "revision_conflict");
  assert.equal(store.current().nodes["btn"]?.text, "Human Edit B");

  // Prototype keys & non-finite coordinates rejected
  for (const badKey of ["constructor", "toString", "__proto__"]) {
    const badRes = store.commitEdit({
      artifactId: "doc-1",
      baseRevision: 13,
      operations: [{ op: "set_text", nodeId: badKey, text: "hack" }],
    });
    assert.equal(badRes.ok, false);
    if (!badRes.ok) assert.equal(badRes.reason, "unknown_node");
  }
  const nanRes = store.commitEdit({
    artifactId: "doc-1",
    baseRevision: 13,
    operations: [{ op: "move", nodeId: "btn", dx: Number.NaN, dy: 0 }],
  });
  assert.equal(nanRes.ok, false);
  if (!nanRes.ok) assert.equal(nanRes.reason, "invalid_coordinates");
  assert.throws(() => store.applyHumanDirectEdit("btn", { x: Number.POSITIVE_INFINITY }), RangeError);
});

test("H15: Headless UI fails closed; JSONL RPC validates responses at runtime, rejects invalid timeouts, rolls back emit errors, and emits close", async () => {
  const headless = new HeadlessUiIntentAdapter();
  assert.equal(await headless.confirm("Delete?", "Confirm"), false);
  assert.equal(await headless.select("Pick", ["a", "b"]), null);

  const emitted: string[] = [];
  const rpc = new JsonlRpcUiIntentAdapter((line) => emitted.push(line));

  // Invalid timeoutMs rejected without leaking pending entries
  for (const badTimeout of [0, -10, Number.NaN]) {
    await assert.rejects(() => rpc.confirm("Bad?", "Timeout", { timeoutMs: badTimeout }), RangeError);
  }
  assert.equal(rpc.pendingCount(), 0);

  // Runtime validation rejects null, string "false", ambiguous cancelled+confirmed, out-of-choices select
  const confirmPromise = rpc.confirm("Deploy?", "Prod");
  const confirmId = (JSON.parse(emitted.at(-1)!) as { id: string }).id;
  assert.equal(rpc.handleResponse(null), false);
  assert.equal(rpc.handleResponse({ type: "extension_ui_response", id: confirmId, confirmed: "false" }), false);
  assert.equal(
    rpc.handleResponse({ type: "extension_ui_response", id: confirmId, cancelled: true, confirmed: true }),
    false
  );
  assert.equal(rpc.handleResponse({ type: "extension_ui_response", id: confirmId, confirmed: false }), true);
  assert.equal(await confirmPromise, false);

  const selectPromise = rpc.select("Env", ["staging", "prod"]);
  const selectId = (JSON.parse(emitted.at(-1)!) as { id: string }).id;
  assert.equal(rpc.handleResponse({ type: "extension_ui_response", id: selectId, value: "root" }), false);
  assert.equal(rpc.handleResponse({ type: "extension_ui_response", id: selectId, value: "staging" }), true);
  assert.equal(await selectPromise, "staging");

  // Abort emits extension_ui_close and clears pending count
  const ac = new AbortController();
  const pendingConfirm = rpc.confirm("Deploy?", "Prod", { signal: ac.signal });
  assert.equal(rpc.pendingCount(), 1);
  ac.abort();
  assert.equal(await pendingConfirm, false);
  assert.equal(rpc.pendingCount(), 0);
  assert.equal((JSON.parse(emitted.at(-1)!) as { type: string }).type, "extension_ui_close");

  // Synchronous throw in emitLine cleans up pending map
  const brokenRpc = new JsonlRpcUiIntentAdapter(() => {
    throw new Error("broken pipe");
  });
  await assert.rejects(() => brokenRpc.confirm("Fail?", "Now"), /broken pipe/);
  assert.equal(brokenRpc.pendingCount(), 0);
});

test("H16-H18: Disclosure levels & pending floor, inbox undo/upsert invariants, bounded coalescing display channel & E2E demo", async () => {
  const entries = [
    { id: "1", kind: "tool_ok" as const, title: "read_file" },
    { id: "2", kind: "tool_error" as const, title: "test failed" },
    { id: "3", kind: "request" as const, title: "approve deploy", pending: true },
    { id: "4", kind: "request" as const, title: "old answered approval", pending: false },
    { id: "5", kind: "status" as const, title: "Building..." },
    { id: "6", kind: "message" as const, title: "summary" },
  ];
  // hide_all keeps status, pending requests, errors, messages; folds resolved requests & tool_ok
  assert.deepEqual(
    applyDisclosurePolicy(entries, "hide_all").map((e) => e.id),
    ["2", "3", "5", "6"]
  );
  // zen additionally hides status, keeping ONLY messages, errors, and pending requests
  assert.deepEqual(
    applyDisclosurePolicy(entries, "zen").map((e) => e.id),
    ["2", "3", "6"]
  );

  // H17: Inbox visibility invariant across snooze, settle, upsert, AND undo
  const inbox = new AttentionInbox();
  inbox.upsert({ threadId: "t1", bucket: "active", pendingRequestCount: 0, hasError: false, isWorking: false });
  inbox.snooze("t1", 99_000, 1000);
  const settled = inbox.settle("t1", 1500, 5000);
  assert.equal(settled.ok, true);
  // Pending request arrives -> auto-promotes to active; subsequent undo MUST NOT re-hide in snoozed!
  inbox.upsert({ threadId: "t1", bucket: "settled", pendingRequestCount: 1, hasError: false, isWorking: false });
  assert.equal(inbox.get("t1")?.bucket, "active");
  assert.equal(inbox.undo("t1", 2000), false);
  assert.equal(inbox.get("t1")?.bucket, "active");

  const notified = new Set<string>(["ev-old"]);
  assert.equal(
    evaluateAttention({ eventId: "ev-1", kind: "completed", isForeground: false, isInitialHydration: true, alreadyNotifiedIds: notified }),
    "silent"
  );
  assert.equal(
    evaluateAttention({ eventId: "ev-old", kind: "request", isForeground: false, isInitialHydration: false, alreadyNotifiedIds: notified }),
    "silent"
  );
  assert.equal(
    evaluateAttention({ eventId: "ev-new", kind: "irreversible_request", isForeground: false, isInitialHydration: false, alreadyNotifiedIds: notified }),
    "escalate"
  );

  // H18: Bounded coalescing display channel drops stale burst frames and never stalls publish()
  const display = new NonBlockingDisplayChannel<number>(1);
  const received: number[] = [];
  display.subscribe(async (n) => {
    await new Promise((r) => setTimeout(r, 15));
    received.push(n);
  });
  const t0 = Date.now();
  for (let i = 1; i <= 500; i += 1) {
    display.publish(i);
  }
  assert.ok(Date.now() - t0 < 25);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(display.droppedCount() >= 498);
  assert.ok(received.length <= 2);
  assert.equal(received.at(-1), 500);

  // End-to-end demo verification
  const demo = await runInteractionEngineeringDemo();
  assert.equal(demo.steeringDuplicateDetected, true);
  assert.equal(demo.mobileApprovalAccepted, true);
  assert.equal(demo.desktopStaleApprovalReason, "already_answered");
  assert.equal(demo.irreversibleAlwaysBlocked, true);
  assert.equal(demo.questionExecutableAsGrant, false);
  assert.equal(demo.revokedToolBlockedAtExecution, true);
  assert.equal(demo.staleEpochAgentClickBlocked, true);
  assert.equal(demo.secretLeakedInEvents, false);
  assert.equal(demo.canvasConflictDetected, true);
  assert.equal(demo.headlessConfirmDefault, false);
  assert.equal(demo.snoozedThreadWokeUp, true);
  assert.equal(demo.finalApprovalStatus, "executed");
});

test("Regression P0-1/P0-2/P1/P2: Atomic shared execution claim, post-tool_call_started revocation/cancel/expiry guard, run cancellation delivery lock, C1 strip & RPC close on throw", async () => {
  // P0-1: Two independent hook/loop instances using the same approval + duplicate retry MUST execute tool ONCE!
  const store1 = new InteractionRequestStore();
  const ap1 = store1.createApproval({
    id: "ap-atomic-1",
    sessionId: "s-p01",
    runId: "r-p01",
    title: "Atomic refund",
    callId: "call-p01",
    toolName: "refund",
    arguments: { amount: 100 },
    expectedStateHash: "st-1",
    irreversible: true,
    responseCapability: "live",
    now: 1000,
    ttlMs: 60_000,
  });
  const firstApprove = store1.approve({
    commandId: "cmd-p01",
    requestId: ap1.id,
    scope: "once",
    expectedArgsHash: ap1.argsHash,
    liveStateHash: "st-1",
    trustedActorId: "alice",
    now: 1100,
  });
  const retryApprove = store1.approve({
    commandId: "cmd-p01",
    requestId: ap1.id,
    scope: "once",
    expectedArgsHash: ap1.argsHash,
    liveStateHash: "st-1",
    trustedActorId: "alice",
    now: 1150,
  });
  store1.recordDeliveryOutcome(ap1.id, true, 1200);

  let releaseTool!: () => void;
  let startedExecutions = 0;
  const refundTool: RegisteredTool = {
    definition: {
      name: "refund",
      description: "Refund",
      sideEffect: "irreversible",
      parameters: { type: "object", properties: { amount: { type: "number", description: "Amount" } } },
    },
    async execute() {
      startedExecutions += 1;
      await new Promise<void>((res) => {
        releaseTool = res;
      });
      return { output: "refunded" };
    },
  };
  const makeSingleCallProvider = (): ModelProvider => {
    let t = 0;
    return {
      name: "stub",
      async generate() {
        t += 1;
        if (t === 1) {
          return {
            message: {
              role: "assistant",
              content: "",
              toolCalls: [{ id: "call-p01", name: "refund", arguments: { amount: 100 } }],
            },
            finishReason: "tool_calls",
            usage: { inputTokens: 10, outputTokens: 5 },
          };
        }
        return {
          message: { role: "assistant", content: "done" },
          finishReason: "stop",
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      },
    };
  };

  const loop1Promise = runAgentLoop([{ role: "user", content: "refund" }], {
    sessionId: "s-p01",
    model: "stub",
    systemPrompt: "sys",
    provider: makeSingleCallProvider(),
    tools: [refundTool],
    hooks: composeHooks(
      createInteractionExecutionHook(store1, { now: () => 1300 }),
      createPolicyHook({
        toolDefinitions: [refundTool.definition],
        approvalGrants: [firstApprove.grant!],
        now: () => 1300,
        getStateHash: () => "st-1",
      })
    ),
  });
  // Wait for loop1 to enter refundTool.execute (in-flight, before markExecuted)
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(startedExecutions, 1);

  // Second independent loop with its own PolicyHook using the retry grant MUST be denied!
  const loop2Res = await runAgentLoop([{ role: "user", content: "refund again" }], {
    sessionId: "s-p01",
    model: "stub",
    systemPrompt: "sys",
    provider: makeSingleCallProvider(),
    tools: [refundTool],
    hooks: composeHooks(
      createInteractionExecutionHook(store1, { now: () => 1350 }),
      createPolicyHook({
        toolDefinitions: [refundTool.definition],
        approvalGrants: [retryApprove.grant!],
        now: () => 1350,
        getStateHash: () => "st-1",
      })
    ),
  });
  assert.equal(startedExecutions, 1);
  assert.ok(loop2Res.messages.some((m) => m.role === "tool" && m.isError && m.content.includes("[POLICY_DENIED]")));
  releaseTool();
  await loop1Promise;
  const doneRec = store1.markExecuted(ap1.id, 1400, "RCPT-P01");
  assert.equal(doneRec.status, "executed");

  // P0-2: Revocation / cancelByRun / expiry occurring INSIDE async tool_call_started listener MUST result in 0 executions!
  for (const mode of ["revoke", "cancel", "expire"] as const) {
    const store2 = new InteractionRequestStore();
    let clock = 5000;
    const ap2 = store2.createApproval({
      id: `ap-${mode}`,
      sessionId: `s-${mode}`,
      runId: `r-${mode}`,
      title: `Op ${mode}`,
      callId: `call-${mode}`,
      toolName: "refund",
      arguments: { amount: 50 },
      expectedStateHash: "st-2",
      irreversible: true,
      responseCapability: "live",
      now: clock,
      ttlMs: 1_000,
    });
    const res2 = store2.approve({
      commandId: `cmd-${mode}`,
      requestId: ap2.id,
      scope: "once",
      expectedArgsHash: ap2.argsHash,
      liveStateHash: "st-2",
      trustedActorId: "alice",
      now: clock + 100,
    });
    store2.recordDeliveryOutcome(ap2.id, true, clock + 200);
    clock = 5300;

    let execCount = 0;
    const tool2: RegisteredTool = {
      definition: refundTool.definition,
      async execute() {
        execCount += 1;
        return { output: "should-not-run" };
      },
    };
    const bus = new EventBus();
    bus.subscribe(async (ev) => {
      if (ev.type === "tool_call_started") {
        await new Promise((r) => setTimeout(r, 5));
        if (mode === "revoke") store2.revokeCapability(`s-${mode}`, "refund", "stop", clock);
        if (mode === "cancel") store2.cancelByRun(`r-${mode}`, clock);
        if (mode === "expire") clock = 9_999;
      }
    });
    let t = 0;
    const prov2: ModelProvider = {
      name: "stub",
      async generate() {
        t += 1;
        if (t === 1) {
          return {
            message: {
              role: "assistant",
              content: "",
              toolCalls: [{ id: `call-${mode}`, name: "refund", arguments: { amount: 50 } }],
            },
            finishReason: "tool_calls",
            usage: { inputTokens: 10, outputTokens: 5 },
          };
        }
        return {
          message: { role: "assistant", content: "blocked" },
          finishReason: "stop",
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      },
    };
    await runAgentLoop([{ role: "user", content: "go" }], {
      sessionId: `s-${mode}`,
      model: "stub",
      systemPrompt: "sys",
      provider: prov2,
      tools: [tool2],
      eventBus: bus,
      hooks: composeHooks(
        createInteractionExecutionHook(store2, { now: () => clock }),
        createPolicyHook({
          toolDefinitions: [tool2.definition],
          approvalGrants: [res2.grant!],
          now: () => clock,
          getStateHash: () => "st-2",
        })
      ),
    });
    assert.equal(execCount, 0, `Mode "${mode}" during tool_call_started MUST execute 0 times`);
  }

  // P1: cancelByRun blocks late recordDeliveryOutcome(..., true) for question, takeover & secret (preserving answeredBy)
  const store3 = new InteractionRequestStore();
  store3.createQuestion({
    id: "q-c",
    sessionId: "s3",
    runId: "run-c",
    title: "Q\u0085Next\u009bCtrl",
    prompt: "?",
    responseCapability: "live",
    now: 1000,
    ttlMs: 60_000,
  });
  // P2-1: C1 control characters U+0085 (NEL) & U+009B (CSI) stripped from single-line summary!
  const proj3 = store3.projectRunStatus({ sessionId: "s3", isRunning: false, now: 1050 });
  assert.equal(proj3.summary, "Q");
  store3.createQuestion({
    id: "q-c1-inline",
    sessionId: "s3b",
    runId: "run-c1b",
    title: "Title\u009b31mClean",
    prompt: "?",
    responseCapability: "live",
    now: 1000,
    ttlMs: 60_000,
  });
  assert.equal(
    store3.projectRunStatus({ sessionId: "s3b", isRunning: false, now: 1050 }).summary,
    "Title31mClean"
  );

  store3.answerQuestion({ commandId: "c-qc", requestId: "q-c", value: "yes", actorId: "bob", now: 1100 });
  store3.recordDeliveryOutcome("q-c", false, 1150, "offline");
  store3.createTakeoverRequest({
    id: "tk-c",
    sessionId: "s3",
    runId: "run-c",
    title: "Takeover",
    resourceId: "tab",
    requiredEpoch: 2,
    reason: "login",
    now: 1160,
    ttlMs: 60_000,
  });
  store3.resolveTakeover({ commandId: "c-tkc", requestId: "tk-c", trustedActorId: "bob", now: 1170 });
  store3.recordDeliveryOutcome("tk-c", false, 1180, "offline");
  store3.createSecretRequest({
    id: "sec-c",
    sessionId: "s3",
    runId: "run-c",
    title: "Secret",
    purpose: "deploy",
    delivery: "tool_only",
    now: 1190,
    ttlMs: 60_000,
  });
  store3.submitSecretOutOfBand({
    commandId: "c-secc",
    requestId: "sec-c",
    secretValue: "tok",
    trustedActorId: "bob",
    now: 1200,
  });

  store3.cancelByRun("run-c", 1250);
  assert.throws(() => store3.recordDeliveryOutcome("q-c", true, 1300), /cancelled/);
  assert.throws(() => store3.recordDeliveryOutcome("tk-c", true, 1300), /cancelled/);
  assert.throws(() => store3.recordDeliveryOutcome("sec-c", true, 1300), /cancelled/);
  assert.equal(store3.getRequest("q-c")?.answeredBy, "bob");

  // P2-2: emitLine recording request then throwing still emits best-effort extension_ui_close and rejects with original error
  const partialFrames: string[] = [];
  const partialRpc = new JsonlRpcUiIntentAdapter((line) => {
    partialFrames.push(line);
    if (partialFrames.length === 1) {
      throw new Error("partial write boom");
    }
  });
  await assert.rejects(() => partialRpc.confirm("Proceed?", "Check"), /partial write boom/);
  assert.equal(partialRpc.pendingCount(), 0);
  assert.equal(partialFrames.length, 2);
  assert.equal((JSON.parse(partialFrames[1]!) as { type: string }).type, "extension_ui_close");

  // Non-idempotent `modifiedArgs` regression: MUST compute fresh from rawCall (NEVER apply n -> n+1 twice!)
  const incHook = {
    preToolUse: ({ toolCall }: { toolCall: { arguments: Record<string, unknown> } }) => ({
      action: "allow" as const,
      modifiedArgs: { n: Number(toolCall.arguments["n"]) + 1 },
    }),
  };
  const incDef = {
    name: "inc_op",
    description: "Incremented op",
    sideEffect: "write_local" as const,
    parameters: { type: "object" as const, properties: { n: { type: "number" as const, description: "N" } }, required: ["n"] },
  };
  let seenStartedN: number | undefined;
  let seenExecutedN: number | undefined;
  let seenCompletedN: number | undefined;
  const incBus = new EventBus();
  incBus.subscribe((ev) => {
    if (ev.type === "tool_call_started") seenStartedN = Number(ev.toolCall.arguments["n"]);
    if (ev.type === "tool_call_completed") seenCompletedN = Number(ev.toolCall.arguments["n"]);
  });
  let incTurn = 0;
  await runAgentLoop([{ role: "user", content: "inc" }], {
    sessionId: "s-inc-1",
    model: "stub",
    systemPrompt: "sys",
    eventBus: incBus,
    provider: {
      name: "stub",
      async generate() {
        incTurn += 1;
        if (incTurn === 1) {
          return {
            message: { role: "assistant", content: "", toolCalls: [{ id: "c-inc-1", name: "inc_op", arguments: { n: 7 } }] },
            finishReason: "tool_calls",
            usage: { inputTokens: 10, outputTokens: 5 },
          };
        }
        return { message: { role: "assistant", content: "ok" }, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5 } };
      },
    },
    tools: [
      {
        definition: incDef,
        async execute(args) {
          seenExecutedN = Number(args["n"]);
          return { output: `n=${args["n"]}` };
        },
      },
    ],
    hooks: incHook,
  });
  assert.equal(seenStartedN, 8);
  assert.equal(seenExecutedN, 8);
  assert.equal(seenCompletedN, 8);

  // Same non-idempotent modifier composed with Interaction + Policy approval bound to transformed n=8 MUST execute ONCE with 8!
  const incStore = new InteractionRequestStore();
  const incAp = incStore.createApproval({
    id: "ap-inc-8",
    sessionId: "s-inc-2",
    runId: "r-inc-2",
    title: "Approve n=8",
    callId: "c-inc-2",
    toolName: "inc_op",
    arguments: { n: 8 },
    expectedStateHash: "h-inc",
    irreversible: true,
    responseCapability: "live",
    now: 2000,
    ttlMs: 60_000,
  });
  const incApprove = incStore.approve({
    commandId: "cmd-inc-8",
    requestId: incAp.id,
    scope: "once",
    expectedArgsHash: incAp.argsHash,
    liveStateHash: "h-inc",
    trustedActorId: "alice",
    now: 2050,
  });
  incStore.recordDeliveryOutcome(incAp.id, true, 2100);
  let approvedExecutedN: number | undefined;
  let approvedExecCount = 0;
  let incTurn2 = 0;
  await runAgentLoop([{ role: "user", content: "inc approved" }], {
    sessionId: "s-inc-2",
    model: "stub",
    systemPrompt: "sys",
    provider: {
      name: "stub",
      async generate() {
        incTurn2 += 1;
        if (incTurn2 === 1) {
          return {
            message: { role: "assistant", content: "", toolCalls: [{ id: "c-inc-2", name: "inc_op", arguments: { n: 7 } }] },
            finishReason: "tool_calls",
            usage: { inputTokens: 10, outputTokens: 5 },
          };
        }
        return { message: { role: "assistant", content: "ok" }, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5 } };
      },
    },
    tools: [
      {
        definition: { ...incDef, sideEffect: "irreversible" },
        async execute(args) {
          approvedExecCount += 1;
          approvedExecutedN = Number(args["n"]);
          return { output: `n=${args["n"]}` };
        },
      },
    ],
    hooks: composeHooks(
      incHook,
      createInteractionExecutionHook(incStore, { now: () => 2200 }),
      createPolicyHook({
        toolDefinitions: [{ ...incDef, sideEffect: "irreversible" }],
        approvalGrants: [incApprove.grant!],
        now: () => 2200,
        getStateHash: () => "h-inc",
      })
    ),
  });
  assert.equal(approvedExecCount, 1);
  assert.equal(approvedExecutedN, 8);

  // Unconditional post-execute schema validation: precheck-only coercion ("7" -> 7) where execute
  // returns bare { action: "allow" } MUST reject raw invalid "7" in BOTH single-call & multi-call batches!
  for (const callCount of [1, 2] as const) {
    let invalidExecuted = 0;
    let turn = 0;
    const res = await runAgentLoop([{ role: "user", content: "bad arg" }], {
      sessionId: `s-precheck-only-${callCount}`,
      model: "stub",
      systemPrompt: "sys",
      provider: {
        name: "stub",
        async generate() {
          turn += 1;
          if (turn === 1) {
            return {
              message: {
                role: "assistant",
                content: "",
                toolCalls: Array.from({ length: callCount }, (_, idx) => ({
                  id: `c-bad-${callCount}-${idx}`,
                  name: "inc_op",
                  arguments: { n: "7" },
                })),
              },
              finishReason: "tool_calls",
              usage: { inputTokens: 10, outputTokens: 5 },
            };
          }
          return { message: { role: "assistant", content: "stopped" }, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5 } };
        },
      },
      tools: [
        {
          definition: incDef,
          async execute() {
            invalidExecuted += 1;
            return { output: "should-not-run" };
          },
        },
      ],
      hooks: {
        preToolUse({ toolCall, phase }) {
          if (phase === "precheck") {
            return { action: "allow", modifiedArgs: { n: Number(toolCall.arguments["n"]) } };
          }
          return { action: "allow" };
        },
      },
    });
    assert.equal(invalidExecuted, 0, `Invalid raw args MUST NOT execute (callCount=${callCount})`);
    const invalidMsgs = res.messages.filter((m) => m.role === "tool" && m.isError && m.content.includes("[INVALID_ARGUMENTS]"));
    assert.equal(invalidMsgs.length, callCount);
  }
});
