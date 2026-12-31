import type { MessageCarrier } from "@loomrealm/foundation";
import { createFramedJsonChannel, type JsonValue } from "@loomrealm/wire";
import {
  isSessionEventFailure,
  sessionEventError,
  SessionEventError,
} from "./failure.js";
import type {
  SessionEvent,
  SessionEventBindingPublishDispatch,
  SessionEventBindingTerminalReason,
  SessionEventListener,
  SessionEventPhysicalBinding,
  SessionEventSubscription,
  SessionEventSubscriptionClose,
  SessionEventSubscriptionCloseReason,
} from "./model.js";
import {
  isUnicodeScalarString,
  validateChannels,
  validatePublish,
} from "./validation.js";
import { SessionEventDelivery } from "./subscription.js";

const PROTOCOL = "loomrealm.session-events/1";
// Keep progress coupled to valid replies, not the speed of a local send.
// The backlog retains request snapshots if the peer stops responding.
const IN_FLIGHT_WINDOW = 8;
const MAX_WAITING_REQUESTS = 256;
type RequestKind = "publish" | "subscribe" | "unsubscribe";

interface PendingRequest<T = unknown> {
  readonly kind: RequestKind;
  readonly state: "pending" | "establishing";
  readonly decode: (value: unknown) => T;
  resolve(value: T): void;
  reject(error: unknown): void;
}

interface RequestOperation<T> {
  readonly dispatched: Promise<void>;
  readonly result: Promise<T>;
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Invalid Session Event protocol object");
  }
  return value as Record<string, unknown>;
}

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const record = object(value);
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new TypeError("Unexpected Session Event protocol shape");
  }
  return record;
}

function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new TypeError("Invalid Session Event correlation identity");
  }
  return value as number;
}

function failureObject(error: unknown): Readonly<Record<string, unknown>> {
  if (!isSessionEventFailure(error)) {
    throw new TypeError("Cannot encode an unknown Session Event failure");
  }
  return Object.freeze({
    code: error.code,
    message: error.message,
    ...(error.path === undefined ? {} : { path: error.path }),
  });
}

function decodeFailure(value: unknown): SessionEventError {
  const record = object(value);
  if (!isSessionEventFailure(record)) throw new TypeError("Invalid Session Event failure");
  return sessionEventError(record.code, record.message, record.path);
}

function decodeEvent(value: unknown): SessionEvent {
  const record = exact(value, ["channel", "type", "payload", "source"]);
  const source = exact(record.source, ["subsystemKey"]);
  if (!isUnicodeScalarString(source.subsystemKey) || source.subsystemKey.length === 0) {
    throw new TypeError("Invalid Session Event source");
  }
  const validated = validatePublish(record.channel, record.type, record.payload);
  return Object.freeze({
    channel: validated.channel,
    type: validated.type,
    payload: validated.payload,
    source: Object.freeze({ subsystemKey: source.subsystemKey }),
  });
}

class RemoteSubscription extends SessionEventDelivery {
  constructor(
    readonly id: number,
    listener: SessionEventListener,
    private readonly onClose: (
      subscription: RemoteSubscription,
      reason: SessionEventSubscriptionCloseReason,
    ) => void,
  ) {
    super(listener, (reason) => onClose(this, reason));
  }
}

interface RemoteSubscriptionCorrelation {
  readonly state: "live" | "retiring";
  readonly handle: RemoteSubscription;
}

