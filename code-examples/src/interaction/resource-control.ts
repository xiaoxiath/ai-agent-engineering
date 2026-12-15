import type { ResourceControlState, ResourceOwner } from "./contracts.js";

export class StaleControlEpochError extends Error {
  readonly code = "STALE_EPOCH";
  constructor(resourceId: string, expectedEpoch: number, currentEpoch: number, owner: ResourceOwner) {
    super(
      `Action on "${resourceId}" rejected: stale epoch ${expectedEpoch} (current epoch ${currentEpoch}, owner=${owner})`
    );
    this.name = "StaleControlEpochError";
  }
}

/**
 * Shared human-agent resource lease (e.g., live browser tab or desktop viewport).
 * Mirrors T3 Code's SessionControl pattern:
 *   1. Ownership transfer immediately increments monotonic `epoch` and invalidates queued stale actions.
 *   2. In-flight actions are drained (`phase: "draining"`) before the new owner runs.
 *   3. Releasing control increments `domRefVersion` so the agent MUST re-observe before clicking again.
 */
export class SharedResourceControl {
  private owner: ResourceOwner = "agent";
  private epoch = 1;
  private domRefVersion = 1;
  private inFlight = 0;
  private drainWaiters: Array<() => void> = [];

  constructor(private readonly resourceId: string) {}

  snapshot(): ResourceControlState {
    return {
      resourceId: this.resourceId,
      owner: this.owner,
      epoch: this.epoch,
      phase: this.inFlight > 0 ? "draining" : "active",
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

  /**
   * Transfers control immediately by incrementing `epoch`, then waits for any in-flight
   * operations from the prior owner to finish draining before resolving.
   */
  async take(newOwner: Exclude<ResourceOwner, "unclaimed">): Promise<ResourceControlState> {
    this.owner = newOwner;
    this.epoch += 1;
    if (this.inFlight > 0) {
      await new Promise<void>((resolve) => {
        this.drainWaiters.push(resolve);
      });
    }
    return this.snapshot();
  }

  /**
   * Releases human control back to the agent, incrementing `epoch` AND `domRefVersion`
   * so any DOM element references captured before takeover are invalidated.
   */
  async releaseToAgent(): Promise<ResourceControlState> {
    this.owner = "agent";
    this.epoch += 1;
    this.domRefVersion += 1;
    if (this.inFlight > 0) {
      await new Promise<void>((resolve) => {
        this.drainWaiters.push(resolve);
      });
    }
    return this.snapshot();
  }

  /**
   * Runs an action only if both owner and `epoch` still match at execution start.
   * For agents, also validates `domRefVersion` so post-takeover stale selectors cannot fire.
   */
  async runGuarded<T>(
    actor: Exclude<ResourceOwner, "unclaimed">,
    expectedEpoch: number,
    fn: () => Promise<T>,
    expectedDomRefVersion?: number
  ): Promise<T> {
    if (this.owner !== actor || this.epoch !== expectedEpoch) {
      throw new StaleControlEpochError(this.resourceId, expectedEpoch, this.epoch, this.owner);
    }
    if (actor === "agent" && expectedDomRefVersion !== undefined && expectedDomRefVersion !== this.domRefVersion) {
      throw new StaleControlEpochError(this.resourceId, expectedEpoch, this.epoch, this.owner);
    }
    this.inFlight += 1;
    try {
      return await fn();
    } finally {
      this.inFlight -= 1;
      if (this.inFlight === 0 && this.drainWaiters.length > 0) {
        const waiters = this.drainWaiters.splice(0, this.drainWaiters.length);
        for (const resolve of waiters) resolve();
      }
    }
  }
}
