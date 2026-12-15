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
 * even in `zen` or `hide_all`, pending requests and errors are ALWAYS shown.
 */
export function applyDisclosurePolicy(
  entries: readonly TimelineEntry[],
  level: DisclosureLevel
): readonly TimelineEntry[] {
  return entries.filter((entry) => {
    if (entry.kind === "request" || entry.kind === "tool_error") return true;
    if (level === "show_all") return true;
    if (level === "hide_successful") return entry.kind !== "tool_ok";
    if (level === "hide_all") return entry.kind === "message";
    // zen: only final messages + invariant floor (requests & errors)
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
 * - Snoozed threads wake up immediately when a blocking request or error arrives
 * - Threads with pending requests CANNOT be auto-archived (settled)
 * - Supports a bounded Undo window (default 5,000 ms) after settle/snooze
 */
export class AttentionInbox {
  private readonly threads = new Map<string, ThreadInboxEntry>();
  private readonly previousBuckets = new Map<string, { bucket: InboxBucket; expiresAt: number }>();

  upsert(entry: ThreadInboxEntry): ThreadInboxEntry {
    let bucket = entry.bucket;
    if (bucket === "snoozed" && (entry.pendingRequestCount > 0 || entry.hasError)) {
      bucket = "active";
    }
    const normalized: ThreadInboxEntry = { ...entry, bucket };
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
    if (cur.pendingRequestCount > 0) {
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
    this.threads.set(threadId, { ...cur, bucket: prev.bucket, settledAt: undefined, snoozeUntil: undefined });
    this.previousBuckets.delete(threadId);
    return true;
  }

  get(threadId: string): ThreadInboxEntry | undefined {
    return this.threads.get(threadId);
  }
}

/**
 * Versioned shared Canvas / Artifact store for direct manipulation + agent proposals.
 * Prevents stale agent proposals from overwriting concurrent human edits.
 */
export class VersionedArtifactStore {
  private doc: ArtifactDocument;
  private readonly history: ArtifactDocument[] = [];

  constructor(initial: ArtifactDocument) {
    this.doc = structuredClone(initial);
  }

  current(): ArtifactDocument {
    return structuredClone(this.doc);
  }

  applyHumanDirectEdit(nodeId: string, patch: { x?: number; y?: number; text?: string }): ArtifactDocument {
    const node = this.doc.nodes[nodeId];
    if (!node) throw new Error(`Unknown artifact node: ${nodeId}`);
    this.history.push(structuredClone(this.doc));
    this.doc = {
      ...this.doc,
      revision: this.doc.revision + 1,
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
    | { readonly ok: false; readonly reason: "revision_conflict" | "unknown_node"; readonly currentRevision: number } {
    if (proposal.artifactId !== this.doc.id || proposal.baseRevision !== this.doc.revision) {
      return { ok: false, reason: "revision_conflict", currentRevision: this.doc.revision };
    }
    const nextNodes = structuredClone(this.doc.nodes);
    for (const op of proposal.operations) {
      const target = nextNodes[op.nodeId];
      if (!target) {
        return { ok: false, reason: "unknown_node", currentRevision: this.doc.revision };
      }
      if (op.op === "move") {
        nextNodes[op.nodeId] = { ...target, x: target.x + op.dx, y: target.y + op.dy };
      } else {
        nextNodes[op.nodeId] = { ...target, text: op.text };
      }
    }
    return {
      ok: true,
      preview: { ...this.doc, revision: this.doc.revision + 1, nodes: nextNodes },
    };
  }

  commitEdit(proposal: ArtifactEditProposal):
    | { readonly ok: true; readonly document: ArtifactDocument }
    | { readonly ok: false; readonly reason: "revision_conflict" | "unknown_node"; readonly currentRevision: number } {
    const res = this.previewEdit(proposal);
    if (!res.ok) return res;
    this.history.push(structuredClone(this.doc));
    this.doc = res.preview;
    return { ok: true, document: this.current() };
  }

  undoEdit(): ArtifactDocument | null {
    const prev = this.history.pop();
    if (!prev) return null;
    this.doc = prev;
    return this.current();
  }
}

/**
 * Decoupled ephemeral display dispatcher so slow WebSocket/UI subscribers NEVER backpressure
 * or stall the core harness execution and persistence path.
 */
export class NonBlockingDisplayChannel<T> {
  private readonly subscribers: Array<(payload: T) => void | Promise<void>> = [];
  private droppedOrErrors = 0;

  subscribe(fn: (payload: T) => void | Promise<void>): () => void {
    this.subscribers.push(fn);
    return () => {
      const idx = this.subscribers.indexOf(fn);
      if (idx >= 0) this.subscribers.splice(idx, 1);
    };
  }

  publish(payload: T): void {
    for (const sub of this.subscribers) {
      queueMicrotask(() => {
        try {
          const maybe = sub(payload);
          if (maybe && typeof (maybe as Promise<void>).catch === "function") {
            (maybe as Promise<void>).catch(() => {
              this.droppedOrErrors += 1;
            });
          }
        } catch {
          this.droppedOrErrors += 1;
        }
      });
    }
  }

  errorCount(): number {
    return this.droppedOrErrors;
  }
}
