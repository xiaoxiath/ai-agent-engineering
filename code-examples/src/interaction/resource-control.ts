import type { ResourceControlState, ResourceOwner } from "./contracts.js";

export class StaleControlEpochError extends Error {
  readonly code = "STALE_EPOCH";
  constructor(resourceId: string, expectedEpoch: number, currentEpoch: number, owner: ResourceOwner, detail?: string) {
    super(
      `Action on "${resourceId}" rejected: stale epoch ${expectedEpoch} (current epoch ${currentEpoch}, owner=${owner}${detail ? `, ${detail}` : ""})`
    );
    this.name = "StaleControlEpochError";
  }
}

/**
 * Shared human-agent resource lease (e.g., live browser tab or desktop viewport).
 * Builds on T3 Code's `SessionControl` (`owner` + internal `epoch` / public `generation`,
 * serialized tail queue draining running work before the new owner acts, and snapshot refresh
 * on control changes), extended by this book with an explicit immediate-reject `phase: "draining"`
 * barrier and mandatory integer `domRefVersion` validation on every agent action:
 *   1. Handoffs enter `draining` and bump `epoch` synchronously on invocation, serializing
 *      overlapping handoffs in strict FIFO order without allowing races.
 *   2. While `draining` is true, NO new action (old OR new owner) can start until `inFlight === 0`.
 *   3. Every transition back to `"agent"` increments `domRefVersion`, and agent actions MUST pass
 *      a matching integer `expectedDomRefVersion` so pre-takeover DOM references can never execute.
 */
export class SharedResourceControl {
  private owner: ResourceOwner = "agent";
  private epoch = 1;
  private domRefVersion = 1;
  private inFlight = 0;
  private draining = false;
  private activeDrainTarget: Exclude<ResourceOwner, "unclaimed"> | null = null;
  private activeDrainResolve: ((state: ResourceControlState) => void) | null = null;
  private readonly queuedHandoffs: Array<{
    readonly newOwner: Exclude<ResourceOwner, "unclaimed">;
    readonly resolve: (state: ResourceControlState) => void;
  }> = [];

  constructor(private readonly resourceId: string) {}

  snapshot(): ResourceControlState {
    return {
      resourceId: this.resourceId,
      owner: this.owner,
      epoch: this.epoch,
      phase: this.draining ? "draining" : "active",
      inFlightCount: this.inFlight,
      domRefVersion: this.domRefVersion,
    };
  }

  /**
   * Captures current epoch and DOM ref version before enqueuing an agent action.
   */
  captureAgentLease(): { readonly epoch: number; readonly domRefVersion: number } {
    return { epoch: this.epoch, domRefVersion: this.domRefVersion };
  }

  private commitOwnerTransition(newOwner: Exclude<ResourceOwner, "unclaimed">): ResourceControlState {
    this.owner = newOwner;
    if (newOwner === "agent") {
      this.domRefVersion += 1;
    }
    return {
      resourceId: this.resourceId,
      owner: this.owner,
      epoch: this.epoch,
      phase: "active",
      inFlightCount: 0,
      domRefVersion: this.domRefVersion,
    };
  }

  private completePendingHandoffs(): void {
    if (!this.draining || this.inFlight > 0) return;
    if (this.activeDrainTarget !== null && this.activeDrainResolve !== null) {
      const target = this.activeDrainTarget;
      const resolve = this.activeDrainResolve;
      this.activeDrainTarget = null;
      this.activeDrainResolve = null;
      const snap = this.commitOwnerTransition(target);
      resolve(snap);
    }
    while (this.queuedHandoffs.length > 0) {
      const next = this.queuedHandoffs.shift()!;
      this.epoch += 1;
      const snap = this.commitOwnerTransition(next.newOwner);
      next.resolve(snap);
    }
    this.draining = false;
  }

  /**
   * Transfers control with a synchronous draining barrier and strict FIFO serialization across
   * overlapping handoffs. Every transition to `"agent"` invalidates prior DOM references.
   */
  take(newOwner: Exclude<ResourceOwner, "unclaimed">): Promise<ResourceControlState> {
    if (this.draining) {
      return new Promise<ResourceControlState>((resolve) => {
        this.queuedHandoffs.push({ newOwner, resolve });
      });
    }
    this.draining = true;
    this.epoch += 1;
    if (this.inFlight === 0) {
      const snap = this.commitOwnerTransition(newOwner);
      this.draining = false;
      return Promise.resolve(snap);
    }
    return new Promise<ResourceControlState>((resolve) => {
      this.activeDrainTarget = newOwner;
      this.activeDrainResolve = resolve;
    });
  }

  /**
   * Releases human control back to the agent through the unified `take("agent")` barrier,
   * guaranteeing both monotonic `epoch` and `domRefVersion` invalidation.
   */
  releaseToAgent(): Promise<ResourceControlState> {
    return this.take("agent");
  }

  /**
   * Runs an action only when no handoff is draining AND owner + epoch match.
   * For `"agent"`, `expectedDomRefVersion` is MANDATORY and must match the live `domRefVersion`.
   */
  async runGuarded<T>(
    actor: Exclude<ResourceOwner, "unclaimed">,
    expectedEpoch: number,
    fn: () => Promise<T>,
    expectedDomRefVersion?: number
  ): Promise<T> {
    if (this.draining) {
      throw new StaleControlEpochError(this.resourceId, expectedEpoch, this.epoch, this.owner, "handoff draining");
    }
    if (this.owner !== actor || this.epoch !== expectedEpoch) {
      throw new StaleControlEpochError(this.resourceId, expectedEpoch, this.epoch, this.owner);
    }
    if (
      actor === "agent" &&
      (expectedDomRefVersion === undefined ||
        !Number.isInteger(expectedDomRefVersion) ||
        expectedDomRefVersion !== this.domRefVersion)
    ) {
      throw new StaleControlEpochError(
        this.resourceId,
        expectedEpoch,
        this.epoch,
        this.owner,
        "stale or missing domRefVersion"
      );
    }
    this.inFlight += 1;
    try {
      return await fn();
    } finally {
      this.inFlight -= 1;
      if (this.inFlight === 0 && this.draining) {
        this.completePendingHandoffs();
      }
    }
  }
}