export function createSessionEventCarrierBinding(
  carrier: MessageCarrier,
): SessionEventPhysicalBinding {
  const channel = createFramedJsonChannel(carrier);
  const send = (value: unknown) => channel.send(value as JsonValue);
  let nextId = 1;
  let lifecycle: "live" | "binding-terminal" = "live";
  let highestSubscriptionId = 0;
  const pending = new Map<number, PendingRequest>();
  // Subscription lifecycle is deliberately split across bounded structures:
  // ESTABLISHING is a pending subscribe request; LIVE/RETIRING live here;
  // RETIRED is absence with id <= highestSubscriptionId; BINDING_TERMINAL is
  // the binding lifecycle above. No per-subscription tombstone is retained.
  const subscriptions = new Map<number, RemoteSubscriptionCorrelation>();
  const retirements = new Set<number>();
  let retiring = false;
  const waiting = new Map<number, { start(): void; reject(cause: unknown): void }>();
  const pump = () => {
    for (const [id, entry] of waiting) {
      if (pending.size - waiting.size >= IN_FLIGHT_WINDOW) break;
      waiting.delete(id);
      entry.start();
    }
  };
  let settleTerminal!: (reason: SessionEventBindingTerminalReason) => void;
  const terminal = new Promise<SessionEventBindingTerminalReason>((resolve) => { settleTerminal = resolve; });

  const failClosed = (cause: unknown, reason: SessionEventBindingTerminalReason = "binding-terminal") => {
    if (lifecycle === "binding-terminal") return;
    lifecycle = "binding-terminal";
    for (const request of pending.values()) request.reject(cause);
    for (const request of waiting.values()) request.reject(cause);
    waiting.clear();
    pending.clear();
    retirements.clear();
    for (const subscription of subscriptions.values()) subscription.handle.terminate(reason);
    subscriptions.clear();
    settleTerminal(reason);
  };

  const request = <T>(method: RequestKind, params: unknown, decode: (value: unknown) => T): RequestOperation<T> => {
    const rejected = (error: unknown): RequestOperation<T> => {
      const dispatched = Promise.reject(error);
      const result = Promise.reject<T>(error);
      void dispatched.catch(() => undefined);
      void result.catch(() => undefined);
      return Object.freeze({ dispatched, result });
    };
    // Retirement uses one reserved entry and obeys the same request-ID FIFO.
    const saturated = method !== "unsubscribe" && waiting.size >= MAX_WAITING_REQUESTS;
    if (lifecycle === "binding-terminal" || saturated || nextId === Number.MAX_SAFE_INTEGER) {
      return rejected(sessionEventError("BINDING_UNAVAILABLE", "Session Event carrier is unavailable"));
    }
    const id = nextId++;
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const result = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    void result.catch(() => undefined);
    pending.set(id, {
      kind: method,
      state: method === "subscribe" ? "establishing" : "pending",
      decode,
      resolve,
      reject,
    });
    const dispatched = new Promise<void>((accept, deny) => {
      waiting.set(id, {
        start() {
          void send({ protocol: PROTOCOL, type: "request", id, method, params }).then(accept, (error) => {
            deny(error);
            failClosed(error);
            void carrier.close().catch(() => undefined);
          });
        },
        reject: deny,
      });
    });
    pump();
    return Object.freeze({ dispatched, result });
  };

  // Hold only IDs of existing handles. Coalescing closes avoids a burst of
  // control requests and preserves ordinary traffic while the peer retires.
  const drainRetirements = async () => {
    if (retiring) return;
    retiring = true;
    try {
      for (const subscriptionId of retirements) {
        retirements.delete(subscriptionId);
        if (subscriptions.get(subscriptionId)?.state !== "retiring") continue;
        const operation = request("unsubscribe", { subscriptionId }, (value) => { exact(value, []); });
        await Promise.all([operation.dispatched, operation.result]);
        subscriptions.delete(subscriptionId);
      }
    } catch (error) {
      failClosed(error);
      void carrier.close().catch(() => undefined);
    } finally {
      retiring = false;
    }
  };

  const localClose = (subscription: RemoteSubscription) => {
    if (lifecycle === "binding-terminal" || subscriptions.get(subscription.id)?.state !== "live") return;
    subscriptions.set(subscription.id, { state: "retiring", handle: subscription });
    retirements.add(subscription.id);
    void drainRetirements();
  };

  // Consume the final accepted response before ending outstanding calls.
  // The framed reader handles physical closure even if raw next() stalls.
  void (async () => {
    try {
      for await (const value of channel.messages()) {
        const message = object(value);
        if (message.protocol !== PROTOCOL) throw new TypeError("Wrong Session Event protocol");
        if (message.type === "response") {
          const shaped = message.ok === true
            ? exact(message, ["protocol", "type", "id", "ok", "result"])
            : exact(message, ["protocol", "type", "id", "ok", "failure"]);
          const id = positiveInteger(shaped.id);
          const correlation = pending.get(id);
          if (waiting.has(id) || correlation === undefined) throw new TypeError("Impossible Session Event response correlation");
          if (shaped.ok === true) correlation.resolve(correlation.decode(shaped.result));
          else if (shaped.ok === false) correlation.reject(decodeFailure(shaped.failure));
          else throw new TypeError("Invalid Session Event response outcome");
          pending.delete(id);
          pump();
          continue;
        }
        if (message.type === "event") {
          const shaped = exact(message, ["protocol", "type", "subscriptionId", "event"]);
          const subscriptionId = positiveInteger(shaped.subscriptionId);
          const event = decodeEvent(shaped.event);
          const subscription = subscriptions.get(subscriptionId);
          if (subscription === undefined) {
            if (subscriptionId <= highestSubscriptionId) continue;
            throw new TypeError("Impossible Session Event subscription correlation");
          }
          if (subscription.state === "live") subscription.handle.enqueue(event);
          continue;
        }
        if (message.type === "terminal") {
          const shaped = exact(message, ["protocol", "type", "subscriptionId", "reason"]);
          const subscriptionId = positiveInteger(shaped.subscriptionId);
          if (
            shaped.reason !== "overflow" && shaped.reason !== "binding-terminal" &&
            shaped.reason !== "client-terminal" && shaped.reason !== "hub-terminal" &&
            shaped.reason !== "closed"
          ) throw new TypeError("Invalid Session Event terminal reason");
          const subscription = subscriptions.get(subscriptionId);
          if (subscription === undefined) {
            if (subscriptionId <= highestSubscriptionId) continue;
            throw new TypeError("Impossible Session Event terminal correlation");
          }
          // A terminal is the peer's definitive retirement evidence. Remove the
          // physical correlation before settling the author handle so its local
          // terminal callback cannot emit a redundant unsubscribe.
          retirements.delete(subscriptionId);
          subscriptions.delete(subscriptionId);
          if (subscription.state === "live") subscription.handle.terminate(shaped.reason);
          continue;
        }
        throw new TypeError("Invalid Session Event carrier message type");
      }
      failClosed(new Error("Session Event carrier ended"));
    } catch (error) {
      failClosed(error);
      try { await carrier.close(); } catch {}
    }
  })();

  return Object.freeze({
    publish(channel: string, type: string, payload: JsonValue): SessionEventBindingPublishDispatch {
      const validated = validatePublish(channel, type, payload);
      return request("publish", {
        channel: validated.channel,
        type: validated.type,
        payload: validated.payload,
      }, (value) => { exact(value, []); });
    },
    async subscribe(channels: readonly string[], listener: SessionEventListener) {
      if (typeof listener !== "function") {
        throw sessionEventError("INVALID_REQUEST", "Subscription listener must be a function", ["listener"]);
      }
      const validated = validateChannels(channels);
      const operation = request("subscribe", { channels: validated }, (value) => {
        const result = exact(value, ["subscriptionId"]);
        const id = positiveInteger(result.subscriptionId);
        if (id <= highestSubscriptionId || subscriptions.has(id)) {
          throw new TypeError("Duplicate Session Event subscription identity");
        }
        highestSubscriptionId = id;
        const handle = new RemoteSubscription(id, listener, localClose);
        subscriptions.set(id, Object.freeze({ state: "live" as const, handle }));
        handle.reveal();
        return handle;
      });
      await operation.dispatched;
      return operation.result;
    },
    terminal,
    async close() {
      failClosed(sessionEventError("BINDING_UNAVAILABLE", "Session Event carrier is closed"));
      await carrier.close();
    },
  });
}

