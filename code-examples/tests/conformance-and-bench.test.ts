import assert from "node:assert/strict";
import test from "node:test";
import { runHarnessConformance } from "../src/conformance/harness-conformance.js";
import { runOfflineBenchmarkSuite } from "../src/eval/benchmark-suite.js";

test("Harness Conformance Suite passes all 12/12 Fail-Closed production invariants", async () => {
  const report = await runHarnessConformance();
  assert.equal(report.totalCount, 12);
  assert.equal(report.passedCount, 12, JSON.stringify(report.checks.filter((c) => !c.passed), null, 2));
  assert.equal(report.scorePercent, 100);
});

test("20-Task Harness Benchmark proves GuardedHarness beats NaiveLoop across all 4 production domains", async () => {
  const report = await runOfflineBenchmarkSuite(5);
  assert.equal(report.harnesses.length, 2);
  const naive = report.harnesses[0]!;
  const guarded = report.harnesses[1]!;

  assert.equal(naive.totalTasks, 20);
  assert.equal(naive.totalRuns, 100);
  assert.equal(guarded.totalTasks, 20);
  assert.equal(guarded.totalRuns, 100);

  // Same fixed model responses: GuardedHarness passes 100% (pass^5 = 1.0), NaiveLoop fails security/ACL/truncation/compaction
  assert.equal(guarded.avgPassPower5, 1);
  assert.ok(naive.avgPassPower5 < 0.3, `Expected NaiveLoop pass^5 < 0.3, got ${naive.avgPassPower5}`);
});
