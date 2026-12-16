# Preface

> Keith, December 2026

Not long ago I almost did something most programmers are tempted to do.

Personal AI assistants were everywhere. I already worked all day in an open-source multi-agent workbench with desktop and mobile approvals, scheduled tasks, and model switching, and I wondered whether I could fork it, or wrap it in a thin coordinating "brain," to get a local-first assistant that ran my day.

Two things stopped me. The codebase held about a million lines of production code and heavyweight state machines. And when I gave the wrapper design to three frontier models from different families (Gemini, Claude, and Codex) for two rounds of adversarial review, all three scored it **4/10**.

They did not find exotic algorithmic flaws. They found three plain engineering mistakes:

- **A security illusion.** I assumed the outer brain was safe because it had no shell access. But it read the dirtiest inputs I have, external mail and group chats, while holding a high-privilege token that could dispatch work to the layer below. That is not isolation. It is a privilege-escalation ramp for prompt injection.
- **A heartbeat bill.** A "lightweight" patrol every five minutes is **8,640** idle calls a month. Running that on a subscription quota meant I would hit my own rate limit while coding during the day.
- **Over-wrapping.** A wrapper turns one failure surface into two systems to keep in sync.

Then it dawned on me: **I already had a very good personal assistant, and I had written no framework code for it.** It is a local folder of Markdown. A new session preloads three files (about 3.5K tokens). It records judgments, not calendar or chat copies; separates confirmed facts from inferences; locks private files away from unrelated subagents; and stays silent unless something is wrong. Each lesson becomes one line in the `AGENTS.md` correction log.

That experience set the tone for this book. **It is written for engineers who must run agents in production and answer for their failures, bills, and security, not for slide-deck fantasies of fully autonomous agents.** The thesis fits on one line:

> **Production agent = Model + Harness + Control Plane.**

The model is the probabilistic core, the harness the deterministic single-session framework around it, and the control plane the multi-session layer for governance, durability, and human collaboration. Keep them separate and every model upgrade pays off without weakening governance.

## Four Convictions

1. **Heavy outside, light inside.** Frontier models need fewer step-by-step SOPs and rigid state machines every year. The crutches that once helped weak models walk now cage strong ones. Production still cannot be bare: people need clear diff review, Git worktree isolation, zero-trust approvals, and a cross-device control plane. Put complexity in the human interaction layer and keep the model kernel simple ([Chapter 1](./chapters/ch01-model-plus-harness.md), [Chapter 14](./chapters/ch14-agent-interaction-engineering.md)).
2. **Respect the Six-Level Evidence Ladder.** `Edited locally ≠ committed ≠ CI green ≠ build succeeded ≠ preview loads ≠ works for real users on real devices.` A warning that doesn't block is not a gate, and averages hide the P80/P95 tail. Every chapter replaces "the model says it's fixed" with verification of the final state.
3. **Onboard an agent like a new colleague, not a wishing well.** What raises the ceiling is not a clever orchestration framework. It is clear rules, calibration against real history, and an explicit presence × risk boundary for authority ([Chapter 9](./chapters/ch09-security-and-least-agency.md), [Chapter 10](./chapters/ch10-evals-and-benchmarks.md)).
4. **Use heterogeneous adversarial review, not one model.** Self-review tends to agree with what came before. Core architecture chapters, security/runtime/interaction modules, and the full English edition went through blind, read-only reviews by different model families, each citing an exact `file:line` with a reproducible counterexample; confirmed edge cases became regression tests (process recorded in [Appendix E](../appendix/appendix-e-snapshots-and-triad.md)).

## What This English Concise Edition Covers

This edition covers all **16 chapters** concisely, written natively in English. It keeps every core mental model, formula, scope boundary, and provenance label: illustrative incidents and heuristics are marked as such, and benchmarks state what their fixtures measure.

Every chapter is tied to the **MIT-licensed, zero-dependency TypeScript reference harness** in [`code-examples/`](../code-examples/src/core/agent-loop.ts):

- **85 offline tests** against real local filesystems, HTTP servers, Git worktrees, and subprocesses (`npm test`).
- **12 fail-closed conformance invariants**, `INV-01` through `INV-12` (`npm run test:conformance`), covering truncated-finish tool guards, orphan-free pairing, prefix stability, ACL retrieval, budget ledgers, lethal-trifecta egress, single-use approvals, MCP pinning, durability, grader parity, gateway failover, and protocol framing.
- **A 20-task offline benchmark** (`npm run eval:offline`) that compares a bare `NaiveLoop` with the `GuardedHarness` on identical inputs per task across four domains. It is a deterministic regression fixture, not a measure of live-model accuracy. Use `npm run eval:live` for that.
- **English browser labs** at `/en/labs/` for exploring cache economics, ACL pre-filtering, and `pass@k` vs. `pass^k` interactively.

## How to Read It

You don't need to read cover to cover:

| Reader | Suggested path | Run first |
|---|---|---|
| Backend or full-stack engineer shipping a first agent | Ch. 1 → 2 → 3 → 4 → 6 → 10 → 14 | `npm run demo:minimal`, `npm test`, `npm run demo:coding` |
| Architect taking agents to production | Ch. 3 → 6 → 8 → 9 → 10–12 → [Appendix C](./appendix/appendix-c-production-checklist.md) | `npm run demo:enterprise` |
| Platform and protocol teams | Ch. 4 → 7 → 8 → 12 → 13 | `npm run demo:mcp-lab`, `npm run mcp:server` |
| Practitioner building a minimal personal assistant | Preface → Ch. 3 → 5 → 9 → 11 | Copy the [local-first assistant template](../code-examples/templates/local-first-assistant/AGENTS.md) |

[Appendix A](./appendix/appendix-a-reference-harness.md) walks through the reference harness module by module.

## Conventions and Scope

The book deliberately covers harness and control-plane engineering for **text, software engineering, browser, and enterprise-process agents**. It does not cover real-time voice and WebRTC barge-in, embodied robotics, or pretraining and RL fine-tuning internals. Chapter-opening incidents are teaching composites distilled from common failure modes. Field notes come from my own 2026 measurements, source reading, and team practice, with experience clearly separated from measurement and all details scrubbed. Papers, protocol versions, and open-source mechanisms are tied to primary sources in [Appendix B](../appendix/appendix-b-references.md). Time-sensitive ecosystem facts are kept separate from enduring principles in [Appendix E](../appendix/appendix-e-snapshots-and-triad.md).

Tools and models turn over every six months. I hope what stays with you is engineering judgment that still holds after both have been replaced.

**Keith** · December 2026
