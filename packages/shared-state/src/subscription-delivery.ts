import type {
  SharedStateSubscription,
  SharedStateSubscriptionEvent,
} from "./model.js";
import { subscriptionRecordPayloadBytes } from "./validation.js";

// A single change, independent of size, can always enter an idle lane.
const BACKLOG_EVENTS = 64;
const BACKLOG_BYTES = 8 * 1024 * 1024;

type Change = Extract<SharedStateSubscriptionEvent, { readonly type: "change" }>;

export type SubscriptionDeactivation =
  | "closed"
  | "binding-terminal"
  | "overflow"
  | "authority-terminal";

/**
 * One ordered callback lane. Change accounting includes the callback currently
 * being awaited, so a slow listener cannot disappear from the pending
 * event/byte limits merely because delivery has started.
 */
export class SharedStateSubscriptionDelivery implements SharedStateSubscription {
  private readonly queue: SharedStateSubscriptionEvent[] = [];
  private pendingChanges = 0;
  private pendingBytes = 0;
  private firstUnmeasured?: Change;
  private readonly measured = new WeakMap<Change, number>();
  private active = true;
  private delivering = false;
  private deliveryScheduled = false;
  private terminalQueued = false;

  constructor(
    private readonly listener: (event: SharedStateSubscriptionEvent) => unknown,
    private readonly onDeactivate: (reason: SubscriptionDeactivation) => void,
  ) {}

  enqueue(event: SharedStateSubscriptionEvent): void {
    if (!this.active || this.terminalQueued) return;
    if (event.type === "change") {
      // An idle change can flow directly to its listener. Only compute JSON
      // byte counts when a second change actually creates a backlog.
      if (this.firstUnmeasured) {
        this.pendingBytes = this.measure(this.firstUnmeasured);
        this.firstUnmeasured = undefined;
      }
      const bytes = this.pendingChanges > 0 ? this.measure(event) : 0;
      if (
        this.pendingChanges >= BACKLOG_EVENTS ||
        (this.pendingChanges > 0 && this.pendingBytes + bytes > BACKLOG_BYTES)
      ) {
        this.discardQueuedChanges();
        this.terminalQueued = true;
        this.queue.push(Object.freeze({ type: "terminal", reason: "overflow" }));
        this.start();
        return;
      }
      if (!this.pendingChanges) this.firstUnmeasured = event;
      this.pendingChanges += 1;
      this.pendingBytes += bytes;
    } else if (event.type === "terminal") {
      this.terminalQueued = true;
    }
    this.queue.push(event);
    this.start();
  }

  close(): void {
    this.deactivate("closed");
  }

  private start(): void {
    if (!this.active || this.deliveryScheduled || this.delivering) return;
    this.deliveryScheduled = true;
    setTimeout(() => {
      this.deliveryScheduled = false;
      void this.drain();
    }, 0);
  }

  private async drain(): Promise<void> {
    if (this.delivering || !this.active) return;
    this.delivering = true;
    try {
      while (this.active) {
        const event = this.queue.shift();
        if (event === undefined) break;
        try {
          const returned = this.listener(event);
          if (
            returned !== null &&
            (typeof returned === "object" || typeof returned === "function") &&
            typeof (returned as { then?: unknown }).then === "function"
          ) {
            await Promise.resolve(returned).catch(() => undefined);
          }
        } catch {
          // A callback failure is local and never changes Authority state.
        }
        if (!this.active) break;
        if (event.type === "change") {
          this.removeChange(event);
        }
        if (event.type === "terminal") {
          this.deactivate(event.reason);
          break;
        }
      }
    } finally {
      this.delivering = false;
      if (this.active && this.queue.length > 0) this.start();
    }
  }

  private measure(event: Change): number {
    const bytes = event.records.reduce((total, record) => total + subscriptionRecordPayloadBytes(record), 0);
    this.measured.set(event, bytes);
    return bytes;
  }

  private removeChange(event: Change): void {
    if (this.firstUnmeasured === event) this.firstUnmeasured = undefined;
    this.pendingChanges -= 1;
    this.pendingBytes -= this.measured.get(event) ?? 0;
    this.measured.delete(event);
  }

  private discardQueuedChanges(): void {
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      const event = this.queue[index];
      if (event?.type !== "change") continue;
      this.removeChange(event);
      this.queue.splice(index, 1);
    }
  }

  private deactivate(reason: SubscriptionDeactivation): void {
    if (!this.active) return;
    this.active = false;
    this.queue.length = 0;
    this.firstUnmeasured = undefined;
    this.pendingChanges = 0;
    this.pendingBytes = 0;
    this.onDeactivate(reason);
  }
}
