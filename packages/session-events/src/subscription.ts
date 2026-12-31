import type {
  SessionEvent,
  SessionEventListener,
  SessionEventSubscription,
  SessionEventSubscriptionClose,
  SessionEventSubscriptionCloseReason,
} from "./model.js";
import { eventLogicalBytes } from "./validation.js";

// Bound only the waiting backlog, never an individual event.
const BACKLOG_EVENTS = 64;
const BACKLOG_BYTES = 8 * 1024 * 1024;

interface QueuedEvent {
  readonly event: SessionEvent;
  bytes?: number;
}

export class SessionEventDelivery implements SessionEventSubscription {
  private readonly queue: QueuedEvent[] = [];
  private pendingBytes = 0;
  private visible = false;
  private active = true;
  private running = false;
  private scheduled = false;
  private reason: SessionEventSubscriptionCloseReason | null = null;
  private settleClosed!: (value: SessionEventSubscriptionClose) => void;
  readonly closed: Promise<SessionEventSubscriptionClose>;

  constructor(
    private readonly listener: SessionEventListener,
    private readonly onTerminal: (reason: SessionEventSubscriptionCloseReason) => void,
  ) {
    this.closed = new Promise((resolve) => { this.settleClosed = resolve; });
  }

  get terminalReason(): SessionEventSubscriptionCloseReason | null {
    return this.reason;
  }

  enqueue(event: SessionEvent): void {
    if (!this.active) return;
    // A lone event needs no serialization for backlog accounting.
    const head = this.queue[0];
    if (head && head.bytes === undefined) {
      head.bytes = eventLogicalBytes(head.event);
      this.pendingBytes = head.bytes;
    }
    const bytes = head ? eventLogicalBytes(event) : undefined;
    if (this.queue.length >= BACKLOG_EVENTS || this.pendingBytes + (bytes ?? 0) > BACKLOG_BYTES) {
      this.terminate("overflow");
      return;
    }
    this.queue.push({ event, bytes });
    this.pendingBytes += bytes ?? 0;
    this.schedule();
  }

  reveal(): boolean {
    if (!this.active) return false;
    this.visible = true;
    this.schedule();
    return true;
  }

  close(): void {
    this.terminate("closed");
  }

  terminate(reason: SessionEventSubscriptionCloseReason): void {
    if (!this.active) return;
    this.active = false;
    this.reason = reason;
    this.queue.length = 0;
    this.pendingBytes = 0;
    this.settleClosed(Object.freeze({ reason }));
    this.onTerminal(reason);
  }

  private schedule(): void {
    if (!this.active || !this.visible || this.running || this.scheduled || this.queue.length === 0) return;
    this.scheduled = true;
    setTimeout(() => {
      this.scheduled = false;
      void this.drain();
    }, 0);
  }

  private async drain(): Promise<void> {
    if (!this.active || !this.visible || this.running) return;
    this.running = true;
    try {
      while (this.active && this.visible) {
        const queued = this.queue.shift();
        if (queued === undefined) break;
        this.pendingBytes -= queued.bytes ?? 0;
        try {
          await Promise.resolve(this.listener(queued.event));
        } catch {
          // Listener failure is subscription-local and delivery continues.
        }
      }
    } finally {
      this.running = false;
      this.schedule();
    }
  }
}
