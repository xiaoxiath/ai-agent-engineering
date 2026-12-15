import assert from "node:assert/strict";
import test from "node:test";
import { runCodingAgentScenario } from "../src/examples/coding-agent-demo.js";
import { runEnterpriseRefundScenario } from "../src/examples/enterprise-agent-demo.js";

test("Ch14 end-to-end coding agent fixes bug and passes independent final-state test verification", async () => {
  const res = await runCodingAgentScenario();
  assert.equal(res.passed, true);
  assert.equal(res.steps, 4);
  assert.equal(res.spanCount, 9);
  assert.equal(res.totalCostUsd, 0.011625);
  assert.ok(res.persistedEvents > 0);
  assert.equal(res.evalPassPower3, 1);
});

test("Ch15 end-to-end enterprise refund agent pauses, reloads from disk, verifies bound approval, and executes idempotently", async () => {
  const res = await runEnterpriseRefundScenario();
  assert.equal(res.firstStopReason, "interrupted_for_approval");
  assert.equal(res.secondStopReason, "completed");
  assert.equal(res.refundExecutions, 1);
  assert.equal(res.finalCheckpointStatus, "completed");
  assert.equal(res.storedEvents, 24);
  assert.equal(res.agUiFrames, 17);
});
