import type {
  ArtifactDocument,
  ArtifactEditProposal,
  AttentionDecision,
  DisclosureLevel,
  InboxBucket,
  TimelineEntry,
} from "./contracts.js";

/**
 * Progressive disclosure filter with non-negotiable safety floor:
 * - `tool_error` and **pending** `request` entries (`pending !== false`) are NEVER hidden.
 * - `show_all`: show every timeline entry.
 * - `hide_successful`: hide `tool_ok` while keeping messages, status, errors, and requests.
 * - `hide_all`: hide `tool_ok` and resolved requests (`pending === false`), keeping messages, status, errors, and pending requests.
 * - `zen`: keep ONLY `message`, `tool_error`, and pending requests (`pending !== false`).
 */
export function applyDisclosurePolicy(
  entries: readonly TimelineEntry[],
  level: DisclosureLevel
): readonly TimelineEntry[] {
  return entries.filter((entry) => {
    if (entry.kind === "tool_error") return true;
    if (entry.kind === "request" && entry.pending !== false) return true;
    if (level === "show_all") return true;
    if (level === "hide_successful") return entry.kind !== "tool_ok";
    if (level === "hide_all") return entry.kind === "message" || entry.kind === "status";
    return entry.kind === "message";
  });
}

export interface AttentionInput {
  readonly eventId: string;
  readonly kind: "progress" | "completed" | "request" | "error" | "irreversible_request";
  readonly isForeground: boolean;
  readonly isInitialHydration: boolean;
  readonly alreadyNotifiedIds: ReadonlySet<string>;
}

/**
 * Pure notification gate:
 * - Suppresses historical replay notifications on initial load/reconnect
 * - Deduplicates by eventId across devices
 * - Keeps normal progress silent / timeline-only
 * - Mutes OS push when the user is already viewing the thread in foreground
 */
export function evaluateAttention(input: AttentionInput): AttentionDecision {
  if (input.isInitialHydration) return "silent";
  if (input.alreadyNotifiedIds.has(input.eventId)) return "silent";
  if (input.kind === "progress") return "timeline";
  if (input.kind === "irreversible_request") {
    return input.isForeground ? "inbox" : "escalate";
  }
  if (input.kind === "request" || input.kind === "error") {
    return input.isForeground ? "inbox" : "notify";
  }
  return input.isForeground ? "timeline" : "notify";
}

export interface ThreadInboxEntry {
  readonly threadId: string;
  readonly bucket: InboxBucket;
  readonly pendingRequestCount: number;
  readonly hasError: boolean;
  readonly isWorking: boolean;
  readonly snoozeUntil?: number;
  readonly settledAt?: number;
}

/**
 * Multi-thread attention triage inbox:
 * - Every write path (`upsert`, `snooze`, `settle`, `undo`) enforces that threads with
 *   pending requests or active errors can NEVER be hidden in `snoozed` or `settled`.
 * - Supports a bounded Undo window (default 5,000 ms) after settle/snooze.
 */
export class AttentionInbox {
  private readonly threads = new Map<string, ThreadInboxEntry>();
  private readonly previousBuckets = new Map<string, { bucket: InboxBucket; expiresAt: number }>();

  private enforceVisibilityInvariant(entry: ThreadInboxEntry): ThreadInboxEntry {
    const needsAttention = entry.pendingRequestCount > 0 || entry.hasError;
    if (needsAttention && (entry.bucket === "snoozed" || entry.bucket === "settled")) {
      return { ...entry, bucket: "active", snoozeUntil: undefined, settledAt: undefined };
    }
    return entry;
  }

  upsert(entry: ThreadInboxEntry): ThreadInboxEntry {
    const normalized = this.enforceVisibilityInvariant(entry);
    this.threads.set(entry.threadId, normalized);
    return normalized;
  }

  snooze(threadId: string, until: number, now: number, undoWindowMs = 5_000): ThreadInboxEntry {
    const cur = this.threads.get(threadId);
    if (!cur) throw new Error(`Unknown thread: ${threadId}`);
    if (cur.pendingRequestCount > 0 || cur.hasError) {
      return cur;
    }
    this.previousBuckets.set(threadId, { bucket: cur.bucket, expiresAt: now + undoWindowMs });
    const updated: ThreadInboxEntry = { ...cur, bucket: "snoozed", snoozeUntil: until };
    this.threads.set(threadId, updated);
    return updated;
  }

