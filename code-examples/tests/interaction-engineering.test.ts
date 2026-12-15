import test from "node:test";
import assert from "node:assert/strict";
import {
  applyDisclosurePolicy,
  AttentionInbox,
  evaluateAttention,
  NonBlockingDisplayChannel,
  VersionedArtifactStore,
} from "../src/interaction/attention-and-artifact.js";
import {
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

test("H01-H02 & H04: Command queue deduplicates retries, keeps distinct identical sends, and guards stale edits", () => {
  const queue = new InteractionCommandQueue();
  const first = queue.enqueue("cmd-1", "steer", "Keep schema", 1000);
  const retry = queue.enqueue("cmd-1", "steer", "Keep schema", 1050);
  const intentionalSecond = queue.enqueue("cmd-2", "steer", "Keep schema", 1100);

  assert.equal(first.receipt.status, "applied");
  assert.equal(retry.receipt.status, "duplicate");
  assert.equal(intentionalSecond.receipt.status, "applied");
  assert.equal(queue.listQueued("steer").length, 2);

  // Edit before consumption succeeds
  const editOk = queue.editQueued("cmd-1", first.item.revision, "Keep schema + add index");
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

test("H03 & H05: Capability revocation blocks approval independently of steering, and answering a question NEVER mints a grant", () => {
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
  assert.equal(qAns.grant, undefined);

  const ap = store.createApproval({
    id: "ap-db",
    sessionId: "s1",
    runId: "r1",
    title: "Run DB migration",
    callId: "call-1",
    toolName: "db_write",
    arguments: { sql: "ALTER TABLE..." },
    expectedStateHash: "db-v1",
    irreversible: true,
    responseCapability: "live",
    now: 1200,
    ttlMs: 60_000,
  });

  // Immediate capability revocation blocks new approval even if someone clicks approve
  store.revokeCapability("s1", "db_write", "user said stop touching DB", 1250);
  const blocked = store.approve({
    commandId: "c-ap-blocked",
    requestId: ap.id,
    scope: "once",
    expectedArgsHash: ap.argsHash,
    liveStateHash: "db-v1",
    trustedActorId: "alice",
    now: 1300,
  });
  assert.equal(blocked.receipt.accepted, false);
  assert.equal(blocked.receipt.reason, "capability_revoked");
});

test("H06-H09: Atomic dual-device approval, irreversible always-ban, drift/tamper/expiry guards, and delivery failure preservation", () => {
  const store = new InteractionRequestStore();
  const ap = store.createApproval({
    id: "ap-pay",
    sessionId: "s2",
    runId: "r2",
    title: "Issue refund",
    callId: "call-pay",
    toolName: "issue_refund",
    arguments: { orderId: "ORD-1", amount: 500 },
    expectedStateHash: "hash-v1",
    irreversible: true,
    responseCapability: "live",
    now: 10_000,
    ttlMs: 5_000,
  });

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

  // H06: Mobile wins, Desktop loses atomically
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
  assert.equal(desktopLose.receipt.accepted, false);
  assert.equal(desktopLose.receipt.reason, "already_answered");

  // H09: Provider disappears -> answer preserved, status transitions to delivery_failed
  const failed = store.recordDeliveryOutcome(ap.id, false, 10_400, "provider_disconnected");
  assert.equal(failed.status, "delivery_failed");
  assert.equal(failed.answeredBy, "bob@mobile");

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

test("H10-H12: SharedResourceControl drains in-flight agent work, rejects stale queued clicks, and invalidates DOM refs on release", async () => {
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

  // H11: Takeover waits for drain while immediately incrementing epoch
  let takeCompleted = false;
  const takePromise = ctrl.take("human").then((st) => {
    takeCompleted = true;
    return st;
  });
  assert.equal(ctrl.snapshot().owner, "human");
  assert.equal(ctrl.snapshot().phase, "draining");
  assert.equal(takeCompleted, false);

  // H10: Queued stale-epoch agent click rejected immediately
  await assert.rejects(
    () => ctrl.runGuarded("agent", lease1.epoch, async () => "stale click", lease1.domRefVersion),
    (err: unknown) => err instanceof StaleControlEpochError
  );

  // Finish in-flight -> takeover resolves cleanly
  releaseInFlight();
  const afterTake = await takePromise;
  assert.equal(takeCompleted, true);
  assert.equal(afterTake.phase, "active");

  // H12: Release back to agent bumps epoch & domRefVersion so pre-takeover DOM refs cannot execute
  const afterRelease = await ctrl.releaseToAgent();
  assert.equal(afterRelease.owner, "agent");
  assert.ok(afterRelease.domRefVersion > lease1.domRefVersion);
  await assert.rejects(
    () => ctrl.runGuarded("agent", afterRelease.epoch, async () => "old ref click", lease1.domRefVersion),
    (err: unknown) => err instanceof StaleControlEpochError
  );
});

test("H13: Out-of-band SecretRef never leaks raw secret into events, request state, or privacy-safe status", () => {
  const store = new InteractionRequestStore();
  const rawSecret = "ghp_TOP_SECRET_CREDENTIAL_4242";
  store.createSecretRequest({
    id: "sec-1",
    sessionId: "s-sec",
    runId: "r-sec",
    title: "Provide GitHub token\nsecret prompt must not leak",
    purpose: "Push release tag",
    delivery: "tool_only",
    now: 5000,
    ttlMs: 60_000,
  });

  const blockedStatus = store.projectRunStatus({ sessionId: "s-sec", isRunning: true, now: 5050 });
  assert.equal(blockedStatus.kind, "blocked");
  assert.equal(blockedStatus.blockedKind, "secret");
  assert.equal(blockedStatus.summary, "Provide GitHub token");

  const ans = store.submitSecretOutOfBand({
    commandId: "cmd-sec-1",
    requestId: "sec-1",
    secretValue: rawSecret,
    trustedActorId: "keith",
    now: 5100,
  });
  assert.equal(ans.receipt.accepted, true);
  assert.ok(ans.secretRef);

  // Raw secret must NEVER appear in events or request snapshot
  assert.equal(JSON.stringify(store.getEvents()).includes(rawSecret), false);
  assert.equal(JSON.stringify(store.getRequest("sec-1")).includes(rawSecret), false);

  // Single-use consumption succeeds once, fails closed on replay
  const firstRead = store.consumeSecretRef(ans.secretRef!, "s-sec", 5200);
  const secondRead = store.consumeSecretRef(ans.secretRef!, "s-sec", 5250);
  assert.equal(firstRead.ok, true);
  if (firstRead.ok) assert.equal(firstRead.value, rawSecret);
  assert.equal(secondRead.ok, false);
});

test("H14: VersionedArtifactStore preserves direct human edits against stale proposals and supports undo", () => {
  const store = new VersionedArtifactStore({
    id: "doc-1",
    revision: 10,
    nodes: { btn: { id: "btn", x: 10, y: 20, text: "Buy" } },
  });
  store.applyHumanDirectEdit("btn", { x: 50, text: "Checkout" });
  assert.equal(store.current().revision, 11);

  const stale = store.commitEdit({
    artifactId: "doc-1",
    baseRevision: 10,
    operations: [{ op: "move", nodeId: "btn", dx: 5, dy: 0 }],
  });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.reason, "revision_conflict");
  assert.equal(store.current().nodes["btn"]?.x, 50);

  const fresh = store.commitEdit({
    artifactId: "doc-1",
    baseRevision: 11,
    operations: [{ op: "move", nodeId: "btn", dx: 5, dy: 0 }],
  });
  assert.equal(fresh.ok, true);
  assert.equal(store.current().nodes["btn"]?.x, 55);

  const undone = store.undoEdit();
  assert.equal(undone?.nodes["btn"]?.x, 50);
});

test("H15: Headless UI adapter fails closed and JSONL RPC adapter aborts dangling dialogs cleanly", async () => {
  const headless = new HeadlessUiIntentAdapter();
  assert.equal(await headless.confirm("Delete?", "Confirm"), false);
  assert.equal(await headless.select("Pick", ["a", "b"]), null);

  const emitted: string[] = [];
  const rpc = new JsonlRpcUiIntentAdapter((line) => emitted.push(line));
  const ac = new AbortController();
  const pendingConfirm = rpc.confirm("Deploy?", "Prod", { signal: ac.signal });
  assert.equal(rpc.pendingCount(), 1);
  assert.equal(emitted.length, 1);

  ac.abort();
  assert.equal(await pendingConfirm, false);
  assert.equal(rpc.pendingCount(), 0);
});

test("H16-H18: Disclosure invariant floor, attention inbox early wake-up/dedup, non-blocking display & E2E demo", async () => {
  // H16: zen & hide_all NEVER hide pending requests or errors
  const visibleZen = applyDisclosurePolicy(
    [
      { id: "1", kind: "tool_ok", title: "read_file" },
      { id: "2", kind: "tool_error", title: "test failed" },
      { id: "3", kind: "request", title: "approve deploy", pending: true },
      { id: "4", kind: "message", title: "summary" },
    ],
    "zen"
  );
  assert.deepEqual(
    visibleZen.map((e) => e.id),
    ["2", "3", "4"]
  );

  // H17: Snooze early wake-up, pending-blocks-archive, undo window, hydration suppression & dedup
  const inbox = new AttentionInbox();
  inbox.upsert({ threadId: "t1", bucket: "active", pendingRequestCount: 0, hasError: false, isWorking: false });
  inbox.snooze("t1", 99_000, 1000);
  assert.equal(inbox.get("t1")?.bucket, "snoozed");
  inbox.upsert({ threadId: "t1", bucket: "snoozed", pendingRequestCount: 1, hasError: false, isWorking: false });
  assert.equal(inbox.get("t1")?.bucket, "active");

  const blockedArchive = inbox.settle("t1", 2000);
  assert.equal(blockedArchive.ok, false);
  inbox.upsert({ threadId: "t1", bucket: "active", pendingRequestCount: 0, hasError: false, isWorking: false });
  const okArchive = inbox.settle("t1", 3000, 5000);
  assert.equal(okArchive.ok, true);
  assert.equal(inbox.undo("t1", 6000), true);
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

  // H18: Slow display subscriber never stalls core execution path
  const display = new NonBlockingDisplayChannel<string>();
  let slowFinished = false;
  display.subscribe(async () => {
    await new Promise((r) => setTimeout(r, 80));
    slowFinished = true;
  });
  const t0 = Date.now();
  display.publish("delta-token");
  assert.ok(Date.now() - t0 < 20);
  assert.equal(slowFinished, false);

  // End-to-end demo verification
  const demo = await runInteractionEngineeringDemo();
  assert.equal(demo.steeringDuplicateDetected, true);
  assert.equal(demo.mobileApprovalAccepted, true);
  assert.equal(demo.desktopStaleApprovalReason, "already_answered");
  assert.equal(demo.irreversibleAlwaysBlocked, true);
  assert.equal(demo.questionMintedGrant, false);
  assert.equal(demo.staleBrowserClickBlocked, true);
  assert.equal(demo.secretLeakedInEvents, false);
  assert.equal(demo.canvasConflictDetected, true);
  assert.equal(demo.headlessConfirmDefault, false);
  assert.equal(demo.snoozedThreadWokeUp, true);
  assert.equal(demo.finalApprovalStatus, "executed");
});
