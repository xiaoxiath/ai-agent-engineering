import assert from "node:assert/strict";
import test from "node:test";
import { runCodingAgentScenario } from "../src/examples/coding-agent-demo.js";
import { runEnterpriseRefundScenario } from "../src/examples/enterprise-agent-demo.js";

test("Ch13 end-to-end coding agent fixes bug and passes sandboxed tests", async () => {
  const res = await runCodingAgentScenario();
  assert.equal(res.passed, true);
  assert.equal(res.steps, 4);
  assert.ok(res.spanCount >= 9);
  assert.ok(res.totalCostUsd > 0 && res.totalCostUsd < 0.05);
});

test("Ch14 end-to-end enterprise refund agent pauses for HITL and executes idempotently", async () => {
  const res = await runEnterpriseRefundScenario();
  assert.equal(res.firstStopReason, "interrupted_for_approval");
  assert.equal(res.secondStopReason, "completed");
  assert.equal(res.refundExecutions, 1);
  assert.ok(res.storedEvents >= 6);
  assert.ok(res.agUiFrames >= 4);
});