  settle(
    threadId: string,
    now: number,
    undoWindowMs = 5_000
  ): { readonly ok: true; readonly entry: ThreadInboxEntry } | { readonly ok: false; readonly reason: string } {
    const cur = this.threads.get(threadId);
    if (!cur) return { ok: false, reason: "not_found" };
    if (cur.pendingRequestCount > 0 || cur.hasError) {
      return { ok: false, reason: "pending_requests_block_archive" };
    }
    this.previousBuckets.set(threadId, { bucket: cur.bucket, expiresAt: now + undoWindowMs });
    const updated: ThreadInboxEntry = { ...cur, bucket: "settled", settledAt: now };
    this.threads.set(threadId, updated);
    return { ok: true, entry: updated };
  }

  undo(threadId: string, now: number): boolean {
    const cur = this.threads.get(threadId);
    const prev = this.previousBuckets.get(threadId);
    if (!cur || !prev || now > prev.expiresAt) return false;
    const needsAttention = cur.pendingRequestCount > 0 || cur.hasError;
    if (needsAttention && (prev.bucket === "snoozed" || prev.bucket === "settled")) {
      return false;
    }
    this.threads.set(threadId, { ...cur, bucket: prev.bucket, settledAt: undefined, snoozeUntil: undefined });
    this.previousBuckets.delete(threadId);
    return true;
  }

  get(threadId: string): ThreadInboxEntry | undefined {
    return this.threads.get(threadId);
  }
}

function isSafeOwnNodeKey(nodes: Record<string, unknown>, key: string): boolean {
  if (key === "__proto__" || key === "constructor" || key === "prototype") return false;
  return Object.hasOwn(nodes, key);
}

/**
 * Versioned shared Canvas / Artifact store for direct manipulation + agent proposals.
 * Assigns strictly monotonic revisions even across `undoEdit()` to eliminate ABA overwrites,
 * validates own keys (`Object.hasOwn`) and finite coordinates.
 */
export class VersionedArtifactStore {
  private doc: ArtifactDocument;
  private nextRevision: number;
  private readonly history: Array<Record<string, ArtifactDocument["nodes"][string]>> = [];