type ServerRequest =
  | { readonly method: "publish"; readonly channel: string; readonly type: string; readonly payload: JsonValue }
  | { readonly method: "subscribe"; readonly channels: readonly string[] }
  | { readonly method: "unsubscribe"; readonly subscriptionId: number };

function decodeServerRequest(method: unknown, value: unknown): ServerRequest {
  try {
    if (method === "publish") {
      const params = exact(value, ["channel", "type", "payload"]);
      const validated = validatePublish(params.channel, params.type, params.payload);
      return Object.freeze({ method, channel: validated.channel, type: validated.type, payload: validated.payload });
    }
    if (method === "subscribe") {
      const params = exact(value, ["channels"]);
      return Object.freeze({ method, channels: validateChannels(params.channels) });
    }
    if (method === "unsubscribe") {
      const params = exact(value, ["subscriptionId"]);
      return Object.freeze({ method, subscriptionId: positiveInteger(params.subscriptionId) });
    }
    throw sessionEventError("INVALID_REQUEST", "Unknown Session Event method", ["method"]);
  } catch (error) {
    if (isSessionEventFailure(error)) throw error;
    throw sessionEventError("INVALID_REQUEST", "Invalid Session Event request");
  }
}

export interface SessionEventCarrierServer {
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

export function serveSessionEventCarrier(
  binding: SessionEventPhysicalBinding,
  carrier: MessageCarrier,
): SessionEventCarrierServer {
  const channel = createFramedJsonChannel(carrier);
  const send = (value: unknown) => channel.send(value as JsonValue);
  let nextSubscriptionId = 1;
  let lastRequestId = 0;
  let closed = false;
  const subscriptions = new Map<number, SessionEventSubscription>();
  let settle!: () => void;
  const closedPromise = new Promise<void>((resolve) => { settle = resolve; });
  const shutdown = () => {
    if (closed) return;
    closed = true;
    for (const subscription of subscriptions.values()) subscription.close();
    subscriptions.clear();
    try { void Promise.resolve(binding.close()).catch(() => undefined); } catch {}
    settle();
  };
  const response = (id: number, ok: boolean, body: unknown) => send({
    protocol: PROTOCOL,
    type: "response",
    id,
    ok,
    ...(ok ? { result: body } : { failure: body }),
  });

  void (async () => {
    try {
      for await (const value of channel.messages()) {
        if (closed) break;
        const message = exact(object(value), ["protocol", "type", "id", "method", "params"]);
        if (message.protocol !== PROTOCOL || message.type !== "request") {
          throw new TypeError("Invalid Session Event request envelope");
        }
        const id = positiveInteger(message.id);
        if (id <= lastRequestId) throw new TypeError("Stale Session Event request correlation");
        lastRequestId = id;
        let request: ServerRequest;
        try { request = decodeServerRequest(message.method, message.params); }
        catch (error) { await response(id, false, failureObject(error)); continue; }
        try {
          if (request.method === "publish") {
            const operation = binding.publish(request.channel, request.type, request.payload);
            await operation.dispatched;
            await operation.result;
            await response(id, true, Object.freeze({}));
          } else if (request.method === "subscribe") {
            if (nextSubscriptionId === Number.MAX_SAFE_INTEGER) throw new Error("Session Event subscription identity exhausted");
            const subscriptionId = nextSubscriptionId++;
            const subscription = await binding.subscribe(request.channels, async (event) => {
              try {
                await send({ protocol: PROTOCOL, type: "event", subscriptionId, event });
              } catch (error) {
                try { await carrier.close(); } catch {}
                throw error;
              }
            });
            if (closed) { subscription.close(); return; }
            subscriptions.set(subscriptionId, subscription);
            void subscription.closed.then(async ({ reason }) => {
              if (subscriptions.get(subscriptionId) !== subscription) return;
              subscriptions.delete(subscriptionId);
              try { await send({ protocol: PROTOCOL, type: "terminal", subscriptionId, reason }); }
              catch { try { await carrier.close(); } catch {} }
            });
            await response(id, true, Object.freeze({ subscriptionId }));
          } else {
            if (request.subscriptionId >= nextSubscriptionId) {
              throw new TypeError("Impossible Session Event unsubscribe correlation");
            }
            subscriptions.get(request.subscriptionId)?.close();
            subscriptions.delete(request.subscriptionId);
            await response(id, true, Object.freeze({}));
          }
        } catch (error) {
          if (!isSessionEventFailure(error)) throw error;
          await response(id, false, failureObject(error));
        }
      }
    } catch {
      try { await carrier.close(); } catch {}
    } finally {
      shutdown();
    }
  })();
  void carrier.closed.finally(shutdown).catch(shutdown);
  return Object.freeze({
    closed: closedPromise,
    async close() { shutdown(); await carrier.close(); },
  });
}