  constructor(initial: ArtifactDocument) {
    if (!Number.isInteger(initial.revision) || initial.revision < 0) {
      throw new RangeError("initial.revision must be a non-negative integer");
    }
    for (const [k, node] of Object.entries(initial.nodes)) {
      if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) {
        throw new RangeError(`Initial node "${k}" has non-finite coordinates`);
      }
    }
    this.doc = structuredClone(initial);
    this.nextRevision = initial.revision;
  }

  current(): ArtifactDocument {
    return structuredClone(this.doc);
  }

  applyHumanDirectEdit(nodeId: string, patch: { x?: number; y?: number; text?: string }): ArtifactDocument {
    if (!isSafeOwnNodeKey(this.doc.nodes, nodeId)) {
      throw new Error(`Unknown artifact node: ${nodeId}`);
    }
    if (patch.x !== undefined && !Number.isFinite(patch.x)) {
      throw new RangeError("patch.x must be a finite number");
    }
    if (patch.y !== undefined && !Number.isFinite(patch.y)) {
      throw new RangeError("patch.y must be a finite number");
    }
    const node = this.doc.nodes[nodeId]!;
    this.history.push(structuredClone(this.doc.nodes));
    this.nextRevision += 1;
    this.doc = {
      ...this.doc,
      revision: this.nextRevision,
      nodes: {
        ...this.doc.nodes,
        [nodeId]: {
          ...node,
          x: patch.x ?? node.x,
          y: patch.y ?? node.y,
          text: patch.text ?? node.text,
        },
      },
    };
    return this.current();
  }

  previewEdit(proposal: ArtifactEditProposal):
    | { readonly ok: true; readonly preview: ArtifactDocument }
    | {
        readonly ok: false;
        readonly reason: "revision_conflict" | "unknown_node" | "invalid_coordinates";
        readonly currentRevision: number;
      } {
    if (proposal.artifactId !== this.doc.id || proposal.baseRevision !== this.doc.revision) {
      return { ok: false, reason: "revision_conflict", currentRevision: this.doc.revision };
    }
    const nextNodes = structuredClone(this.doc.nodes);
    for (const op of proposal.operations) {
      if (!isSafeOwnNodeKey(nextNodes, op.nodeId)) {
        return { ok: false, reason: "unknown_node", currentRevision: this.doc.revision };
      }
      const target = nextNodes[op.nodeId]!;
      if (op.op === "move") {
        if (!Number.isFinite(op.dx) || !Number.isFinite(op.dy)) {
          return { ok: false, reason: "invalid_coordinates", currentRevision: this.doc.revision };
        }
        const nx = target.x + op.dx;
        const ny = target.y + op.dy;
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
          return { ok: false, reason: "invalid_coordinates", currentRevision: this.doc.revision };
        }
        nextNodes[op.nodeId] = { ...target, x: nx, y: ny };
      } else {
        nextNodes[op.nodeId] = { ...target, text: op.text };
      }
    }
    return {
      ok: true,
      preview: { ...this.doc, revision: this.nextRevision + 1, nodes: nextNodes },
    };
  }

  commitEdit(proposal: ArtifactEditProposal):
    | { readonly ok: true; readonly document: ArtifactDocument }
    | {
        readonly ok: false;
        readonly reason: "revision_conflict" | "unknown_node" | "invalid_coordinates";
        readonly currentRevision: number;
      } {
    const res = this.previewEdit(proposal);
    if (!res.ok) return res;
    this.history.push(structuredClone(this.doc.nodes));
    this.nextRevision += 1;
    this.doc = { ...res.preview, revision: this.nextRevision };
    return { ok: true, document: this.current() };
  }

  /**
   * Restores previous node state while allocating a NEW strictly monotonic revision
   * so stale proposals targeting a prior revision number can NEVER pass via ABA reuse.
   */
  undoEdit(): ArtifactDocument | null {
    const prevNodes = this.history.pop();
    if (!prevNodes) return null;
    this.nextRevision += 1;
    this.doc = {
      ...this.doc,
      revision: this.nextRevision,
      nodes: prevNodes,
    };
    return this.current();
  }
}

interface SubscriberSlot<T> {
  readonly fn: (payload: T) => void | Promise<void>;
  readonly queue: T[];
  running: boolean;
  active: boolean;
}

/**
 * Bounded coalescing ephemeral display channel:
 * isolates slow UI/WebSocket subscribers from core execution AND bounds per-subscriber backlog
 * (dropping oldest frames when saturated so burst streaming never explodes memory or callbacks).
 */
export class NonBlockingDisplayChannel<T> {
  private readonly subscribers: Array<SubscriberSlot<T>> = [];
  private droppedFrames = 0;
  private errorCountVal = 0;

  constructor(private readonly maxBufferedPerSubscriber = 1) {
    if (!Number.isInteger(maxBufferedPerSubscriber) || maxBufferedPerSubscriber < 1) {
      throw new RangeError("maxBufferedPerSubscriber must be an integer >= 1");
    }
  }

  subscribe(fn: (payload: T) => void | Promise<void>): () => void {
    const slot: SubscriberSlot<T> = { fn, queue: [], running: false, active: true };
    this.subscribers.push(slot);
    return () => {
      slot.active = false;
      slot.queue.length = 0;
      const idx = this.subscribers.indexOf(slot);
      if (idx >= 0) this.subscribers.splice(idx, 1);
    };
  }

  publish(payload: T): void {
    for (const slot of this.subscribers) {
      if (!slot.active) continue;
      if (slot.queue.length >= this.maxBufferedPerSubscriber) {
        slot.queue.shift();
        this.droppedFrames += 1;
      }
      slot.queue.push(payload);
      if (!slot.running) {
        slot.running = true;
        setImmediate(() => {
          void this.drainSlot(slot);
        });
      }
    }
  }

  private async drainSlot(slot: SubscriberSlot<T>): Promise<void> {
    try {
      while (slot.active && slot.queue.length > 0) {
        const next = slot.queue.shift()!;
        try {
          await slot.fn(next);
        } catch {
          this.errorCountVal += 1;
        }
      }
    } finally {
      slot.running = false;
    }
  }

  droppedCount(): number {
    return this.droppedFrames;
  }

  errorCount(): number {
    return this.errorCountVal;
  }
}
